// H5: `set_state` — transiciones epistémicas con matriz (D9) y
// auditoría obligatoria. Aislado de MemoryService para no engordarlo.
//
// Concurrencia (review H5, P0-1): la lectura del record y TODA la
// validación ocurren DENTRO de la transacción. PGlite serializa
// queries, pero no el patrón read-modify-write del servicio: leyendo
// afuera, dos transiciones concurrentes sobre el mismo record auditarían
// ambas desde el estado viejo (auditoría inconsistente en H6/H8).
import { ToolError } from "./errors.js";
import { guard } from "./guard.js";
import type { MemoryRepository } from "./repository.js";
import {
  isValidTransition,
  RECORD_STATES,
  type RecordState,
} from "./types.js";
import { isUuid } from "./uuid.js";

export interface SetStateInput {
  id: string;
  estado: string;
  justificacion: string;
}

export interface SetStateResult {
  id: string;
  estado_anterior: RecordState;
  estado: RecordState;
}

/**
 * Reglas:
 * - id con formato uuid → `validation` (si no, PG lanzaría error de
 *   sintaxis que se mapearía a `internal`).
 * - estado destino válido → `validation`.
 * - justificación no vacía (obligatoria siempre; reactivar desde
 *   `debunked` la exige el contrato, y acá ya es universal).
 * - record existe (leído dentro de la tx) → `not_found`.
 * - transición permitida por la matriz, evaluada contra el estado
 *   DENTRO de la tx → si no, `invalid_transition`.
 * - actualizar estado + auditoría en la misma transacción.
 */
export async function setState(
  repo: MemoryRepository,
  actor: string,
  input: SetStateInput,
): Promise<SetStateResult> {
  return guard(async () => {
    if (!isUuid(input.id)) {
      throw new ToolError(
        "validation",
        `id no es un uuid válido: ${input.id}`,
      );
    }
    if (!RECORD_STATES.includes(input.estado as RecordState)) {
      throw new ToolError(
        "validation",
        `estado inválido: ${input.estado}. Válidos: ${RECORD_STATES.join(", ")}`,
      );
    }
    if (!input.justificacion || !input.justificacion.trim()) {
      throw new ToolError(
        "validation",
        "justificacion obligatoria y no vacía (D9)",
      );
    }
    const destino = input.estado as RecordState;

    return repo.transaction(async (tx) => {
      const record = await tx.getRecord(input.id);
      if (!record) {
        throw new ToolError("not_found", `record ${input.id} inexistente`);
      }
      if (!isValidTransition(record.state, destino)) {
        throw new ToolError(
          "invalid_transition",
          `transición ${record.state} → ${destino} no permitida por la matriz (D9)`,
        );
      }
      await tx.updateRecordState(input.id, destino);
      await tx.insertStateChange({
        id: crypto.randomUUID(),
        recordId: input.id,
        fromState: record.state,
        toState: destino,
        actor,
        justification: input.justificacion.trim(),
      });
      return {
        id: input.id,
        estado_anterior: record.state,
        estado: destino,
      };
    });
  });
}