// H5: `set_state` — transiciones epistémicas con matriz (D9) y
// auditoría obligatoria. Aislado de MemoryService para no engordarlo.
import { ToolError } from "./errors.js";
import { guard } from "./guard.js";
import type { MemoryRepository } from "./repository.js";
import {
  isValidTransition,
  RECORD_STATES,
  type RecordState,
} from "./types.js";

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
 * - record existe → `not_found`.
 * - estado destino válido → `validation`.
 * - justificación no vacía (obligatoria siempre; reactivar desde
 *   `debunked` la exige el contrato, y acá ya es universal).
 * - transición permitida por la matriz → si no, `invalid_transition`.
 * - actualizar estado + auditoría en una transacción.
 */
export async function setState(
  repo: MemoryRepository,
  actor: string,
  input: SetStateInput,
): Promise<SetStateResult> {
  return guard(async () => {
    const record = await repo.getRecord(input.id);
    if (!record) {
      throw new ToolError("not_found", `record ${input.id} inexistente`);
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
    if (!isValidTransition(record.state, destino)) {
      throw new ToolError(
        "invalid_transition",
        `transición ${record.state} → ${destino} no permitida por la matriz (D9)`,
      );
    }
    await repo.transaction(async (tx) => {
      await tx.updateRecordState(input.id, destino);
      await tx.insertStateChange({
        id: crypto.randomUUID(),
        recordId: input.id,
        fromState: record.state,
        toState: destino,
        actor,
        justification: input.justificacion.trim(),
      });
    });
    return {
      id: input.id,
      estado_anterior: record.state,
      estado: destino,
    };
  });
}