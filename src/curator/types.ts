// H6: contratos del curador (D6/D12/D13, docs/curator.md).
//
// Dos providers detrás de interfaces (regla anti-dependencia):
// - DecisionProvider: decisiones tipadas + confianza calibrada (Jev).
// - CuratorLLMProvider: solo tareas generativas (OpenAI-compatible).
import type { RecordState, RecordType } from "../memory/types.js";

// --- DecisionProvider (Jev) ---

export type DecisionQuestion =
  | { kind: "duplicate"; a: string; b: string }
  | { kind: "contradiction"; a: string; b: string }
  | { kind: "corroboration"; record: string; evidence: string[] }
  | { kind: "type"; text: string };

export type DuplicateAction = "store" | "skip" | "update" | "merge";

export interface Decision {
  /** ¿Son duplicados / se contradicen / se corroboran? */
  yes: boolean;
  /** Acción sugerida (solo preguntas duplicate/contradiction). */
  action?: DuplicateAction;
  /** Confianza calibrada 0..1 (se compara con thresholds de config). */
  confidence: number;
  /** Tipo propuesto (solo pregunta type). */
  type?: RecordType;
  /** Texto libre opcional (va a la evidencia de review_items). */
  reason?: string;
}

/** Kinds de dictamen auditados en `curator_decisions` (migración 005). */
export type CuratorDecisionKind =
  | "duplicate"
  | "contradiction"
  | "corroboration"
  | "type";

/**
 * Fila de auditoría de un dictamen (P2-8): una por cada llamada a
 * DecisionProvider, incluido el `skip` de confianza alta (que hoy era el
 * único descarte sin rastro). Se inserta dentro de la misma tx que
 * aplica la acción.
 */
export interface CuratorDecisionRow {
  id: string;
  jobId: string;
  kind: CuratorDecisionKind;
  /** Texto de la pregunta (lado A; en corroboration es el record). */
  a: string | null;
  /** Texto comparado (lado B; null en preguntas de tipo). */
  b: string | null;
  /** El `Decision` completo (yes/action/confidence/type/reason). */
  answer: Decision;
  confidence: number | null;
  /** Quién dictaminó (DecisionProvider.id: http:… | typesafe:… | mock). */
  provider: string | null;
  /** Umbrales high/low VIGENTES al decidir (config puede cambiar). */
  thresholds: DecisionThresholds | null;
  recordIds: string[];
  rawIds: string[];
}

export interface DecisionProvider {
  readonly id: string;
  /**
   * `opts.signal` permite abortar cooperativamente una corrida (timeout de
   * `run_curator`). Los providers HTTP lo combinan con su propio timeout;
   * los mocks lo ignoran salvo que el test lo exercise.
   */
  decide(
    question: DecisionQuestion,
    opts?: ProviderCallOptions,
  ): Promise<Decision>;
  /**
   * Opcional: los TRES dictámenes sobre el mismo par (duplicado,
   * contradicción, corroboración) en UNA sola llamada.
   *
   * Motivo (medido en E2E): en un hub personal el corpus es homogéneo —380 de
   * 440 records tenían un vecino con similitud ≥0,60— así que la cascada de 3
   * dictámenes se paga siempre: 2,6 llamadas por record. TypeSafe acepta
   * varias preguntas por request; con esto son 3× menos llamadas con el mismo
   * juicio. Los providers que no lo implementan caen al camino secuencial.
   */
  decideTriplet?(
    pair: { nueva: string; existente: string },
    opts?: ProviderCallOptions,
  ): Promise<{
    duplicate: Decision;
    contradiction: Decision;
    corroboration: Decision;
  }>;
}

/** Opciones de llamada a un provider (aborto cooperativo + probes). */
export interface ProviderCallOptions {
  signal?: AbortSignal;
  /**
   * Solo probes: no seguir redirects (3xx → error). Default "follow"
   * (el comportamiento de la curaduría no cambia).
   */
  redirect?: "follow" | "manual" | "error";
  /** Solo probes: cap de lectura del body en bytes. Default sin cap. */
  maxBytes?: number;
}

