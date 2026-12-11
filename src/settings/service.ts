// H9: configuración editable desde la UI (`/ui/config`).
//
// La UI v1 era de solo lectura (D11). H9 agrega UNA superficie de
// escritura acotada: los modelos del curador (LLM + decision provider) y
// el horario del schedule. Todo pasa por validadores por clave
// (`validate*Value`) y se persiste en la tabla `config`; no toca
// embeddings (cambiarlos exige reindexación, D4) ni el bind del server.
import type { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import {
  getConfig,
  setConfig,
  validateCuratorValue,
  validateDecisionValue,
  validateScheduleValue,
  validateServerValue,
  validateAuthValue,
  generateMcpToken,
  listMcpTokens,
  type McpTokenEntry,
} from "../config.js";
import { CURATOR_MAX_TIMEOUT_MS } from "../curator/types.js";
import {
  chatCompletionsUrl,
  systemOneUrl,
} from "../curator/providers.js";
import { ToolError } from "../memory/errors.js";
import { vectorStats } from "../memory/vectorize.js";
import { currentDim, migrateDimension } from "../db/reindex.js";
import { EMBED_MODEL_DIMS } from "../embeddings/rerank-models.js";
import {
  DEFAULT_INGEST,
  validateEmbeddingValue,
  validateIngestValue,
  validateSearchValue,
} from "../config.js";
import {
  DEFAULT_SESSION_TTL_MS,
  MIN_SESSION_TTL_MS,
  MAX_SESSION_TTL_MS,
} from "../auth/index.js";
import {
  listModels,
  probeCurator as runCuratorProbe,
  probeDecision as runDecisionProbe,
  type ModelsResult,
  type ProbeResult,
} from "./probe.js";

export interface EmbeddingSettings {
  model_id: string;
  dim: number;
  /** Hay API key guardada (nunca se devuelve el valor). */
  hasApiKey: boolean;
  /** `local` = in-process; `http` = servidor OpenAI-compatible propio. */
  provider: "local" | "http";
  url: string;
  timeout_ms: number | null;
  /** Modelo elegido en la UI y todavía sin aplicar (requiere `amh reindex`). */
  next: { model_id: string; dim: number } | null;
  /** Con provider http: si el servidor falla, calcular local. */
  fallbackLocal: boolean;
  /** Catálogo de modelos disponibles con su dimensión. */
  available: { model_id: string; dim: number; active: boolean }[];
}

export interface CuratorSettings {
  url: string;
  model: string;
  hasApiKey: boolean;
  timeout_ms: number;
}

export interface DecisionSettings {
  provider: string;
  url: string;
  model: string;
  hasApiKey: boolean;
  thresholds: { high: number; low: number };
}

export interface ScheduleSettings {
  cron: string;
  enabled: boolean;
  /** Cron aparte para las tareas narrativas (estados/tracks/profile). */
  narrative: { cron: string; enabled: boolean };
}

/** Tokens MCP visibles en la UI (`config.server.mcp_tokens`). */
export type McpTokenView = McpTokenEntry;

/** Estado de la clave/sesiones (`config.auth`). La clave nunca se expone. */
export interface AuthSettings {
  passwordConfigured: boolean;
  session_ttl_ms: number;
}

/**
 * Exposición de red + tokens (`config.server`). `hasToken`: hay token maestro
 * configurado (el valor nunca se serializa hacia el cliente).
 */
export interface AccessSettings {
  host: string;
  port: number;
  hasToken: boolean;
  mcpTokens: McpTokenView[];
}

/** Política de captura de transcripts + retención (`config.ingest`). */
export interface IngestSettings {
  enabled: boolean;
  window_days: number;
  retention_days: number;
  archive_dir: string;
  dirs: string[];
  cap_chars: number;
}

export interface IngestUpdateInput {
  enabled?: unknown;
  windowDays?: unknown;
  retentionDays?: unknown;
  archiveDir?: unknown;
  capChars?: unknown;
  /** Directorios extra: textarea (una ruta por línea o separadas por coma). */
  dirs?: unknown;
}

export interface LastCuratorJob {
  id: string;
  status: string;
  scheduled_at: Date;
  /** Cuándo arrancó (null si aún no arranca). Da la fecha de una corrida en curso. */
  started_at: Date | null;
  finished_at: Date | null;
  error: string | null;
  /** Tareas que pidió la corrida (payload.tareas); null si es anterior. */
  tareas: string[] | null;
}

export interface SettingsSnapshot {
  embedding: EmbeddingSettings;
  /** Progreso de vectorización (records primero, raws al final). */
  vectors: {
    records: { ready: number; pending: number };
    tracks: { ready: number; pending: number };
    raws: { ready: number; pending: number };
    pending: number;
    batch: number;
    interval_ms: number;
  };
  curator: CuratorSettings;
  decision: DecisionSettings;
  schedule: ScheduleSettings;
  ingest: IngestSettings;
  auth: AuthSettings;
  access: AccessSettings;
  search: {
    min_similarity: number;
    rerank: { enabled: boolean; model_id: string; candidates: number };
  };
  dedupe: { remember_threshold: number; candidate_threshold: number };
  /** Última corrida del curador (para saber si el schedule está vivo). */
  lastJob: LastCuratorJob | null;
}

/** Entrada del formulario de modelos del curador. */
export interface CuratorUpdateInput {
  url: unknown;
  model: unknown;
  timeoutMs: unknown;
  /** Vacío/ausente = conservar la key actual. */
  apiKey?: unknown;
  /** Si es truthy, borra la key guardada. */
  clearApiKey?: unknown;
}

/** Entrada del formulario del decision provider. */
export interface DecisionUpdateInput {
  provider: unknown;
  url: unknown;
  model: unknown;
  high: unknown;
  low: unknown;
  apiKey?: unknown;
  clearApiKey?: unknown;
}

/** Entrada del probe del LLM (campos del formulario, opcionales). */
export interface CuratorProbeInput {
  url?: unknown;
  model?: unknown;
  apiKey?: unknown;
  clearApiKey?: unknown;
}

/** Entrada del probe del decision provider. */
export interface DecisionProbeInput {
  provider?: unknown;
  url?: unknown;
  model?: unknown;
  apiKey?: unknown;
  clearApiKey?: unknown;
}

/** Entrada del listado de modelos del LLM. */
export interface CuratorModelsInput {
  url?: unknown;
  apiKey?: unknown;
  clearApiKey?: unknown;
}

export interface CuratorModelsLookup {
  result: ModelsResult;
  /** Valores efectivos para el draft server-side (NO se serializa). */
  connection: { url: string; apiKey: string };
}

/** Entrada del formulario del schedule. */
export interface ScheduleUpdateInput {
  cron: unknown;
  enabled: unknown;
}

interface CuratorConfig {
  url?: string;
  model?: string;
  timeout_ms?: number;
  api_key?: string;
  [key: string]: unknown;
}

interface DecisionConfig {
  provider?: string;
  url?: string;
  model?: string;
  api_key?: string;
  thresholds?: { high: number; low: number };
  [key: string]: unknown;
}

interface ScheduleConfig {
  cron?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Checkbox del formulario de rerank: "1"/"true"/true = activo. */
function rerankTruthy(value: unknown): boolean {
  return value === true || value === "1" || value === "true" || value === "on";
}

function truthy(value: unknown): boolean {
  return value === true || value === "1" || value === "on" || value === "true";
}

function validationError(errors: string[]): ToolError {
  return new ToolError("validation", [...new Set(errors)].join("; "));
}

/** URL opcional: vacía se permite; si hay valor debe ser http(s). */
function checkUrl(url: string, field: string, errors: string[]): void {
  if (!url) return;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      errors.push(`${field} debe usar http(s): ${url}`);
    }
  } catch {
    errors.push(`${field} no es una URL válida: ${url}`);
  }
}

