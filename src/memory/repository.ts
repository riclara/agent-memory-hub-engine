import type { PGlite, QueryOptions } from "@electric-sql/pglite";
import {
  vecToSql,
  type RawEntryRow,
  type RecordRow,
  type RecordState,
  type RecordType,
} from "./types.js";

/**
 * Puerto de acceso a datos (P2). El servicio de memoria depende de esta
 * interface, no de PGlite. `transaction` devuelve un repo con la misma
 * interface atado a la transacción.
 */
export interface MemoryRepository {
  getRecord(id: string): Promise<RecordRow | null>;
  getRawEntry(id: string): Promise<RawEntryRow | null>;
  insertRecord(row: InsertRecordRow): Promise<void>;
  updateRecordFields(id: string, fields: UpdateRecordFields): Promise<void>;
  insertRawEntry(row: InsertRawEntryRow): Promise<void>;
  /** Candidatos de duplicado: similitud >= minSim y keywords solapadas. */
  findDuplicateCandidates(
    embedding: Float32Array,
    minSim: number,
    keywords: string[],
    limit: number,
  ): Promise<DuplicateCandidate[]>;
  getIndexMeta(): Promise<IndexMeta | null>;
  setIndexMeta(modelId: string, dim: number): Promise<void>;
  /** Hay filas vectorizadas (records o raw) sin sello de índice. */
  countIndexedRows(): Promise<number>;
  getConfigValue<T>(key: string): Promise<T | null>;
  insertStateChange(row: InsertStateChangeRow): Promise<void>;
  transaction<T>(fn: (tx: MemoryRepository) => Promise<T>): Promise<T>;
}

export interface InsertRecordRow {
  id: string;
  type: RecordType;
  text: string;
  keywords: string[];
  embedding: Float32Array;
  source: string | null;
  createdBy: string | null;
}

export interface UpdateRecordFields {
  text?: string;
  type?: RecordType;
  keywords?: string[];
  embedding?: Float32Array;
}

export interface InsertRawEntryRow {
  id: string;
  agentId: string | null;
  sessionId: string | null;
  source: string | null;
  origin: string | null;
  text: string;
  embedding: Float32Array;
}

export interface InsertStateChangeRow {
  id: string;
  recordId: string;
  fromState: RecordState | null;
  toState: RecordState;
  actor: string;
  justification: string | null;
}

export interface IndexMeta {
  modelId: string;
  dim: number;
}

export interface DuplicateCandidate {
  id: string;
  similitud: number;
  text: string;
  keywords: string[];
}

const RECORD_SELECT = `SELECT id, type, state, text, keywords, source,
                              created_by, created_at, updated_at`;

/**
 * Ejecutor SQL mínimo: lo implementan tanto la instancia PGlite como
 * una Transaction. El repositorio depende solo de esto.
 */
export interface SqlExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    options?: QueryOptions,
  ): Promise<{ rows: T[] }>;
}

/** Adaptador PGlite del puerto. Envuelve la instancia o una transacción. */
export class PgMemoryRepository implements MemoryRepository {
  constructor(private readonly exec: SqlExecutor) {}

  static fromStore(pg: PGlite): PgMemoryRepository {
    return new PgMemoryRepository(pg);
  }

  async getRecord(id: string): Promise<RecordRow | null> {
    const res = await this.exec.query<RecordRow & Record<string, unknown>>(
      `${RECORD_SELECT} FROM records WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row ? mapRecordRow(row) : null;
  }

  async getRawEntry(id: string): Promise<RawEntryRow | null> {
    const res = await this.exec.query<Record<string, unknown>>(
      `SELECT id, agent_id, session_id, source, origin, text, created_at
       FROM raw_entries WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: row.id as string,
      agentId: row.agent_id as string | null,
      sessionId: row.session_id as string | null,
      source: row.source as string | null,
      origin: row.origin as string | null,
      text: row.text as string,
      createdAt: row.created_at as Date,
    };
  }

  async insertRecord(row: InsertRecordRow): Promise<void> {
    await this.exec.query(
      `INSERT INTO records (id, type, text, keywords, embedding, source, created_by)
       VALUES ($1, $2, $3, $4, $5::vector, $6, $7)`,
      [
        row.id,
        row.type,
        row.text,
        row.keywords,
        vecToSql(row.embedding),
        row.source,
        row.createdBy,
      ],
    );
  }