// --- CuratorLLMProvider (generativo) ---

/** Record candidato que devuelve la destilación (etapa 4). */
export interface DistilledRecord {
  texto: string;
  tipo: RecordType;
  keywords: string[];
  /** Provenance obligatoria: raw_ids reales del lote (curator.md). */
  raw_ids: string[];
  accion: DuplicateAction;
  target_id: string | null;
}

export interface TrackProposal {
  /** Id de track existente a actualizar; null = crear uno nuevo. */
  id: string | null;
  titulo: string;
  resumen: string;
  narrativa: string;
  record_ids: string[];
}

/**
 * Record tal como entra a las etapas generativas 7–8 (P2-11): con
 * `state` para que el prompt sepa qué es tentativo (`learning`) y qué
 * está confirmado (`backed`/`verified`). La capa narrativa recibe solo
 * `learning|backed|verified` (gate de CURATOR_NARRATIVE_STATES en
 * CuratorStore.listRecordsForCurator): `disputed` no se afirma y
 * `debunked` ya está fuera.
 */
export interface CuratorRecordInput {
  id: string;
  text: string;
  type: RecordType;
  state: RecordState;
}

export interface CuratorLLMProvider {
  readonly id: string;
  /** Etapa 4: raw → records tipados con provenance. */
  distill(
    batch: { id: string; text: string }[],
    opts?: ProviderCallOptions,
  ): Promise<DistilledRecord[]>;
  /** Etapa 7: consolidar records en topic tracks (≤20). */
  consolidateTracks(
    records: CuratorRecordInput[],
    existing: { id: string; titulo: string; resumen: string }[],
    opts?: ProviderCallOptions,
  ): Promise<TrackProposal[]>;
  /** Etapa 8: refrescar profile bajo budget. */
  refreshProfile(
    current: string | null,
    records: CuratorRecordInput[],
    opts?: ProviderCallOptions,
  ): Promise<string>;
}

// --- Umbrales y resumen de corrida ---

export interface DecisionThresholds {
  high: number;
  low: number;
}

/** Resumen de salida de `run_curator` (contrato MCP). */
export interface CuratorSummary {
  raw_procesados: number;
  records_creados: number;
  records_actualizados: number;
  transiciones_estado: number;
  tracks_actualizados: number;
  profile_refrescado: boolean;
  review_items_creados: number;
}

export const CURATOR_TASKS = [
  "destilar",
  "reconciliar",
  "tracks",
  "profile",
  "estados",
] as const;
export type CuratorTask = (typeof CURATOR_TASKS)[number];

/**
 * Tope del `batch_size` de `run_curator` (review post-fix P2: evita
 * publicar `max` = MAX_SAFE_INTEGER en el schema). El pipeline solo
 * exige entero >= 1; el tope lo agrega el borde MCP.
 */
export const CURATOR_MAX_BATCH_SIZE = 1000;

/**
 * Timeout máximo de una corrida de `run_curator` (24 h). `config.curator.
 * timeout_ms` debe ser entero en `0..CURATOR_MAX_TIMEOUT_MS`; `0` desactiva
 * el timeout (comportamiento histórico).
 */
export const CURATOR_MAX_TIMEOUT_MS = 86_400_000;

/**
 * Timeout por defecto de una corrida (`config.curator.timeout_ms`), 30 min.
 *
 * Antes el default era `0` = sin timeout: si el provider se ponía lento,
 * la corrida no tenía techo. Con el pipeline en dos fases la tx ya no se
 * mantiene abierta durante las llamadas de red, pero la corrida entera
 * puede seguir colgada si el LLM responde lento en cada lote. 30 min es
 * suficiente para drenar un backlog nocturno normal y, como el watermark
 * commitea por lote, un timeout es siempre reanudable en la corrida
 * siguiente (no se pierde progreso). `0` sigue siendo válido para
 * desactivarlo explícitamente.
 */
export const DEFAULT_CURATOR_TIMEOUT_MS = 30 * 60 * 1000;