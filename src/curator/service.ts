// H6: servicio del curador — ensambla las dependencias desde la
// config (D6/D12) y expone `runCurator` con el shape del contrato MCP
// `run_curator`.
import type { PGlite } from "@electric-sql/pglite";
import { getConfig, DEFAULT_DEDUPE } from "../config.js";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { ToolError } from "../memory/errors.js";
import { runAutoIngest } from "../ingest/auto.js";
import { createDecisionProvider, OpenAICompatibleLLM } from "./providers.js";
import { runCurator, type CuratorDeps } from "./pipeline.js";
import { CURATOR_MAX_TIMEOUT_MS, DEFAULT_CURATOR_TIMEOUT_MS } from "./types.js";
import type {
  CuratorLLMProvider,
  CuratorTask,
  DecisionProvider,
} from "./types.js";

interface CuratorConfig {
  url: string;
  model: string;
  /** Timeout de corrida (ms; 0/ausente = sin timeout). */
  timeout_ms?: number;
  /** Opcional: se envía como Authorization: Bearer al LLM. */
  api_key?: string;
  /**
   * Gap 2.2: verificación de fidelidad record↔raw por lote. `false` la
   * apaga; ausente = activada (1 llamada por lote).
   */
  fidelity_check?: boolean;
}

interface DecisionConfig {
  provider: string;
  url: string;
  /** Modelo TypeSafe (default jev-latest); ignorado por el legacy. */
  model?: string;
  /** Opcional: se envía como Authorization: Bearer al provider. */
  api_key?: string;
  thresholds: { high: number; low: number };
}

interface DedupeConfig {
  candidate_threshold: number;
  auto_skip_similarity?: number;
}

/**
 * Construye las deps del curador desde la config del hub.
 *
 * P1-9: los providers se construyen de forma LAZY según `tareas` — solo
 * se exige/instancia el provider que la corrida va a usar. `estados`
 * sola no necesita LLM ni Jev; `tracks`/`profile` solo el LLM.
 * `curator_unavailable` si falta la URL de un provider realmente
 * necesario (contrato MCP `run_curator`).
 */
