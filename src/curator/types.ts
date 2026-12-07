// H6: contratos del curador (D6/D12/D13, docs/curator.md).
//
// Dos providers detrás de interfaces (regla anti-dependencia):
// - DecisionProvider: decisiones tipadas + confianza calibrada (Jev).
// - CuratorLLMProvider: solo tareas generativas (OpenAI-compatible).
import type { RecordType } from "../memory/types.js";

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

export interface DecisionProvider {
  readonly id: string;
  decide(question: DecisionQuestion): Promise<Decision>;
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

export interface CuratorLLMProvider {
  readonly id: string;
  /** Etapa 4: raw → records tipados con provenance. */
  distill(batch: { id: string; text: string }[]): Promise<DistilledRecord[]>;
  /** Etapa 7: consolidar records en topic tracks (≤20). */
  consolidateTracks(
    records: { id: string; text: string; type: RecordType }[],
    existing: { id: string; titulo: string; resumen: string }[],
  ): Promise<TrackProposal[]>;
  /** Etapa 8: refrescar profile bajo budget. */
  refreshProfile(
    current: string | null,
    records: { id: string; text: string; type: RecordType }[],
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