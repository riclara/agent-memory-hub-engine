// H5: `review_queue` y `resolve_review` (D13). Alcance H5 de
// resolve_review: solo marca la resolución; la ejecución de
// `payload.accion_sugerida` es de H6 (documentado en el contrato).
import { ToolError } from "./errors.js";
import { guard } from "./guard.js";
import type { MemoryRepository } from "./repository.js";
import {
  applyAccionSugerida,
  type EmbedFn,
} from "./review-actions.js";
import {
  REVIEW_QUEUE_MAX_LIMITE,
  REVIEW_STATUSES,
  type ReviewAction,
  type ReviewItemRow,
  type ReviewStatus,
} from "./types.js";
import { isUuid } from "./uuid.js";

export interface ReviewQueueInput {
  estado?: string;
  limite?: number;
}

export interface ReviewQueueItemDTO {
  id: string;
  kind: string;
  record_ids: string[];
  confidence: number | null;
  resumen: string;
  creado_en: string;
  /**
   * Acción que se ejecuta al ACEPTAR (aditivo al contrato). Es lo que la UI
   * necesita para explicar la consecuencia antes de que el humano decida.
   */
  accion_sugerida?: ReviewAction;
  /** Texto del record candidato (contradicciones/duplicados), si vino. */
  candidato_texto?: string;
}

export interface ReviewQueueResult {
  items: ReviewQueueItemDTO[];
  pendientes_total: number;
}

export interface ResolveReviewInput {
  id: string;
  resolucion: string;
  nota?: string;
}

export interface ResolveReviewResult {
  id: string;
  resolucion: ReviewStatus;
}


export async function reviewQueue(
  repo: MemoryRepository,
  input: ReviewQueueInput,
): Promise<ReviewQueueResult> {
  return guard(async () => {
    const estado = (input.estado ?? "pending") as ReviewStatus;
    if (!REVIEW_STATUSES.includes(estado)) {
      throw new ToolError(
        "validation",
        `estado inválido: ${input.estado}. Válidos: ${REVIEW_STATUSES.join(", ")}`,
      );
    }
    const limite = input.limite ?? 20;
    if (!Number.isInteger(limite) || limite < 1 || limite > REVIEW_QUEUE_MAX_LIMITE) {
      throw new ToolError(
        "validation",
        `limite inválido: ${limite}. Debe ser entero entre 1 y ${REVIEW_QUEUE_MAX_LIMITE}`,
      );
    }

    // Secuencial (no Promise.all): PGlite serializa sobre una sola
    // conexión y así items/total quedan más cerca de un mismo
    // snapshot (P2 de la review H5).
    const rows = await repo.listReviewItems(estado, limite);
    // independientes del filtro: conteo real de pendientes.
    const pendientesTotal = await repo.countReviewItems("pending");
    return {
      items: rows.map((r) => toItemDTO(r)),
      pendientes_total: pendientesTotal,
    };
  });
}

function toItemDTO(r: ReviewItemRow): ReviewQueueItemDTO {
  // P2: el contrato exige resumen string; un payload legacy con
  // resumen no-string se degrada a "" en vez de romper la forma.
  const resumen =
    typeof r.payload?.resumen === "string" ? r.payload.resumen : "";
  const accion = r.payload?.accion_sugerida;
  const candidato = (r.payload?.evidencia as { candidato?: unknown } | undefined)
    ?.candidato;
  const candidatoTexto =
    candidato !== null && typeof candidato === "object"
      ? (candidato as { text?: unknown }).text
      : undefined;
  return {
    id: r.id,
    kind: r.kind,
    record_ids: r.recordIds,
    confidence: typeof r.confidence === "number" ? r.confidence : null,
    resumen,
    creado_en: r.createdAt.toISOString(),
    ...(accion !== undefined && accion !== null && typeof accion === "object"
      ? { accion_sugerida: accion }
      : {}),
    ...(typeof candidatoTexto === "string" && candidatoTexto !== ""
      ? { candidato_texto: candidatoTexto.slice(0, 400) }
      : {}),
  };
}

export async function resolveReview(
  repo: MemoryRepository,
  actor: string,
  input: ResolveReviewInput,
  opts: { embed?: EmbedFn; accion?: ReviewAction } = {},
): Promise<ResolveReviewResult> {
  return guard(async () => {
    if (!isUuid(input.id)) {
      throw new ToolError("validation", `id no es un uuid válido: ${input.id}`);
    }
    if (input.resolucion !== "accepted" && input.resolucion !== "dismissed") {
      throw new ToolError(
        "validation",
        `resolucion inválida: ${input.resolucion}. Válidas: accepted, dismissed`,
      );
    }

    // Atómico (P0-2): UPDATE condicional sobre status='pending' con
    // RETURNING. Dos resoluciones concurrentes no pueden ganar ambas:
    // la segunda no encuentra fila pendiente y se discrimina contra
    // una segunda lectura (inexistente vs ya resuelto).
    //
    // H6: si la resolución es `accepted` y el item trae
    // `accion_sugerida`, la acción se ejecuta EN LA MISMA transacción:
    // si falla (p.ej. matriz D9), la resolución se revierte completa.
    await repo.transaction(async (tx) => {
      const updated = await tx.resolveReviewItemIfPending({
        id: input.id,
        status: input.resolucion as ReviewStatus,
        resolvedBy: actor,
        note: input.nota?.trim() || null,
      });
      if (!updated) {
        const item = await tx.getReviewItem(input.id);
        if (!item) {
          throw new ToolError(
            "not_found",
            `review item ${input.id} inexistente`,
          );
        }
        throw new ToolError(
          "validation",
          `review item ${input.id} ya está resuelto (${item.status})`,
        );
      }
      if (input.resolucion === "accepted") {
        const item = await tx.getReviewItem(input.id);
        if (item) {
          await applyAccionSugerida(tx, item, `review:${actor}`, {
            ...(opts.embed === undefined ? {} : { embed: opts.embed }),
            ...(opts.accion === undefined ? {} : { accion: opts.accion }),
          });
        }
      }
    });
    return { id: input.id, resolucion: input.resolucion };
  });
}