import { randomBytes } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { CURATOR_MAX_TIMEOUT_MS, DEFAULT_CURATOR_TIMEOUT_MS } from "./curator/types.js";
import { parseCron } from "./curator/schedule.js";
import { isBlockedProbeHost } from "./net/probe-guard.js";
// Catálogo neutro (sin transformers): validar el modelo de rerank sin
// arrastrar el runtime ONNX a config.
import {
  RERANK_MODEL_IDS,
  DEFAULT_RERANK_MODEL_ID,
  DEFAULT_EMBED_MODEL,
  EMBED_MODEL_DIMS,
} from "./embeddings/rerank-models.js";

/** Claves de config previstas (docs/schema.md §2). */
export const CONFIG_KEYS = [
  "embedding",
  "curator",
  "decision",
  "schedule",
  "server",
  "auth",
  "dedupe",
  "search",
  "ingest",
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

/**
 * Defaults de dedupe (P2-2): un único lugar para el valor real, usado
 * tanto por `DEFAULT_CONFIG` como por el fallback de `buildCuratorDeps`
 * (antes hardcodeaba 0.85 → el dedupe casi nunca disparaba sin config).
 */
/**
 * Defaults de la ingesta de transcripts (`config.ingest`). Son los que usa
 * el dashboard, `amh ingest` y la automatización: un solo lugar.
 *
 * - `window_days`: ventana temporal (no por paths: un proyecto renombrado
 *   tiene un cwd que ya no existe y esa es la memoria que más sirve).
 * - `retention_days`: a los N días el texto se MUEVE al archivo (tiering);
 *   nada se borra.
 */
export const DEFAULT_INGEST = {
  enabled: true,
  window_days: 90,
  retention_days: 180,
  archive_dir: "",
  dirs: [] as string[],
  cap_chars: 6000,
  /**
   * Filtros DECLARATIVOS (vacío = no filtrar nada). Existen porque algunos
   * harnesses inyectan prompts de sistema como mensajes `role:"user"`
   * normales, sin marcador: el hub no puede adivinarlo, así que el usuario
   * declara qué es boilerplate. El plan muestra los prefijos repetidos para
   * que se descubra sin leer 3.000 turnos.
   */
  skip_patterns: [] as string[],
  exclude_origins: [] as string[],
  /**
   * Si NO está vacío, solo se ingestan los orígenes que contengan alguno de
   * estos substrings. Útil para una primera puesta en marcha acotada
   * ("solo mis proyectos") o para experimentar con un corpus chico.
   */
  include_origins: [] as string[],
};

export const DEFAULT_DEDUPE = {
  remember_threshold: 0.5,
  candidate_threshold: 0.45,
  /**
   * Duplicados de confianza media con similitud vectorial >= este valor se
   * auto-saltean (no se crea record ni van a revisión): el texto es casi
   * idéntico o una paráfrasis fuerte al existente. Default 0,85 (medido en
   * dogfood: captura ~42% de los duplicados reales sin tocar la zona
   * arriesgada <0,8). Config `dedupe.auto_skip_similarity`.
   */
  auto_skip_similarity: 0.85,
} as const;

/**
 * 5d (C3): piso de relevancia de la rama vectorial de `search`.
 * Antes era la constante hardcodeada `SEARCH_MIN_SIMILARITY = 0.3`
 * (dogfood dic 2026, recalibrable con `npm run calibrate`). Ahora es
 * `config.search.min_similarity`, leída por request.
 * `max_vector_only` (opcional) limita cuántos hits SOLO-vector entran
 * (C5); ausente = sin límite (comportamiento histórico).
 */
export const DEFAULT_SEARCH = {
  min_similarity: 0.3,
  // Cross-encoder opcional. Apagado por defecto: descarga un modelo aparte
  // (~23 MB) y suma latencia. Medido en LoCoMo: docs/bench.md.
  rerank: {
    enabled: false,
    model_id: DEFAULT_RERANK_MODEL_ID,
    candidates: 20,
  },
  // max_vector_only ausente = sin límite
  // Gap 2.7: decaimiento suave por antigüedad/falta de acceso (0 = off).
  // Se aplica solo al orden del retrieve, nunca borra. Off por defecto:
  // AMH es memoria operativa y G-Memory advierte que la curva sola pierde
  // información; se activa tras medir.
  recency_weight: 0,
} as const;

export const DEFAULT_CONFIG: Record<ConfigKey, unknown> = {
  // D3/D4: modelo de embeddings in-process + dimensión.
  embedding: {
    // Default desde dic 2026: bge-m3 (1024d). Medido en el corpus real:
    // +6,1 de R@5 y +10,4 de R@1 en español sobre MiniLM (`bench.md`). El
    // precio es la ingesta (4,35 s por raw largo contra 0,12 s).
    model_id: DEFAULT_EMBED_MODEL,
    dim: EMBED_MODEL_DIMS[DEFAULT_EMBED_MODEL],
    // Goteo: records primero (el hub queda usable), raws de a tandas en
    // background. 0 = apagado (reindexar a mano con `amh reindex`).
    vectorize_batch: 50,
    vectorize_interval_ms: 300_000,
  },
  // D6/D12: LLM generativo local (OpenAI-compatible).
  // `timeout_ms`: timeout por corrida de `run_curator` (ms). Máximo
  // CURATOR_MAX_TIMEOUT_MS (24 h); se valida en validateConfig y se
  // aplica en buildCuratorDeps/runCurator. Default 30 min (un provider
  // lento ya no deja la corrida sin techo); 0 desactiva explícitamente.
  // `api_key`: opcional; si está presente se envía como
  // `Authorization: Bearer <api_key>` a los endpoints OpenAI-compatible.
  curator: {
    url: "",
    model: "",
    timeout_ms: DEFAULT_CURATOR_TIMEOUT_MS,
    // Timeout HTTP por request al LLM (distinto del timeout de la corrida).
    http_timeout_ms: 180_000,
    // Presupuesto de caracteres por lote de destilado: la latencia crece
    // superlineal con el prompt (19 KB → 120 s medido), así que el lote se
    // corta por tamaño y no solo por cantidad de raws.
    batch_chars: 24_000,
    // Grounding progresivo (destilación en dos etapas, dic 2026): cada
    // candidato se juzga contra SU vecindario dirigido (top-N records
    // relacionados, texto completo) — acotado por N, no por el tamaño de
    // la memoria.
    grounding_min_similarity: 0.5,
    grounding_chars: 12_000,
    api_key: "",
  },
  // D12: decisiones tipadas (Jev u otro System One).
  decision: {
    provider: "jev",
    url: "",
    // TypeSafe System One requiere model (GET /v1/models → jev-latest).
    model: "jev-latest",
    api_key: "",
    thresholds: { high: 0.9, low: 0.5 },
  },
  // D6: schedule del curador. `narrative` es un cron APARTE para las
  // tareas baratas (estados/tracks/profile): así el profile se refresca
  // aunque el backlog de destilado tarde varias corridas en drenar.
  schedule: {
    cron: "0 3 * * *",
    enabled: false,
    narrative: { cron: "0 4 * * *", enabled: false },
  },
  // D2: transporte MCP HTTP + UI.
  server: { host: "127.0.0.1", port: 8787, token: null },
  // Seguridad de la UI (clave del operador + sesiones) y tokens MCP.
  // `password_hash`: null = todavía no se asignó clave (la primera vez que se
  // abre la UI se muestra el alta en /ui/setup). Ver src/auth/index.ts.
  auth: {
    password_hash: null,
    // TTL de sesión deslizante (ms). Ver MIN/MAX_SESSION_TTL_MS en src/auth.
    session_ttl_ms: 86_400_000,
  },
  // Contrato MCP (dedupe lite) + curador (candidatas).
  // Calibrado con paraphrase-multilingual-MiniLM-L12-v2 (medición real,
  // dic 2026; reproducible con `npm run calibrate -- --samples
  // docs/calibration-samples.jsonl`): paráfrasis del mismo hecho
  // 0.44–0.88; distintos cross-domain −0.14–0.11; distintos del mismo
  // dominio 0.42–0.95 (p. ej. mismo texto con otro puerto/cron). Por
  // eso 0.5 es un aviso advisory (recall 8/12 en la muestra), no un
  // clasificador: el record se crea siempre. 0.92/0.85 (defaults
  // originales) quedaban por encima de la similitud de cualquier
  // paráfrasis real y el dedupe nunca disparaba. candidate_threshold
  // más bajo a propósito: las candidatas del curador las dictamina el
  // DecisionProvider (P0-4).
  dedupe: { ...DEFAULT_DEDUPE },
  // 5d (C3/C5): piso del search configurable + límite de hits solo-vector.
  search: { ...DEFAULT_SEARCH },
  ingest: { ...DEFAULT_INGEST },
};

/**
 * Un token de autenticación MCP (`config.server.mcp_tokens`): cada agente
 * puede llevar uno propio para poder revocarlo sin mover el token maestro.
 */
export interface McpTokenEntry {
  id: string;
  name: string;
  token: string;
  /** Epoch ms de alta. */
  created_at: number;
}

/** Genera un token MCP con prefijo reconocible (`amh_…`). */
export function generateMcpToken(): string {
  return `amh_${randomBytes(24).toString("base64url")}`;
}

/** Lista válida de tokens MCP de una config `server` (defensiva). */
export function listMcpTokens(serverCfg: unknown): McpTokenEntry[] {
  const arr = (serverCfg as { mcp_tokens?: unknown } | null)?.mcp_tokens;
  if (!Array.isArray(arr)) return [];
  return arr.filter(
    (t): t is McpTokenEntry =>
      typeof t === "object" &&
      t !== null &&
      typeof (t as McpTokenEntry).token === "string" &&
      (t as McpTokenEntry).token.trim().length > 0 &&
      typeof (t as McpTokenEntry).id === "string",
  );
}

export async function getConfig(pg: PGlite, key: ConfigKey): Promise<unknown> {
  const res = await pg.query<{ value: unknown }>(
    "SELECT value FROM config WHERE key = $1",
    [key],
  );
  return res.rows[0]?.value ?? null;
}

export async function setConfig(
  pg: PGlite,
  key: ConfigKey,
  value: unknown,
): Promise<void> {
  await pg.query(
    `INSERT INTO config (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
}

/** Siembra los defaults de claves ausentes (no pisa lo existente). */
export async function ensureDefaults(pg: PGlite): Promise<void> {
  for (const key of CONFIG_KEYS) {
    await pg.query(
      `INSERT INTO config (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [key, JSON.stringify(DEFAULT_CONFIG[key])],
    );
  }
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

function isFiniteNumber(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x);
}

// --- Validadores por clave (reutilizados por la UI de configuración) ---
// `validateConfig` compone estos validadores; la UI los usa para validar
// SOLO la sección que se está guardando, sin acoplar el guardado a
// problemas preexistentes de otras claves (p. ej. un índice D4 viejo).

export function validateEmbeddingValue(value: unknown): string[] {
  const errors: string[] = [];
  const embedding = value as {
    model_id?: unknown;
    dim?: unknown;
    provider?: unknown;
    url?: unknown;
    api_key?: unknown;
    timeout_ms?: unknown;
    max_chars?: unknown;
    vectorize_batch?: unknown;
    vectorize_interval_ms?: unknown;
    embedding_next?: unknown;
    fallback_local?: unknown;
  } | null;
  if (
    !embedding ||
    typeof embedding.model_id !== "string" ||
    !embedding.model_id.trim()
  ) {
    errors.push("config.embedding.model_id falta o está vacío");
  }
  if (
    !embedding ||
    !isFiniteNumber(embedding.dim) ||
    !Number.isInteger(embedding.dim) ||
    embedding.dim <= 0
  ) {
    errors.push("config.embedding.dim inválido (debe ser entero > 0)");
  }
  // Provider: `local` (in-process, default) o `http` (servidor OpenAI-
  // compatible del operador, p. ej. bge-m3 detrás de LiteLLM). Con `http` el
  // hub depende de ese servicio para escribir y buscar por vector.
  const prov = embedding?.provider;
  if (prov !== undefined && prov !== null) {
    if (prov !== "local" && prov !== "http") {
      errors.push(
        `config.embedding.provider inválido (${String(prov)}): "local" | "http"`,
      );
    }
      if (prov === "http") {
      if (
        typeof embedding?.url !== "string" ||
        !/^https?:\/\//.test(embedding.url.trim())
      ) {
        errors.push(
          "config.embedding.url requerida con provider=http (http(s)://host:puerto/v1)",
        );
      }
      if (
        embedding?.timeout_ms !== undefined &&
        (!isFiniteNumber(embedding.timeout_ms) || embedding.timeout_ms <= 0)
      ) {
        errors.push("config.embedding.timeout_ms inválido (ms > 0)");
      }
      if (
        embedding?.max_chars !== undefined &&
        (!isFiniteNumber(embedding.max_chars) || embedding.max_chars <= 0)
      ) {
        errors.push("config.embedding.max_chars inválido (entero > 0)");
      }
      if (
        embedding?.api_key !== undefined &&
        embedding.api_key !== null &&
        typeof embedding.api_key !== "string"
      ) {
        errors.push("config.embedding.api_key debe ser string");
      }
      if (
        embedding?.fallback_local !== undefined &&
        typeof embedding.fallback_local !== "boolean"
      ) {
        errors.push("config.embedding.fallback_local debe ser booleano");
      }
    }
  }
  // Goteo en background: cuántos vectores por tanda y cada cuánto.
  if (embedding?.vectorize_batch !== undefined) {
    if (
      !isFiniteNumber(embedding.vectorize_batch) ||
      !Number.isInteger(embedding.vectorize_batch) ||
      embedding.vectorize_batch < 0 ||
      embedding.vectorize_batch > 500
    ) {
      errors.push("config.embedding.vectorize_batch inválido (entero 0-500; 0 = apagado)");
    }
  }
  if (embedding?.vectorize_interval_ms !== undefined) {
    if (
      !isFiniteNumber(embedding.vectorize_interval_ms) ||
      embedding.vectorize_interval_ms < 0
    ) {
      errors.push("config.embedding.vectorize_interval_ms inválido (ms ≥ 0)");
    }
  }
  // Cambio de modelo APLAZADO: la UI lo registra acá y `amh reindex` lo
  // aplica con el hub parado. No se toca `model_id` en vivo porque el sello
  // (`index_meta`) rechazaría escrituras hasta re-vectorizar todo.
  if (embedding?.embedding_next !== undefined && embedding.embedding_next !== null) {
    const n = embedding.embedding_next as { model_id?: unknown; dim?: unknown };
    if (typeof n !== "object" || Array.isArray(n)) {
      errors.push("config.embedding.embedding_next inválido (objeto)");
    } else {
      // Un modelo remoto no tiene por qué estar en el catálogo local: si trae
      // dimensión explícita (descubierta del servidor) es válido. Los conocidos
      // se validan además contra el catálogo para no guardar dims absurdas.
      if (typeof n.model_id !== "string" || n.model_id.trim() === "") {
        errors.push("config.embedding.embedding_next.model_id falta o está vacío");
      } else if (
        n.model_id in EMBED_MODEL_DIMS &&
        isFiniteNumber(n.dim) &&
        n.dim !== EMBED_MODEL_DIMS[n.model_id]
      ) {
        errors.push(
          `config.embedding.embedding_next.dim no coincide con el catálogo para ${n.model_id} (${EMBED_MODEL_DIMS[n.model_id]}d)`,
        );
      }
      if (!isFiniteNumber(n.dim) || !Number.isInteger(n.dim) || n.dim <= 0) {
        errors.push("config.embedding.embedding_next.dim inválido (entero > 0)");
      }
      for (const k of Object.keys(n)) {
        if (!["model_id", "dim"].includes(k)) {
          errors.push(`config.embedding.embedding_next: clave desconocida "${k}"`);
        }
      }
    }
  }
  for (const k of Object.keys(embedding ?? {})) {
    if (
      !["model_id", "dim", "provider", "url", "api_key", "timeout_ms", "max_chars",
        "vectorize_batch", "vectorize_interval_ms", "embedding_next",
        "fallback_local"].includes(k)
    ) {
      errors.push(`config.embedding: clave desconocida "${k}"`);
    }
  }
  return errors;
}

export function validateCuratorValue(value: unknown): string[] {
  const errors: string[] = [];
  const curator = value as {
    url?: unknown;
    model?: unknown;
    timeout_ms?: unknown;
    http_timeout_ms?: unknown;
    batch_chars?: unknown;
    grounding_min_similarity?: unknown;
    grounding_chars?: unknown;
    fidelity_check?: unknown;
    api_key?: unknown;
  } | null;

  // Gap 2.2: verificación de fidelidad record↔raw (booleano; ausente = on).
  if (curator && curator.fidelity_check !== undefined) {
    if (typeof curator.fidelity_check !== "boolean") {
      errors.push(
        `config.curator.fidelity_check inválido (${String(curator.fidelity_check)}): booleano`,
      );
    }
  }

  // Opcional: timeout HTTP por request (1 s .. 30 min).
  if (curator && curator.http_timeout_ms !== undefined) {
    const v = curator.http_timeout_ms;
    if (!isFiniteNumber(v) || !Number.isInteger(v) || v < 1000 || v > 1_800_000) {
      errors.push(
        `config.curator.http_timeout_ms inválido (${String(v)}): entero entre 1000 y 1800000`,
      );
    }
  }
  // Opcional: presupuesto de caracteres por lote de destilado.
  if (curator && curator.batch_chars !== undefined) {
    const v = curator.batch_chars;
    if (!isFiniteNumber(v) || !Number.isInteger(v) || v < 500 || v > 400_000) {
      errors.push(
        `config.curator.batch_chars inválido (${String(v)}): entero entre 500 y 400000`,
      );
    }
  }
  // Opcional: piso de similitud vectorial del vecindario de grounding.
  if (curator && curator.grounding_min_similarity !== undefined) {
    const v = curator.grounding_min_similarity;
    if (!isFiniteNumber(v) || !(v > 0 && v <= 1)) {
      errors.push(
        `config.curator.grounding_min_similarity inválido (${String(v)}): número entre 0 (excluido) y 1`,
      );
    }
  }
  // Opcional: presupuesto de caracteres del contexto de grounding.
  if (curator && curator.grounding_chars !== undefined) {
    const v = curator.grounding_chars;
    if (!isFiniteNumber(v) || !Number.isInteger(v) || v < 500 || v > 400_000) {
      errors.push(
        `config.curator.grounding_chars inválido (${String(v)}): entero entre 500 y 400000`,
      );
    }
  }

  // Opcional: absent/undefined = 0 (sin timeout, comportamiento
  // histórico). Entero en 0..CURATOR_MAX_TIMEOUT_MS; 0 desactiva.
  if (curator && curator.timeout_ms !== undefined) {
    if (
      !isFiniteNumber(curator.timeout_ms) ||
      !Number.isInteger(curator.timeout_ms) ||
      curator.timeout_ms < 0 ||
      curator.timeout_ms > CURATOR_MAX_TIMEOUT_MS
    ) {
      errors.push(
        `config.curator.timeout_ms inválido (${String(curator.timeout_ms)}): debe ser entero entre 0 y ${CURATOR_MAX_TIMEOUT_MS} (0 = sin timeout)`,
      );
    }
  }
  if (curator && curator.url !== undefined && typeof curator.url !== "string") {
    errors.push("config.curator.url inválida (debe ser string)");
  }
  if (
    curator &&
    curator.model !== undefined &&
    typeof curator.model !== "string"
  ) {
    errors.push("config.curator.model inválido (debe ser string)");
  }
  if (
    curator &&
    curator.api_key !== undefined &&
    curator.api_key !== null &&
    typeof curator.api_key !== "string"
  ) {
    errors.push("config.curator.api_key inválida (debe ser string)");
  }
  return errors;
}

export function validateDecisionValue(value: unknown): string[] {
  const errors: string[] = [];
  const decision = value as {
    provider?: unknown;
    url?: unknown;
    model?: unknown;
    api_key?: unknown;
    thresholds?: { high?: unknown; low?: unknown };
  } | null;
  const th = decision?.thresholds;
  if (
    !th ||
    !isFiniteNumber(th.high) ||
    !isFiniteNumber(th.low) ||
    !(th.low > 0 && th.low < th.high && th.high <= 1)
  ) {
    errors.push(
      "config.decision.thresholds inválido (se requiere 0 < low < high <= 1)",
    );
  }
  if (
    decision &&
    decision.url !== undefined &&
    typeof decision.url !== "string"
  ) {
    errors.push("config.decision.url inválida (debe ser string)");
  }
  if (
    decision &&
    decision.provider !== undefined &&
    typeof decision.provider !== "string"
  ) {
    errors.push("config.decision.provider inválido (debe ser string)");
  }
  if (
    decision &&
    decision.model !== undefined &&
    typeof decision.model !== "string"
  ) {
    errors.push("config.decision.model inválido (debe ser string)");
  }
  if (
    decision &&
    decision.api_key !== undefined &&
    decision.api_key !== null &&
    typeof decision.api_key !== "string"
  ) {
    errors.push("config.decision.api_key inválida (debe ser string)");
  }
  return errors;
}

export function validateScheduleValue(value: unknown): string[] {
  const schedule = value as {
    cron?: unknown;
    enabled?: unknown;
    narrative?: unknown;
  } | null;
  if (
    !schedule ||
    typeof schedule.cron !== "string" ||
    !schedule.cron ||
    typeof schedule.enabled !== "boolean"
  ) {
    return ["config.schedule inválido (cron string, enabled boolean)"];
  }
  const errors: string[] = [];
  try {
    parseCron(schedule.cron);
  } catch (err) {
    errors.push(
      `config.schedule.cron inválido: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // `narrative` es opcional (configs legacy no lo tienen): si viene, se
  // valida igual que el principal.
  if (schedule.narrative !== undefined && schedule.narrative !== null) {
    const n = schedule.narrative as { cron?: unknown; enabled?: unknown };
    if (
      typeof n !== "object" ||
      typeof n.cron !== "string" ||
      !n.cron ||
      typeof n.enabled !== "boolean"
    ) {
      errors.push(
        "config.schedule.narrative inválido (cron string, enabled boolean)",
      );
    } else {
      try {
        parseCron(n.cron);
      } catch (err) {
        errors.push(
          `config.schedule.narrative.cron inválido: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return errors;
}

/**
 * `config.ingest`: política de captura y retención. Todo opcional (los
 * defaults llenan lo que falte), pero lo que venga se valida.
 */
export function validateIngestValue(value: unknown): string[] {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return ["config.ingest inválido (objeto)"];
  }
  const c = value as {
    enabled?: unknown;
    window_days?: unknown;
    retention_days?: unknown;
    archive_dir?: unknown;
    dirs?: unknown;
    cap_chars?: unknown;
  };
  if (c.enabled !== undefined && typeof c.enabled !== "boolean") {
    errors.push("config.ingest.enabled inválido (booleano)");
  }
  const intRange = (
    v: unknown,
    name: string,
    min: number,
    max: number,
  ): void => {
    if (v === undefined) return;
    if (!isFiniteNumber(v) || !Number.isInteger(v) || v < min || v > max) {
      errors.push(`config.ingest.${name} inválido (entero ${min}..${max})`);
    }
  };
  intRange(c.window_days, "window_days", 1, 3650);
  // 0 en retention_days = no archivar nunca.
  intRange(c.retention_days, "retention_days", 0, 3650);
  intRange(c.cap_chars, "cap_chars", 200, 200_000);
  if (c.archive_dir !== undefined && typeof c.archive_dir !== "string") {
    errors.push("config.ingest.archive_dir inválido (texto)");
  }
  if (c.dirs !== undefined) {
    if (!Array.isArray(c.dirs) || c.dirs.some((d) => typeof d !== "string" || d.trim() === "")) {
      errors.push("config.ingest.dirs inválido (lista de rutas)");
    }
  }
  // `skip_patterns` son regex: se compilan para fallar loud en config, no a
  // mitad de una ingesta.
  const cAny = value as {
    skip_patterns?: unknown;
    exclude_origins?: unknown;
    include_origins?: unknown;
  };
  if (cAny.skip_patterns !== undefined) {
    if (!Array.isArray(cAny.skip_patterns)) {
      errors.push("config.ingest.skip_patterns inválido (lista de expresiones)");
    } else {
      for (const p of cAny.skip_patterns) {
        if (typeof p !== "string" || p.trim() === "") {
          errors.push("config.ingest.skip_patterns tiene una entrada no-string o vacía");
          continue;
        }
        try {
          new RegExp(p);
        } catch {
          errors.push(`config.ingest.skip_patterns: expresión inválida: ${p}`);
        }
      }
    }
  }
  if (cAny.include_origins !== undefined) {
    if (
      !Array.isArray(cAny.include_origins) ||
      cAny.include_origins.some((o) => typeof o !== "string" || o.trim() === "")
    ) {
      errors.push("config.ingest.include_origins inválido (lista de substrings)");
    }
  }
  if (cAny.exclude_origins !== undefined) {
    if (
      !Array.isArray(cAny.exclude_origins) ||
      cAny.exclude_origins.some((o) => typeof o !== "string" || o.trim() === "")
    ) {
      errors.push("config.ingest.exclude_origins inválido (lista de substrings)");
    }
  }
  return errors;
}

export function validateDedupeValue(value: unknown): string[] {
  const dedupe = value as {
    remember_threshold?: unknown;
    candidate_threshold?: unknown;
    auto_skip_similarity?: unknown;
  } | null;
  if (
    !dedupe ||
    !isFiniteNumber(dedupe.remember_threshold) ||
    !isFiniteNumber(dedupe.candidate_threshold) ||
    !(
      dedupe.remember_threshold > 0 &&
      dedupe.remember_threshold <= 1 &&
      dedupe.candidate_threshold > 0 &&
      dedupe.candidate_threshold <= 1 &&
      dedupe.candidate_threshold <= dedupe.remember_threshold
    )
  ) {
    return [
      "config.dedupe inválido (0 < candidate_threshold <= remember_threshold <= 1)",
    ];
  }
  if (
    dedupe.auto_skip_similarity !== undefined &&
    (!isFiniteNumber(dedupe.auto_skip_similarity) ||
      dedupe.auto_skip_similarity <= 0 ||
      dedupe.auto_skip_similarity > 1)
  ) {
    return ["config.dedupe.auto_skip_similarity inválido (0 < x <= 1)"];
  }
  return [];
}

/**
 * 5d (C3/C5): `search = { min_similarity, max_vector_only? }`.
 * `min_similarity` es el piso de la rama vectorial (0 < x ≤ 1);
 * `max_vector_only` (opcional) limita cuántos hits solo-vector entran
 * (entero ≥ 0; 0 descarta todos). Claves extra o valores no numéricos
 * se rechazan.
 */
export function validateSearchValue(value: unknown): string[] {
  const errors: string[] = [];
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return [
      "config.search inválido (objeto con min_similarity número 0 < x ≤ 1)",
    ];
  }
  const search = value as {
    min_similarity?: unknown;
    max_vector_only?: unknown;
    rerank?: unknown;
    recency_weight?: unknown;
  };
  if (
    !isFiniteNumber(search.min_similarity) ||
    !(search.min_similarity > 0 && search.min_similarity <= 1)
  ) {
    errors.push(
      "config.search.min_similarity inválido (debe ser número finito 0 < x ≤ 1)",
    );
  }
  // Gap 2.7: decaimiento suave opcional (0 = off; 0..1).
  if (search.recency_weight !== undefined) {
    if (
      !isFiniteNumber(search.recency_weight) ||
      search.recency_weight < 0 ||
      search.recency_weight > 1
    ) {
      errors.push("config.search.recency_weight inválido (número 0..1)");
    }
  }
  // Opcional: absent/undefined/null = sin límite.
  if (
    search.max_vector_only !== undefined &&
    search.max_vector_only !== null
  ) {
    if (
      !isFiniteNumber(search.max_vector_only) ||
      !Number.isInteger(search.max_vector_only) ||
      search.max_vector_only < 0
    ) {
      errors.push(
        `config.search.max_vector_only inválido (${String(search.max_vector_only)}): debe ser entero ≥ 0 o omitirse`,
      );
    }
  }
  // Reranker opcional (cross-encoder). Medido en LoCoMo: ataca las
  // preguntas donde el matching léxico falla (docs/bench.md). Opt-in porque
  // descarga un modelo extra y suma latencia.
  if (search.rerank !== undefined && search.rerank !== null) {
    const r = search.rerank as {
      enabled?: unknown;
      model_id?: unknown;
      candidates?: unknown;
    };
    if (typeof r !== "object" || Array.isArray(r)) {
      errors.push("config.search.rerank inválido (objeto)");
    } else {
      if (typeof r.enabled !== "boolean") {
        errors.push("config.search.rerank.enabled inválido (booleano)");
      }
      if (r.model_id !== undefined && r.model_id !== null) {
        if (
          typeof r.model_id !== "string" ||
          r.model_id.trim() === "" ||
          !RERANK_MODEL_IDS.includes(r.model_id as (typeof RERANK_MODEL_IDS)[number])
        ) {
          errors.push(
            `config.search.rerank.model_id desconocido (${String(r.model_id)}). Conocidos: ${RERANK_MODEL_IDS.join(", ")}`,
          );
        }
      }
      if (r.candidates !== undefined && r.candidates !== null) {
        if (
          !isFiniteNumber(r.candidates) ||
          !Number.isInteger(r.candidates) ||
          r.candidates < 1 ||
          r.candidates > 100
        ) {
          errors.push(
            "config.search.rerank.candidates inválido (entero 1-100)",
          );
        }
      }
      for (const k of Object.keys(r)) {
        if (!["enabled", "model_id", "candidates"].includes(k)) {
          errors.push(`config.search.rerank: clave desconocida "${k}"`);
        }
      }
    }
  }
  // Rechazar claves desconocidas (typos como `min_similary` pasarían
  // desapercibidos y el piso quedaría en el default en silencio).
  for (const k of Object.keys(search)) {
    if (
      k !== "min_similarity" &&
      k !== "max_vector_only" &&
      k !== "rerank" &&
      k !== "recency_weight"
    ) {
      errors.push(`config.search: clave desconocida "${k}"`);
    }
  }
  return errors;
}

export function validateServerValue(value: unknown): string[] {
  const server = value as {
    host?: unknown;
    port?: unknown;
    token?: unknown;
    maxSessions?: unknown;
    allowed_hosts?: unknown;
    allowed_origins?: unknown;
    probe_allowed_hosts?: unknown;
    mcp_tokens?: unknown;
  } | null;
  const errors: string[] = [];
  if (
    !server ||
    typeof server.host !== "string" ||
    !server.host ||
    !isFiniteNumber(server.port) ||
    !Number.isInteger(server.port) ||
    server.port < 1 ||
    server.port > 65535 ||
    !(server.token === null || typeof server.token === "string") ||
    !(
      server.maxSessions === undefined ||
      (isFiniteNumber(server.maxSessions) &&
        Number.isInteger(server.maxSessions) &&
        server.maxSessions >= 1 &&
        server.maxSessions <= 1000)
    )
  ) {
    errors.push(
      "config.server inválido (host, port 1-65535, token string|null, maxSessions entero 1-1000 opcional)",
    );
  }
  // Listas extra opcionales (proxy inverso / hostname público).
  if (
    server &&
    server.allowed_hosts !== undefined &&
    !(
      Array.isArray(server.allowed_hosts) &&
      server.allowed_hosts.every(
        (h) => typeof h === "string" && h.trim().length > 0,
      )
    )
  ) {
    errors.push(
      "config.server.allowed_hosts inválido (array de strings no vacíos)",
    );
  }
  if (
    server &&
    server.allowed_origins !== undefined &&
    !(
      Array.isArray(server.allowed_origins) &&
      server.allowed_origins.every(
        (o) => typeof o === "string" && normalizeOrigin(o) !== null,
      )
    )
  ) {
    errors.push(
      "config.server.allowed_origins inválido (array de URLs http(s))",
    );
  }
  // Hosts extra permitidos para los probes de configuración (P1-2): un
  // LLM legítimo en rangos privados (10/8, 172.16/12, 192.168/16) deja de
  // poder probarse/listarse hasta que el operador lo agregue acá.
  if (
    server &&
    server.probe_allowed_hosts !== undefined &&
    !(
      Array.isArray(server.probe_allowed_hosts) &&
      server.probe_allowed_hosts.every(
        (h) => typeof h === "string" && h.trim().length > 0,
      )
    )
  ) {
    errors.push(
      "config.server.probe_allowed_hosts inválido (array de strings no vacíos)",
    );
  }
  // Tokens MCP adicionales (`server.mcp_tokens`): cada uno {id, name, token,
  // created_at}. Se validan acá para que un typo no deje /mcp sin auth sin
  // que nadie se entere.
  if (
    server &&
    server.mcp_tokens !== undefined &&
    !(Array.isArray(server.mcp_tokens) && server.mcp_tokens.every(
      (t) =>
        typeof t === "object" &&
        t !== null &&
        typeof (t as { id?: unknown }).id === "string" &&
        typeof (t as { token?: unknown }).token === "string" &&
        (t as { token: string }).token.trim().length > 0 &&
        typeof (t as { name?: unknown }).name === "string" &&
        typeof (t as { created_at?: unknown }).created_at === "number",
    ))
  ) {
    errors.push(
      "config.server.mcp_tokens inválido (array de {id, name, token, created_at})",
    );
  }
  // R7 (defensa en profundidad): los rangos SIEMPRE bloqueados
  // (metadata/link-local/CGNAT) no se pueden allowlistar. El guard de
  // probe también los rechaza, pero fallar acá da un error claro al
  // configurar (solo literales; los hostnames que resuelven a rangos
  // bloqueados los atrapa el guard en probe-time).
  if (server && Array.isArray(server.probe_allowed_hosts)) {
    for (const h of server.probe_allowed_hosts) {
      if (typeof h === "string" && isBlockedProbeHost(h)) {
        errors.push(
          `config.server.probe_allowed_hosts: "${h}" está en un rango bloqueado (metadata/link-local/CGNAT); no se permite`,
        );
      }
    }
  }
  return errors;
}

/**
 * `config.auth`: clave del operador (hash scrypt o null) + TTL de sesión.
 * Lo validan `validateConfig` y el servicio de settings al guardar.
 */
export function validateAuthValue(value: unknown): string[] {
  const errors: string[] = [];
  const auth = value as { password_hash?: unknown; session_ttl_ms?: unknown } | null;
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) {
    return ["config.auth inválido (objeto)"];
  }
  if (
    auth.password_hash !== null &&
    (typeof auth.password_hash !== "string" ||
      !/^scrypt\$\d+,\d+,\d+\$[0-9a-f]+\$[0-9a-f]+$/.test(auth.password_hash))
  ) {
    errors.push("config.auth.password_hash inválido (null o hash scrypt)");
  }
  if (
    !isFiniteNumber(auth.session_ttl_ms) ||
    !Number.isInteger(auth.session_ttl_ms) ||
    auth.session_ttl_ms < 300_000 ||
    auth.session_ttl_ms > 2_592_000_000
  ) {
    errors.push(
      "config.auth.session_ttl_ms inválido (entero entre 300000 y 2592000000: 5 min..30 días)",
    );
  }
  for (const k of Object.keys(auth)) {
    if (k !== "password_hash" && k !== "session_ttl_ms") {
      errors.push(`config.auth: clave desconocida "${k}"`);
    }
  }
  return errors;
}

