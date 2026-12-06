// H5: `feedback` — bucle de confianza (D10) con decisión A de la
// re-review: `contradice_id` opcional.
//
// - useful → fila en feedback (el curador promoverá según umbral).
// - contradicts CON target → fila + relación contradicts (idempotente)
//   + transición a disputed del record fuente, todo auditado con
//   actor='feedback'. El target NO cambia (lo reconcilia el curador).
// - contradicts SIN target → fila + disputed + review_items
//   (kind=contradiction, deduplicado por record pendiente) para que
//   humano/curador enlace la otra cara (D13: nada se pierde).
//
// Concurrencia (review H5, P0-1): record y target se leen DENTRO de la
// transacción; la transición automática evalúa la matriz contra el
// estado recién leído, no contra un snapshot viejo de afuera.
import { ToolError } from "./errors.js";
import { guard } from "./guard.js";
import type { MemoryRepository } from "./repository.js";
import {
  FEEDBACK_VERDICTS,
  isValidTransition,
  type FeedbackVerdict,
} from "./types.js";
import { isUuid } from "./uuid.js";

export interface FeedbackInput {
  id: string;
  veredicto: string;
  nota?: string;
  contradice_id?: string;
}

export interface FeedbackResult {
  id: string;
  registrado: true;
}

export async function reportFeedback(
  repo: MemoryRepository,
  actor: string,
  input: FeedbackInput,
): Promise<FeedbackResult> {
  return guard(async () => {
    if (!isUuid(input.id)) {
      throw new ToolError("validation", `id no es un uuid válido: ${input.id}`);
    }
    if (!FEEDBACK_VERDICTS.includes(input.veredicto as FeedbackVerdict)) {
      throw new ToolError(
        "validation",
        `veredicto inválido: ${input.veredicto}. Válidos: ${FEEDBACK_VERDICTS.join(", ")}`,
      );
    }
    const verdict = input.veredicto as FeedbackVerdict;

    // P1-1: contradice_id solo tiene sentido con contradicts.
    if (verdict !== "contradicts" && input.contradice_id !== undefined) {
      throw new ToolError(
        "validation",
        "contradice_id solo aplica con veredicto=contradicts",
      );
    }

    let targetId: string | null = null;
    if (verdict === "contradicts" && input.contradice_id !== undefined) {
      if (!isUuid(input.contradice_id)) {
        throw new ToolError(
          "validation",
          `contradice_id no es un uuid válido: ${input.contradice_id}`,
        );
      }
      if (input.contradice_id === input.id) {
        throw new ToolError(
          "validation",
          "contradice_id no puede ser el mismo record",
        );
      }
      targetId = input.contradice_id;
    }

    const nota = input.nota?.trim() || null;
    const feedbackId = crypto.randomUUID();

    await repo.transaction(async (tx) => {
      // Lecturas dentro de la tx (P0-1).
      const record = await tx.getRecord(input.id);
      if (!record) {
        throw new ToolError("not_found", `record ${input.id} inexistente`);
      }
      if (targetId !== null) {
        const target = await tx.getRecord(targetId);
        if (!target) {
          throw new ToolError(
            "not_found",
            `record objetivo ${targetId} inexistente`,
          );
        }
      }

      await tx.insertFeedback({
        id: feedbackId,
        recordId: input.id,
        targetRecordId: targetId,
        verdict,
        note: nota,
        agentId: actor,
      });

      if (verdict !== "contradicts") return;

      // Relación contradicts (idempotente: no se duplica).
      if (targetId) {
        const yaExiste = await tx.hasRelation(input.id, targetId, "contradicts");
        if (!yaExiste) {
          await tx.insertRelation({
            id: crypto.randomUUID(),
            fromId: input.id,
            toId: targetId,
            kind: "contradicts",
            note: nota,
          });
        }
      } else {
        // Sin target: nada se pierde (D13). Dedupe (P2): si ya hay un
        // item contradiction pendiente para este record, no se
        // duplica — la señal repetida ya está en la fila de feedback.
        const yaPendiente = await tx.hasPendingReviewItem(
          input.id,
          "contradiction",
        );
        if (!yaPendiente) {
          await tx.insertReviewItem({
            id: crypto.randomUUID(),
            kind: "contradiction",
            recordIds: [input.id],
            payload: {
              resumen:
                nota ??
                `Feedback contradicts sin objetivo en ${input.id}: falta enlazar la otra cara`,
              evidencia: { feedback_id: feedbackId, agent_id: actor },
            },
            confidence: null,
          });
        }
      }

      // Transición automática a disputed (si la matriz lo permite y no
      // ya está disputed). Auditada con actor='feedback'.
      if (isValidTransition(record.state, "disputed")) {
        await tx.updateRecordState(input.id, "disputed");
        await tx.insertStateChange({
          id: crypto.randomUUID(),
          recordId: input.id,
          fromState: record.state,
          toState: "disputed",
          actor: "feedback",
          justification: nota ?? "feedback:contradicts",
        });
      }
    });

    return { id: input.id, registrado: true };
  });
}