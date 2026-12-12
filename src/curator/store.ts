// H6: consultas específicas del curador. Vive separado de
// MemoryRepository a propósito: el puerto de memoria ya es grande y
// el curador es otro bounded context (docs/plan.md, deuda anotada).
// Comparte el mismo `SqlExecutor` (PGlite o transacción), así
// escribe dentro de la misma transacción que el repositorio de
// memoria cuando el pipeline la abre.
import type { SqlExecutor } from "../memory/repository.js";
import type { CuratorDecisionRow } from "./types.js";
import { vecToSql, RECORD_STATES, type RawEntryRow, type RecordState, type RecordType } from "../memory/types.js";
import { isUuid } from "../memory/uuid.js";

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

/**
 * P2-11: estados que entran a la capa narrativa (etapas 7–8). El gate
 * NO es el literal `backed|verified` (con los datos de dogfood dejaría
 * el profile sobre 1 record): `learning` queda incluido pero el prompt
 * lo marca como tentativo; `disputed` no se afirma y `debunked` fuera.
 * Un gate estricto futuro se logra pasando estados explícitos acá
 * (sin cambiar la firma) cuando haya datos promovidos.
 */
export const CURATOR_NARRATIVE_STATES: readonly RecordState[] = [
  "learning",
  "backed",
  "verified",
];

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

  // --- auditoría de dictámenes (P2-8, migración 005) ---

  /**
   * Registra un dictamen del DecisionProvider (incluido skip). Corre
   * dentro de la tx que aplica la acción: si el insert falla, la tx
   * revienta (no queremos decisiones sin auditoría).
   */
  async insertDecision(row: CuratorDecisionRow): Promise<void> {
    await this.exec.query(
      `INSERT INTO curator_decisions
         (id, job_id, kind, a, b, answer, confidence, provider, thresholds,
          record_ids, raw_ids)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10::uuid[], $11::uuid[])`,
      [
        row.id,
        row.jobId,
        row.kind,
        row.a,
        row.b,
        JSON.stringify(row.answer),
        row.confidence,
        row.provider,
        JSON.stringify(row.thresholds ?? {}),
        row.recordIds,
        row.rawIds,
      ],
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

  /** Records en `learning` con al menos `min` corroboraciones. */
  /**
   * Records `learning` con ≥ `min` feedbacks `useful` de agentes
   * DISTINTOS (etapa 6). Antes era un `count(DISTINCT …)` correlacionado
   * por fila: a 30k records costaba 94 ms por corrida porque ejecutaba el
   * subplan una vez por record. Ahora agrega primero el lado chico
   * (`feedback`) y hace JOIN por PK, así el costo depende de la cantidad
   * de feedback, no del tamaño de `records`.
   */
  async listPromotableRecords(min: number): Promise<RecordLiteRow[]> {
    const res = await this.exec.query<RecordLiteRow>(
      `SELECT r.id, r.text, r.type, r.state
       FROM (
         SELECT record_id
         FROM feedback
         WHERE verdict = 'useful'
         GROUP BY record_id
         HAVING count(DISTINCT agent_id) >= $1
       ) f
       JOIN records r ON r.id = f.record_id
       WHERE r.state = 'learning'`,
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

  /**
   * `embedding`: al cambiar la narrativa, el embedding del track queda
   * VIEJO y su búsqueda futura degrada (bug latente del consolidateTracks
   * monolítico, que nunca re-embedeaba). La consolidación incremental
   * re-embedea en cada update; si se omite, se conserva el embedding
   * previo (comportamiento histórico).
   */
  async updateTrack(row: {
    id: string;
    titulo: string;
    resumen: string;
    narrativa: string;
    embedding?: Float32Array | null;
  }): Promise<void> {
    if (row.embedding) {
      await this.exec.query(
        `UPDATE topic_tracks
         SET title = $2, summary = $3, narrative = $4, embedding = $5::vector, updated_at = now()
         WHERE id = $1`,
        [row.id, row.titulo, row.resumen, row.narrativa, vecToSql(row.embedding)],
      );
      return;
    }
    await this.exec.query(
      `UPDATE topic_tracks
       SET title = $2, summary = $3, narrative = $4, updated_at = now()
       WHERE id = $1`,
      [row.id, row.titulo, row.resumen, row.narrativa],
    );
  }

  /**
   * Reemplaza la evidencia de un track (P1-7): borra la evidencia
   * anterior y reinserta la propuesta, para que un track actualizado con
   * MENOS evidencia no conserve la vieja. Corre dentro de la tx que
   * actualiza el track.
   */
  /** Ids de records ya enlazados a un track (para fusionar evidencia). */
  async listTrackEvidenceIds(trackId: string): Promise<string[]> {
    const res = await this.exec.query<{ record_id: string }>(
      "SELECT record_id FROM track_evidence WHERE track_id = $1",
      [trackId],
    );
    return res.rows.map((r) => r.record_id);
  }

  async replaceTrackEvidence(
    trackId: string,
    recordIds: string[],
  ): Promise<void> {
    await this.exec.query(
      "DELETE FROM track_evidence WHERE track_id = $1",
      [trackId],
    );
    for (const recordId of recordIds) {
      await this.exec.query(
        `INSERT INTO track_evidence (track_id, record_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [trackId, recordId],
      );
    }
  }

  /**
   * Records que existen (para validar record_ids de proposals). P1-7:
   * descarta ids que no sean uuid válidos ANTES de la query — un id
   * basura del LLM tiraría la transacción entera contra la columna uuid.
   */
  async filterExistingRecordIds(ids: string[]): Promise<string[]> {
    const validos = ids.filter((id) => isUuid(id));
    if (validos.length === 0) return [];
    const res = await this.exec.query<{ id: string }>(
      `SELECT id FROM records WHERE id = ANY($1::uuid[])`,
      [validos],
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

  /**
   * Records recientes para consolidar (etapa 7) / profile (8).
   * P2-11: por default el gate narrativo (`CURATOR_NARRATIVE_STATES`);
   * `estados` permite tests y un futuro gate estricto. Inline-ar del
   * IN (el binding de arrays de enum en PGlite no es confiable; mismo
   * criterio que repository.searchRecords) con validación previa
   * contra RECORD_STATES como defensa en profundidad.
   */
  async listRecordsForCurator(
    limit: number,
    estados: readonly RecordState[] = CURATOR_NARRATIVE_STATES,
  ): Promise<RecordLiteRow[]> {
    for (const e of estados) {
      if (!RECORD_STATES.includes(e)) {
        throw new Error(`estado inválido para la capa narrativa: ${e}`);
      }
    }
    const list = estados.map((e) => `'${e}'`).join(", ");
    const res = await this.exec.query<RecordLiteRow>(
      // Desempate por id: la ingesta inserta lotes enteros con el MISMO
      // `updated_at`, así que sin tiebreaker la "ventana de 100" cambia de
      // corrida en corrida (medido en el E2E: 4 links de evidencia quedaban
      // justo fuera de la ventana recalculada sobre los mismos datos).
      `SELECT id, text, type, state FROM records
       WHERE state IN (${list})
       ORDER BY updated_at DESC, id DESC LIMIT $1`,
      [limit],
    );
    return res.rows;
  }

  /**
   * Los N records MÁS RECIENTES (con `updatedAt`): bootstrap del cold start
   * de la consolidación incremental (etapa 7 v2). A diferencia de
   * `listRecordsForCurator`, expone el timestamp para que el checkpoint de
   * la corrida sea el más viejo de la ventana (no `now()`): los records
   * creados DURANTE la llamada al LLM no se pierden para siempre.
   */
  async listRecordsMostRecent(
    limit: number,
    estados: readonly RecordState[] = CURATOR_NARRATIVE_STATES,
  ): Promise<(RecordLiteRow & { updatedAt: Date })[]> {
    for (const e of estados) {
      if (!RECORD_STATES.includes(e)) {
        throw new Error(`estado inválido para la capa narrativa: ${e}`);
      }
    }
    const list = estados.map((e) => `'${e}'`).join(", ");
    const res = await this.exec.query<RecordLiteRow & { updatedAt: Date }>(
      `SELECT id, text, type, state, updated_at AS "updatedAt" FROM records
       WHERE state IN (${list})
       ORDER BY updated_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return res.rows;
  }

  /**
   * Records NUEVO/ACTUALIZADOS desde un checkpoint (etapa 7 v2: la
   * consolidación incremental de tracks procesa solo lo nuevo, patrón
   * NapMem). Orden cronológico ASC + tie-break por id: el checkpoint de la
   * corrida es el `updated_at` del último record procesado, así la próxima
   * corrida retoma exactamente donde quedó (mismo principio que el
   * watermark de la destilación).
   */
  async listRecordsSince(
    ts: string,
    limit: number,
    estados: readonly RecordState[] = CURATOR_NARRATIVE_STATES,
  ): Promise<(RecordLiteRow & { updatedAt: Date })[]> {
    for (const e of estados) {
      if (!RECORD_STATES.includes(e)) {
        throw new Error(`estado inválido para la capa narrativa: ${e}`);
      }
    }
    const list = estados.map((e) => `'${e}'`).join(", ");
    const res = await this.exec.query<RecordLiteRow & { updatedAt: Date }>(
      `SELECT id, text, type, state, updated_at AS "updatedAt" FROM records
       WHERE state IN (${list})
         AND (created_at > $1::timestamptz OR updated_at > $1::timestamptz)
       ORDER BY updated_at ASC, id ASC
       LIMIT $2`,
      [ts, limit],
    );
    return res.rows;
  }

  /**
   * Expansión de empates: records con EXACTAMENTE el mismo `updated_at`
   * que no estén en `excludeIds`. La ingesta y las transiciones en masa
   * comparten `updated_at` (now() = inicio de la tx); si el cap de la
   * corrida corta en MEDIO de un grupo de empates, el checkpoint (un solo
   * timestamptz, consultado con `>`) se saltaría el resto para siempre.
   * Este método consume el grupo completo.
   */
  async listRecordsAt(
    updatedAt: Date,
    excludeIds: string[],
    estados: readonly RecordState[] = CURATOR_NARRATIVE_STATES,
  ): Promise<(RecordLiteRow & { updatedAt: Date })[]> {
    for (const e of estados) {
      if (!RECORD_STATES.includes(e)) {
        throw new Error(`estado inválido para la capa narrativa: ${e}`);
      }
    }
    for (const id of excludeIds) {
      if (!isUuid(id)) {
        throw new Error(`id inválido en listRecordsAt: ${id}`);
      }
    }
    const list = estados.map((e) => `'${e}'`).join(", ");
    // Los ids vienen de la DB (validados contra el enum de UUID); inline-ar
    // el NOT IN es seguro con el mismo criterio que los estados.
    const excl =
      excludeIds.length > 0
        ? `AND id NOT IN (${excludeIds.map((id) => `'${id}'`).join(", ")})`
        : "";
    const res = await this.exec.query<RecordLiteRow & { updatedAt: Date }>(
      `SELECT id, text, type, state, updated_at AS "updatedAt" FROM records
       WHERE state IN (${list})
         AND updated_at = $1::timestamptz
         ${excl}
       ORDER BY id ASC`,
      [updatedAt.toISOString()],
    );
    return res.rows;
  }

  /**
   * Búsqueda vectorial de tracks (etapa 7 v2): el vecindario dirigido que
   * juzga a cada record nuevo. Solo-vector (no hay rama FTS en tracks):
   * el piso de similitud descarta los ajenos, como en `searchRecords`.
   */
  async searchTracks(params: {
    embedding: Float32Array;
    limite: number;
    minSimilarity: number;
  }): Promise<
    { id: string; titulo: string; resumen: string; narrativa: string }[]
  > {
    const { embedding, limite, minSimilarity } = params;
    if (!Number.isFinite(minSimilarity) || !(minSimilarity > 0 && minSimilarity <= 1)) {
      throw new Error(`minSimilarity inválido en searchTracks: ${String(minSimilarity)}`);
    }
    if (!Number.isInteger(limite) || limite < 1) {
      throw new Error(`limite inválido en searchTracks: ${String(limite)}`);
    }
    const res = await this.exec.query<{
      id: string;
      titulo: string;
      resumen: string;
      narrativa: string;
    }>(
      `SELECT id, title AS titulo, summary AS resumen, narrative AS narrativa
       FROM topic_tracks
       WHERE embedding IS NOT NULL
         AND embedding <=> $1::vector <= $2
       ORDER BY embedding <=> $1
       LIMIT $3`,
      [vecToSql(embedding), 1 - minSimilarity, limite],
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

  /**
   * Marca el job terminado FUSIONANDO el resumen en el payload existente
   * (no lo pisa): el payload puede llevar metadata previa (p.ej. `tareas`,
   * puesta por `markJobRunning`) y se conserva junto al resumen.
   */
  async markJobDone(id: string, summary: unknown): Promise<void> {
    await this.exec.query(
      `UPDATE jobs SET status = 'done', finished_at = now(),
              payload = COALESCE(payload, '{}'::jsonb) || $2::jsonb,
              error = NULL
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

  /**
   * Terminal para una corrida detenida por el usuario (`cancelCuratorRun`).
   * A diferencia de `markJobFailed`, no deja `error`: detener es una acción
   * válida, no una falla. El estado `cancelled` existe desde la migración 014.
   */
  async markJobCancelled(id: string): Promise<void> {
    await this.exec.query(
      `UPDATE jobs SET status = 'cancelled', finished_at = now(), error = NULL
       WHERE id = $1`,
      [id],
    );
  }

  /**
   * Deuda H8: recuperación de jobs `running` colgados. Si el proceso
   * terminó antes de completar un job (crash/OOM/kill), la fila queda
   * `running` para siempre. Como el data dir tiene lock de un solo dueño
   * (D2), al arrancar todo `running` heredado es de un proceso muerto →
   * se marca `failed` con motivo. Devuelve cuántas recuperó.
   */
  /**
   * Poda de `jobs` (mantenimiento): deja los últimos `keep` y borra el resto.
   *
   * Por qué: cada corrida inserta una fila, y con un cron corto eso son miles
   * por día — incluso cuando la corrida no hizo nada (0 LLM, 10 ms). La tabla
   * es solo historial de diagnóstico: no hace falta guardar años.
   */
  async pruneJobs(keep = 500): Promise<number> {
    const res = await this.exec.query<{ id: string }>(
      `DELETE FROM jobs
       WHERE id IN (
         SELECT id FROM jobs ORDER BY coalesce(scheduled_at, started_at) DESC OFFSET $1
       )
       RETURNING id`,
      [Math.max(1, keep)],
    );
    return res.rows.length;
  }

  async recoverInterruptedJobs(): Promise<number> {
    const res = await this.exec.query(
      `UPDATE jobs SET status = 'failed', finished_at = now(),
              error = 'interrupted: el proceso terminó antes de completar el job'
       WHERE status = 'running'
       RETURNING id`,
    );
    return res.rows.length;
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
  archived_at?: Date | null;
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
    archivedAt: row.archived_at ?? null,
  };
}