import type { PGlite } from "@electric-sql/pglite";
import { CURATOR_MAX_TIMEOUT_MS } from "./curator/types.js";

/** Claves de config previstas (docs/schema.md §2). */
export const CONFIG_KEYS = [
  "embedding",
  "curator",
  "decision",
  "schedule",
  "server",
  "dedupe",
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

export const DEFAULT_CONFIG: Record<ConfigKey, unknown> = {
  // D3/D4: modelo de embeddings in-process + dimensión.
  embedding: {
    model_id: "paraphrase-multilingual-MiniLM-L12-v2",
    dim: 384,
  },
  // D6/D12: LLM generativo local (OpenAI-compatible).
  // `timeout_ms`: timeout por corrida de `run_curator` (ms; 0 = sin
  // timeout). Máximo CURATOR_MAX_TIMEOUT_MS (24 h); se valida en
  // validateConfig y se aplica en buildCuratorDeps/runCurator.
  curator: { url: "", model: "", timeout_ms: 0 },
  // D12: decisiones tipadas (Jev u otro System One).
  decision: {
    provider: "jev",
    url: "",
    thresholds: { high: 0.9, low: 0.5 },
  },
  // D6: schedule del curador.
  schedule: { cron: "0 3 * * *", enabled: false },
  // D2: transporte MCP HTTP + UI.
  server: { host: "127.0.0.1", port: 8787, token: null },
  // Contrato MCP (dedupe lite) + curador (candidatas).
  dedupe: { remember_threshold: 0.92, candidate_threshold: 0.85 },
};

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
 * Resuelve el bind de la UI / servidor (P1 review H7, D2). Dos garantías:
 * 1. Normaliza el token: string vacío o solo espacios → `null` (sin auth).
 * 2. Sin token **fuerza** el bind a loopback: `/ui` nunca queda expuesto en
 *    la red sin autenticación, aunque `server.host` sea `0.0.0.0`. Con token,
 *    respeta el host configurado (la auth protege la exposición).
 */
export function resolveUiBind(
  server: unknown,
  fallback: { host: string; port: number },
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
  const host =
    token === null && !isLoopbackHost(hostRaw) ? "127.0.0.1" : hostRaw;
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

export function bindAllowlists(
  host: string,
  port: number,
): { allowedHosts: string[]; allowedOrigins: string[] } {
  const h0 = bareHost(host.trim());
  if (WILDCARD_HOSTS.has(h0)) {
    return { allowedHosts: [], allowedOrigins: [] };
  }
  const allowedHosts = new Set<string>();
  const allowedOrigins = new Set<string>();
  for (const h of [h0, "127.0.0.1", "localhost", "::1"]) {
    // IPv6 entre corchetes tanto en `Host` como en `Origin`.
    const hp = h.includes(":") ? `[${h}]` : h;
    allowedHosts.add(`${hp}:${port}`);
    allowedOrigins.add(`http://${hp}:${port}`);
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
          `${String(embedding.dim)}). Reindexación explícita requerida (D4).`,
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
    const dims = await pg.query<{ dim: number }>(
      `SELECT DISTINCT vector_dims(embedding) AS dim FROM records
       UNION SELECT DISTINCT vector_dims(embedding) FROM raw_entries`,
    );
    for (const row of dims.rows) {
      if (row.dim !== embedding.dim) {
        errors.push(
          `La data usa vectores de dim ${row.dim} pero config.embedding.dim = ${embedding.dim} (D4)`,
        );
      }
    }
  }

  // --- curator.timeout_ms (deuda H8 cerrada) ---
  // Opcional: absent/undefined = 0 (sin timeout, comportamiento
  // histórico). Entero en 0..CURATOR_MAX_TIMEOUT_MS; 0 desactiva.
  const curator = (await getConfig(pg, "curator")) as {
    url?: unknown;
    model?: unknown;
    timeout_ms?: unknown;
  } | null;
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

  // --- decision.thresholds (M6) ---
  const decision = (await getConfig(pg, "decision")) as {
    thresholds?: { high?: unknown; low?: unknown };
  } | null;
  const th = decision?.thresholds;
  if (
    !th ||
    !isFiniteNumber(th.high) ||
    !isFiniteNumber(th.low) ||
    !(th.low > 0 && th.low < th.high && th.high <= 1)
  ) {
    errors.push("config.decision.thresholds inválido (se requiere 0 < low < high <= 1)");
  }

  // --- server (M6) ---
  // `maxSessions` es opcional (P2 post-fix H8): permite ajustar el límite de
  // sesiones MCP vivas sin recompilar. Ausente = default del handler (100).
  const server = (await getConfig(pg, "server")) as {
    host?: unknown;
    port?: unknown;
    token?: unknown;
    maxSessions?: unknown;
  } | null;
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

  // --- schedule (M6) ---
  const schedule = (await getConfig(pg, "schedule")) as {
    cron?: unknown;
    enabled?: unknown;
  } | null;
  if (
    !schedule ||
    typeof schedule.cron !== "string" ||
    !schedule.cron ||
    typeof schedule.enabled !== "boolean"
  ) {
    errors.push("config.schedule inválido (cron string, enabled boolean)");
  }

  // --- dedupe (M6) ---
  const dedupe = (await getConfig(pg, "dedupe")) as {
    remember_threshold?: unknown;
    candidate_threshold?: unknown;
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
    errors.push(
      "config.dedupe inválido (0 < candidate_threshold <= remember_threshold <= 1)",
    );
  }

  // --- claves completas ---
  for (const key of CONFIG_KEYS) {
    const value = await getConfig(pg, key);
    if (value === null) errors.push(`config.${key} falta`);
  }

  return { ok: errors.length === 0, errors };
}