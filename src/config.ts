import type { PGlite } from "@electric-sql/pglite";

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
  curator: { url: "", model: "" },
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

/**
 * D4: valida que la config sea coherente con la data indexada.
 * Fail loud: si hay datos vectorizados y la config de embeddings no
 * matchea, el hub no debe arrancar.
 */
export async function validateConfig(pg: PGlite): Promise<ValidationResult> {
  const errors: string[] = [];

  const embedding = (await getConfig(pg, "embedding")) as {
    model_id?: string;
    dim?: number;
  } | null;
  if (!embedding || typeof embedding.model_id !== "string" || !embedding.model_id) {
    errors.push("config.embedding.model_id falta o está vacío");
  }
  if (!embedding || typeof embedding.dim !== "number" || embedding.dim <= 0) {
    errors.push("config.embedding.dim inválido");
  }

  // La dimensión de la data debe coincidir con la config (D4: nunca
  // mezclar vectores de modelos distintos en el mismo índice).
  // Solo verificable cuando ya hay filas; sin filas no hay nada que corromper.
  const dims = await pg.query<{ dim: number }>(
    `SELECT DISTINCT vector_dims(embedding) AS dim FROM records
     UNION SELECT DISTINCT vector_dims(embedding) FROM raw_entries`,
  );
  if (embedding && typeof embedding.dim === "number") {
    for (const row of dims.rows) {
      if (row.dim !== embedding.dim) {
        errors.push(
          `La data usa vectores de dim ${row.dim} pero config.embedding.dim = ${embedding.dim} (D4: reindexación explícita requerida)`,
        );
      }
    }
  }

  for (const key of CONFIG_KEYS) {
    const value = await getConfig(pg, key);
    if (value === null) errors.push(`config.${key} falta`);
  }

  return { ok: errors.length === 0, errors };
}