function numberOr(value: unknown, field: string, errors: string[]): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // Se tolera coma decimal (`0,85`, común en teclados es-*): el form
  // usa type=number con step=any, pero un valor pegado puede venir con
  // coma. Solo se reemplaza si no hay punto (evita tocar separadores de
  // miles ambiguos).
  const raw = text(value).replace(/(?<=\d),(?=\d+$)/, ".");
  if (!raw) {
    errors.push(`${field} es obligatorio`);
    return Number.NaN;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    errors.push(`${field} no es un número válido: ${raw}`);
    return Number.NaN;
  }
  return n;
}

/**
 * Mismo destino (P1-2): compara las URLs normalizadas al endpoint real
 * (`chatCompletionsUrl`/`systemOneUrl`) para que base vs `/v1` vs endpoint
 * completo cuenten como el mismo destino.
 */
function sameEndpoint(
  a: string,
  b: string,
  normalize: (u: string) => string,
): boolean {
  const na = a.trim();
  const nb = b.trim();
  if (!na || !nb) return false;
  try {
    return normalize(na) === normalize(nb);
  } catch {
    return false;
  }
}

/**
 * Resuelve la API key: el formulario nunca re-renderiza la key guardada
 * (solo `hasApiKey`). Vacío = conservar; `clearApiKey` = borrar.
 */
function resolveApiKey(current: string, input: {
  apiKey?: unknown;
  clearApiKey?: unknown;
}): string {
  if (truthy(input.clearApiKey)) return "";
  const next = text(input.apiKey);
  return next.length > 0 ? next : current;
}

/**
 * Servicio de configuración de la UI. Lee/escribe las claves `curator`,
 * `decision` y `schedule` de `config`; lo demás es de solo lectura.
 */
export class SettingsService {
  constructor(private readonly pg: PGlite) {}

