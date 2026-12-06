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