export async function buildCuratorDeps(
  pg: PGlite,
  embeddings: EmbeddingProvider,
  opts: { tareas?: CuratorTask[]; dataDir?: string; home?: string } = {},
): Promise<CuratorDeps> {
  // Sin `tareas` explícitas se asumen todas (default del contrato).
  const filtrar = opts.tareas ? new Set(opts.tareas) : null;
  const needs = (t: CuratorTask): boolean => !filtrar || filtrar.has(t);
  const needLLM =
    needs("destilar") || needs("reconciliar") || needs("tracks") || needs("profile");
  const needDecision = needs("destilar") || needs("reconciliar");

  const curator = (await getConfig(pg, "curator")) as CuratorConfig | null;
  const decision = (await getConfig(pg, "decision")) as DecisionConfig | null;
  const dedupe = (await getConfig(pg, "dedupe")) as DedupeConfig | null;

  let llm: CuratorLLMProvider | undefined;
  if (needLLM) {
    if (!curator?.url) {
      throw new ToolError(
        "curator_unavailable",
        "config.curator.url no configurada (el curador LLM es obligatorio para destilar/tracks/profile)",
      );
    }
    llm = new OpenAICompatibleLLM(
      curator.url,
      curator.model,
      curator.api_key,
      (curator as { http_timeout_ms?: number }).http_timeout_ms,
    );
  }

  let decisionProvider: DecisionProvider | undefined;
  if (needDecision) {
    if (!decision?.url) {
      throw new ToolError(
        "curator_unavailable",
        "config.decision.url no configurada (el provider de decisiones es obligatorio para el dictamen)",
      );
    }
    decisionProvider = createDecisionProvider({
      provider: decision.provider,
      url: decision.url,
      model: decision.model,
      apiKey: decision.api_key,
    });
  }

  // Timeout de corrida: el default viene de `config.curator.timeout_ms`
  // (default 30 min; 0/ausente desactiva); `run_curator` puede
  // sobreescribirlo por corrida. Se valida el rango acá para fallar antes
  // de crear el job.
  const timeoutMs = curator?.timeout_ms ?? DEFAULT_CURATOR_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 0 ||
    timeoutMs > CURATOR_MAX_TIMEOUT_MS
  ) {
    throw new ToolError(
      "validation",
      `config.curator.timeout_ms inválido: ${String(curator?.timeout_ms)}. Debe ser entero entre 0 y ${CURATOR_MAX_TIMEOUT_MS}`,
    );
  }

  // Ingesta/retención automáticas: se activan solo si el llamador conoce el
  // data dir (CLI y MCP sí; los tests no, y ahí no queremos efectos).
  const auto =
    opts.dataDir === undefined
      ? {}
      : {
          beforeRun: async (signal?: AbortSignal): Promise<void> => {
            await runAutoIngest(
              {
                pg,
                embeddings,
                dataDir: opts.dataDir as string,
                agentId: "ingest",
                // La ingesta de la corrida tiene que MOSTRAR que corre
                // (historiales grandes tardan horas); si no, la corrida
                // parece colgada antes del primer logueo del curador.
                log: (m) => console.log(m),
                ...(opts.home === undefined ? {} : { home: opts.home }),
              },
              {
                phases: "ingest",
                ...(signal === undefined ? {} : { signal }),
              },
            );
          },
          afterRun: async (): Promise<void> => {
            await runAutoIngest(
              {
                pg,
                embeddings,
                dataDir: opts.dataDir as string,
                agentId: "ingest",
                log: (m) => console.log(m),
                ...(opts.home === undefined ? {} : { home: opts.home }),
              },
              { phases: "retention" },
            );
          },
        };

  const batchChars = (curator as { batch_chars?: number } | null)?.batch_chars;
  const fidelityCheck = curator?.fidelity_check;
  const groundingMinSimilarity = (
    curator as { grounding_min_similarity?: number } | null
  )?.grounding_min_similarity;
  const groundingChars = (
    curator as { grounding_chars?: number } | null
  )?.grounding_chars;
  return {
    pg,
    embeddings,
    ...(batchChars === undefined ? {} : { batchChars }),
    ...(groundingMinSimilarity === undefined
      ? {}
      : { groundingMinSimilarity }),
    ...(groundingChars === undefined ? {} : { groundingChars }),
    ...(fidelityCheck === undefined ? {} : { fidelityCheck }),
    decision: decisionProvider,
    ...auto,
    llm,
    thresholds: decision?.thresholds ?? { high: 0.9, low: 0.5 },
    // P2-2: el fallback es el default REAL (0.45); el 0.85 hardcodeado
    // quedaba por encima de la similitud de cualquier paráfrasis real.
    candidateThreshold: dedupe?.candidate_threshold ?? DEFAULT_DEDUPE.candidate_threshold,
    autoSkipSimilarity: dedupe?.auto_skip_similarity ?? DEFAULT_DEDUPE.auto_skip_similarity,
    timeoutMs,
  };
}

export interface RunCuratorInput {
  tareas?: CuratorTask[];
  batchSize?: number;
  /** Timeout de esta corrida (ms; 0 = sin timeout). Si se omite, vale config. */
  timeoutMs?: number;
}

export interface RunCuratorOutput {
  job_id: string;
  resumen: {
    raw_procesados: number;
    records_creados: number;
    records_actualizados: number;
    transiciones_estado: number;
    tracks_actualizados: number;
    profile_refrescado: boolean;
    review_items_creados: number;
  };
}

/** Entrada del tool MCP `run_curator` (snake_case del contrato). */
export async function runCuratorTool(
  deps: CuratorDeps,
  input: RunCuratorInput = {},
): Promise<RunCuratorOutput> {
  // `input.timeoutMs` (del tool MCP) tiene prioridad sobre el default de
  // config; `runCurator` lo resuelve y valida.
  const { jobId, resumen } = await runCurator(deps, input);
  return { job_id: jobId, resumen };
}