/**
 * D4: valida que la config sea coherente con la data indexada.
 * Fail loud: si hay datos vectorizados y la config de embeddings no
 * matchea, el hub no debe arrancar.
 */
/** Hosts que cuentan como loopback (bind local sin exposición de red). */
function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

export interface UiBind {
  host: string;
  port: number;
  /** Token normalizado: `""`/espacios → `null` (sin auth). */
  token: string | null;
}

/**
 * Resuelve el bind de la UI / servidor (P1 review H7, D2). Garantías:
 * 1. Normaliza el token: string vacío o solo espacios → `null` (sin auth).
 * 2. Sin auth **fuerza** el bind a loopback: `/ui` nunca queda expuesto en
 *    la red sin autenticación, aunque `server.host` sea `0.0.0.0`. Con auth
 *    (token O clave de operador configurada —`opts.hasAuth`—), respeta el
 *    host configurado: así el hub puede atenderse desde la LAN o Tailscale
 *    (la auth protege la exposición).
 */
export function resolveUiBind(
  server: unknown,
  fallback: { host: string; port: number },
  opts?: { hasAuth?: boolean },
): UiBind {
  const s = (server ?? {}) as {
    host?: unknown;
    port?: unknown;
    token?: unknown;
  };
  const rawToken = typeof s.token === "string" ? s.token.trim() : "";
  const token = rawToken.length > 0 ? rawToken : null;
  let hostRaw =
    typeof s.host === "string" && s.host.trim().length > 0
      ? s.host.trim()
      : fallback.host;
  // node http espera IPv6 sin corchetes (la notación `[..]` es de URLs);
  // residual #2: `[::1]` se normaliza a `::1`.
  if (/^\[.*\]$/.test(hostRaw)) hostRaw = hostRaw.slice(1, -1);
  const hasAuth = opts?.hasAuth === true || token !== null;
  const host =
    !hasAuth && !isLoopbackHost(hostRaw) ? "127.0.0.1" : hostRaw;
  const port =
    typeof s.port === "number" &&
    Number.isInteger(s.port) &&
    s.port >= 1 &&
    s.port <= 65535
      ? s.port
      : fallback.port;
  return { host, port, token };
}