  async updateRecordFields(id: string, f: UpdateRecordFields): Promise<void> {
    await this.exec.query(
      `UPDATE records
       SET text = COALESCE($2, text),
           type = COALESCE($3, type),
           keywords = COALESCE($4, keywords),
           embedding = COALESCE($5::vector, embedding),
           updated_at = now()
       WHERE id = $1`,
      [
        id,
        f.text ?? null,
        f.type ?? null,
        f.keywords ?? null,
        f.embedding ? vecToSql(f.embedding) : null,
      ],
    );
  }

  async insertRawEntry(row: InsertRawEntryRow): Promise<void> {
    await this.exec.query(
      `INSERT INTO raw_entries (id, agent_id, session_id, source, origin, text, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector)`,
      [
        row.id,
        row.agentId,
        row.sessionId,
        row.source,
        row.origin,
        row.text,
        vecToSql(row.embedding),
      ],
    );
  }

  async findDuplicateCandidates(
    embedding: Float32Array,
    minSim: number,
    keywords: string[],
    limit: number,
  ): Promise<DuplicateCandidate[]> {
    const res = await this.exec.query<{
      id: string;
      sim: number;
      text: string;
      keywords: string[];
    }>(
      `SELECT id, 1 - (embedding <=> $1::vector) AS sim, text, keywords
       FROM records
       WHERE state <> 'debunked'
         AND embedding <=> $1::vector <= $2
         AND keywords && $3::text[]
       ORDER BY embedding <=> $1::vector
       LIMIT $4`,
      [vecToSql(embedding), 1 - minSim, keywords, limit],
    );
    return res.rows.map((r) => ({
      id: r.id,
      similitud: Number(r.sim.toFixed(4)),
      text: r.text,
      keywords: r.keywords,
    }));
  }

  async getIndexMeta(): Promise<IndexMeta | null> {
    const res = await this.exec.query<{ model_id: string; dim: number }>(
      "SELECT model_id, dim FROM index_meta WHERE id = 1",
    );
    const row = res.rows[0];
    return row ? { modelId: row.model_id, dim: row.dim } : null;
  }

  async setIndexMeta(modelId: string, dim: number): Promise<void> {
    await this.exec.query(
      `INSERT INTO index_meta (id, model_id, dim) VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE
         SET model_id = EXCLUDED.model_id,
             dim = EXCLUDED.dim,
             updated_at = now()`,
      [modelId, dim],
    );
  }

  async countIndexedRows(): Promise<number> {
    const res = await this.exec.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM records) + (SELECT count(*) FROM raw_entries) AS n`,
    );
    return Number(res.rows[0].n);
  }

  async getConfigValue<T>(key: string): Promise<T | null> {
    const res = await this.exec.query<{ value: T }>(
      "SELECT value FROM config WHERE key = $1",
      [key],
    );
    return res.rows[0]?.value ?? null;
  }

  async insertStateChange(row: InsertStateChangeRow): Promise<void> {
    await this.exec.query(
      `INSERT INTO record_state_changes (id, record_id, from_state, to_state, actor, justification)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        row.id,
        row.recordId,
        row.fromState,
        row.toState,
        row.actor,
        row.justification,
      ],
    );
  }

  async transaction<T>(fn: (tx: MemoryRepository) => Promise<T>): Promise<T> {
    // Solo el repo raíz (instancia PGlite) puede abrir transacciones;
    // anidarlas no está soportado por PGlite.
    const inst = this.exec as Partial<PGlite>;
    if (typeof inst.transaction !== "function") {
      throw new Error(
        "transaction() solo puede llamarse en el repositorio raíz",
      );
    }
    return inst.transaction(async (tx) =>
      fn(new PgMemoryRepository(tx as unknown as SqlExecutor)),
    );
  }
}

function mapRecordRow(row: Record<string, unknown>): RecordRow {
  return {
    id: row.id as string,
    type: row.type as RecordType,
    state: row.state as RecordState,
    text: row.text as string,
    keywords: row.keywords as string[],
    source: (row.source as string | null) ?? null,
    createdBy: (row.created_by as string | null) ?? null,
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
  };
}