import type { PGlite, QueryOptions } from "@electric-sql/pglite";
import {
  RECORD_STATES,
  RECORD_TYPES,
  vecToSql,
  type EvidenceItem,
  type FeedbackNote,
  type FeedbackSummary,
  type MemoryStats,
  type FeedbackVerdict,
  type RawArchiveInfo,
  type RawEntryRow,
  type RecordRow,
  type RecordState,
  type RecordType,
  type RelationKind,
  type RelationItem,
  type ReviewItemRow,
  type ReviewKind,
  type ReviewPayload,
  type ReviewStatus,
  type SearchOrigin,
  type StateChangeItem,
  type TrackDetail,
  type TrackSummary,
  type ProfileView,
} from "./types.js";
import { DEFAULT_SEARCH } from "../config.js";

/**
 * Puerto de acceso a datos (P2). El servicio de memoria depende de esta
 * interface, no de PGlite. `transaction` devuelve un repo con la misma
 * interface atado a la transacción.
 */
export interface MemoryRepository {
  getRecord(id: string): Promise<RecordRow | null>;
  getRawEntry(id: string): Promise<RawEntryRow | null>;
  insertRecord(row: InsertRecordRow): Promise<void>;
  /** Actualiza el vector de una fila (vectorización incremental). */
  setEmbedding(
    table: "records" | "topic_tracks" | "raw_entries",
    id: string,
    embedding: Float32Array,
  ): Promise<void>;
  updateRecordFields(id: string, fields: UpdateRecordFields): Promise<void>;
  insertRawEntry(row: InsertRawEntryRow): Promise<void>;
  /**
   * Candidatos por SOLO similitud vectorial, sin exigir keywords
   * solapadas. Lo usan el curador (P0-4: top-K por coseno >=
   * candidate_threshold, curator.md etapa 2) y el dedupe de `remember`
   * (dogfood dic 2026: el doble filtro similitud+keywords nunca
   * disparaba con paráfrasis reales).
   */
  findSimilarRecords(
    embedding: Float32Array,
    minSim: number,
    limit: number,
  ): Promise<DuplicateCandidate[]>;
  getIndexMeta(): Promise<IndexMeta | null>;
  setIndexMeta(modelId: string, dim: number): Promise<void>;
  /** Hay filas vectorizadas (records o raw) sin sello de índice. */
  countIndexedRows(): Promise<number>;
  getConfigValue<T>(key: string): Promise<T | null>;
  insertStateChange(row: InsertStateChangeRow): Promise<void>;
  /** H4: rama vectorial + FTS con fusión RRF (k=60, 50 canditados/rama). */
  searchRecords(params: SearchParams): Promise<SearchHitRow[]>;
  searchRaw(params: SearchParams): Promise<SearchHitRow[]>;
  /** Gap 2.7: refuerzo al recordar (access_count += 1, last_accessed_at). */
  touchRecords(ids: string[]): Promise<void>;
  getProvenance(recordId: string): Promise<string[]>;
  /** H6 review (P2-1): inserta una fuente de provenance record→raw. */
  insertRecordSource(recordId: string, rawId: string): Promise<void>;
  /** M4: provenance de varios records en una sola query. */
  getProvenanceBatch(recordIds: string[]): Promise<Map<string, string[]>>;
  getEvidence(recordId: string): Promise<EvidenceItem[]>;
  getRelations(recordId: string): Promise<RelationItem[]>;
  getStateHistory(recordId: string): Promise<StateChangeItem[]>;
  getFeedbackSummary(recordId: string): Promise<FeedbackSummary>;
  /** H7: notas de feedback más recientes (ui-spec: “últimas notas”). */
  getRecentFeedback(recordId: string, limite: number): Promise<FeedbackNote[]>;
  listTracks(): Promise<TrackSummary[]>;
  getTrack(id: string): Promise<TrackDetail | null>;
  getProfile(): Promise<ProfileView | null>;
  /** H7: listado filtrado de records (UI solo lectura). */
  listRecords(filters: ListRecordsFilters): Promise<RecordRow[]>;
  /** H7: records que citan un raw como evidencia (provenance inversa). */
  getRecordsCitingRaw(rawId: string): Promise<RecordRow[]>;
  /** H7: tracks que citan un record como evidencia (track_evidence inverso). */
  getTracksForRecord(recordId: string): Promise<TrackSummary[]>;
  // --- H5: estados, feedback y revisión ---
  updateRecordState(id: string, state: RecordState): Promise<void>;
  /** H6: cambio de tipo (acción `retype` de review_items). */
  updateRecordType(id: string, type: RecordType): Promise<void>;
  insertRelation(row: InsertRelationRow): Promise<void>;
  /** true si ya existe la relación (idempotencia de feedback). */
  hasRelation(fromId: string, toId: string, kind: RelationKind): Promise<boolean>;
  insertFeedback(row: InsertFeedbackRow): Promise<void>;
  insertReviewItem(row: InsertReviewItemRow): Promise<void>;
  /** true si ya hay un item pendiente de ese kind para el record. */
  hasPendingReviewItem(recordId: string, kind: ReviewKind): Promise<boolean>;
  getReviewItem(id: string): Promise<ReviewItemRow | null>;
  listReviewItems(status: ReviewStatus, limit: number): Promise<ReviewItemRow[]>;
  countReviewItems(status: ReviewStatus): Promise<number>;
  /**
   * Raws que el curador todavía no destiló: los posteriores al watermark
   * `(created_at, id)` de `curator_state`. Sin watermark, todos los raws
   * están pendientes (la primera pasada los toma desde el inicio).
   */
  countPendingRaws(): Promise<number>;
  /**
   * Foto de los contadores de la pirámide, en UNA query. La usa el
   * dashboard (`/ui/estado`) para el onboarding: sin esto habría que
   * listar tablas enteras solo para mostrar "todavía no hay nada".
   */
  getStats(): Promise<MemoryStats>;
  /** Estado de archivo de un raw (retención como tiering). */
  getRawArchiveInfo(id: string): Promise<RawArchiveInfo | null>;
  /** Repone texto archivado + re-vectoriza. */
  setRawText(id: string, text: string, embedding: Float32Array): Promise<void>;
  /**
   * UPDATE condicional atómico (review H5, P0-2): solo actualiza si el
   * item sigue `pending`; devuelve si encontró fila.
   */
  resolveReviewItemIfPending(row: ResolveReviewItemRow): Promise<boolean>;
  transaction<T>(fn: (tx: MemoryRepository) => Promise<T>): Promise<T>;
}

