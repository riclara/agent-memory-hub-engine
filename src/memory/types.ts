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
  | "debunked";

export const RECORD_STATES: readonly RecordState[] = [
  "learning",
  "backed",
  "verified",
  "disputed",
  "debunked",
] as const;

/**
 * Matriz de transiciones de estado (docs/mcp-contract.md). Datos, no
 * código disperso: H5 (`set_state`) la consume. Reactivar desde
 * `debunked` exige justificación (lo aplica set_state, no la matriz).
 */
export const STATE_TRANSITIONS: Readonly<Record<RecordState, readonly RecordState[]>> = {
  learning: ["backed", "verified", "disputed", "debunked"],
  backed: ["learning", "verified", "disputed", "debunked"],
  verified: ["learning", "backed", "disputed", "debunked"],
  disputed: ["learning", "backed", "verified", "debunked"],
  debunked: ["learning", "backed", "verified", "disputed"],
};

export function isValidTransition(from: RecordState, to: RecordState): boolean {
  if (from === to) return false;
  return STATE_TRANSITIONS[from].includes(to);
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
  text: string;
  createdAt: Date;
}

/** Serializa un vector a literal pgvector. */
export function vecToSql(v: Float32Array): string {
  return `[${Array.from(v).join(",")}]`;
}