/**
 * Allowlists de `Host`/`Origin` para la protección contra DNS rebinding,
 * derivadas del bind resuelto (`resolveUiBind`).
 *
 * El `Host` que envía un cliente es `host:puerto` al que se conectó; se
 * permiten el host configurado y las variantes loopback (`127.0.0.1`,
 * `localhost`, `[::1]`). **IPv6 va entre corchetes en Host Y en Origin**
 * (node http envía `Host: [::1]:puerto`; verificado empíricamente en la
 * re-review de H8 — antes se generaba `::1:puerto` sin corchetes y todo
 * cliente IPv6 legítimo recibía 403). Los requests **sin** `Origin`
 * (clientes no-browser) se permiten: el transporte del SDK solo valida
 * `Origin` cuando está presente, y la protección contra rebinding se
 * apoya en `Host`.
 *
 * Bind wildcard (`0.0.0.0`/`::`/`*`): listas vacías = SIN chequeo.
 * `resolveUiBind` garantiza que un wildcard solo existe con token (sin
 * token fuerza loopback), así que la protección es la auth bearer — un
 * rebinding no puede forjarla. Enumerar los Hosts de los clientes LAN
 * (IP real, hostname, multi-homing, Docker) es frágil, por eso no se
 * aplica chequeo en ese caso.
 */