export interface InsertRelationRow {
  id: string;
  fromId: string;
  toId: string;
  kind: RelationKind;
  note: string | null;
}

export interface InsertFeedbackRow {
  id: string;
  recordId: string;
  targetRecordId: string | null;
  verdict: FeedbackVerdict;
  note: string | null;
  agentId: string;
}

export interface InsertReviewItemRow {
  id: string;
  kind: ReviewKind;
  recordIds: string[];
  payload: ReviewPayload;
  confidence: number | null;
}

export interface ResolveReviewItemRow {
  id: string;
  status: ReviewStatus;
  resolvedBy: string;
  note: string | null;
}

export interface InsertRecordRow {
  id: string;
  type: RecordType;
  text: string;
  keywords: string[];
  embedding: Float32Array;
  source: string | null;
  createdBy: string | null;
  /**
   * Gap 2.3 fase 2: event-time de inicio de validez (fecha del raw más
   * reciente que cita el record). Ausente/null = now().
   */
  tValid?: Date | null;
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
  /**
   * Fecha de creación del record: contexto temporal para que los
   * dictámenes no confundan evolución temporal con contradicción.
   */
  createdAt: Date | null;
}

/** Parámetros de búsqueda híbrida (D5). */
export interface SearchParams {
  /** Texto crudo para la rama FTS. */
  query: string;
  embedding: Float32Array;
  /** Filtro por tipo (solo capa records). */
  tipos?: RecordType[];
  /** Filtro por estado; default: todos menos debunked y superseded. */
  estados?: RecordState[];
  limite: number;
  /**
   * 5d (C3): piso de similitud de la rama vectorial (0 < x ≤ 1).
   * Default: `DEFAULT_SEARCH.min_similarity` (0.3) si se omite.
   */
  minSimilarity?: number;
  /**
   * 5d (C5): límite de hits SOLO-vector que entran al resultado
   * (entero ≥ 0; 0 descarta todos). `undefined` = sin límite
   * (comportamiento histórico).
   */
  maxVectorOnly?: number;
  /**
   * Gap 2.3 fase 2: consulta TEMPORAL (event-time). Devuelve los records
   * válidos en ese instante: t_valid <= asOf AND (t_invalid IS NULL OR
   * t_invalid > asOf). Incluye `superseded` que eran vigentes entonces
   * (la historia); excluye siempre `debunked` (nunca fue válido). Si se
   * omite, el retrieve por defecto devuelve solo vigentes.
   */
  asOf?: Date;
  /**
   * Gap 2.7: peso del decaimiento suave por antigüedad/falta de acceso
   * (0..1; 0 = off). Solo afecta el ORDEN (nunca borra). `config.search.
   * recency_weight`.
   */
  recencyWeight?: number;
}

/**
 * H7 (UI solo lectura): filtros del listado de records (`/ui/records`).
 * A diferencia de `SearchParams`, no vectoriza: es un listado filtrado
 * (tipo/estado/q/orden) para navegar, no búsqueda híbrida.
 */
export interface ListRecordsFilters {
  tipos?: RecordType[];
  estados?: RecordState[];
  /** Subcadena case-insensitive sobre `text` (ILIKE). */
  q?: string;
  orden?: "actualizado" | "creado";
  limite: number;
}

export interface SearchHitRow {
  id: string;
  score: number;
  text: string;
  keywords: string[];
  type: RecordType | null;
  state: RecordState | null;
  /** 5d (C5): rama de la que salió el hit en la fusión RRF. */
  origen: SearchOrigin;
}

const RRF_K = 60;
const RRF_CANDIDATES = 50;

/**
 * Gap 2.6 (dic 2026): un record `disputed` NO se excluye del retrieve (puede
 * ser el único que habla del tema), pero se **de-prioriza** — devolverlo como
 * verdad al agente es peor que devolverlo abajo. El factor multiplica el score
 * RRF solo para el ordenamiento (el `score` devuelto sigue siendo el RRF
 * puro); 1 = sin penalización. Justificación: StaleBench
 * (`arXiv:2611.19752`) mide contaminación@5 0.94 → 0.10 filtrando lo no
 * válido sin modelo; acá no filtramos (perderíamos evidencia) sino que
 * bajamos la prioridad. `disputed` no es «viejo» como `debunked`: es
 * «en disputa», y puede ser el estado correcto a mostrar con contexto.
 */
const DISPUTED_RANK_PENALTY = 0.5;

/**
 * Fallback del piso de relevancia de la rama vectorial si el repo se
 * usa directo sin `params.minSimilarity` (tests; el servicio siempre
 * lo pasa desde `config.search`). Dogfood dic 2026: sin piso,
 * cualquier consulta devuelve "algo" con score normal (medido:
 * "quantum chromodynamics" top-1 = 0.13, igual que las buenas). Con el
 * modelo real (MiniLM multilingual) las consultas relevantes rankean
 * su record correcto ≥ 0.44 y las fuera de dominio ≤ 0.14 → 0.30 cae
 * en el hueco. SOLO afecta a la rama vec: un match exacto de keywords
 * (p. ej. "405") entra igual aunque su similitud vectorial sea baja.
 * Si se cambia el modelo de embeddings, recalibrar (mismo método).
 * Fuente única de verdad del default: `DEFAULT_SEARCH` (config.ts).
 */
const DEFAULT_SEARCH_MIN_SIMILARITY = DEFAULT_SEARCH.min_similarity;

/**
 * Stopwords mínimas (ES + frases de pregunta) para la rama FTS con OR:
 * sin filtrar, "qué... con... para" matchearía media base y el ts_rank
 * (que no tiene IDF) rankearía por frecuencia de palabras vacías.
 */
