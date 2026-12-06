// H6: ejecución de `payload.accion_sugerida` cuando un review item se
// resuelve como `accepted` (el contrato H5 lo dejaba explícito para
// este hito). Usa solo el puerto MemoryRepository: vive en el dominio
// de memoria, no en el del curador.
import { ToolError } from "./errors.js";
import type { MemoryRepository } from "./repository.js";
import {
  isValidTransition,
  RECORD_TYPES,
  type ReviewItemRow,
} from "./types.js";
import { isUuid } from "./uuid.js";

/**
 * P1-10: valida el objetivo de una acción (link/merge). Un target
 * malformado o inexistente debe dar `validation`/`not_found`, no un
 * `internal` por romper la FK/columna uuid (aunque la resolución haga
 * rollback, el error debe ser del contrato).
 */
async function requireTarget(
  repo: MemoryRepository,
  targetId: string | undefined,
  accionTipo: string,
): Promise<string> {
  if (!targetId) {
    throw new ToolError(
      "validation",
      `${accionTipo} sin record_id objetivo en accion_sugerida`,
    );
  }
  if (!isUuid(targetId)) {
    throw new ToolError(
      "validation",
      `${accionTipo} con record_id objetivo no-uuid: ${targetId}`,
    );
  }
  if (!(await repo.getRecord(targetId))) {
    throw new ToolError("not_found", `${accionTipo}: record objetivo ${targetId} inexistente`);
  }
  return targetId;
}

/**
 * Aplica la acción sugerida de un review item ya resuelto como
 * `accepted`. Se ejecuta dentro de la misma transacción que la
 * resolución (si falla, la resolución se revierte).
 *
 * - promotion → transición de estado del record (matriz D9 + auditoría).
 * - link      → relación `supports` entre el record del item y el
 *               objetivo de la acción.
 * - merge     → relación `merged_into` (el record del item se fusiona
 *               en el objetivo; la provenance la consolida el curador).
 * - retype    → cambio de tipo vía `tipo_destino`.
 */
export async function applyAccionSugerida(
  repo: MemoryRepository,
  item: ReviewItemRow,
  actor: string,
): Promise<void> {
  const accion = item.payload?.accion_sugerida;
  if (!accion) return;

  const recordId = item.recordIds[0];
  if (!recordId) {
    throw new ToolError(
      "validation",
      "acción sugerida sin record en el item (record_ids vacío)",
    );
  }
  const record = await repo.getRecord(recordId);
  if (!record) {
    throw new ToolError("not_found", `record ${recordId} inexistente`);
  }

  switch (accion.tipo) {
    case "promotion": {
      const destino = accion.estado;
      if (!destino) {
        throw new ToolError(
          "validation",
          "promoción sin estado destino en accion_sugerida",
        );
      }
      if (!isValidTransition(record.state, destino)) {
        throw new ToolError(
          "invalid_transition",
          `promoción ${record.state} → ${destino} no permitida por la matriz (D9)`,
        );
      }
      await repo.updateRecordState(recordId, destino);
      await repo.insertStateChange({
        id: crypto.randomUUID(),
        recordId,
        fromState: record.state,
        toState: destino,
        actor,
        justification: `acción aceptada en review item ${item.id}`,
      });
      return;
    }
    case "link": {
      const target = await requireTarget(repo, accion.record_id, "link");
      if (!(await repo.hasRelation(recordId, target, "supports"))) {
        await repo.insertRelation({
          id: crypto.randomUUID(),
          fromId: recordId,
          toId: target,
          kind: "supports",
          note: `enlace aceptado en review item ${item.id}`,
        });
      }
      return;
    }
    case "merge": {
      const target = await requireTarget(repo, accion.record_id, "merge");
      if (!(await repo.hasRelation(recordId, target, "merged_into"))) {
        await repo.insertRelation({
          id: crypto.randomUUID(),
          fromId: recordId,
          toId: target,
          kind: "merged_into",
          note: `merge aceptado en review item ${item.id}`,
        });
      }
      // P2-1 (review H6): el merge de resolve_review TAMBIÉN une la
      // provenance — copia las fuentes del target al record del item,
      // consistente con el merge del pipeline (curator.md). Corre en la
      // misma tx que la resolución.
      const fuentes = await repo.getProvenance(target);
      for (const rawId of fuentes) {
        await repo.insertRecordSource(recordId, rawId);
      }
      return;
    }
    case "retype": {
      const nuevoTipo = accion.tipo_destino;
      if (!nuevoTipo || !RECORD_TYPES.includes(nuevoTipo)) {
        throw new ToolError(
          "validation",
          "retype sin tipo destino válido en accion_sugerida",
        );
      }
      await repo.updateRecordType(recordId, nuevoTipo);
      return;
    }
    default:
      throw new ToolError(
        "validation",
        `tipo de acción desconocido: ${String((accion as { tipo?: unknown }).tipo)}`,
      );
  }
}