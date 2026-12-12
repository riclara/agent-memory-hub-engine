// H6: ejecución de `payload.accion_sugerida` cuando un review item se
// resuelve como `accepted` (el contrato H5 lo dejaba explícito para
// este hito). Usa solo el puerto MemoryRepository: vive en el dominio
// de memoria, no en el del curador.
import { ToolError } from "./errors.js";
import type { MemoryRepository } from "./repository.js";
import {
  isValidTransition,
  RECORD_TYPES,
  REVIEW_ACTION_TYPES,
  type ReviewAction,
  type ReviewItemRow,
} from "./types.js";
import { isUuid } from "./uuid.js";

/** Vectoriza textos (la provee MemoryService; el dominio no la conoce). */
export type EmbedFn = (texts: string[]) => Promise<Float32Array[]>;

/**
 * P1-10: valida el objetivo de una acción (link/merge/update). Un target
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
  opts: { embed?: EmbedFn; accion?: ReviewAction } = {},
): Promise<void> {
  const accion = opts.accion ?? item.payload?.accion_sugerida;
  if (!accion) return;
  // Defensa: la lista de tipos es única (memory/types) y el switch de abajo
  // la implementa. Un tipo nuevo sin `case` se reporta, no se ignora.
  if (!REVIEW_ACTION_TYPES.includes(accion.tipo)) {
    throw new ToolError(
      "validation",
      `tipo de acción desconocido: ${String((accion as { tipo?: unknown }).tipo)}. Válidos: ${REVIEW_ACTION_TYPES.join(", ")}`,
    );
  }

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
    case "update": {
      // El texto del record del ITEM pisa al del objetivo (`record_id`), que
      // es el caso autónomo del pipeline cuando el dictamen dice update.
      const targetId = await requireTarget(repo, accion.record_id, "update");
      const target = await repo.getRecord(targetId);
      if (!target) {
        throw new ToolError("not_found", `update: record objetivo ${targetId} inexistente`);
      }
      if (targetId === recordId) {
        throw new ToolError(
          "validation",
          "update: el objetivo no puede ser el mismo record del item",
        );
      }
      if (opts.embed === undefined) {
        throw new ToolError(
          "validation",
          "update requiere el provider de embeddings (re-vectoriza el texto)",
        );
      }
      // 1. Re-vectoriza el texto del item y lo aplica al objetivo.
      const [vec] = await opts.embed([record.text]);
      await repo.updateRecordFields(targetId, {
        text: record.text,
        keywords: record.keywords,
        embedding: vec,
      });
      // 2. Une la provenance del item al objetivo (nada se pierde).
      for (const rawId of await repo.getProvenance(recordId)) {
        await repo.insertRecordSource(targetId, rawId);
      }
      // 3. El record del item queda fusionado en el objetivo (linaje visible).
      if (!(await repo.hasRelation(recordId, targetId, "merged_into"))) {
        await repo.insertRelation({
          id: crypto.randomUUID(),
          fromId: recordId,
          toId: targetId,
          kind: "merged_into",
          note: `update aceptado en review item ${item.id}`,
        });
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
// --- Resolución de una CONTRADICCIÓN (decisión humana, D13) --------------
//
// Un item de contradicción no trae `accion_sugerida` (el curador no se anima
// a decidir), así que aceptarlo no cambiaba nada en los records. Estas
// acciones son la decisión de fondo, en UNA transacción:
//
//   keep   → el elegido pasa a `backed`, el otro a `debunked`, y queda la
//            relación `supersedes` (huella visible en /ui/records/:id).
//   retire → solo se retira el record indicado (`debunked`).
//   both   → los dos a `disputed` (la duda queda visible, no se elige bando).
//
// Todo con auditoría (`record_state_changes`, actor `review:<actor>`) y la
// resolución del item con una nota que dice qué se decidió.

export type ContradictionAction = "keep" | "retire" | "both";

export interface ResolveContradictionInput {
  itemId: string;
  accion: ContradictionAction;
  /** Record elegido/retirado (`keep`/`retire`). */
  recordId?: string;
  nota?: string;
}