const FTS_STOPWORDS = new Set([
  // Español.
  "el", "la", "los", "las", "un", "una", "unos", "unas",
  "de", "del", "a", "y", "o", "en", "por", "para", "con", "sin",
  "que", "qué", "es", "son", "se", "su", "sus", "al", "lo",
  "me", "te", "le", "nos", "les", "yo", "tú", "tu", "él", "ella",
  "este", "esta", "esto", "ese", "esa", "eso",
  "cómo", "como", "cuál", "cuales", "cuáles", "dónde", "cuándo",
  "cuanto", "cuanto", "cual", "cualquiera",
  // Inglés (010): el hub es bilingüe y las stopwords inglesas entraban al
  // tsquery como ruido. Además hacían que el guard de "consulta sin tokens
  // de contenido" (P2-9) no disparara en preguntas inglesas vacías.
  "the", "of", "and", "or", "a", "an", "to", "in", "on", "at", "for",
  "with", "without", "by", "from", "as", "is", "are", "was", "were",
  "be", "been", "being", "do", "does", "did", "has", "have", "had",
  "it", "its", "this", "that", "these", "those", "i", "you", "he",
  "she", "we", "they", "my", "your", "his", "her", "our", "their",
  "what", "when", "where", "who", "whom", "which", "why", "how",
  "about", "into", "than", "then", "there", "so", "if", "but", "not",
]);

/**
 * tsquery OR para lenguaje natural (dogfood dic 2026): `plainto` y
 * `websearch` unen TODAS las palabras con &, así que una pregunta como
 * "qué modelos puedo usar con litellm" no matcheaba nada por texto y
 * el híbrido degradaba a vector-only en silencio. Se tokenizea la
 * consulta (conservando acentos), se filtran stopwords y se unen con
 * |. Entrada vacía → "", que como tsquery matchea nada (verificado en
 * PGlite).
 *
 * P2-10: el plegado de acentos NO se hace acá (no hay divergencia
 * JS/Postgres): la rama kw consulta `tsv_fold` (indexado con
 * unaccent) y pliega el tsquery en SQL con el mismo diccionario,
 * `amh_unaccent($2)::tsquery` (ver repository.ts searchRecords /
 * searchRaw). Esta función solo tokeniza y filtra stopwords.
 *
 * Tokens >200 chars se truncan: Postgres falla con "word is too long in
 * tsquery" para lexemas de >2000 chars (hashes, base64, código minificado
 * en transcripts reales), y ese error tiraba la consulta COMPLETA (la rama
 * vector también vivía en el mismo statement) → sin contexto de memoria.
 * Los tokens largos son ruido para el match FTS de todos modos.
 */
const FTS_TOKEN_MAX = 200;
export function buildFtsTsquery(query: string): string {
  const tokens = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0 && !FTS_STOPWORDS.has(t))
    .map((t) => (t.length > FTS_TOKEN_MAX ? t.slice(0, FTS_TOKEN_MAX) : t));
  return tokens.map((t) => `'${t}'`).join(" | ");
}

/**
 * Igual que `buildFtsTsquery` pero SIN comillas: `to_tsquery('english', ...)`
 * pasa cada lexema por el stemmer, y entrecomillar lo desactiva. Los tokens
 * salen de `[^\p{L}\p{N}]+`, así que no pueden formar un operador de tsquery.
 *
 * Sin tokens (query de puras stopwords) devuelve un lexema imposible: una
 * tsquery vacía hace que `to_tsquery` falle por sintaxis. Mismo truncado de
 * tokens largos que `buildFtsTsquery` ("word is too long in tsquery").
 */
