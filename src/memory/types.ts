/** Tipos de dominio (P2: el dominio no depende de infraestructura). */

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
  | "superseded"
  | "debunked";

export const RECORD_STATES: readonly RecordState[] = [
  "learning",
  "backed",
  "verified",
  "disputed",
  "superseded",
  "debunked",
] as const;

/**
 * Matriz de transiciones de estado (docs/mcp-contract.md). Datos, no
 * código disperso: H5 (`set_state`) la consume. Reactivar desde
 * `debunked` exige justificación (lo aplica set_state, no la matriz).
 *
 * Gap 2.3 (dic 2026): `superseded` = «reemplazado por uno más nuevo» (no
 * falso). Cualquier estado vigente puede pasar a `superseded` (el curador lo
 * hace en el supersede); desde `superseded` se puede reactivar (si el nuevo
 * resultó falso) o pasar a `debunked`.
 */
export const STATE_TRANSITIONS: Readonly<Record<RecordState, readonly RecordState[]>> = {
  learning: ["backed", "verified", "disputed", "superseded", "debunked"],
  backed: ["learning", "verified", "disputed", "superseded", "debunked"],
  verified: ["learning", "backed", "disputed", "superseded", "debunked"],
  disputed: ["learning", "backed", "verified", "superseded", "debunked"],
  superseded: ["learning", "backed", "verified", "disputed", "debunked"],
  // Corrección de «falso» a «viejo» permitida (el humano re-clasifica).
  debunked: ["learning", "backed", "verified", "disputed", "superseded"],
};

export function isValidTransition(from: RecordState, to: RecordState): boolean {
  if (from === to) return false;
  return STATE_TRANSITIONS[from].includes(to);
}

export type RelationKind =
  | "supports"
  | "contradicts"
  | "supersedes"
  | "merged_into"
  /** Gap 2.8: link ASOCIATIVO (no afirma verdad; vecino temático). */
  | "related";

export type FeedbackVerdict = "useful" | "contradicts";

export const FEEDBACK_VERDICTS: readonly FeedbackVerdict[] = [
  "useful",
  "contradicts",
] as const;

export type ReviewKind =
  | "promotion"
  | "contradiction"
  | "duplicate"
  | "low_confidence"
  | "type";

export const REVIEW_KINDS: readonly ReviewKind[] = [
  "promotion",
  "contradiction",
  "duplicate",
  "low_confidence",
  "type",
] as const;

export type ReviewStatus = "pending" | "accepted" | "dismissed";

export const REVIEW_STATUSES: readonly ReviewStatus[] = [
  "pending",
  "accepted",
  "dismissed",
] as const;

/**
 * Límites de paginación del contrato MCP (docs/mcp-contract.md), en el
 * dominio para que el adaptador MCP (JSON Schema) y los servicios
 * (validación semántica) usen el mismo número.
 */
export const SEARCH_MAX_LIMITE = 50;
export const REVIEW_QUEUE_MAX_LIMITE = 100;

/**
 * Contrato de `review_items.payload` (docs/mcp-contract.md): `resumen`
 * es obligatorio para todo item que cree el sistema.
 */
/**
 * Tipos de acción que un review item puede traer en `accion_sugerida`.
 *
 * FUENTE ÚNICA: el ejecutor (`applyAccionSugerida`) valida contra esta lista
 * y la UI arma su explicación con un mapa exhaustivo sobre `ReviewActionType`
 * — agregar un tipo acá rompe la compilación donde falte implementarlo.
 *
 * - `promotion` → transición de estado del record del item.
 * - `link`      → relación `supports` hacia `record_id`.
 * - `merge`     → relación `merged_into` + unión de proveniencia.
 * - `update`    → el texto del record del item PISA al de `record_id`
 *                 (re-vectoriza) y el del item queda `merged_into`.
 * - `retype`    → cambia el tipo a `tipo_destino`.
 */
export const REVIEW_ACTION_TYPES = [
  "promotion",
  "link",
  "merge",
  "update",
  "retype",
] as const;
export type ReviewActionType = (typeof REVIEW_ACTION_TYPES)[number];

export interface ReviewAction {
  tipo: ReviewActionType;
  record_id?: string;
  estado?: RecordState;
  /** Destino de una acción `retype` (H6). */
  tipo_destino?: RecordType;
}

export interface ReviewPayload {
  resumen: string;
  evidencia?: Record<string, unknown>;
  accion_sugerida?: ReviewAction;
}