/** Aplica una transición si es válida; devuelve si la aplicó. */
async function moveTo(
  repo: MemoryRepository,
  recordId: string,
  to: "backed" | "disputed" | "superseded" | "debunked",
  actor: string,
  why: string,
): Promise<boolean> {
  const rec = await repo.getRecord(recordId);
  if (!rec || rec.state === to) return false;
  if (!isValidTransition(rec.state, to)) {
    throw new ToolError(
      "invalid_transition",
      `transición ${rec.state} → ${to} no permitida para ${recordId} (matriz D9)`,
    );
  }
  await repo.updateRecordState(recordId, to);
  await repo.insertStateChange({
    id: crypto.randomUUID(),
    recordId,
    fromState: rec.state,
    toState: to,
    actor,
    justification: why,
  });
  return true;
}

/**
 * Resuelve un item de contradicción. Corre dentro de la transacción de
 * `resolveReview` (misma atomicidad: si algo falla, el item sigue pendiente).
 */
export async function resolveContradiction(
  repo: MemoryRepository,
  actor: string,
  input: ResolveContradictionInput,
): Promise<{ resumen: string }> {
  const item = await repo.getReviewItem(input.itemId);
  if (!item) {
    throw new ToolError("not_found", `review item ${input.itemId} inexistente`);
  }
  if (item.status !== "pending") {
    throw new ToolError(
      "validation",
      `review item ${input.itemId} ya está resuelto (${item.status})`,
    );
  }
  if (item.kind !== "contradiction" && item.kind !== "low_confidence") {
    throw new ToolError(
      "validation",
      `el item es de tipo ${item.kind}: no admite resolución de contradicción`,
    );
  }
  const ids = item.recordIds.filter((id) => id !== "");
  if (ids.length < 1) {
    throw new ToolError(
      "validation",
      "el item no tiene records: no hay contradicción que resolver",
    );
  }
  const label = (id: string): string => `«${id.slice(0, 8)}…»`;
  const why = `contradicción resuelta en revisión (${input.itemId})`;
  let resumen: string;

  switch (input.accion) {
    case "keep": {
      const keepId = input.recordId;
      if (!keepId || !ids.includes(keepId)) {
        throw new ToolError(
          "validation",
          "keep requiere el record_id del elegido (debe ser parte del item)",
        );
      }
      await moveTo(repo, keepId, "backed", actor, why);
      const others = ids.filter((id) => id !== keepId);
      for (const other of others) {
        if (
          !(await repo.hasRelation(keepId, other, "supersedes"))
        ) {
          await repo.insertRelation({
            id: crypto.randomUUID(),
            fromId: keepId,
            toId: other,
            kind: "supersedes",
            note: why,
          });
        }
        await moveTo(repo, other, "superseded", actor, why);
      }
      resumen = `Elegiste ${label(keepId)}: queda como correcto (backed) y se retiró ${others
        .map(label)
        .join(", ")} (superseded, relación supersedes).`;
      break;
    }
    case "retire": {
      const id = input.recordId;
      if (!id || !ids.includes(id)) {
        throw new ToolError(
          "validation",
          "retire requiere el record_id a retirar (debe ser parte del item)",
        );
      }
      await moveTo(repo, id, "debunked", actor, why);
      resumen = `Retiraste ${label(id)} (debunked). El otro record queda como estaba.`;
      break;
    }
    case "both": {
      for (const id of ids) await moveTo(repo, id, "disputed", actor, why);
      resumen = `Marcaste ambas caras como disputed: la contradicción queda visible y no se elige bando.`;
      break;
    }
    default:
      throw new ToolError(
        "validation",
        `acción inválida: ${String(input.accion)}. Válidas: keep, retire, both`,
      );
  }

  return { resumen };
}
