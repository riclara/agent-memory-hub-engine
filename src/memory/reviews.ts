// H5: `review_queue` y `resolve_review` (D13). Alcance H5 de
// resolve_review: solo marca la resolución; la ejecución de
// `payload.accion_sugerida` es de H6 (documentado en el contrato).
import { ToolError } from "./errors.js";
import { guard } from "./guard.js";
import type { MemoryRepository } from "./repository.js";
import {
  REVIEW_STATUSES,
  type ReviewItemRow,
  type ReviewStatus,
} from "./types.js";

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

const MAX_LIMITE = 100;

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
    if (!Number.isInteger(limite) || limite < 1 || limite > MAX_LIMITE) {
      throw new ToolError(
        "validation",
        `limite inválido: ${limite}. Debe ser entero entre 1 y ${MAX_LIMITE}`,
      );
    }

    const [rows, pendientesTotal] = await Promise.all([
      repo.listReviewItems(estado, limite),
      // independientes del filtro: conteo real de pendientes.
      repo.countReviewItems("pending"),
    ]);
    return {
      items: rows.map((r) => toItemDTO(r)),
      pendientes_total: pendientesTotal,
    };
  });
}

function toItemDTO(r: ReviewItemRow): ReviewQueueItemDTO {
  return {
    id: r.id,
    kind: r.kind,
    record_ids: r.recordIds,
    confidence: r.confidence,
    resumen: r.payload?.resumen ?? "",
    creado_en: r.createdAt.toISOString(),
  };
}

export async function resolveReview(
  repo: MemoryRepository,
  actor: string,
  input: ResolveReviewInput,
): Promise<ResolveReviewResult> {
  return guard(async () => {
    if (
      input.resolucion !== "accepted" &&
      input.resolucion !== "dismissed"
    ) {
      throw new ToolError(
        "validation",
        `resolucion inválida: ${input.resolucion}. Válidas: accepted, dismissed`,
      );
    }
    const item = await repo.getReviewItem(input.id);
    if (!item) {
      throw new ToolError("not_found", `review item ${input.id} inexistente`);
    }
    if (item.status !== "pending") {
      // No se sobrescribe una decisión humana sin reapertura explícita.
      throw new ToolError(
        "validation",
        `review item ${input.id} ya está resuelto (${item.status})`,
      );
    }
    await repo.resolveReviewItem({
      id: input.id,
      status: input.resolucion,
      resolvedBy: actor,
      note: input.nota?.trim() || null,
    });
    return { id: input.id, resolucion: input.resolucion };
  });
}