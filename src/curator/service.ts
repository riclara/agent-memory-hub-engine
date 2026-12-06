// H6: servicio del curador — ensambla las dependencias desde la
// config (D6/D12) y expone `runCurator` con el shape del contrato MCP
// `run_curator`.
import type { PGlite } from "@electric-sql/pglite";
import { getConfig } from "../config.js";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { ToolError } from "../memory/errors.js";
import {
  HttpDecisionProvider,
  OpenAICompatibleLLM,
} from "./providers.js";
import { runCurator, type CuratorDeps } from "./pipeline.js";
import type { CuratorTask } from "./types.js";

interface CuratorConfig {
  url: string;
  model: string;
}

interface DecisionConfig {
  provider: string;
  url: string;
  thresholds: { high: number; low: number };
}

interface DedupeConfig {
  candidate_threshold: number;
}

/**
 * Construye las deps del curador desde la config del hub.
 * `curator_unavailable` si falta la URL del curador o del provider de
 * decisiones (contrato MCP `run_curator`).
 */
export async function buildCuratorDeps(
  pg: PGlite,
  embeddings: EmbeddingProvider,
): Promise<CuratorDeps> {
  const curator = (await getConfig(pg, "curator")) as CuratorConfig | null;
  const decision = (await getConfig(pg, "decision")) as DecisionConfig | null;
  const dedupe = (await getConfig(pg, "dedupe")) as DedupeConfig | null;

  if (!curator?.url) {
    throw new ToolError(
      "curator_unavailable",
      "config.curator.url no configurada (el curador LLM es obligatorio para destilar/tracks/profile)",
    );
  }
  if (!decision?.url) {
    throw new ToolError(
      "curator_unavailable",
      "config.decision.url no configurada (el provider de decisiones es obligatorio para el dictamen)",
    );
  }

  return {
    pg,
    embeddings,
    decision: new HttpDecisionProvider(decision.url, decision.provider),
    llm: new OpenAICompatibleLLM(curator.url, curator.model),
    thresholds: decision.thresholds ?? { high: 0.9, low: 0.5 },
    candidateThreshold: dedupe?.candidate_threshold ?? 0.85,
  };
}

export interface RunCuratorInput {
  tareas?: CuratorTask[];
  batchSize?: number;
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
  const { jobId, resumen } = await runCurator(deps, input);
  return { job_id: jobId, resumen };
}