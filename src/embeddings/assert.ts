import { ToolError } from "../memory/errors.js";
import type { EmbeddingProvider } from "./provider.js";

export type Pg = { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> };

/** Forma de `config.embedding` (clave `embedding` de la tabla config). */
export interface EmbeddingConfig {
  model_id: string;
  dim: number;
}

/**
 * D4/A1 (fail-loud): valida que `config.embedding`, `index_meta` y el
 * provider activo correspondan. Compartido por MemoryService y por el
 * pipeline del curador (review H6 P0-2): NINGÚN camino puede escribir
 * embeddings sin pasar por acá.
 *
 * Reglas:
 *  - `config.embedding` debe existir y matchear al provider.
 *  - `index_meta` vacío + data vectorizada existente → falla (A1): no se
 *    puede sellar el índice sin saber con qué modelo se vectorizó.
 *  - `index_meta` sellado con otro modelo/dim → falla (D4).
 *  - `index_meta` vacío + DB sin datos → OK (la primera escritura sella).
 */
export async function assertEmbeddingSealed(
  pg: Pg,
  provider: EmbeddingProvider,
): Promise<EmbeddingConfig> {
  // Provider dinámico (hub en marcha): sincronizar con la config vigente
  // antes de comparar, si no un cambio reciente en /ui/config parece un
  // mismatch.
  await provider.refresh?.();
  const cfgRes = await pg.query<{ value: EmbeddingConfig }>(
    "SELECT value FROM config WHERE key = 'embedding'",
  );
  const cfg = cfgRes.rows[0]?.value ?? null;
  if (!cfg) {
    throw new ToolError(
      "embedding_mismatch",
      "config.embedding falta: corré `amh init` o `amh embed` primero.",
    );
  }
  if (cfg.model_id !== provider.modelId || cfg.dim !== provider.dim) {
    throw new ToolError(
      "embedding_mismatch",
      `El provider (${provider.modelId}, ${provider.dim}d) no matchea la ` +
        `config (${cfg.model_id}, ${cfg.dim}d). Reindexación explícita ` +
        `requerida (D4).`,
    );
  }
  // P2-5: además del sello (index_meta), verificar las dimensiones
  // REALES de la data vectorizada. Un import manual con dims distintas y
  // un index_meta existente podría pasar el chequeo de arriba.
  const dimsRes = await pg.query<{ dim: number }>(
    `SELECT DISTINCT vector_dims(embedding) AS dim FROM records
      WHERE embedding IS NOT NULL
     UNION
     SELECT DISTINCT vector_dims(embedding) FROM raw_entries
      WHERE embedding IS NOT NULL`,
  );
  for (const row of dimsRes.rows) {
    if (row.dim !== provider.dim) {
      throw new ToolError(
        "embedding_mismatch",
        `La data usa vectores de dim ${row.dim} pero el provider es ` +
          `${provider.dim}d (D4). Reindexá o corregí el import.`,
      );
    }
  }
  const metaRes = await pg.query<{ model_id: string; dim: number }>(
    "SELECT model_id, dim FROM index_meta WHERE id = 1",
  );
  const meta = metaRes.rows[0] ?? null;
  if (!meta) {
    // A1 residual: ¿hay data vectorizada sin sello?
    const nRes = await pg.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM records) + (SELECT count(*) FROM raw_entries) AS n`,
    );
    const n = Number(nRes.rows[0]?.n ?? 0);
    if (n > 0) {
      throw new ToolError(
        "embedding_mismatch",
        `Hay ${n} filas vectorizadas sin sello de índice (index_meta vacío). ` +
          `Reindexación explícita requerida antes de escribir (D4/A1).`,
      );
    }
    return cfg; // DB vacía: la primera escritura sellará el índice.
  }
  if (meta.model_id !== provider.modelId || meta.dim !== provider.dim) {
    throw new ToolError(
      "embedding_mismatch",
      `El índice fue construido con (${meta.model_id}, ${meta.dim}d) pero ` +
        `el provider es (${provider.modelId}, ${provider.dim}d). ` +
        `Reindexación explícita requerida (D4).`,
    );
  }
  return cfg;
}

/**
 * Sella `index_meta` con el modelo del provider (idempotente). Llamar
 * dentro de la misma transacción que escribe el primer embedding.
 */
export async function sealIndexMeta(tx: Pg, provider: EmbeddingProvider): Promise<void> {
  await tx.query(
    `INSERT INTO index_meta (id, model_id, dim) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE
       SET model_id = EXCLUDED.model_id,
           dim = EXCLUDED.dim,
           updated_at = now()`,
    [provider.modelId, provider.dim],
  );
}