  async snapshot(): Promise<SettingsSnapshot> {
    const embedding = (await getConfig(this.pg, "embedding")) as
      | {
          embedding_next?: { model_id: string; dim: number };
          model_id?: string;
          dim?: number;
          provider?: string;
          url?: string;
          api_key?: string;
          timeout_ms?: number;
          vectorize_batch?: number;
          vectorize_interval_ms?: number;
        }
      | null;
    // Progreso real de vectorización: la fuente de verdad es el esquema
    // (embedding IS NULL = pendiente), así que sobrevive reinicios.
    const vectors = await vectorStats(this.pg);
    const embeddingNext = (
      embedding as { embedding_next?: { model_id: string; dim: number } } | null
    )?.embedding_next;
    const curator = (await getConfig(this.pg, "curator")) as
      | CuratorConfig
      | null;
    const decision = (await getConfig(this.pg, "decision")) as
      | DecisionConfig
      | null;
    const schedule = (await getConfig(this.pg, "schedule")) as
      | ScheduleConfig
      | null;
    const dedupe = (await getConfig(this.pg, "dedupe")) as
      | { remember_threshold?: number; candidate_threshold?: number }
      | null;
    const search = (await getConfig(this.pg, "search")) as
      | { min_similarity?: number; rerank?: unknown }
      | null;
    const ingest = (await getConfig(this.pg, "ingest")) as
      | Partial<IngestSettings>
      | null;
    const auth = (await getConfig(this.pg, "auth")) as {
      password_hash?: string | null;
      session_ttl_ms?: number;
    } | null;
    const server = (await getConfig(this.pg, "server")) as {
      host?: string;
      port?: number;
      token?: string | null;
    } | null;

    const job = await this.pg.query<LastCuratorJob>(
      `SELECT id::text AS id, status, scheduled_at, started_at, finished_at, error,
              payload->'tareas' AS tareas
       FROM jobs
       WHERE kind = 'curate'
       ORDER BY coalesce(finished_at, started_at, scheduled_at) DESC
       LIMIT 1`,
    );
    const lastJob: LastCuratorJob | null = job.rows[0] ?? null;
    if (lastJob !== null) {
      lastJob.tareas = Array.isArray(lastJob.tareas)
        ? (lastJob.tareas as unknown[]).map(String)
        : null;
    }

    return {
      embedding: {
        model_id: embedding?.model_id ?? "(sin configurar)",
        dim: embedding?.dim ?? 0,
        hasApiKey: Boolean(embedding?.api_key && embedding.api_key.trim()),
        provider: embedding?.provider === "http" ? "http" : "local",
        url: embedding?.url ?? "",
        timeout_ms: embedding?.timeout_ms ?? null,
        next: (embeddingNext as { model_id: string; dim: number } | undefined) ?? null,
        fallbackLocal: (embedding as { fallback_local?: boolean } | null)
          ?.fallback_local !== false,
        available: Object.entries(EMBED_MODEL_DIMS).map(([id, dim]) => ({
          model_id: id,
          dim,
          active: id === (embedding?.model_id ?? ""),
        })),
      },
      curator: {
        url: curator?.url ?? "",
        model: curator?.model ?? "",
        hasApiKey: Boolean(curator?.api_key && curator.api_key.trim()),
        timeout_ms: curator?.timeout_ms ?? 0,
      },
      decision: {
        provider: decision?.provider ?? "jev",
        url: decision?.url ?? "",
        model: decision?.model ?? "jev-latest",
        hasApiKey: Boolean(decision?.api_key && decision.api_key.trim()),
        thresholds: {
          high: decision?.thresholds?.high ?? 0.9,
          low: decision?.thresholds?.low ?? 0.5,
        },
      },
      schedule: {
        cron: schedule?.cron ?? "0 3 * * *",
        enabled: schedule?.enabled ?? false,
        narrative: {
          cron:
            (schedule as { narrative?: { cron?: string } } | null)?.narrative
              ?.cron ?? "0 4 * * *",
          enabled:
            (schedule as { narrative?: { enabled?: unknown } } | null)
              ?.narrative?.enabled === true,
        },
      },
      auth: {
        passwordConfigured:
          typeof auth?.password_hash === "string" &&
          auth.password_hash.length > 0,
        session_ttl_ms:
          typeof auth?.session_ttl_ms === "number"
            ? auth.session_ttl_ms
            : DEFAULT_SESSION_TTL_MS,
      },
      access: {
        host: server?.host ?? "127.0.0.1",
        port: server?.port ?? 8787,
        hasToken:
          typeof server?.token === "string" && server.token.trim().length > 0,
        mcpTokens: listMcpTokens(server),
      },
      ingest: {
        enabled: ingest?.enabled ?? DEFAULT_INGEST.enabled,
        window_days: ingest?.window_days ?? DEFAULT_INGEST.window_days,
        retention_days:
          ingest?.retention_days ?? DEFAULT_INGEST.retention_days,
        archive_dir: ingest?.archive_dir ?? "",
        dirs: Array.isArray(ingest?.dirs) ? ingest.dirs : [],
        cap_chars: ingest?.cap_chars ?? DEFAULT_INGEST.cap_chars,
      },
      search: {
        min_similarity:
          typeof (search as { min_similarity?: unknown } | null)
            ?.min_similarity === "number"
            ? (search as { min_similarity: number }).min_similarity
            : 0.3,
        rerank: {
          enabled: (search as { rerank?: { enabled?: unknown } } | null)?.rerank
            ?.enabled === true,
          model_id:
            (search as { rerank?: { model_id?: unknown } } | null)?.rerank
              ?.model_id === undefined
              ? "ms-marco-MiniLM-L-6-v2"
              : String(
                  (search as { rerank: { model_id: unknown } }).rerank.model_id,
                ),
          candidates:
            typeof (search as { rerank?: { candidates?: unknown } } | null)
              ?.rerank?.candidates === "number"
              ? (search as { rerank: { candidates: number } }).rerank.candidates
              : 20,
        },
      },
      vectors: {
        records: vectors.records,
        tracks: vectors.tracks,
        raws: vectors.raws,
        pending: vectors.pending,
        batch: embedding?.vectorize_batch ?? 50,
        interval_ms: embedding?.vectorize_interval_ms ?? 300_000,
      },
      dedupe: {
        remember_threshold: dedupe?.remember_threshold ?? 0.5,
        candidate_threshold: dedupe?.candidate_threshold ?? 0.45,
      },
      lastJob: job.rows[0] ?? null,
    };
  }