export function buildFtsTsqueryEn(query: string): string {
  const tokens = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0 && !FTS_STOPWORDS.has(t))
    .map((t) => (t.length > FTS_TOKEN_MAX ? t.slice(0, FTS_TOKEN_MAX) : t));
  return tokens.length === 0 ? "zzzsinmatchzzz" : tokens.join(" | ");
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
      `SELECT id, agent_id, session_id, source, origin, text, created_at, archived_at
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
      archivedAt: (row.archived_at as Date | null) ?? null,
    };
  }

  async getRawArchiveInfo(id: string): Promise<RawArchiveInfo | null> {
    const res = await this.exec.query<{
      id: string;
      text: string;
      text_sha256: string | null;
      archive_ref: string | null;
      archived_at: Date | null;
    }>(
      `SELECT id, text, text_sha256, archive_ref, archived_at
       FROM raw_entries WHERE id = $1`,
      [id],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      text: r.text,
      textSha256: r.text_sha256,
      archiveRef: r.archive_ref,
      archivedAt: r.archived_at,
    };
  }

  /** Repone el texto de un raw archivado y re-vectoriza la búsqueda. */
  async setRawText(
    id: string,
    text: string,
    embedding: Float32Array,
  ): Promise<void> {
    await this.exec.query(
      `UPDATE raw_entries
       SET text = $2, embedding = $3::vector, archived_at = NULL
       WHERE id = $1`,
      [id, text, vecToSql(embedding)],
    );
  }

  async setEmbedding(
    table: "records" | "topic_tracks" | "raw_entries",
    id: string,
    embedding: Float32Array,
  ): Promise<void> {
    // El nombre de tabla nunca viene de afuera sin validar: el tipo lo acota
    // a tres literales, así que interpolarlo es seguro.
    await this.exec.query(
      `UPDATE ${table} SET embedding = $2::vector WHERE id = $1`,
      [id, vecToSql(embedding)],
    );
  }

  async insertRecord(row: InsertRecordRow): Promise<void> {
    await this.exec.query(
      `INSERT INTO records (id, type, text, keywords, embedding, source, created_by, t_valid)
       VALUES ($1, $2, $3, $4, $5::vector, $6, $7, COALESCE($8::timestamptz, now()))`,
      [
        row.id,
        row.type,
        row.text,
        row.keywords,
        vecToSql(row.embedding),
        row.source,
        row.createdBy,
        row.tValid ?? null,
      ],
    );
  }

  async updateRecordFields(
    id: string,
    f: UpdateRecordFields,
    /** Gap 2.3 fase 2: nuevo event-time de inicio, si se conoce. */
    tValid?: Date | null,
  ): Promise<void> {
    await this.exec.query(
      `UPDATE records
       SET text = COALESCE($2, text),
           type = COALESCE($3, type),
           keywords = COALESCE($4, keywords),
           embedding = COALESCE($5::vector, embedding),
           t_valid = COALESCE($6::timestamptz, t_valid),
           updated_at = now()
       WHERE id = $1`,
      [
        id,
        f.text ?? null,
        f.type ?? null,
        f.keywords ?? null,
        f.embedding ? vecToSql(f.embedding) : null,
        tValid ?? null,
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

  async findSimilarRecords(
    embedding: Float32Array,
    minSim: number,
    limit: number,
  ): Promise<DuplicateCandidate[]> {
    const res = await this.exec.query<{
      id: string;
      sim: number;
      text: string;
      keywords: string[];
      created_at: Date | null;
    }>(
      `SELECT id, 1 - (embedding <=> $1::vector) AS sim, text, keywords, created_at
       FROM records
       WHERE state NOT IN ('debunked', 'superseded')
         AND embedding <=> $1::vector <= $2
       ORDER BY embedding <=> $1::vector
       LIMIT $3`,
      [vecToSql(embedding), 1 - minSim, limit],
    );
    return res.rows.map((r) => ({
      id: r.id,
      similitud: Number(r.sim.toFixed(4)),
      text: r.text,
      keywords: r.keywords,
      createdAt: r.created_at ?? null,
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

  // --- H4: lecturas ---

  async searchRecords(params: SearchParams): Promise<SearchHitRow[]> {
    // M3: defensa en profundidad — el puerto no confía en que el
    // servicio ya validó; los valores se interpolan (el binding de
    // arrays de enum en PGlite no es confiable).
    for (const e of params.estados ?? []) {
      if (!RECORD_STATES.includes(e)) {
        throw new Error(`estado inválido en SearchParams: ${String(e)}`);
      }
    }
    for (const t of params.tipos ?? []) {
      if (!RECORD_TYPES.includes(t)) {
        throw new Error(`tipo inválido en SearchParams: ${String(t)}`);
      }
    }
    // Gap 2.7: decaimiento suave (0..1). 0 = sin factor.
    const recencyWeight = params.recencyWeight ?? 0;
    if (
      !Number.isFinite(recencyWeight) ||
      recencyWeight < 0 ||
      recencyWeight > 1
    ) {
      throw new Error(
        `recencyWeight inválido en SearchParams: ${String(params.recencyWeight)}`,
      );
    }
    // Factor relativo al score: penaliza lo viejo/nunca accedido con una
    // curva exponencial de 30 días. Con weight=0 queda vacío (sin cambio).
    const recencyFactor =
      recencyWeight > 0
        ? ` * (1 - ${recencyWeight} * (1 - exp(-EXTRACT(EPOCH FROM (now() - COALESCE(last_accessed_at, created_at))) / 2592000.0)))`
        : "";

    // 5d (C3/C5): piso y límite solo-vector. Mismo defensa en
    // profundidad que los enums: el puerto no confía en el servicio.
    const minSim = params.minSimilarity ?? DEFAULT_SEARCH_MIN_SIMILARITY;
    if (!Number.isFinite(minSim) || !(minSim > 0 && minSim <= 1)) {
      throw new Error(
        `minSimilarity inválido en SearchParams: ${String(minSim)}`,
      );
    }
    const maxVecOnly = params.maxVectorOnly;
    if (
      maxVecOnly !== undefined &&
      (!Number.isInteger(maxVecOnly) || maxVecOnly < 0)
    ) {
      throw new Error(
        `maxVectorOnly inválido en SearchParams: ${String(maxVecOnly)}`,
      );
    }
    // Filtros dinámicos: estado (default excluye debunked y superseded =
    // solo vigentes) y tipo.
    // Los valores vienen validados contra los enums fijos del dominio
    // (RECORD_STATES/RECORD_TYPES), así que inlinearlos es seguro; el
    // binding de arrays de enum en PGlite no es confiable.
    const conds: string[] = [];
    // Gap 2.3 fase 2: modo temporal. La ventana de validez reemplaza al
    // filtro de vigencia actual (para poder ver lo que era válido antes).
    if (params.asOf) {
      conds.push(
        `t_valid <= $6 AND (t_invalid IS NULL OR t_invalid > $6)`,
      );
      conds.push(`state <> 'debunked'`);
    }
    if (params.estados && params.estados.length > 0) {
      const list = params.estados.map((e) => `'${e}'`).join(", ");
      conds.push(`state IN (${list})`);
    } else if (!params.asOf) {
      // Gap 2.3: `superseded` no es vigente (como `debunked`), pero se puede
      // consultar con el filtro explícito `estados` o con `asOf`.
      conds.push(`state NOT IN ('debunked', 'superseded')`);
    }
    if (params.tipos && params.tipos.length > 0) {
      const list = params.tipos.map((t) => `'${t}'`).join(", ");
      conds.push(`type IN (${list})`);
    }
    const where = conds.join(" AND ");
    // 5d (C5): con maxVectorOnly definido se descartan los hits
    // solo-vector más allá del rank `maxVecOnly` (0 = ninguno).
    // Sin la clave, no se agrega condición (comportamiento histórico).
    const vecOnlyCond =
      maxVecOnly === undefined
        ? "true"
        : `(NOT (en_vec AND NOT en_kw) OR rn_vec_only <= ${maxVecOnly})`;
    const res = await this.exec.query<{
      id: string;
      score: string;
      text: string;
      keywords: string[];
      type: RecordType;
      state: RecordState;
      en_vec: boolean;
      en_kw: boolean;
    }>(
      `WITH vec AS (
         SELECT id, row_number() OVER (ORDER BY embedding <=> $1::vector) AS r,
                true AS en_vec
         FROM records
         WHERE ${where}
           AND embedding <=> $1::vector <= $4
         LIMIT ${RRF_CANDIDATES}
       ),
       kw AS (
         SELECT id, row_number() OVER (
                  ORDER BY ts_rank(tsv_fold, amh_unaccent($2)::tsquery) DESC
                ) AS r,
                true AS en_kw
         FROM records
         WHERE tsv_fold @@ amh_unaccent($2)::tsquery AND ${where}
         LIMIT ${RRF_CANDIDATES}
       ),
       -- 010: segunda rama de texto, con stemming inglés (el hub es
       -- bilingüe: esta NO reemplaza a la anterior).
       kw_en AS (
         SELECT id, row_number() OVER (
                  ORDER BY ts_rank(
                    to_tsvector('english', coalesce(text, '') || ' ' || amh_join_keywords(keywords)),
                    to_tsquery('english', $5)
                  ) DESC
                ) AS r,
                true AS en_kw
         FROM records
         WHERE to_tsvector('english', coalesce(text, '') || ' ' || amh_join_keywords(keywords))
                 @@ to_tsquery('english', $5)
           AND ${where}
         LIMIT ${RRF_CANDIDATES}
       ),
       u AS (
         SELECT id, r, en_vec, false AS en_kw FROM vec
         UNION ALL
         SELECT id, r, false AS en_vec, true AS en_kw FROM kw
         UNION ALL
         SELECT id, r, false AS en_vec, true AS en_kw FROM kw_en
       ),
       fused AS (
         SELECT id, SUM(1.0 / (${RRF_K} + r)) AS score,
                bool_or(en_vec) AS en_vec, bool_or(en_kw) AS en_kw
         FROM u GROUP BY id
       ),
       rank AS (
         SELECT f.id, f.score, f.en_vec, f.en_kw,
                rec.text, rec.keywords, rec.type, rec.state, rec.updated_at,
                rec.created_at, rec.last_accessed_at,
                -- 5d (C5): rank dentro de los solo-vector (para
                -- max_vector_only); tie-break por id = determinista.
                row_number() OVER (
                  PARTITION BY (f.en_vec AND NOT f.en_kw)
                  ORDER BY f.score DESC, f.id
                ) AS rn_vec_only
         FROM fused f JOIN records rec ON rec.id = f.id
       )
       SELECT id, score, text, keywords, type, state, en_vec, en_kw
       FROM rank
       WHERE ${vecOnlyCond}
       -- P2-7: desempate determinista en empates RRF (mismo score).
       -- Gap 2.6: 'disputed' se de-prioriza (×${DISPUTED_RANK_PENALTY}) en el
       -- orden; el score devuelto sigue siendo el RRF puro.
       -- Gap 2.7: decaimiento suave opcional (${recencyWeight}) por
       -- antigüedad/falta de acceso; 0 = factor 1 (sin cambio).
       ORDER BY
         (score * CASE WHEN state = 'disputed' THEN ${DISPUTED_RANK_PENALTY} ELSE 1 END${recencyFactor}) DESC,
         updated_at DESC,
         id
       LIMIT $3`,
      (() => {
        const binds: unknown[] = [
          vecToSql(params.embedding),
          buildFtsTsquery(params.query),
          params.limite,
          1 - minSim,
          buildFtsTsqueryEn(params.query),
        ];
        // $6 solo se referencia en el WHERE si hay asOf.
        if (params.asOf) binds.push(params.asOf);
        return binds;
      })(),
    );
    return res.rows.map((r) => ({
      id: r.id,
      score: Number(r.score),
      text: r.text,
      keywords: r.keywords,
      type: r.type,
      state: r.state,
      // 5d (C5): origen en JS a partir de las banderas de fusión.
      origen: r.en_vec && r.en_kw ? "ambas" : r.en_vec ? "vec" : "fts",
    }));
  }

  async searchRaw(params: SearchParams): Promise<SearchHitRow[]> {
    // 5d (C3/C5): mismos parámetros/piso que searchRecords.
    const minSim = params.minSimilarity ?? DEFAULT_SEARCH_MIN_SIMILARITY;
    if (!Number.isFinite(minSim) || !(minSim > 0 && minSim <= 1)) {
      throw new Error(
        `minSimilarity inválido en SearchParams: ${String(minSim)}`,
      );
    }
    const maxVecOnly = params.maxVectorOnly;
    if (
      maxVecOnly !== undefined &&
      (!Number.isInteger(maxVecOnly) || maxVecOnly < 0)
    ) {
      throw new Error(
        `maxVectorOnly inválido en SearchParams: ${String(maxVecOnly)}`,
      );
    }
    const vecOnlyCond =
      maxVecOnly === undefined
        ? "true"
        : `(NOT (en_vec AND NOT en_kw) OR rn_vec_only <= ${maxVecOnly})`;
    const res = await this.exec.query<{
      id: string;
      score: string;
      text: string;
      en_vec: boolean;
      en_kw: boolean;
    }>(
      `WITH vec AS (
         SELECT id, row_number() OVER (ORDER BY embedding <=> $1::vector) AS r,
                true AS en_vec
         FROM raw_entries
         WHERE embedding <=> $1::vector <= $4
         LIMIT ${RRF_CANDIDATES}
       ),
       kw AS (
         SELECT id, row_number() OVER (
                  ORDER BY ts_rank(tsv_fold, amh_unaccent($2)::tsquery) DESC
                ) AS r,
                true AS en_kw
         FROM raw_entries
         WHERE tsv_fold @@ amh_unaccent($2)::tsquery
         LIMIT ${RRF_CANDIDATES}
       ),
       -- 010: rama con stemming inglés (convive con la de simple).
       kw_en AS (
         SELECT id, row_number() OVER (
                  ORDER BY ts_rank(
                    to_tsvector('english', coalesce(text, '')),
                    to_tsquery('english', $5)
                  ) DESC
                ) AS r,
                true AS en_kw
         FROM raw_entries
         WHERE to_tsvector('english', coalesce(text, ''))
                 @@ to_tsquery('english', $5)
         LIMIT ${RRF_CANDIDATES}
       ),
       u AS (
         SELECT id, r, en_vec, false AS en_kw FROM vec
         UNION ALL
         SELECT id, r, false AS en_vec, true AS en_kw FROM kw
         UNION ALL
         SELECT id, r, false AS en_vec, true AS en_kw FROM kw_en
       ),
       fused AS (
         SELECT id, SUM(1.0 / (${RRF_K} + r)) AS score,
                bool_or(en_vec) AS en_vec, bool_or(en_kw) AS en_kw
         FROM u GROUP BY id
       ),
       rank AS (
         SELECT f.id, f.score, f.en_vec, f.en_kw, raw.text, raw.created_at,
                row_number() OVER (
                  PARTITION BY (f.en_vec AND NOT f.en_kw)
                  ORDER BY f.score DESC, f.id
                ) AS rn_vec_only
         FROM fused f JOIN raw_entries raw ON raw.id = f.id
       )
       SELECT id, score, text, en_vec, en_kw
       FROM rank
       WHERE ${vecOnlyCond}
       -- P2-7: desempate determinista en empates RRF (mismo score).
       ORDER BY score DESC, created_at DESC, id
       LIMIT $3`,
      [
        vecToSql(params.embedding),
        buildFtsTsquery(params.query),
        params.limite,
        1 - minSim,
        buildFtsTsqueryEn(params.query),
      ],
    );
    return res.rows.map((r) => ({
      id: r.id,
      score: Number(r.score),
      text: r.text,
      keywords: [],
      type: null,
      state: null,
      origen: r.en_vec && r.en_kw ? "ambas" : r.en_vec ? "vec" : "fts",
    }));
  }

  async getProvenance(recordId: string): Promise<string[]> {
    const res = await this.exec.query<{ raw_id: string }>(
      `SELECT raw_id FROM record_sources WHERE record_id = $1
       ORDER BY raw_id`,
      [recordId],
    );
    return res.rows.map((r) => r.raw_id);
  }

  async insertRecordSource(recordId: string, rawId: string): Promise<void> {
    await this.exec.query(
      `INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [recordId, rawId],
    );
  }

  async getProvenanceBatch(recordIds: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (recordIds.length === 0) return map;
    const res = await this.exec.query<{ record_id: string; raw_ids: string[] }>(
      `SELECT record_id, array_agg(raw_id ORDER BY raw_id) AS raw_ids
       FROM record_sources
       WHERE record_id = ANY($1::uuid[])
       GROUP BY record_id`,
      [recordIds],
    );
    for (const r of res.rows) map.set(r.record_id, r.raw_ids);
    return map;
  }

  async getEvidence(recordId: string): Promise<EvidenceItem[]> {
    const res = await this.exec.query<{
      raw_id: string;
      text: string;
      origin: string | null;
      created_at: Date;
    }>(
      `SELECT rs.raw_id, raw.text, raw.origin, raw.created_at
       FROM record_sources rs
       JOIN raw_entries raw ON raw.id = rs.raw_id
       WHERE rs.record_id = $1
       ORDER BY raw.created_at`,
      [recordId],
    );
    return res.rows.map((r) => ({
      rawId: r.raw_id,
      texto: r.text,
      fuente: r.origin,
      fecha: r.created_at,
    }));
  }

  async getRelations(recordId: string): Promise<RelationItem[]> {
    const res = await this.exec.query<{
      kind: RelationItem["kind"];
      other_id: string;
      other_type: RecordType;
      other_state: RecordState;
    }>(
      `SELECT rel.kind,
              CASE WHEN rel.from_id = $1 THEN rel.to_id ELSE rel.from_id END AS other_id,
              other.type AS other_type, other.state AS other_state
       FROM record_relations rel
       JOIN records other
         ON other.id = CASE WHEN rel.from_id = $1 THEN rel.to_id ELSE rel.from_id END
       WHERE rel.from_id = $1 OR rel.to_id = $1
       ORDER BY rel.created_at`,
      [recordId],
    );
    return res.rows.map((r) => ({
      kind: r.kind,
      id: r.other_id,
      tipo: r.other_type,
      estado: r.other_state,
    }));
  }

  async getStateHistory(recordId: string): Promise<StateChangeItem[]> {
    const res = await this.exec.query<{
      from_state: RecordState | null;
      to_state: RecordState;
      actor: string;
      created_at: Date;
      justification: string | null;
    }>(
      `SELECT from_state, to_state, actor, created_at, justification
       FROM record_state_changes
       WHERE record_id = $1
       ORDER BY created_at, id`,
      [recordId],
    );
    return res.rows.map((r) => ({
      de: r.from_state,
      a: r.to_state,
      actor: r.actor,
      fecha: r.created_at,
      justificacion: r.justification,
    }));
  }

  async getFeedbackSummary(recordId: string): Promise<FeedbackSummary> {
    const res = await this.exec.query<{ verdict: string; n: number }>(
      `SELECT verdict, count(*)::int AS n
       FROM feedback WHERE record_id = $1
       GROUP BY verdict`,
      [recordId],
    );
    const summary: FeedbackSummary = { useful: 0, contradicts: 0 };
    for (const r of res.rows) {
      if (r.verdict === "useful") summary.useful = Number(r.n);
      if (r.verdict === "contradicts") summary.contradicts = Number(r.n);
    }
    return summary;
  }

  /** H7: notas de feedback más recientes (ui-spec: “últimas notas”). */
  async getRecentFeedback(
    recordId: string,
    limite: number,
  ): Promise<FeedbackNote[]> {
    const res = await this.exec.query<{
      verdict: FeedbackVerdict;
      note: string | null;
      agent_id: string;
      created_at: Date;
    }>(
      `SELECT verdict, note, agent_id, created_at
       FROM feedback WHERE record_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [recordId, limite],
    );
    return res.rows.map((r) => ({
      fecha: r.created_at,
      agente: r.agent_id,
      veredicto: r.verdict,
      nota: r.note,
    }));
  }

  async listTracks(): Promise<TrackSummary[]> {
    const res = await this.exec.query<{
      id: string;
      title: string;
      summary: string;
      updated_at: Date;
      evidencia_count: number;
    }>(
      `SELECT tt.id, tt.title, tt.summary, tt.updated_at,
              (SELECT count(*)::int FROM track_evidence te
                WHERE te.track_id = tt.id) AS evidencia_count
       FROM topic_tracks tt ORDER BY tt.updated_at DESC`,
    );
    return res.rows.map((r) => ({
      id: r.id,
      titulo: r.title,
      resumen: r.summary,
      actualizadoEn: r.updated_at,
      evidenciaCount: Number(r.evidencia_count),
    }));
  }

  async getTrack(id: string): Promise<TrackDetail | null> {
    const res = await this.exec.query<{
      id: string;
      title: string;
      summary: string;
      narrative: string;
      updated_at: Date;
    }>(
      `SELECT id, title, summary, narrative, updated_at
       FROM topic_tracks WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) return null;
    const ev = await this.exec.query<{
      record_id: string;
      type: RecordType;
      state: RecordState;
    }>(
      `SELECT te.record_id, rec.type, rec.state
       FROM track_evidence te JOIN records rec ON rec.id = te.record_id
       WHERE te.track_id = $1
       ORDER BY te.record_id`,
      [id],
    );
    return {
      id: row.id,
      titulo: row.title,
      resumen: row.summary,
      actualizadoEn: row.updated_at,
      evidenciaCount: ev.rows.length,
      narrativa: row.narrative,
      evidencia: ev.rows.map((r) => ({
        recordId: r.record_id,
        tipo: r.type,
        estado: r.state,
      })),
    };
  }

  async getProfile(): Promise<ProfileView | null> {
    const res = await this.exec.query<{
      content: string;
      version: number;
      updated_at: Date;
    }>(`SELECT content, version, updated_at FROM profile WHERE id = 1`);
    const row = res.rows[0];
    if (!row) return null;
    return {
      version: Number(row.version),
      contenido: row.content,
      actualizadoEn: row.updated_at,
    };
  }

  /** H7: listado filtrado de records (UI solo lectura). No vectoriza. */
  async listRecords(filters: ListRecordsFilters): Promise<RecordRow[]> {
    // Defensa en profundidad (igual que searchRecords): los enums se
    // validan contra las constantes del dominio antes de interpolarse.
    for (const e of filters.estados ?? []) {
      if (!RECORD_STATES.includes(e)) {
        throw new Error(`estado inválido en ListRecordsFilters: ${String(e)}`);
      }
    }
    for (const t of filters.tipos ?? []) {
      if (!RECORD_TYPES.includes(t)) {
        throw new Error(`tipo inválido en ListRecordsFilters: ${String(t)}`);
      }
    }
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filters.estados && filters.estados.length > 0) {
      const list = filters.estados.map((e) => `'${e}'`).join(", ");
      conds.push(`state IN (${list})`);
    } else {
      // ui-spec: `debunked`/`superseded` solo se muestran con filtro
      // explícito (por defecto, vigentes). Sin filtro de estado, se excluyen
      // ambos (P1 review H7 + gap 2.3).
      conds.push(`state NOT IN ('debunked', 'superseded')`);
    }
    if (filters.tipos && filters.tipos.length > 0) {
      const list = filters.tipos.map((t) => `'${t}'`).join(", ");
      conds.push(`type IN (${list})`);
    }
    if (filters.q) {
      // Subcadena case-insensitive: se escapan los comodines LIKE y el
      // valor se bind-ea (la entrada del usuario nunca se interpola).
      // Nota: ILIKE '%…%' no usa índice de texto; aceptable al tamaño de
      // v1 (la búsqueda seria es la híbrida RRF de `search`).
      params.push(`%${escapeLike(filters.q)}%`);
      conds.push(`text ILIKE $${params.length}`);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const orderBy =
      filters.orden === "creado" ? "created_at DESC" : "updated_at DESC";
    params.push(filters.limite);
    const res = await this.exec.query<RecordRow & Record<string, unknown>>(
      `${RECORD_SELECT} FROM records ${where}
       ORDER BY ${orderBy} LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapRecordRow);
  }

  /** H7: records que citan un raw como evidencia (provenance inversa). */
  async getRecordsCitingRaw(rawId: string): Promise<RecordRow[]> {
    const res = await this.exec.query<RecordRow & Record<string, unknown>>(
      `${RECORD_SELECT}
       FROM records
       JOIN record_sources rs ON rs.record_id = records.id
       WHERE rs.raw_id = $1
       ORDER BY records.updated_at DESC`,
      [rawId],
    );
    return res.rows.map(mapRecordRow);
  }

  /** H7: tracks que citan un record como evidencia (track_evidence inverso). */
  async getTracksForRecord(recordId: string): Promise<TrackSummary[]> {
    const res = await this.exec.query<{
      id: string;
      title: string;
      summary: string;
      updated_at: Date;
      evidencia_count: number;
    }>(
      `SELECT tt.id, tt.title, tt.summary, tt.updated_at,
              (SELECT count(*)::int FROM track_evidence te2
                WHERE te2.track_id = tt.id) AS evidencia_count
       FROM topic_tracks tt
       JOIN track_evidence te ON te.track_id = tt.id
       WHERE te.record_id = $1
       ORDER BY tt.updated_at DESC`,
      [recordId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      titulo: r.title,
      resumen: r.summary,
      actualizadoEn: r.updated_at,
      evidenciaCount: Number(r.evidencia_count),
    }));
  }

  // --- H5: estados, feedback y revisión ---

  async touchRecords(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.exec.query(
      `UPDATE records
       SET access_count = access_count + 1, last_accessed_at = now()
       WHERE id = ANY($1::uuid[])`,
      [ids],
    );
  }

  async updateRecordState(
    id: string,
    state: RecordState,
    opts: { tInvalid?: Date | null } = {},
  ): Promise<void> {
    // Gap 2.3 fase 2: al pasar a `superseded` se cierra el intervalo de
    // validez (t_invalid, event-time del reemplazo); al salir de
    // `superseded` (reactivación) se reabre (NULL).
    await this.exec.query(
      `UPDATE records
       SET state = $2,
           updated_at = now(),
           t_invalid = CASE
             WHEN $2::record_state = 'superseded'
               THEN COALESCE($3::timestamptz, now())
             ELSE NULL
           END
       WHERE id = $1`,
      [id, state, opts.tInvalid ?? null],
    );
  }

  async updateRecordType(id: string, type: RecordType): Promise<void> {
    if (!RECORD_TYPES.includes(type)) {
      throw new Error(`tipo inválido: ${type}`);
    }
    await this.exec.query(
      `UPDATE records SET type = $2, updated_at = now() WHERE id = $1`,
      [id, type],
    );
  }

  async insertRelation(row: InsertRelationRow): Promise<void> {
    await this.exec.query(
      `INSERT INTO record_relations (id, from_id, to_id, kind, note)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (from_id, to_id, kind) DO NOTHING`,
      [row.id, row.fromId, row.toId, row.kind, row.note],
    );
  }

  async hasRelation(
    fromId: string,
    toId: string,
    kind: RelationKind,
  ): Promise<boolean> {
    const res = await this.exec.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM record_relations
       WHERE from_id = $1 AND to_id = $2 AND kind = $3`,
      [fromId, toId, kind],
    );
    return Number(res.rows[0].n) > 0;
  }

  async insertFeedback(row: InsertFeedbackRow): Promise<void> {
    await this.exec.query(
      `INSERT INTO feedback (id, record_id, target_record_id, verdict, note, agent_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        row.id,
        row.recordId,
        row.targetRecordId,
        row.verdict,
        row.note,
        row.agentId,
      ],
    );
  }

  async insertReviewItem(row: InsertReviewItemRow): Promise<void> {
    await this.exec.query(
      `INSERT INTO review_items (id, kind, record_ids, payload, confidence)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        row.id,
        row.kind,
        row.recordIds,
        JSON.stringify(row.payload),
        row.confidence,
      ],
    );
  }

  async getReviewItem(id: string): Promise<ReviewItemRow | null> {
    const res = await this.exec.query<ReviewItemDbRow>(
      `${REVIEW_SELECT} WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row ? mapReviewItem(row) : null;
  }

  async listReviewItems(
    status: ReviewStatus,
    limit: number,
  ): Promise<ReviewItemRow[]> {
    const res = await this.exec.query<ReviewItemDbRow>(
      `${REVIEW_SELECT} WHERE status = $1 ORDER BY created_at DESC LIMIT $2`,
      [status, limit],
    );
    return res.rows.map(mapReviewItem);
  }

  async countReviewItems(status: ReviewStatus): Promise<number> {
    const res = await this.exec.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM review_items WHERE status = $1`,
      [status],
    );
    return Number(res.rows[0].n);
  }

  async countPendingRaws(): Promise<number> {
    const res = await this.exec.query<{ n: number }>(`SELECT count(*)::int AS n
       FROM raw_entries r
       WHERE NOT EXISTS (
         SELECT 1 FROM curator_state cs
         WHERE cs.key = 'watermark'
           AND (r.created_at, r.id) <=
             ((cs.value->>'at')::timestamptz, (cs.value->>'id')::uuid)
       )`);
    return Number(res.rows[0].n);
  }

  async getStats(): Promise<MemoryStats> {
    const res = await this.exec.query<{
      raws: number;
      raws_pending: number;
      records: number;
      tracks: number;
      review_pending: number;
      profile_version: number | null;
      last_raw: Date | null;
      last_record: Date | null;
    }>(
      `SELECT
         (SELECT count(*) FROM raw_entries)::int AS raws,
         (SELECT count(*) FROM raw_entries r
          WHERE NOT EXISTS (
            SELECT 1 FROM curator_state cs
            WHERE cs.key = 'watermark'
              AND (r.created_at, r.id) <=
                ((cs.value->>'at')::timestamptz, (cs.value->>'id')::uuid)
          ))::int AS raws_pending,
         (SELECT count(*) FROM records)::int AS records,
         (SELECT count(*) FROM topic_tracks)::int AS tracks,
         (SELECT count(*) FROM review_items WHERE status = 'pending')::int AS review_pending,
         (SELECT version FROM profile WHERE id = 1) AS profile_version,
         (SELECT max(created_at) FROM raw_entries) AS last_raw,
         (SELECT max(updated_at) FROM records) AS last_record`,
    );
    const r = res.rows[0];
    return {
      raws: Number(r.raws),
      pendingRaws: Number(r.raws_pending),
      records: Number(r.records),
      tracks: Number(r.tracks),
      reviewPending: Number(r.review_pending),
      profileVersion: r.profile_version === null ? null : Number(r.profile_version),
      lastRawAt: r.last_raw,
      lastRecordAt: r.last_record,
    };
  }

  async hasPendingReviewItem(
    recordId: string,
    kind: ReviewKind,
  ): Promise<boolean> {
    const res = await this.exec.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM review_items
       WHERE kind = $1 AND status = 'pending' AND $2 = ANY(record_ids)`,
      [kind, recordId],
    );
    return Number(res.rows[0].n) > 0;
  }

  async resolveReviewItemIfPending(
    row: ResolveReviewItemRow,
  ): Promise<boolean> {
    const res = await this.exec.query<{ id: string }>(
      `UPDATE review_items
       SET status = $2, resolved_at = now(), resolved_by = $3, resolution_note = $4
       WHERE id = $1 AND status = 'pending'
       RETURNING id`,
      [row.id, row.status, row.resolvedBy, row.note],
    );
    return (res.rows[0]?.id ?? null) !== null;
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

const REVIEW_SELECT = `SELECT id, kind, status, record_ids, payload,
                              confidence, created_at, resolved_at,
                              resolved_by, resolution_note
                       FROM review_items`;

interface ReviewItemDbRow {
  id: string;
  kind: ReviewKind;
  status: ReviewStatus;
  record_ids: string[];
  payload: ReviewPayload | string;
  confidence: string | number | null;
  created_at: Date;
  resolved_at: Date | null;
  resolved_by: string | null;
  resolution_note: string | null;
}

function mapReviewItem(row: ReviewItemDbRow): ReviewItemRow {
  // PGlite puede devolver jsonb como string ya parseado o como texto.
  const payload =
    typeof row.payload === "string"
      ? (JSON.parse(row.payload) as ReviewPayload)
      : row.payload;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    recordIds: row.record_ids,
    payload,
    // confidence es numeric: PG lo devuelve string → número (review H5).
    confidence: row.confidence === null ? null : Number(row.confidence),
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    resolutionNote: row.resolution_note,
  };
}

/** Escapa los comodines de LIKE/ILIKE en texto de usuario (H7). */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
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