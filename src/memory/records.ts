import type { EmbeddingProvider } from "../embeddings/provider.js";
import type { PGlite } from "@electric-sql/pglite";
import { ToolError } from "./errors.js";

/** Serializa un vector a literal pgvector. */
export function vecToSql(v: Float32Array): string {
  return `[${Array.from(v).join(",")}]`;
}

export type RecordType =
  | "fact"
  | "event"
  | "instruction"
  | "preference"
  | "decision"
  | "link";

export const RECORD_TYPES: readonly RecordType[] = [
  "fact",
  "event",
  "instruction",
  "preference",
  "decision",
  "link",
] as const;

export type RecordState =
  | "learning"
  | "backed"
  | "verified"
  | "disputed"
  | "debunked";

export const RECORD_STATES: readonly RecordState[] = [
  "learning",
  "backed",
  "verified",
  "disputed",
  "debunked",
] as const;

export interface RecordRow {
  id: string;
  type: RecordType;
  state: RecordState;
  text: string;
  keywords: string[];
  source: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const RECORD_SELECT = `SELECT id, type, state, text, keywords, source,
                              created_by, created_at, updated_at`;

export async function getRecord(
  pg: PGlite,
  id: string,
): Promise<RecordRow | null> {
  const res = await pg.query<RecordRow>(
    `${RECORD_SELECT} FROM records WHERE id = $1`,
    [id],
  );
  return res.rows[0] ?? null;
}

/**
 * Verifica que el provider matchea la config Y la identidad del índice
 * (index_meta, A1/D4). Fail loud antes de vectorizar.
 */
export async function assertEmbeddingConfig(
  pg: PGlite,
  provider: EmbeddingProvider,
): Promise<void> {
  const cfgRes = await pg.query<{ value: { model_id: string; dim: number } }>(
    "SELECT value FROM config WHERE key = 'embedding'",
  );
  const cfg = cfgRes.rows[0]?.value;
  if (!cfg) {
    throw new ToolError("embedding_mismatch", "config.embedding falta");
  }
  if (cfg.model_id !== provider.modelId || cfg.dim !== provider.dim) {
    throw new ToolError(
      "embedding_mismatch",
      `El provider (${provider.modelId}, ${provider.dim}d) no matchea la ` +
        `config (${cfg.model_id}, ${cfg.dim}d). Reindexación explícita requerida (D4).`,
    );
  }

  // A1: el índice debe haberse construido con el mismo modelo.
  const metaRes = await pg.query<{ model_id: string; dim: number }>(
    "SELECT model_id, dim FROM index_meta WHERE id = 1",
  );
  const meta = metaRes.rows[0];
  if (
    meta &&
    (meta.model_id !== provider.modelId || meta.dim !== provider.dim)
  ) {
    throw new ToolError(
      "embedding_mismatch",
      `El índice fue construido con (${meta.model_id}, ${meta.dim}d) pero ` +
        `el provider es (${provider.modelId}, ${provider.dim}d). ` +
        `Reindexación explícita requerida (D4).`,
    );
  }
}

/**
 * Fija la identidad del índice con el modelo/proveedor con el que se
 * escribe. Idempotente: si ya hay otra identidad, assertEmbeddingConfig
 * ya debió fallar antes.
 */
export async function stampIndexMeta(
  pg: PGlite,
  provider: EmbeddingProvider,
): Promise<void> {
  await pg.query(
    `INSERT INTO index_meta (id, model_id, dim) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE
       SET model_id = EXCLUDED.model_id,
           dim = EXCLUDED.dim,
           updated_at = now()`,
    [provider.modelId, provider.dim],
  );
}