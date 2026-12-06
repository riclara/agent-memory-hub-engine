// H6: consultas específicas del curador. Vive separado de
// MemoryRepository a propósito: el puerto de memoria ya es grande y
// el curador es otro bounded context (docs/plan.md, deuda anotada).
// Comparte el mismo `SqlExecutor` (PGlite o transacción), así
// escribe dentro de la misma transacción que el repositorio de
// memoria cuando el pipeline la abre.
import type { SqlExecutor } from "../memory/repository.js";
import { vecToSql, type RawEntryRow, type RecordType } from "../memory/types.js";

export type CuratorRawRow = RawEntryRow;

export interface TrackRow {
  id: string;
  titulo: string;
  resumen: string;
  narrativa: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface RecordLiteRow {
  id: string;
  text: string;
  type: RecordType;
  state: string;
}

export class CuratorStore {
  constructor(private readonly exec: SqlExecutor) {}

  // --- watermark / estado de corridas ---

  async getCuratorState<T>(key: string): Promise<T | null> {
    const res = await this.exec.query<{ value: T }>(
      "SELECT value FROM curator_state WHERE key = $1",
      [key],
    );
    return (res.rows[0]?.value as T) ?? null;
  }

  async setCuratorState(key: string, value: unknown): Promise<void> {
    await this.exec.query(
      `INSERT INTO curator_state (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
  }

  // --- etapa 1: ingest ---

  /**
   * Raws posteriores al watermark `(created_at, id)`, en orden.
   * El watermark compuesto evita saltarse raws con timestamps
   * empatados (id desempata de forma estable).
   */
  async listRawAfter(
    watermark: { at: string; id: string } | null,
    limit: number,
  ): Promise<CuratorRawRow[]> {
    if (!watermark) {
      const res = await this.exec.query<CuratorDbRow>(
        `SELECT id, agent_id, session_id, source, origin, text, created_at
         FROM raw_entries ORDER BY created_at, id LIMIT $1`,
        [limit],
      );
      return res.rows.map(mapRaw);
    }
    const res = await this.exec.query<CuratorDbRow>(
      `SELECT id, agent_id, session_id, source, origin, text, created_at
       FROM raw_entries
       WHERE (created_at, id) > ($1::timestamptz, $2::uuid)
       ORDER BY created_at, id LIMIT $3`,
      [watermark.at, watermark.id, limit],
    );
    return res.rows.map(mapRaw);
  }

  // --- etapa 5: provenance ---

  async insertRecordSource(recordId: string, rawId: string): Promise<void> {
    await this.exec.query(
      `INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [recordId, rawId],
    );
  }

  async listRecordSources(recordId: string): Promise<string[]> {
    const res = await this.exec.query<{ raw_id: string }>(
      "SELECT raw_id FROM record_sources WHERE record_id = $1",
      [recordId],
    );
    return res.rows.map((r) => r.raw_id);
  }

  // --- etapa 6: corroboraciones ---

  /** Nº de feedbacks `useful` distintos (por agente) de un record. */
  async countUsefulFeedback(recordId: string): Promise<number> {
    const res = await this.exec.query<{ n: number }>(
      `SELECT count(DISTINCT agent_id)::int AS n
       FROM feedback WHERE record_id = $1 AND verdict = 'useful'`,
      [recordId],
    );
    return Number(res.rows[0].n);
  }

  /** Records en `learning` con al menos `min` corroboraciones. */
  async listPromotableRecords(min: number): Promise<RecordLiteRow[]> {
    const res = await this.exec.query<RecordLiteRow>(
      `SELECT r.id, r.text, r.type, r.state
       FROM records r
       WHERE r.state = 'learning'
         AND (
           SELECT count(DISTINCT f.agent_id)
           FROM feedback f
           WHERE f.record_id = r.id AND f.verdict = 'useful'
         ) >= $1`,
      [min],
    );
    return res.rows;
  }

  // --- etapa 7: tracks ---

  async listTracksLite(): Promise<
    { id: string; titulo: string; resumen: string }[]
  > {
    const res = await this.exec.query<{
      id: string;
      titulo: string;
      resumen: string;
    }>(
      `SELECT id, title AS titulo, summary AS resumen
       FROM topic_tracks ORDER BY updated_at DESC`,
    );
    return res.rows;
  }

  async countTracks(): Promise<number> {
    const res = await this.exec.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM topic_tracks",
    );
    return Number(res.rows[0].n);
  }

  async insertTrack(row: {
    id: string;
    titulo: string;
    resumen: string;
    narrativa: string;
    embedding: Float32Array | null;
  }): Promise<void> {
    await this.exec.query(
      `INSERT INTO topic_tracks (id, title, summary, narrative, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [
        row.id,
        row.titulo,
        row.resumen,
        row.narrativa,
        row.embedding ? vecToSql(row.embedding) : null,
      ],
    );
  }

  async updateTrack(row: {
    id: string;
    titulo: string;
    resumen: string;
    narrativa: string;
  }): Promise<void> {
    await this.exec.query(
      `UPDATE topic_tracks
       SET title = $2, summary = $3, narrative = $4, updated_at = now()
       WHERE id = $1`,
      [row.id, row.titulo, row.resumen, row.narrativa],
    );
  }

  /** Reemplaza la evidencia de un track (idempotente por PK). */
  async replaceTrackEvidence(
    trackId: string,
    recordIds: string[],
  ): Promise<void> {
    for (const recordId of recordIds) {
      await this.exec.query(
        `INSERT INTO track_evidence (track_id, record_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [trackId, recordId],
      );
    }
  }

