// H6: contratos del curador (D6/D12/D13, docs/curator.md).
//
// Dos providers detrás de interfaces (regla anti-dependencia):
// - DecisionProvider: decisiones tipadas + confianza calibrada (Jev).
// - CuratorLLMProvider: solo tareas generativas (OpenAI-compatible).
import type { RecordState, RecordType } from "../memory/types.js";

// --- DecisionProvider (Jev) ---

/**
 * Pregunta de dictamen. `a`/`b` son las dos afirmaciones del par (en
 * duplicate/contradiction, `a` = la nueva y `b` = la existente). Los
 * `aFecha`/`bFecha` opcionales (YYYY-MM-DD) dan contexto temporal al
 * provider: sin ellos, las progresiones temporales del corpus («estado tras
 * el rollback» vs «versión nueva adoptada») se dictaminan como contradicción
 * y llenan la cola de revisión humana (dogfood dic 2026).
 */
export type DecisionQuestion =
  | { kind: "duplicate"; a: string; b: string; aFecha?: string; bFecha?: string }
  | { kind: "contradiction"; a: string; b: string; aFecha?: string; bFecha?: string }
  /** ¿La nueva REEMPLAZA a la existente (estado posterior del mismo tema)? */
  | { kind: "supersede"; a: string; b: string; aFecha?: string; bFecha?: string }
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
  | "supersede"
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
   * Opcional: los CUATRO dictámenes sobre el mismo par (duplicado,
   * contradicción, supersede, corroboración) en UNA sola llamada.
   *
   * Motivo (medido en E2E): en un hub personal el corpus es homogéneo —380 de
   * 440 records tenían un vecino con similitud ≥0,60— así que la cascada de
   * dictámenes se paga siempre: ~3 llamadas por record sin esto. TypeSafe
   * acepta varias preguntas por request; con esto es 1 llamada por par con
   * el mismo juicio. Los providers que no lo implementan caen al camino
   * secuencial.
   */
  decideTriplet?(
    pair: {
      nueva: string;
      existente: string;
      /** Fecha (YYYY-MM-DD) del lado nuevo, si se conoce. */
      nuevaFecha?: string;
      /** Fecha (YYYY-MM-DD) del lado existente, si se conoce. */
      existenteFecha?: string;
    },
    opts?: ProviderCallOptions,
  ): Promise<{
    duplicate: Decision;
    contradiction: Decision;
    corroboration: Decision;
    supersede: Decision;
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

/**
 * Record existente que se pasa al destilador como contexto de memoria
 * (causa raíz dic 2026: el destilador no veía la memoria y re-destilaba
 * lo ya cubierto sesión tras sesión). El destilador usa `id` como
 * `target_id` cuando marca `skip`/`merge`/`update`.
 */
export interface DistillContextRecord {
  id: string;
  texto: string;
  tipo: RecordType | null;
  state: RecordState | null;
}

/**
 * Decisión de grounding por candidato (etapa 4b de la destilación
 * progresiva): `indice` 0-based sobre el array de candidatos que se pasó a
 * `ground`. `target_id` debe ser un id del contexto; el pipeline lo valida
 * y degrada a "store" si no lo es (prohibido inventar ids).
 */
export interface GroundDecision {
  indice: number;
  accion: DuplicateAction;
  target_id: string | null;
}

/**
 * Track con texto completo: unidad del contexto dirigido de la consolidación
 * incremental de tracks (etapa 7 v2, dic 2026). El mismo patrón que
 * `DistillContextRecord` en 4b: el LLM juzga cada record nuevo contra SU
 * vecindario de tracks (top-K por embedding), no contra los 20 completos.
 */
export interface TrackContextRecord {
  id: string;
  titulo: string;
  resumen: string;
  narrativa: string;
}

/**
 * Dictamen por record de la consolidación incremental de tracks (etapa 7
 * v2): `indice` 0-based sobre el array de records que se pasó a
 * `groundTracks`. `track_id` debe ser un id del contexto cuando la acción
 * es "update"; el pipeline lo valida y degrada a "skip" si no lo es
 * (prohibido inventar ids — misma regla que 4b).
 */
export interface TrackDictamen {
  indice: number;
  accion: "update" | "create" | "skip";
  track_id: string | null;
  titulo: string;
  resumen: string;
  narrativa: string;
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
  /**
   * Etapa 4a (destilación progresiva): raw → records candidatos tipados con
   * provenance. SIN contexto de memoria: la extracción no ve lo ya curado;
   * el matching contra la memoria lo hace `ground` (etapa 4b) con contexto
   * dirigido por candidato. Antes el lote llevaba `existing` (hasta 25
   * records completos): el contexto dominaba el prompt (medido: 29–41 KB vs
   * 24 KB de raws) y crecía con la memoria.
   */
  distill(
    batch: { id: string; text: string }[],
    opts?: ProviderCallOptions,
  ): Promise<DistilledRecord[]>;
  /**
   * Etapa 4b (destilación progresiva): para los candidatos extraídos de un
   * raw, decidir store/skip/merge/update contra los records YA curados
   * relacionados (`context`: el vecindario dirigido de cada candidato, top-N
   * con texto completo). El contexto es por ítem: acotado por N, no por el
   * tamaño de la memoria — es lo que hace sostenible la curación en el
   * tiempo.
   */
  ground(
    candidates: {
      texto: string;
      tipo: RecordType | null;
      keywords: string[];
    }[],
    context: DistillContextRecord[],
    opts?: ProviderCallOptions,
  ): Promise<GroundDecision[]>;
  /**
   * Etapa 7 v2 (consolidación incremental de tracks, dic 2026): para cada
   * record NUEVO desde el último checkpoint, decidir update/create/skip
   * contra los tracks YA curados relacionados (`context`: el vecindario
   * dirigido por embedding, top-K con texto completo). Reemplaza a
   * `consolidateTracks` (monolítico: 100 records + los 20 tracks en una
   * sola llamada — payloads de 50–85 KB que con un reasoning model
   * superaban el timeout HTTP). Mismo patrón que `ground` (4b).
   */
  groundTracks(
    candidates: {
      texto: string;
      tipo: RecordType | null;
      state: string;
    }[],
    context: TrackContextRecord[],
    opts?: ProviderCallOptions,
  ): Promise<TrackDictamen[]>;
  /**
   * Gap 2.2 (dic 2026): verificación de FIDELIDAD record↔raw. Dado el
   * material del lote y los records ya destilados (post-grounding), decide
   * por índice si cada record se sigue del material citado (sin inventar ni
   * distorsionar). Una sola llamada por lote (no por record): barato.
   *
   * Opcional: los providers que no lo implementan no verifican
   * (retrocompatible). Lo no-fiel NO se descarta: entra como `learning` y va
   * a revisión (preferimos ruido revisable a perder información).
   */
  verificarFidelidad?(
    material: { id: string; text: string }[],
    records: { texto: string; raw_ids: string[] }[],
    opts?: ProviderCallOptions,
  ): Promise<FidelityVerdict[]>;
  /**
   * Etapa 8 v2 (profile a partir de tracks, dic 2026): REVISA el profile
   * existente a la luz de los tracks (capa media) + records frescos, bajo
   * presupuesto de largo. No regenera desde cero (NapMem: "each refresh
   * revises the existing profile under a length budget").
   */
  refreshProfile(
    current: string | null,
    tracks: { titulo: string; resumen: string }[],
    records: CuratorRecordInput[],
    opts?: ProviderCallOptions,
    maxChars?: number,
  ): Promise<string>;
}

/** Veredicto de fidelidad de un record contra su material citado. */
export interface FidelityVerdict {
  /** Índice en la lista `records` que se verificó. */
  indice: number;
  /** true si TODO lo que afirma el record se sigue del material. */
  fiel: boolean;
  /** Confianza 0..1 del veredicto. */
  confidence: number;
  /** Motivo breve (qué dato se inventó/distorsionó), si aplica. */
  motivo?: string;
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
 * Tareas del bucle de lotes (generan records): lo que drena el backlog de
 * raws. Es la corrida "completa" cuando no se filtran tareas.
 */
export const BATCH_TASKS: readonly CuratorTask[] = ["destilar", "reconciliar"];

/**
 * Tareas narrativas (tracks + profile + estados): baratas, gateadas por
 * novedad (`last_tracks_at`/`last_profile_at`). El scheduler puede correrlas
 * en una corrida aparte (cron propio) para que el profile se refresque
 * aunque el backlog de destilado tarde varias corridas en drenar.
 */
export const NARRATIVE_TASKS: readonly CuratorTask[] = [
  "estados",
  "tracks",
  "profile",
];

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