const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "*"]);

/** `[::1]` → `::1` (la notación entre corchetes es de URLs, no de binds). */
function bareHost(h: string): string {
  return /^\[.*\]$/.test(h) ? h.slice(1, -1) : h;
}

export interface ExtraAllowlists {
  /** `server.allowed_hosts`: Host extra (p. ej. hostname público). */
  allowedHosts?: unknown;
  /** `server.allowed_origins`: Origins extra (proxy/TLS/hostname). */
  allowedOrigins?: unknown;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/** Normaliza un Origin a su forma canónica (`scheme://host:port`). */
export function normalizeOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Allowlists de `Host`/`Origin` para la protección contra DNS rebinding,
 * derivadas del bind resuelto (`resolveUiBind`) **más** las listas extra
 * de `config.server` (`allowed_hosts` / `allowed_origins`).
 *
 * Las listas extra existen para despliegues detrás de un proxy inverso o
 * con un hostname/TLS propio: ahí el `Origin` que manda el navegador no
 * coincide con el bind interno del hub. Se configuran en `config.server`
 * (no se editan desde la UI porque se leen al arrancar).
 */
export function bindAllowlists(
  host: string,
  port: number,
  extra?: ExtraAllowlists,
  opts?: { authEnabled?: boolean },
): { allowedHosts: string[]; allowedOrigins: string[] } {
  const extraHosts = stringList(extra?.allowedHosts)
    .map((h) => h.trim())
    .filter(Boolean);
  const extraOrigins = stringList(extra?.allowedOrigins)
    .map(normalizeOrigin)
    .filter((o): o is string => o !== null);
  const h0 = bareHost(host.trim());
  // Bind no-loopback CON auth (token o clave): mismo criterio que el
  // wildcard — enumerar los Hosts de los clientes LAN/Tailscale (IP real por
  // interfaz, hostname, multi-homing, túneles) es frágil y terminaría con el
  // operador desactivando la protección. La auth bearer/cookie protege la
  // exposición; el rebinding no puede forjarla (cookies SameSite=Strict no
  // viajan a un origen atacante).
  const skipImplicit =
    WILDCARD_HOSTS.has(h0) ||
    (opts?.authEnabled === true && !isLoopbackHost(h0));
  if (skipImplicit) {
    // Wildcard: sin chequeo implícito; si el operador declaró listas
    // extra, se respetan (útil para restringir un deploy LAN con token).
    return {
      allowedHosts: [...new Set(extraHosts)],
      allowedOrigins: [...new Set(extraOrigins)],
    };
  }
  const allowedHosts = new Set<string>(extraHosts);
  const allowedOrigins = new Set<string>(extraOrigins);
  for (const h of [h0, "127.0.0.1", "localhost", "::1"]) {
    // IPv6 entre corchetes tanto en `Host` como en `Origin`.
    const hp = h.includes(":") ? `[${h}]` : h;
    allowedHosts.add(`${hp}:${port}`);
    allowedOrigins.add(`http://${hp}:${port}`);
    // Mismo host bajo TLS (proxy inverso que termina https).
    allowedOrigins.add(`https://${hp}:${port}`);
  }
  return { allowedHosts: [...allowedHosts], allowedOrigins: [...allowedOrigins] };
}

export async function validateConfig(pg: PGlite): Promise<ValidationResult> {
  const errors: string[] = [];

  // --- embedding (M6: validación dura) ---
  const embedding = (await getConfig(pg, "embedding")) as {
    model_id?: unknown;
    dim?: unknown;
  } | null;
  errors.push(...validateEmbeddingValue(embedding));

  // --- A1: identidad del índice (index_meta) vs config ---
  const meta = await pg.query<{ model_id: string; dim: number }>(
    "SELECT model_id, dim FROM index_meta WHERE id = 1",
  );
  if (meta.rows[0]) {
    const m = meta.rows[0];
    if (
      embedding &&
      (m.model_id !== embedding.model_id || m.dim !== embedding.dim)
    ) {
      errors.push(
        `El índice fue construido con (${m.model_id}, ${m.dim}d) pero la ` +
          `config declara (${String(embedding.model_id)}, ` +
          `${String(embedding.dim)}). Reindexación explícita requerida (D4) ` +
          "y recalibrar el piso de search (config.search.min_similarity) " +
          "y dedupe (ver npm run calibrate).",
      );
    }
  } else {
    // Residual A1: datos vectorizados SIN sello de índice (DB anterior a
    // la migración 002 o importados por SQL). Sellarlo con el modelo
    // actual mezclaría vectores de modelos distintos → fail loud.
    const rows = await pg.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM records) + (SELECT count(*) FROM raw_entries) AS n`,
    );
    if (Number(rows.rows[0].n) > 0) {
      errors.push(
        `Hay ${rows.rows[0].n} filas vectorizadas sin sello de índice ` +
          "(index_meta vacío). Reindexación explícita requerida antes de " +
          "escribir (D4/A1).",
      );
    }
  }

  // La dimensión real de la data debe coincidir (cubre datos insertados
  // sin index_meta, p.ej. imports).
  if (embedding && isFiniteNumber(embedding.dim)) {
    // Filtrar NULL: con vectorización incremental (goteo) o raws archivados
    // hay filas sin vector a propósito, y `vector_dims(NULL)` es NULL. Sin el
    // filtro, el hub se negaba a arrancar con pendientes ("dim null").
    const dims = await pg.query<{ dim: number }>(
      `SELECT DISTINCT vector_dims(embedding) AS dim FROM records
         WHERE embedding IS NOT NULL
       UNION
       SELECT DISTINCT vector_dims(embedding) FROM raw_entries
         WHERE embedding IS NOT NULL`,
    );
    for (const row of dims.rows) {
      if (row.dim !== embedding.dim) {
        errors.push(
          `La data usa vectores de dim ${row.dim} pero config.embedding.dim = ${embedding.dim} (D4)`,
        );
      }
    }
  }

  // --- curator (timeout_ms de la deuda H8 + api_key opcional) ---
  const curator = (await getConfig(pg, "curator")) as {
    url?: unknown;
    model?: unknown;
    timeout_ms?: unknown;
    api_key?: unknown;
  } | null;
  errors.push(...validateCuratorValue(curator));

  // --- decision (thresholds + api_key opcional) ---
  const decision = (await getConfig(pg, "decision")) as {
    provider?: unknown;
    url?: unknown;
    api_key?: unknown;
    thresholds?: { high?: unknown; low?: unknown };
  } | null;
  errors.push(...validateDecisionValue(decision));

  // --- server (M6) ---
  // `maxSessions` es opcional (P2 post-fix H8): permite ajustar el límite de
  // sesiones MCP vivas sin recompilar. Ausente = default del handler (100).
  const server = (await getConfig(pg, "server")) as {
    host?: unknown;
    port?: unknown;
    token?: unknown;
    maxSessions?: unknown;
  } | null;
  errors.push(...validateServerValue(server));

  // --- auth (clave del operador + TTL de sesión) ---
  const auth = await getConfig(pg, "auth");
  errors.push(...validateAuthValue(auth));

  // --- schedule (M6 + cron parseado) ---
  const schedule = (await getConfig(pg, "schedule")) as {
    cron?: unknown;
    enabled?: unknown;
  } | null;
  errors.push(...validateScheduleValue(schedule));

  // --- dedupe (M6) ---
  const dedupe = (await getConfig(pg, "dedupe")) as {
    remember_threshold?: unknown;
    candidate_threshold?: unknown;
  } | null;
  errors.push(...validateDedupeValue(dedupe));

  // --- search (5d C3/C5: piso + límite solo-vector) ---
  const search = await getConfig(pg, "search");
  errors.push(...validateSearchValue(search));

  // --- ingest (captura + retención) ---
  const ingest = await getConfig(pg, "ingest");
  errors.push(...validateIngestValue(ingest));

  // --- claves completas ---
  for (const key of CONFIG_KEYS) {
    const value = await getConfig(pg, key);
    if (value === null) errors.push(`config.${key} falta`);
  }

  return { ok: errors.length === 0, errors };
}