  /** Records que existen (para validar record_ids de proposals). */
  async filterExistingRecordIds(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const res = await this.exec.query<{ id: string }>(
      `SELECT id FROM records WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return res.rows.map((r) => r.id);
  }

  /** Records creados/actualizados desde `ts` (trigger de etapas 7–8). */
  async countRecordsSince(ts: string): Promise<number> {
    const res = await this.exec.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM records
       WHERE created_at > $1::timestamptz OR updated_at > $1::timestamptz`,
      [ts],
    );
    return Number(res.rows[0].n);
  }

  /** Records recientes para consolidar (etapa 7) / profile (8). */
  async listRecordsForCurator(limit: number): Promise<RecordLiteRow[]> {
    const res = await this.exec.query<RecordLiteRow>(
      `SELECT id, text, type, state FROM records
       WHERE state <> 'debunked'
       ORDER BY updated_at DESC LIMIT $1`,
      [limit],
    );
    return res.rows;
  }

  // --- etapa 8: profile ---

  async getProfileContent(): Promise<{
    content: string;
    version: number;
  } | null> {
    const res = await this.exec.query<{ content: string; version: number }>(
      "SELECT content, version FROM profile WHERE id = 1",
    );
    const row = res.rows[0];
    return row ? { content: row.content, version: Number(row.version) } : null;
  }

  /**
   * Guarda una versión de profile. `valid=false` registra el intento
   * descartado en profile_history sin tocar el profile vigente
   * (curator.md: "se descarta y queda la versión anterior").
   * Asegura primero la fila padre `profile` (FK de profile_history).
   */
  async saveProfileVersion(row: {
    content: string;
    version: number;
    valid: boolean;
  }): Promise<void> {
    await this.exec.query(
      `INSERT INTO profile (id, content, version)
       VALUES (1, '', 0)
       ON CONFLICT (id) DO NOTHING`,
    );
    await this.exec.query(
      `INSERT INTO profile_history (id, profile_id, content, version, valid)
       VALUES ($1, 1, $2, $3, $4)`,
      [crypto.randomUUID(), row.content, row.version, row.valid],
    );
    if (!row.valid) return;
    await this.exec.query(
      `INSERT INTO profile (id, content, version, updated_at)
       VALUES (1, $1, $2, now())
       ON CONFLICT (id) DO UPDATE
         SET content = EXCLUDED.content,
             version = EXCLUDED.version,
             updated_at = now()`,
      [row.content, row.version],
    );
  }

  // --- jobs ---

  async createJob(kind: "curate" | "reindex" | "validate"): Promise<string> {
    const id = crypto.randomUUID();
    await this.exec.query(
      `INSERT INTO jobs (id, kind, status) VALUES ($1, $2, 'queued')`,
      [id, kind],
    );
    return id;
  }

  async markJobRunning(id: string, payload?: unknown): Promise<void> {
    await this.exec.query(
      `UPDATE jobs SET status = 'running', started_at = now(),
              attempts = attempts + 1,
              payload = COALESCE($2::jsonb, payload)
       WHERE id = $1`,
      [id, payload === undefined ? null : JSON.stringify(payload)],
    );
  }

  async markJobDone(id: string, summary: unknown): Promise<void> {
    await this.exec.query(
      `UPDATE jobs SET status = 'done', finished_at = now(),
              payload = $2::jsonb, error = NULL
       WHERE id = $1`,
      [id, JSON.stringify(summary)],
    );
  }

  async markJobFailed(id: string, error: string): Promise<void> {
    await this.exec.query(
      `UPDATE jobs SET status = 'failed', finished_at = now(), error = $2
       WHERE id = $1`,
      [id, error],
    );
  }

  async getJob(id: string): Promise<{
    status: string;
    attempts: number;
    error: string | null;
    payload: unknown;
  } | null> {
    const res = await this.exec.query<{
      status: string;
      attempts: number;
      error: string | null;
      payload: unknown;
    }>(
      `SELECT status, attempts, error, payload FROM jobs WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row
      ? {
          status: row.status,
          attempts: Number(row.attempts),
          error: row.error,
          payload: row.payload,
        }
      : null;
  }

  /** Reencola un job failed (idempotencia por watermark, curator.md). */
  async requeueJob(id: string): Promise<void> {
    await this.exec.query(
      `UPDATE jobs SET status = 'queued', scheduled_at = now(), error = NULL
       WHERE id = $1 AND status = 'failed'`,
      [id],
    );
  }
}

interface CuratorDbRow {
  id: string;
  agent_id: string | null;
  session_id: string | null;
  source: string | null;
  origin: string | null;
  text: string;
  created_at: Date;
}

function mapRaw(row: CuratorDbRow): CuratorRawRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    sessionId: row.session_id,
    source: row.source,
    origin: row.origin,
    text: row.text,
    createdAt: row.created_at,
  };
}