export interface ReviewItemRow {
  id: string;
  kind: ReviewKind;
  status: ReviewStatus;
  recordIds: string[];
  payload: ReviewPayload;
  confidence: number | null;
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
}

export interface RecordRow {
  id: string;
  type: RecordType;
  state: RecordState;
  text: string;
  keywords: string[];
  source: string | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RawEntryRow {
  id: string;
  agentId: string | null;
  sessionId: string | null;
  source: string | null;
  origin: string | null;
  /** Vacío si el texto está archivado (`archivedAt` no nulo). */
  text: string;
  createdAt: Date;
  /** Fecha en la que el texto se movió al archivo (null = presente). */
  archivedAt: Date | null;
}

/** Estado de archivo de un raw (para restaurarlo). */
export interface RawArchiveInfo {
  id: string;
  text: string;
  textSha256: string | null;
  archiveRef: string | null;
  archivedAt: Date | null;
}

/** Serializa un vector a literal pgvector. */
export function vecToSql(v: Float32Array): string {
  return `[${Array.from(v).join(",")}]`;
}

// --- H4: lecturas (docs/mcp-contract.md §Lectura) ---

/** Relación asociada a un hit de search (D9: la otra cara del gap). */
export interface HitRelation {
  kind: RelationKind;
  id: string;
  estado: RecordState;
}

/**
 * 5d (C5): de qué rama salió el hit en la fusión RRF.
 * `vec` = solo similitud vectorial; `fts` = solo match de texto;
 * `ambas` = las dos ramas.
 */
export type SearchOrigin = "vec" | "fts" | "ambas";

/** Hit de `search` (capa records o raw). */
export interface SearchHit {
  id: string;
  capa: "records" | "raw";
  tipo: RecordType | null;
  estado: RecordState | null;
  score: number;
  /** De dónde salió el hit en la fusión RRF (5d, aditivo). */
  origen: SearchOrigin;
  /**
   * Score del cross-encoder cuando `config.search.rerank.enabled` está activo
   * (mayor = más relevante, sin normalizar). Ausente si no se re-puntuó: el
   * orden es el de RRF. Es el dato que explica por qué un hit subió o bajó.
   */
  rerank_score?: number;
  texto: string;
  keywords: string[];
  provenance: string[];
  relaciones: HitRelation[];
}

export interface EvidenceItem {
  rawId: string;
  texto: string;
  fuente: string | null;
  fecha: Date;
}

export interface RelationItem {
  kind: RelationKind;
  id: string;
  tipo: RecordType;
  estado: RecordState;
}

export interface StateChangeItem {
  de: RecordState | null;
  a: RecordState;
  actor: string;
  fecha: Date;
  /** Justificación auditada de la transición (D9); null si no hay. */
  justificacion: string | null;
}

export interface FeedbackSummary {
  useful: number;
  contradicts: number;
}

/** Contadores de la pirámide (dashboard `/ui/estado` y onboarding). */
export interface MemoryStats {
  raws: number;
  /** Raws posteriores al watermark del curador (sin destilar aún). */
  pendingRaws: number;
  records: number;
  tracks: number;
  reviewPending: number;
  profileVersion: number | null;
  lastRawAt: Date | null;
  lastRecordAt: Date | null;
}

/** Nota de feedback reciente (ui-spec: “últimas notas” del record). */
export interface FeedbackNote {
  fecha: Date;
  agente: string;
  veredicto: "useful" | "contradicts";
  nota: string | null;
}

/** Output de `get`: record completo con provenance descendente. */
export interface RecordDetail {
  id: string;
  tipo: RecordType;
  estado: RecordState;
  texto: string;
  keywords: string[];
  creadoPor: string | null;
  creadoEn: Date;
  actualizadoEn: Date;
  evidencia: EvidenceItem[];
  relaciones: RelationItem[];
  historialEstados: StateChangeItem[];
  feedbackResumen: FeedbackSummary;
}

export interface TrackSummary {
  id: string;
  titulo: string;
  resumen: string;
  actualizadoEn: Date;
  /** Cantidad de records citados como evidencia (track_evidence). */
  evidenciaCount: number;
}

export interface TrackEvidenceItem {
  recordId: string;
  tipo: RecordType;
  estado: RecordState;
}

/** Output de `read` con destino track. */
export interface TrackDetail extends TrackSummary {
  narrativa: string;
  evidencia: TrackEvidenceItem[];
}

/** Output de `read` con destino profile. */
export interface ProfileView {
  version: number;
  contenido: string;
  actualizadoEn: Date;
}