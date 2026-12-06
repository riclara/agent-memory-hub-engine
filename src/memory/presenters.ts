// M2: adaptador dominio → contrato MCP (docs/mcp-contract.md §Lectura).
// El servicio trabaja con DTOs camelCase/Date; la capa de transporte
// (H8) serializa SIEMPRE por estos presenters, nunca los objetos del
// servicio directamente. Fechas → ISO 8601; claves → snake_case.

import type {
  ProfileView,
  RecordDetail,
  TrackDetail,
  TrackSummary,
} from "./types.js";
import type { SetStateResult } from "./states.js";
import type { FeedbackResult } from "./feedback.js";
import type {
  ReviewQueueResult,
  ResolveReviewResult,
} from "./reviews.js";
import type { UpdateRecordResult } from "./service.js";

function iso(d: Date): string {
  return d.toISOString();
}

export interface RecordDTO {
  id: string;
  tipo: string;
  estado: string;
  texto: string;
  keywords: string[];
  creado_por: string | null;
  creado_en: string;
  actualizado_en: string;
  evidencia: {
    raw_id: string;
    texto: string;
    fuente: string | null;
    fecha: string;
  }[];
  relaciones: { kind: string; id: string; tipo: string; estado: string }[];
  historial_estados: {
    de: string | null;
    a: string;
    actor: string;
    fecha: string;
  }[];
  feedback_resumen: { useful: number; contradicts: number };
}

/** `get` → forma del contrato. */
export function presentRecord(d: RecordDetail): RecordDTO {
  return {
    id: d.id,
    tipo: d.tipo,
    estado: d.estado,
    texto: d.texto,
    keywords: d.keywords,
    creado_por: d.creadoPor,
    creado_en: iso(d.creadoEn),
    actualizado_en: iso(d.actualizadoEn),
    evidencia: d.evidencia.map((e) => ({
      raw_id: e.rawId,
      texto: e.texto,
      fuente: e.fuente,
      fecha: iso(e.fecha),
    })),
    relaciones: d.relaciones.map((r) => ({
      kind: r.kind,
      id: r.id,
      tipo: r.tipo,
      estado: r.estado,
    })),
    historial_estados: d.historialEstados.map((h) => ({
      de: h.de,
      a: h.a,
      actor: h.actor,
      fecha: iso(h.fecha),
    })),
    feedback_resumen: d.feedbackResumen,
  };
}

export interface TrackDTO {
  id: string;
  titulo: string;
  resumen: string;
  narrativa: string;
  evidencia: { record_id: string; tipo: string; estado: string }[];
  actualizado_en: string;
}

export interface ProfileDTO {
  version: number;
  contenido: string;
  actualizado_en: string;
}

/** `read` destino=track → forma del contrato (sin el campo `destino`). */
export function presentTrack(t: TrackDetail): TrackDTO {
  return {
    id: t.id,
    titulo: t.titulo,
    resumen: t.resumen,
    narrativa: t.narrativa,
    evidencia: t.evidencia.map((e) => ({
      record_id: e.recordId,
      tipo: e.tipo,
      estado: e.estado,
    })),
    actualizado_en: iso(t.actualizadoEn),
  };
}

/** `read` destino=profile → forma del contrato. */
export function presentProfile(p: ProfileView): ProfileDTO {
  return {
    version: p.version,
    contenido: p.contenido,
    actualizado_en: iso(p.actualizadoEn),
  };
}

export interface TrackSummaryDTO {
  id: string;
  titulo: string;
  resumen: string;
  actualizado_en: string;
}

/** `list_tracks` → forma del contrato. */
export function presentTrackSummaries(
  tracks: TrackSummary[],
): { tracks: TrackSummaryDTO[] } {
  return {
    tracks: tracks.map((t) => ({
      id: t.id,
      titulo: t.titulo,
      resumen: t.resumen,
      actualizado_en: iso(t.actualizadoEn),
    })),
  };
}

// --- H5: presenters de estados/feedback/revisión ---

/** `set_state` → forma del contrato. */
export function presentSetState(r: SetStateResult): {
  id: string;
  estado_anterior: string;
  estado: string;
} {
  return { id: r.id, estado_anterior: r.estado_anterior, estado: r.estado };
}

/** `feedback` → forma del contrato. */
export function presentFeedback(r: FeedbackResult): {
  id: string;
  registrado: boolean;
} {
  return { id: r.id, registrado: r.registrado };
}

/** `review_queue` → forma del contrato (resumen/confidence ya vienen
 *  del DTO del módulo reviews; acá se fija la serialización). */
export function presentReviewQueue(r: ReviewQueueResult): {
  items: {
    id: string;
    kind: string;
    record_ids: string[];
    confidence: number | null;
    resumen: string;
    creado_en: string;
  }[];
  pendientes_total: number;
} {
  return { items: r.items, pendientes_total: r.pendientes_total };
}

/** `resolve_review` → forma del contrato. */
export function presentResolveReview(r: ResolveReviewResult): {
  id: string;
  resolucion: string;
} {
  return { id: r.id, resolucion: r.resolucion };
}

/** `update_record` → forma del contrato (fecha ISO, no Date). */
export function presentUpdateRecord(r: UpdateRecordResult): {
  id: string;
  updated_at: string;
  changed: boolean;
} {
  return { id: r.id, updated_at: iso(r.updated_at), changed: r.changed };
}