  /** Guarda los modelos del curador (LLM generativo). */
  async updateCurator(input: CuratorUpdateInput): Promise<void> {
    const current =
      ((await getConfig(this.pg, "curator")) as CuratorConfig | null) ?? {};
    const errors: string[] = [];
    const url = text(input.url);
    const model = text(input.model);
    const timeout_ms = numberOr(
      typeof input.timeoutMs === "number"
        ? input.timeoutMs
        : text(input.timeoutMs) === ""
          ? 0
          : input.timeoutMs,
      "curator.timeout_ms",
      errors,
    );
    checkUrl(url, "curator.url", errors);
    if (url && !model) errors.push("curator.model es obligatorio si hay URL");
    if (Number.isFinite(timeout_ms) && !Number.isInteger(timeout_ms)) {
      errors.push("curator.timeout_ms debe ser entero");
    }
    if (
      Number.isFinite(timeout_ms) &&
      (timeout_ms < 0 || timeout_ms > CURATOR_MAX_TIMEOUT_MS)
    ) {
      errors.push(
        `curator.timeout_ms debe estar entre 0 y ${CURATOR_MAX_TIMEOUT_MS}`,
      );
    }

    const next: CuratorConfig = {
      ...current,
      url,
      model,
      timeout_ms,
      api_key: resolveApiKey(current.api_key ?? "", input),
    };
    errors.push(...validateCuratorValue(next));
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "curator", next);
  }

  /** Guarda el decision provider (Jev u otro System One). */
  async updateDecision(input: DecisionUpdateInput): Promise<void> {
    const current =
      ((await getConfig(this.pg, "decision")) as DecisionConfig | null) ?? {};
    const errors: string[] = [];
    const provider = text(input.provider) || "jev";
    const url = text(input.url);
    // TypeSafe requiere model; el legacy lo ignora.
    const model = text(input.model) || "jev-latest";
    const high = numberOr(input.high, "decision.thresholds.high", errors);
    const low = numberOr(input.low, "decision.thresholds.low", errors);
    checkUrl(url, "decision.url", errors);
    if (url && !provider) errors.push("decision.provider es obligatorio");
    if (Number.isFinite(high) && Number.isFinite(low) && !(low < high)) {
      errors.push("decision.thresholds: low debe ser menor que high");
    }

    const next: DecisionConfig = {
      ...current,
      provider,
      url,
      model,
      api_key: resolveApiKey(current.api_key ?? "", input),
      thresholds: { high, low },
    };
    errors.push(...validateDecisionValue(next));
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "decision", next);
  }

  /**
   * Hosts permitidos para los probes (P1-2/B1): SOLO
   * `server.probe_allowed_hosts` (operador, CLI/DB). NO se auto-agregan
   * los hosts de las URLs guardadas: esas URLs son editables desde la UI
   * y auto-allowlistarlas convertiría la allowlist de privados en
   * "cualquier URL que pueda guardarse" (pivot a servicios internos).
   * El loopback ya está permitido por `assertProbeUrl`.
   */
  private async probeAllowedHosts(): Promise<string[]> {
    const hosts: string[] = [];
    const server = (await getConfig(this.pg, "server")) as {
      probe_allowed_hosts?: unknown;
    } | null;
    if (Array.isArray(server?.probe_allowed_hosts)) {
      for (const h of server.probe_allowed_hosts) {
        if (typeof h === "string" && h.trim().length > 0) hosts.push(h.trim());
      }
    }
    return hosts;
  }

  /**
   * Prueba la conexión al LLM. Usa los valores del formulario si vienen
   * (así se puede probar antes de guardar) y cae a la config guardada.
   * No persiste nada.
   *
   * Política key/URL (P1-2): la key GUARDADA solo se envía a la URL
   * guardada (mismo endpoint normalizado). Para probar otra URL hace
   * falta una key tipeada explícita.
   */
  async probeCurator(input: CuratorProbeInput = {}): Promise<ProbeResult> {
    const cfg =
      ((await getConfig(this.pg, "curator")) as CuratorConfig | null) ?? {};
    const url = text(input.url) || (cfg.url ?? "").trim();
    if (!url) {
      throw new ToolError(
        "validation",
        "Ingresá la URL del LLM (o guardala) antes de probar la conexión.",
      );
    }
    const model = text(input.model) || (cfg.model ?? "").trim();
    if (!model) {
      throw new ToolError(
        "validation",
        "Ingresá o elegí un modelo antes de probar la conexión.",
      );
    }
    const typed = text(input.apiKey);
    const clearing = truthy(input.clearApiKey);
    const same = sameEndpoint(url, cfg.url ?? "", chatCompletionsUrl);
    if (!typed && !clearing && !same) {
      throw new ToolError(
        "validation",
        "Para probar/ver modelos de otra URL ingresá la API key explícitamente (la key guardada solo se envía a la URL guardada).",
      );
    }
    const apiKey = clearing
      ? ""
      : typed
        ? typed
        : same
          ? (cfg.api_key ?? "")
          : "";
    return runCuratorProbe({
      url,
      model,
      apiKey,
      allowedHosts: await this.probeAllowedHosts(),
    });
  }

  /** Prueba el decision provider (formulario > config guardada). */
  async probeDecision(input: DecisionProbeInput = {}): Promise<ProbeResult> {
    const cfg =
      ((await getConfig(this.pg, "decision")) as DecisionConfig | null) ?? {};
    const url = text(input.url) || (cfg.url ?? "").trim();
    if (!url) {
      throw new ToolError(
        "validation",
        "Ingresá la URL del decision provider (o guardala) antes de probar.",
      );
    }
    const typed = text(input.apiKey);
    const clearing = truthy(input.clearApiKey);
    const same = sameEndpoint(url, cfg.url ?? "", systemOneUrl);
    if (!typed && !clearing && !same) {
      throw new ToolError(
        "validation",
        "Para probar otra URL ingresá la API key explícitamente (la key guardada solo se envía a la URL guardada).",
      );
    }
    const apiKey = clearing
      ? ""
      : typed
        ? typed
        : same
          ? (cfg.api_key ?? "")
          : "";
    return runDecisionProbe({
      url,
      provider: text(input.provider) || (cfg.provider ?? "jev").trim(),
      model: text(input.model) || cfg.model,
      apiKey,
      allowedHosts: await this.probeAllowedHosts(),
    });
  }

  /**
   * Lista los modelos del LLM con los valores del formulario (url/key
   * escritos, o los guardados). Devuelve también la conexión efectiva en
   * un campo interno para que el server arme un draft y no se pierda la
   * API key recién ingresada (nunca viaja al cliente).
   */
  async lookupCuratorModels(
    input: CuratorModelsInput,
  ): Promise<CuratorModelsLookup> {
    const cfg =
      ((await getConfig(this.pg, "curator")) as CuratorConfig | null) ?? {};
    const url = text(input.url) || (cfg.url ?? "").trim();
    const errors: string[] = [];
    if (!url) errors.push("Ingresá la URL del LLM para listar modelos");
    checkUrl(url, "curator.url", errors);
    if (errors.length > 0) throw validationError(errors);
    // Política key/URL (P1-2): la key guardada solo se envía a la URL
    // guardada; otra URL exige key tipeada explícita.
    const typed = text(input.apiKey);
    const clearing = truthy(input.clearApiKey);
    const same = sameEndpoint(url, cfg.url ?? "", chatCompletionsUrl);
    if (!typed && !clearing && !same) {
      throw new ToolError(
        "validation",
        "Para probar/ver modelos de otra URL ingresá la API key explícitamente (la key guardada solo se envía a la URL guardada).",
      );
    }
    const apiKey = clearing
      ? ""
      : typed
        ? typed
        : same
          ? (cfg.api_key ?? "")
          : "";
    const result = await listModels({
      url,
      apiKey,
      allowedHosts: await this.probeAllowedHosts(),
    });
    return { result, connection: { url, apiKey } };
  }

  /**
   * Descubre qué modelos del endpoint sirven para EMBEDDINGS y con qué
   * dimensión.
   *
   * `GET /models` de LiteLLM/vLLM lista también los de chat, así que no alcanza
   * con listar: se prueba `POST /embeddings` con un texto mínimo por candidato
   * (acotado) y se queda con los que responden. La dimensión descubierta es la
   * que después se guarda: el catálogo local no aplica a modelos remotos.
   */
  async lookupEmbeddingModels(input: {
    url?: string;
    apiKey?: string;
  }): Promise<{
    models: { model_id: string; dim: number }[];
    detail: string;
    url: string;
    apiKey: string;
  }> {
    const cfg =
      ((await getConfig(this.pg, "embedding")) as {
        url?: string;
        api_key?: string;
      } | null) ?? {};
    const url = text(input.url) || (cfg.url ?? "").trim();
    const errors: string[] = [];
    if (!url) errors.push("Ingresá la URL del servidor para listar modelos");
    if (url && !/^https?:\/\//.test(url)) errors.push("config.embedding.url inválida");
    if (errors.length > 0) throw validationError(errors);
    const typed = text(input.apiKey);
    const apiKey = typed ? typed : url === (cfg.url ?? "").trim() ? (cfg.api_key ?? "") : "";
    const listado = await listModels({
      url,
      apiKey,
      allowedHosts: await this.probeAllowedHosts(),
    });
    if (!listado.ok) {
      throw new ToolError("validation", listado.detail);
    }
    const base = url.replace(/\/+$/, "");
    const models: { model_id: string; dim: number }[] = [];
    for (const id of listado.models.slice(0, 12)) {
      try {
        const res = await fetch(`${base}/embeddings`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({ model: id, input: ["prueba"] }),
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) continue;
        const json = (await res.json()) as { data?: { embedding?: unknown }[] };
        const vec = json.data?.[0]?.embedding;
        if (Array.isArray(vec) && vec.length > 0) {
          models.push({ model_id: id, dim: vec.length });
        }
      } catch {
        // Un modelo de chat no responde a /embeddings: se descarta.
      }
    }
    if (models.length === 0) {
      throw new ToolError(
        "validation",
        `${listado.detail}, pero ninguno respondió a /embeddings. ¿El servidor tiene un modelo de embeddings cargado?`,
      );
    }
    return {
      models,
      detail: `${listado.detail}: ${models.length} modelo(s) de embeddings`,
      url,
      apiKey,
    };
  }

  /**
   * Prueba real de un modelo de embeddings del servidor, SIN guardar.
   *
   * Por qué existe: elegir un modelo remoto cambia la dimensión del índice. Si
   * el usuario confirma a ciegas y la dim no es la que dice el catálogo, el
   * `amh reindex` fallaría (o peor, indexaría basura). Probar hace un embed de
   * verdad y devuelve dimensión + latencia medidas.
   */
  async testEmbeddingModel(input: {
    url?: string;
    apiKey?: string;
    modelId?: string;
    dim?: number;
  }): Promise<{
    detail: string;
    models: { model_id: string; dim: number }[];
    dim: number;
    latency_ms: number;
  }> {
    const modelId = text(input.modelId);
    const errors: string[] = [];
    if (!modelId) errors.push("Elegí un modelo (o detectá los del servidor)");
    const url = text(input.url);
    if (!url) errors.push("Falta la URL del servidor");
    if (errors.length > 0) throw validationError(errors);
    const cfg =
      ((await getConfig(this.pg, "embedding")) as { api_key?: string } | null) ?? {};
    const apiKey = text(input.apiKey) || (cfg.api_key ?? "");
    const base = url.replace(/\/+$/, "");
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(`${base}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({ model: modelId, input: ["prueba de embeddings"] }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new ToolError(
        "validation",
        `No se pudo conectar a ${base}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      throw new ToolError(
        "validation",
        `El servidor respondió ${res.status} para «${modelId}»: ${(await res.text()).slice(0, 160)}`,
      );
    }
    const json = (await res.json()) as { data?: { embedding?: unknown }[] };
    const vec = json.data?.[0]?.embedding;
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new ToolError(
        "validation",
        `«${modelId}» respondió sin vector: no parece un modelo de embeddings`,
      );
    }
    const latency = Date.now() - started;
    const dim = vec.length;
    const aviso =
      input.dim !== undefined && input.dim !== dim
        ? ` Ojo: el catálogo decía ${input.dim}d.`
        : "";
    return {
      detail: `«${modelId}» responde: ${dim} dimensiones en ${latency} ms.${aviso}`,
      models: [{ model_id: modelId, dim }],
      dim,
      latency_ms: latency,
    };
  }

  /** Guarda el horario del curador (cron + enabled). Conserva `narrative`. */
  async updateSchedule(input: ScheduleUpdateInput): Promise<void> {
    const current =
      ((await getConfig(this.pg, "schedule")) as ScheduleConfig | null) ?? {};
    const next: ScheduleConfig = {
      ...current,
      cron: text(input.cron),
      enabled: truthy(input.enabled),
    };
    const errors = validateScheduleValue(next);
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "schedule", next);
  }

  /**
   * Guarda el horario NARRATIVO (cron aparte para estados/tracks/profile).
   * Conserva el cron principal: son dos forms distintos en /ui/config.
   */
  async updateNarrativeSchedule(input: ScheduleUpdateInput): Promise<void> {
    const current =
      ((await getConfig(this.pg, "schedule")) as
        | (ScheduleConfig & {
            narrative?: { cron?: string; enabled?: boolean };
          })
        | null) ?? {};
    const next = {
      ...current,
      narrative: {
        cron: text(input.cron),
        enabled: truthy(input.enabled),
      },
    };
    const errors = validateScheduleValue(next);
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "schedule", next);
  }

  /**
   * Guarda la política de ingesta/retención (`config.ingest`). Valida antes
   * de persistir: un valor inválido no debe dejar la captura rota.
   */
  /**
   * `config.search`: piso de similitud + reranker (cross-encoder).
   *
   * El rerank se expone en la UI porque es una decisión de producto con dos
   * lados medidos (docs/bench.md): +17 puntos de R@5 en LoCoMo y ~430 ms más
   * por búsqueda. Quien lo prende tiene que ver el número, no adivinarlo.
   */
  async updateSearch(input: {
    minSimilarity?: number | string;
    rerankEnabled?: boolean | string | undefined;
    rerankCandidates?: number | string;
    rerankModel?: string;
  }): Promise<void> {
    const current =
      ((await getConfig(this.pg, "search")) as Record<string, unknown> | null) ??
      {};
    const currentRerank = (current.rerank ?? {}) as Record<string, unknown>;
    const num = (v: unknown, fallback: unknown): unknown =>
      v === undefined || v === "" ? fallback : Number(v);
    const next = {
      ...current,
      min_similarity: num(input.minSimilarity, current.min_similarity),
      rerank: {
        ...currentRerank,
        // Checkbox ausente = desmarcado (misma semántica que ingest/schedule).
        enabled: rerankTruthy(input.rerankEnabled),
        candidates: num(input.rerankCandidates, currentRerank.candidates ?? 20),
        model_id:
          input.rerankModel === undefined || input.rerankModel === ""
            ? (currentRerank.model_id ?? "ms-marco-MiniLM-L-6-v2")
            : input.rerankModel,
      },
    };
    const errors = validateSearchValue(next);
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "search", next);
  }

  /**
   * Dónde se calculan los embeddings (no CUÁL modelo: cambiar modelo o
   * dimensión requiere migrar el esquema y re-vectorizar, y eso se hace con
   * `amh reindex` con el hub parado, no desde un formulario).
   */
  async updateEmbedding(input: {
    provider?: string;
    url?: string;
    apiKey?: string;
    timeoutMs?: number | string;
    vectorizeBatch?: number | string;
    vectorizeIntervalMs?: number | string;
    /** Modelo elegido en la UI. Si difiere del activo, queda APLAZADO. */
    modelId?: string;
    /** Dimensión del modelo cuando no está en el catálogo local (remoto). */
    modelDim?: number;
    fallbackLocal?: string | boolean;
  }): Promise<void> {
    const current =
      ((await getConfig(this.pg, "embedding")) as Record<string, unknown> | null) ??
      {};
    const provider = input.provider === "http" ? "http" : "local";
    const num = (v: unknown, fallback: unknown): unknown =>
      v === undefined || v === "" ? fallback : Number(v);
    const next: Record<string, unknown> = {
      ...current,
      provider,
      url: input.url === undefined ? current.url : input.url.trim(),
      timeout_ms: num(input.timeoutMs, current.timeout_ms),
      // Vacío = conservar la que había (no se borra una key por dejar el
      // campo en blanco, igual que en curator/decision).
      ...(input.apiKey !== undefined && input.apiKey.trim() !== ""
        ? { api_key: input.apiKey.trim() }
        : {}),
      vectorize_batch: num(input.vectorizeBatch, current.vectorize_batch),
      vectorize_interval_ms: num(
        input.vectorizeIntervalMs,
        current.vectorize_interval_ms,
      ),
    };
    if (input.fallbackLocal !== undefined) {
      next.fallback_local =
        input.fallbackLocal === true ||
        input.fallbackLocal === "1" ||
        input.fallbackLocal === "true" ||
        input.fallbackLocal === "on";
    }
    if (provider === "local") {
      delete next.url;
      delete next.timeout_ms;
    }
    // Cambio de modelo: en un hub con datos NO se aplica en vivo (el sello
    // rechazaría escrituras hasta re-vectorizar todo; mezclar vectores de dos
    // modelos da resultados basura, D4). Se registra como `embedding_next` y
    // `amh reindex` lo aplica con el hub parado.
    //
    // EXCEPCION — primera puesta en marcha: si el hub no tiene ninguna fila
    // (records/raws/tracks), no hay vectores que invalidar y aplazar el
    // cambio sólo obliga al usuario a parar el hub para un `amh reindex` de
    // una base vacía. Ahí se aplica DIRECTO (y se actualiza el sello).
    const activo = String(current.model_id ?? "");
    let aplicadoDirecto: { model_id: string; dim: number } | null = null;
    if (input.modelId !== undefined && input.modelId !== "") {
      if (input.modelId === activo) {
        // Elegir el modelo que ya está activo descarta un cambio pendiente.
        // No se valida contra el catálogo: el activo puede ser un modelo
        // legado que ya no está en la lista.
        delete next.embedding_next;
      } else {
        // Modelo del catálogo: la dim es conocida. Modelo remoto descubierto:
        // la dim viene del probe (por eso se acepta explícita).
        const dim = EMBED_MODEL_DIMS[input.modelId] ?? input.modelDim;
        if (dim === undefined || !Number.isInteger(dim) || dim <= 0) {
          throw validationError([
            `modelo desconocido: ${input.modelId}. Si es un modelo remoto, elegilo desde «Detectar modelos del servidor».`,
          ]);
        }
        if (await this.esPristino()) {
          // Hub pristine: si la dimensión del modelo nuevo difiere de la
          // columna (vector(384)/vector(1024)), hay que migrar el esquema.
          // Sin filas el DDL es barato y seguro (es lo que hace `amh
          // reindex`, pero sin datos que re-embeber).
          const dimActual = await currentDim(this.pg);
          if (dimActual !== null && dimActual !== dim) {
            await migrateDimension(this.pg, dim);
            // Sin filas, restituir NOT NULL es seguro (reindex lo hace tras
            // re-embeber; acá no hay nada que embeber).
            await this.pg.query(
              "ALTER TABLE raw_entries ALTER COLUMN embedding SET NOT NULL",
            );
            await this.pg.query(
              "ALTER TABLE records ALTER COLUMN embedding SET NOT NULL",
            );
          }
          next.model_id = input.modelId;
          next.dim = dim;
          delete next.embedding_next;
          aplicadoDirecto = { model_id: input.modelId, dim };
        } else {
          next.embedding_next = { model_id: input.modelId, dim };
        }
      }
    }
    const errors = validateEmbeddingValue(next);
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "embedding", next);
    if (aplicadoDirecto !== null) {
      // El sello tiene que matchear al provider que va a escribir a
      // continuación (assertEmbeddingSealed compara index_meta contra la
      // config). Sin filas no hay nada que re-vectorizar: el sello nuevo es
      // verdadero por vacío.
      await this.pg.query(
        `INSERT INTO index_meta (id, model_id, dim) VALUES (1, $1, $2)
         ON CONFLICT (id) DO UPDATE
           SET model_id = EXCLUDED.model_id, dim = EXCLUDED.dim`,
        [aplicadoDirecto.model_id, aplicadoDirecto.dim],
      );
    }
  }

  /**
   * Hub sin datos en NINGUNA capa: conditionante para aplicar un cambio de
   * modelo directamente (ver updateEmbedding). Basta una fila en cualquier
   * capa para que el cambio quede aplazado.
   */
  private async esPristino(): Promise<boolean> {
    const r = await this.pg.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM records)::int
            + (SELECT count(*) FROM raw_entries)::int
            + (SELECT count(*) FROM topic_tracks)::int AS n`,
    );
    return Number(r.rows[0]?.n ?? 0) === 0;
  }

  async updateIngest(input: IngestUpdateInput): Promise<void> {
    const current =
      ((await getConfig(this.pg, "ingest")) as Record<string, unknown> | null) ??
      {};
    const numOr = (v: unknown, fallback: unknown): unknown =>
      v === undefined || v === "" ? fallback : Number(v);
    const dirsRaw = input.dirs;
    let dirs: unknown = current.dirs;
    if (typeof dirsRaw === "string") {
      dirs = dirsRaw
        .split(/[\n,]/)
        .map((d) => d.trim())
        .filter((d) => d.length > 0);
    }
    const next = {
      ...current,
      // Semántica de formulario (igual que el schedule): el checkbox
      // ausente = desmarcado = false.
      enabled: truthy(input.enabled),
      window_days: numOr(input.windowDays, current.window_days),
      retention_days: numOr(input.retentionDays, current.retention_days),
      cap_chars: numOr(input.capChars, current.cap_chars),
      archive_dir:
        input.archiveDir === undefined ? current.archive_dir : text(input.archiveDir),
      dirs,
    };
    const errors = validateIngestValue(next);
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "ingest", next);
  }

  // --- Acceso y seguridad (config.auth + config.server) -----------------

  /**
   * TTL de las sesiones de la UI (ms, deslizante). Se valida contra los
   * mismos límites que `validateAuthValue` y `src/auth`.
   */
  async updateSessionTtl(ttlMs: unknown): Promise<void> {
    const current =
      ((await getConfig(this.pg, "auth")) as Record<string, unknown> | null) ??
      {};
    const n =
      typeof ttlMs === "number" ? ttlMs : Number(String(ttlMs ?? "").trim());
    if (
      !Number.isFinite(n) ||
      !Number.isInteger(n) ||
      n < MIN_SESSION_TTL_MS ||
      n > MAX_SESSION_TTL_MS
    ) {
      throw validationError([
        `La duración de sesión debe ser un entero entre ${MIN_SESSION_TTL_MS} y ${MAX_SESSION_TTL_MS} ms (5 min .. 30 días)`,
      ]);
    }
    const next = { ...current, session_ttl_ms: n };
    const errors = validateAuthValue(next);
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "auth", next);
  }

  /** Crea un token MCP nuevo y lo persiste. Devuelve la entrada creada. */
  async addMcpToken(name?: string): Promise<McpTokenView> {
    const current =
      ((await getConfig(this.pg, "server")) as Record<string, unknown> | null) ??
      {};
    const entry: McpTokenView = {
      id: randomUUID(),
      name: text(name).slice(0, 80),
      token: generateMcpToken(),
      created_at: Date.now(),
    };
    const tokens = listMcpTokens(current);
    if (tokens.length >= 50) {
      throw validationError(["máximo 50 tokens MCP; revocá uno antes de crear otro"]);
    }
    const next = { ...current, mcp_tokens: [...tokens, entry] };
    const errors = validateServerValue(next);
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "server", next);
    return entry;
  }

  /** Revoca un token MCP por id. */
  async removeMcpToken(id: string): Promise<boolean> {
    const current =
      ((await getConfig(this.pg, "server")) as Record<string, unknown> | null) ??
      {};
    const tokens = listMcpTokens(current);
    const kept = tokens.filter((t) => t.id !== id);
    if (kept.length === tokens.length) return false;
    const next = { ...current, mcp_tokens: kept };
    const errors = validateServerValue(next);
    if (errors.length > 0) throw validationError(errors);
    await setConfig(this.pg, "server", next);
    return true;
  }

  /**
   * Host/puerto del bind (`config.server`). NO aplica en caliente: el bind se
   * resuelve al arrancar, así que el cambio exige reiniciar el hub. Se valida
   * contra `validateServerValue` sobre la config mergeada (host/port son
   * obligatorios ahí).
   */
  async updateAccess(input: { host?: unknown; port?: unknown }): Promise<void> {
    const current =
      ((await getConfig(this.pg, "server")) as Record<string, unknown> | null) ??
      {};
    const host = text(input.host);
    const portRaw = text(input.port);
    const port = Number(portRaw);
    const errors: string[] = [];
    if (!host) errors.push("El host es obligatorio (127.0.0.1, 0.0.0.0 o una IP)");
    if (!/^\d+$/.test(portRaw) || !Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push("El puerto debe ser un entero entre 1 y 65535");
    }
    if (errors.length > 0) throw validationError(errors);
    const next = { ...current, host, port };
    const serverErrors = validateServerValue(next);
    if (serverErrors.length > 0) throw validationError(serverErrors);
    await setConfig(this.pg, "server", next);
  }
}
