/**
 * Vectorización incremental ("goteo") de lo que quedó pendiente.
 *
 * Por qué existe: cambiar a un modelo mejor (bge-m3) hace que vectorizar los
 * 3.700 raws cueste horas, y hasta terminar el hub queda a medio indexar. Pero
 * lo que las búsquedas usan son los **records** (42, de ~76 caracteres), que se
 * vectorizan en segundos. Entonces el orden correcto es:
 *
 *   1. records   → el hub queda usable de inmediato
 *   2. tracks    → contexto narrativo, pocos
 *   3. raws      → evidencia, miles: se hace de a tandas en background
 *
 * Este módulo procesa una tanda y devuelve cuánto hizo. La fuente de verdad del
 * progreso es el propio esquema: `embedding IS NULL` = pendiente, así que el
 * estado sobrevive a reinicios y no hace falta una tabla de trabajos.
 */
import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingProvider } from "../embeddings/provider.js";
import { PgMemoryRepository } from "./repository.js";
import {
  beginVectorizeTick,
  endVectorizeTick,
  updateVectorizeTick,
} from "./vector-progress.js";

/** Orden de prioridad: lo que hace usable el hub primero. */
export const VECTORIZE_ORDER = ["records", "topic_tracks", "raw_entries"] as const;
export type VectorizeTable = (typeof VECTORIZE_ORDER)[number];

/** Columna de texto que se embebe por tabla. */
const SOURCE: Record<VectorizeTable, string> = {
  records: "text",
  topic_tracks: "narrative",
  raw_entries: "text",
};

export interface VectorStats {
  records: { ready: number; pending: number };
  tracks: { ready: number; pending: number };
  raws: { ready: number; pending: number };
  /** Total pendiente (lo que el goteo todavía tiene por hacer). */
  pending: number;
}

type Corta = "records" | "tracks" | "raws";

const LABEL: Record<VectorizeTable, Corta> = {
  records: "records",
  topic_tracks: "tracks",
  raw_entries: "raws",
};

/** Cuántos vectores hay y cuántos faltan, por tabla. */
export async function vectorStats(pg: PGlite): Promise<VectorStats> {
  const stats: VectorStats = {
    records: { ready: 0, pending: 0 },
    tracks: { ready: 0, pending: 0 },
    raws: { ready: 0, pending: 0 },
    pending: 0,
  };
  for (const table of VECTORIZE_ORDER) {
    const r = await pg.query<{ ready: number; pending: number }>(
      `SELECT count(*) FILTER (WHERE embedding IS NOT NULL)::int AS ready,
              count(*) FILTER (WHERE embedding IS NULL
                               AND coalesce(${SOURCE[table]}, '') <> '')::int AS pending
       FROM ${table}`,
    );
    const corta = LABEL[table];
    stats[corta] = {
      ready: r.rows[0]?.ready ?? 0,
      pending: r.rows[0]?.pending ?? 0,
    };
    stats.pending += r.rows[0]?.pending ?? 0;
  }
  return stats;
}

export interface VectorizeResult {
  /** Cuántos vectores se crearon, por tabla. */
  hechos: { records: number; tracks: number; raws: number };
  /** Pendientes que quedan después de la tanda. */
  restantes: number;
}

/**
 * Vectoriza una tanda de pendientes, en orden de prioridad.
 *
 * `limit` es el total de la tanda (no por tabla), para poder acotar el costo
 * en una máquina compartida. Idempotente: si se corta, lo hecho queda y la
 * próxima tanda sigue donde quedó.
 */
export async function vectorizePending(
  pg: PGlite,
  embeddings: EmbeddingProvider,
  opts: {
    limit?: number;
    batch?: number;
    log?: (m: string) => void;
    /**
     * Pendientes al empezar (lo sabe el goteo: corre vectorStats antes).
     * Se publica en el progreso vivo para que la UI muestre "X de Y".
     */
    pendingBefore?: number;
  } = {},
): Promise<VectorizeResult> {
  // Progreso vivo (lo lee la UI en /ui/estado): una tanda de bge-m3 puede
  // tardar minutos y no puede ser muda. El wrapper publica begin/end para
  // que un fallo de embed no deje el indicador colgado en "activo".
  beginVectorizeTick(opts.pendingBefore ?? null);
  try {
    const r = await vectorizeTick(pg, embeddings, opts);
    endVectorizeTick();
    return r;
  } catch (err) {
    endVectorizeTick(err instanceof Error ? err.message : String(err));
    throw err;
  }
}

async function vectorizeTick(
  pg: PGlite,
  embeddings: EmbeddingProvider,
  opts: { limit?: number; batch?: number; log?: (m: string) => void },
): Promise<VectorizeResult> {
  const limit = opts.limit ?? 50;
  const batch = opts.batch ?? 8;
  const log = opts.log ?? (() => {});
  const hechos: Record<Corta, number> = { records: 0, tracks: 0, raws: 0 };
  let restantes = limit;
  const totalHechos = (): number => hechos.records + hechos.tracks + hechos.raws;

  for (const table of VECTORIZE_ORDER) {
    if (restantes <= 0) break;
    const source = SOURCE[table];
    for (;;) {
      if (restantes <= 0) break;
      const tomar = Math.min(batch, restantes);
      const rows = await pg.query<{ id: string; text: string }>(
        `SELECT id, ${source} AS text FROM ${table}
         WHERE embedding IS NULL AND coalesce(${source}, '') <> ''
         ORDER BY id LIMIT $1`,
        [tomar],
      );
      if (rows.rows.length === 0) break;
      // Embeddings FUERA de la transacción (PGlite serializa con un mutex).
      const vecs = await embeddings.embed(rows.rows.map((r) => r.text));
      await pg.transaction(async (tx) => {
        const repo = PgMemoryRepository.fromStore(tx as never);
        for (let i = 0; i < rows.rows.length; i += 1) {
          await repo.setEmbedding(table, rows.rows[i].id, vecs[i]);
        }
      });
      hechos[LABEL[table]] += rows.rows.length;
      restantes -= rows.rows.length;
      updateVectorizeTick(totalHechos());
      log(`· ${table}: +${rows.rows.length}`);
    }
  }
  const after = await vectorStats(pg);
  return { hechos, restantes: after.pending };
}
