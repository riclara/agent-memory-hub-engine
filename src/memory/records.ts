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

export interface RecordRow {
  id: string;
  type: RecordType;
  state: string;
  text: string;
  keywords: string[];
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export async function getRecord(pg: PGlite, id: string): Promise<RecordRow | null> {
  const res = await pg.query<RecordRow>(
    `SELECT id, type, state, text, keywords, created_by, created_at, updated_at
     FROM records WHERE id = $1`,
    [id],
  );
  return res.rows[0] ?? null;
}

/**
 * Verifica que el provider matchea la dimensión declarada en config
 * (D4). Se llama antes de escribir; fail loud.
 */
export async function assertEmbeddingConfig(
  pg: PGlite,
  provider: EmbeddingProvider,
): Promise<void> {
  const res = await pg.query<{ value: { model_id: string; dim: number } }>(
    "SELECT value FROM config WHERE key = 'embedding'",
  );
  const cfg = res.rows[0]?.value;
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
}