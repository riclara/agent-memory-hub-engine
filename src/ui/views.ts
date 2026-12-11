// Vistas de la UI MD (ui-spec.md + D15 + docs/atomic-design.md).
// Funciones puras: reciben datos del servicio y devuelven la página
// completa (layout + contenido), compuesta con los componentes del
// sistema de diseño (components.tsx). Todo valor dinámico pasa por
// esc()/h() o renderMarkdown() (html:false).

import type { ReviewQueueItemDTO } from "../memory/reviews.js";
import type { McpStats } from "../mcp/server.js";
import type { IngestPlan } from "../ingest/index.js";
import type { IngestProgressState } from "../ingest/progress.js";
import type { VectorProgressState } from "../memory/vector-progress.js";
import type { ReviewAction, ReviewActionType } from "../memory/types.js";
import type {
  FeedbackNote,
  MemoryStats,
  ProfileView,
  RawEntryRow,
  RecordDetail,
  RecordRow,
  SearchHit,
  TrackDetail,
  TrackSummary,
} from "../memory/types.js";
import type {
  LastCuratorJob,
  SettingsSnapshot,
} from "../settings/service.js";
import { nextRuns, parseCron } from "../curator/schedule.js";
import { RECORD_TYPES, STATE_TRANSITIONS } from "../memory/types.js";
import { CURATOR_MAX_TIMEOUT_MS } from "../curator/types.js";
import { agentRulesBlock } from "../mcp/agent-rules.js";
import {
  btn,
  check,
  chip,
  checksGroup,
  codeBlock,
  empty,
  estadoTag,
  facts,
  field,
  flash as flashNote,
  fold,
  form,
  formRow,
  kvList,
  note,
  panel,
  section,
  selectField,
  stats,
  tableStack,
  td,
  textareaField,
  tipoChip,
} from "./components.js";
import {
  esc,
  fmtDate,
  fmtDateTime,
  fmtLocalDateTime,
  layout,
  renderMarkdown,
  truncate,
} from "./render.js";

/** Filtros activos del listado de records (para re-renderizar el form). */
export interface RecordsFilters {
  tipo: string;
  estado: string[];
  q: string;
  orden: "actualizado" | "creado";
  limite: number;
}

const TIPOS = ["fact", "event", "instruction", "preference", "decision", "link"];
const ESTADOS = ["learning", "backed", "verified", "disputed", "debunked"];

/** Cabecera de página: h1 (+ tags en línea) + subtítulo + acciones. */
function pageHead(opts: {
  title: string;
  line?: string;
  sub?: string;
  actions?: string;
  stats?: string;
}): string {
  return `<div class="page-head">
  <div class="page-head__title">
    <div class="page-head__line"><h1>${opts.title}</h1>${opts.line ?? ""}</div>
    ${opts.sub ? `<p class="page-head__sub">${opts.sub}</p>` : ""}
  </div>
  ${opts.stats ?? ""}
  ${opts.actions ? `<div class="page-head__actions">${opts.actions}</div>` : ""}
</div>`;
}

/**
 * Lista del dropdown de modelos.
 *
 * Si el modelo activo no está en el catálogo (p. ej. uno remoto descubierto, o
 * un valor legado en la config) se AGREGA: sin eso, el `<select>` no podía
 * mostrar cuál estaba en uso y el navegador marcaba el primero de la lista.
 */
function modelosParaElegir(
  descubiertos: { model_id: string; dim: number }[] | undefined,
  s: SettingsSnapshot,
): { model_id: string; dim: number }[] {
  const base = [...(descubiertos ?? s.embedding.available)];
  // El activo y el pendiente tienen que estar SIEMPRE en la lista, aunque no
  // sean del catálogo local (un modelo remoto descubierto, o un valor legado).
  // Sin esto el `<select>` no puede marcarlos y el navegador elige el primero.
  const agregar = (model_id: string | undefined, dim: number | undefined) => {
    if (model_id === undefined || model_id === "") return;
    if (base.some((m) => m.model_id === model_id)) return;
    base.push({ model_id, dim: dim ?? 0 });
  };
  agregar(s.embedding.model_id, s.embedding.dim);
  agregar(s.embedding.next?.model_id, s.embedding.next?.dim);
  return base;
}

/** Dimensión del modelo elegido en la lista descubierta (hidden del form). */
function hashDim(
  models: { model_id: string; dim: number }[],
  elegido: string,
): string {
  return String(models.find((m) => m.model_id === elegido)?.dim ?? "");
}

function keywordsLine(keywords: string[]): string {
  if (!keywords || keywords.length === 0) return "";
  return `<span class="kw">${keywords.map((k) => esc(k)).join(", ")}</span>`;
}

/** Fila compacta de un record (listado / inicio). */
function recordLine(r: RecordRow, opts?: { showDate?: boolean }): string {
  const date =
    opts?.showDate === false
      ? ""
      : ` <span class="score">${fmtDate(r.updatedAt)}</span>`;
  return `<li>
  ${tipoChip(r.type)} ${estadoTag(r.state)}
  <a href="/ui/records/${esc(r.id)}">${esc(truncate(r.text))}</a>${date}
  ${keywordsLine(r.keywords)}
</li>`;
}

function recordList(rows: RecordRow[], opts?: { showDate?: boolean }): string {
  return `<ul class="record-list">${rows
    .map((r) => recordLine(r, opts))
    .join("\n  ")}</ul>`;
}

// --- Inicio -----------------------------------------------------------

export interface HomeData {
  pendientesTotal: number;
  reviewItems: ReviewQueueItemDTO[];
  /** Contadores: la portada avisa cuando el hub está vacío. */
  stats?: MemoryStats;
  profile: ProfileView | null;
  tracks: TrackSummary[];
  recent: RecordRow[];
}

export function homeView(d: HomeData): string {
  // Hub recién instalado: lo primero que necesita el usuario no es la cola
  // de revisión (vacía) sino saber qué hacer. El dashboard lo guía.
  const emptyHub =
    d.stats !== undefined && d.stats.raws + d.stats.records === 0
      ? note({
          kind: "warn",
          children:
            'El hub está vacío. <a href="/ui/estado">Ver la puesta en marcha</a> para conectarlo y darle memoria.',
        })
      : "";

  const reviewSection =
    d.pendientesTotal === 0
      ? `<p class="hint">Nada pendiente de revisión.</p>`
      : `<ul class="record-list">
  ${d.reviewItems
    .map(
      (it) => `<li>
    ${chip(it.kind, { mono: true })}
    ${esc(truncate(it.resumen, 120))}
    ${it.confidence !== null ? `<span class="score">conf ${it.confidence.toFixed(2)}</span>` : ""}
  </li>`,
    )
    .join("\n  ")}
</ul>`;

  const profileSection = d.profile
    ? fold({
        summary: "Profile",
        meta: `v${d.profile.version} · ${fmtDate(d.profile.actualizadoEn)}`,
        open: d.profile.contenido.length <= 600,
        children: `<div class="prose">${renderMarkdown(d.profile.contenido)}</div>`,
      })
    : `<p class="hint">Profile aún no existe (se crea con la primera corrida del curador).</p>`;

  const tracksSection =
    d.tracks.length === 0
      ? `<p class="hint">Sin topic tracks todavía.</p>`
      : tableStack({
          columns: ["Track", "Resumen", "Actualizado", "Evidencias"],
          children: d.tracks
            .map(
              (t) =>
                `<tr>${td(
                  "Track",
                  `<a href="/ui/tracks/${esc(t.id)}">${esc(t.titulo)}</a>`,
                )}${td("Resumen", esc(truncate(t.resumen, 160)))}${td(
                  "Actualizado",
                  fmtDate(t.actualizadoEn),
                  { cls: "nowrap" },
                )}${td("Evidencias", String(t.evidenciaCount), { cls: "num" })}</tr>`,
            )
            .join("\n"),
        });

  const recentSection =
    d.recent.length === 0
      ? `<p class="hint">Sin records todavía.</p>`
      : recordList(d.recent);

  return layout(
    `${pageHead({ title: "Inicio" })}
${emptyHub}
<div class="layout layout--single"><div class="layout__main">
  ${section({
    id: "t-revision",
    title: "Pendiente de revisión",
    count: d.pendientesTotal,
    actions:
      d.pendientesTotal > 0
        ? `<a href="/ui/review">ver cola de revisión</a>`
        : undefined,
    children: reviewSection,
  })}
  ${section({ id: "t-profile", title: "Profile", children: profileSection })}
  ${section({ id: "t-tracks", title: "Topic tracks", children: tracksSection })}
  ${section({ id: "t-recientes", title: "Records recientes", children: recentSection })}
</div></div>`,
    { title: "Inicio — Agent Memory Hub Engine", active: "/ui" },
  );
}

// --- Lista de records --------------------------------------------------

/**
 * Progreso de vectorización: records (la capa de búsqueda) primero, raws
 * (evidencia) al final en goteo. El porcentaje se calcula sobre lo que ya
 * tiene vector, así que es honesto aunque el hub esté a medio indexar.
 */
function vectorsBlock(s: SettingsSnapshot): string {
  const fila = (
    label: string,
    v: { ready: number; pending: number },
    nota: string,
  ): string => {
    const total = v.ready + v.pending;
    const pct = total === 0 ? 100 : Math.round((v.ready / total) * 100);
    return `<tr>
      <td>${label}</td>
      <td>${v.ready.toLocaleString("es-AR")} / ${total.toLocaleString("es-AR")}</td>
      <td>${pct}%${v.pending > 0 ? ` · faltan ${v.pending.toLocaleString("es-AR")}` : ""}</td>
      <td class="hint">${nota}</td>
    </tr>`;
  };
  const goteo =
    s.vectors.batch <= 0
      ? "goteo apagado"
      : `goteo: ${s.vectors.batch} cada ${Math.round(s.vectors.interval_ms / 60000)} min`;
  return `<table class="table">
    <thead><tr><th>capa</th><th>vectorizados</th><th>estado</th><th></th></tr></thead>
    <tbody>
      ${fila("records", s.vectors.records, "lo que usa la búsqueda")}
      ${fila("tracks", s.vectors.tracks, "contexto narrativo")}
      ${fila("raws", s.vectors.raws, "evidencia: se completa de a poco")}
    </tbody>
  </table>
  <p class="hint">${goteo}. Se procesa en ese orden: los records primero, así
    el hub queda usable sin esperar a los raws.
    ${s.vectors.pending === 0 ? "No hay nada pendiente." : `Pendientes en total: ${s.vectors.pending.toLocaleString("es-AR")}.`}
    Para forzar una tanda: <code>amh vectorize</code> con el hub parado, o
    <code>amh reindex</code> para todo.</p>`;
}

/**
 * Campos que sólo tienen sentido con `provider: http`.
 *
 * Se renderizan como FRAGMENTO aparte para que el `<select>` de provider los
 * muestre/oculte con htmx (sin JS propio y sin recargar la página): el campo
 * de URL no existe si los vectores se calculan acá.
 */
export function embeddingServerFields(opts: {
  provider: "local" | "http";
  url: string;
  timeout_ms: string;
  fallback_local: boolean;
  hasApiKey: boolean;
  hidden?: Record<string, string>;
  csrf?: string;
}): string {
  if (opts.provider !== "http") {
    return `<p class="hint">Los vectores se calculan en esta máquina. Elegí
      «en un servidor propio» para usar un endpoint OpenAI-compatible.</p>`;
  }
  const hidden = opts.hidden ?? {};
  const hiddenHtml = Object.entries(hidden)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  return `${hiddenHtml}
    ${field({
      label: "URL del servidor",
      name: "url",
      value: opts.url,
      placeholder: "http://localhost:4000/v1",
      required: true,
      hint: "Debe exponer POST /embeddings (vLLM, TEI, Ollama o LiteLLM).",
    })}
    ${apiKeyField(opts.hasApiKey, "API key del servidor (opcional)")}
    ${field({
      label: "Timeout (ms)",
      name: "timeout_ms",
      value: opts.timeout_ms,
      type: "number",
      min: 1000,
      hint: "Default 120000. Lotes grandes en un servidor lento tardan.",
    })}
    ${check({
      name: "fallback_local",
      label: "si el servidor falla, calcular en esta máquina",
      checked: opts.fallback_local,
    })}
    <p class="hint">Con el respaldo local activo, si el servidor no responde el
      hub calcula con el mismo modelo acá (tarda más, pero no falla).</p>
    <div class="form__actions">
      ${btn({
        variant: "quiet",
        name: "accion",
        value: "detectar",
        children: "Detectar modelos del servidor",
      })}
      <span class="hint">consulta /models y prueba /embeddings con cada uno</span>
    </div>`;
}

function recordsForm(f: RecordsFilters): string {
  return formRow({
    action: "/ui/records",
    attrs:
      'hx-get="/ui/records" hx-trigger="change, submit" hx-target="#records-main" hx-swap="outerHTML" hx-push-url="true"',
    children: `
    ${selectField({
      label: "tipo",
      name: "tipo",
      options: [
        { value: "", label: "(todos)" },
        ...TIPOS.map((t) => ({ value: t, selected: f.tipo === t })),
      ],
    })}
    ${field({ label: "q", name: "q", value: f.q, type: "search", placeholder: "texto…" })}
    ${selectField({
      label: "orden",
      name: "orden",
      options: [
        { value: "actualizado", selected: f.orden === "actualizado" },
        { value: "creado", selected: f.orden === "creado" },
      ],
    })}
    ${selectField({
      label: "límite",
      name: "limite",
      options: [20, 50, 100, 200].map((n) => ({
        value: String(n),
        selected: f.limite === n,
      })),
    })}
    ${checksGroup({
      legend: "estados",
      name: "estado",
      items: ESTADOS.map((e) => ({ value: e, checked: f.estado.includes(e) })),
    })}
    ${btn({ variant: "primary", children: "Filtrar" })}`,
  });
}

export function recordsListView(
  records: RecordRow[],
  f: RecordsFilters,
  opts: { fragment?: boolean } = {},
): string {
  const list =
    records.length === 0
      ? empty({
          glyph: "▢",
          title: "Sin records para estos filtros",
          text: "Ajustá los filtros o escribí la primera memoria desde un agente.",
        })
      : recordList(records);
  const main = `<div id="records-main">
  ${recordsForm(f)}
  ${section({ id: "t-list", title: "Listado", count: records.length, children: list })}
</div>`;
  if (opts.fragment === true) return main;
  return layout(
    `${pageHead({
      title: "Records",
      sub: `${records.length} resultado(s) · <code>debunked</code> solo aparece con filtro explícito`,
    })}
<div class="layout layout--single"><div class="layout__main">
  ${main}
</div></div>`,
    { title: "Records — Agent Memory Hub Engine", active: "/ui/records", hx: true },
  );
}

// --- Record completo ---------------------------------------------------

/**
 * Acciones de escritura sobre un record (D11 ya no es solo lectura):
 * editar contenido/metadatos y cambiar el estado con justificación.
 *
 * El cambio de estado incluye la REACTIVACIÓN de un `debunked`, que el
 * contrato exige con justificación explícita (`set_state`).
 */
function accionesRecord(
  d: RecordDetail,
  opts: { csrf?: string; flash?: { ok?: string; errors?: string[] } },
): string {
  if (opts.csrf === undefined) return "";
  // Transiciones válidas desde el estado actual (matriz D9), sin el propio.
  const destinos = STATE_TRANSITIONS[d.estado].filter((e) => e !== d.estado);
  const debunkedNota =
    d.estado === "debunked"
      ? note({
          kind: "warn",
          children:
            'Este record está <code>debunked</code>. Reactivarlo exige justificación: queda auditado en el historial.',
        })
      : "";
  return `<div class="layout__side">
    ${flashNote(opts.flash ?? {})}
    ${panel({
      id: "editar",
      title: "Editar contenido",
      children: form({
        action: `/ui/records/${esc(d.id)}/edit`,
        csrf: opts.csrf,
        children: `
        ${textareaField({
          label: "Texto",
          name: "texto",
          value: esc(d.texto),
          rows: 5,
          required: true,
        })}
        ${selectField({
          label: "Tipo",
          name: "tipo",
          options: RECORD_TYPES.map((t) => ({ value: t, selected: t === d.tipo })),
        })}
        ${field({
          label: "Keywords (separadas por coma)",
          name: "keywords",
          value: esc(d.keywords.join(", ")),
        })}
        <p class="hint">Si el texto cambia, se re-vectoriza (la búsqueda semántica queda al día).</p>
        <div class="form__actions">${btn({ variant: "primary", children: "Guardar cambios" })}</div>`,
      }),
    })}
    ${panel({
      id: "estado",
      title: "Cambiar estado",
      children: form({
        action: `/ui/records/${esc(d.id)}/state`,
        csrf: opts.csrf,
        children: `
        ${debunkedNota}
        ${selectField({
          label: "Estado destino",
          name: "estado",
          options: destinos.map((e) => ({ value: e })),
        })}
        ${field({
          label: "Justificación (obligatoria, queda auditada)",
          name: "justificacion",
          required: true,
          placeholder: "por qué cambia de estado",
        })}
        <p class="hint">Transiciones válidas desde <code>${esc(d.estado)}</code>: ${destinos
          .map((e) => `<code>${e}</code>`)
          .join(", ")} (matriz D9).</p>
        <div class="form__actions">${btn({ variant: "primary", children: "Aplicar transición" })}</div>`,
      }),
    })}
  </div>`;
}

export function recordDetailView(
  d: RecordDetail,
  tracks: TrackSummary[],
  feedback: FeedbackNote[] = [],
  opts: { csrf?: string; flash?: { ok?: string; errors?: string[] } } = {},
): string {
  const disputedBanner =
    d.estado === "disputed"
      ? note({
          kind: "warn",
          title: "Estado disputed (D9)",
          children: `Este record tiene una contradicción abierta. Las dos caras se muestran juntas, sin elegir bando:
          ${d.relaciones
            .filter((r) => r.kind === "contradicts")
            .map(
              (r) =>
                `<a href="/ui/records/${esc(r.id)}">${esc(r.id.slice(0, 8))}… ${estadoTag(r.estado)}</a>`,
            )
            .join(" ") || "(sin relation contradicts registrada)"}`,
        })
      : "";

  const evidencia =
    d.evidencia.length === 0
      ? `<p class="hint">Sin evidencia raw.</p>`
      : `<ul class="record-list">${d.evidencia
          .map(
            (e) => `<li>
          <a href="/ui/raw/${esc(e.rawId)}">raw ${esc(e.rawId.slice(0, 8))}…</a>
          <span class="hint">${esc(truncate(e.texto, 100))}</span>
          ${e.fuente ? `<span class="kw">${esc(e.fuente)}</span>` : ""}
          <span class="score">${fmtDate(e.fecha)}</span>
        </li>`,
          )
          .join("\n  ")}</ul>`;

  const relaciones =
    d.relaciones.length === 0
      ? `<p class="hint">Sin relaciones.</p>`
      : `<ul class="record-list">${d.relaciones
          .map(
            (r) => `<li>
          ${chip(r.kind, { mono: true })}
          <a href="/ui/records/${esc(r.id)}">${esc(r.id.slice(0, 8))}…</a>
          ${tipoChip(r.tipo)} ${estadoTag(r.estado)}
        </li>`,
          )
          .join("\n  ")}</ul>`;

  const historial =
    d.historialEstados.length === 0
      ? `<p class="hint">Sin cambios de estado.</p>`
      : tableStack({
          columns: ["de", "a", "actor", "fecha", "justificación"],
          children: d.historialEstados
            .map(
              (h) => `<tr>${td(
                "de",
                h.de ? estadoTag(h.de) : '<span class="hint">(nuevo)</span>',
              )}${td("a", estadoTag(h.a))}${td("actor", esc(h.actor))}${td(
                "fecha",
                fmtDateTime(h.fecha),
                { cls: "nowrap" },
              )}${td(
                "justificación",
                h.justificacion ? esc(h.justificacion) : '<span class="hint">—</span>',
              )}</tr>`,
            )
            .join("\n"),
        });

  // ui-spec: “conteo useful/contradicts + últimas notas” (P2 review H7).
  const notas =
    feedback.length === 0
      ? `<p class="hint">Sin notas de feedback todavía.</p>`
      : `<ul class="record-list">${feedback
          .map(
            (f) => `<li>
          ${estadoTag(f.veredicto === "useful" ? "verified" : "disputed")}
          <span class="hint">${esc(f.agente)}</span>
          <span class="score">${fmtDateTime(f.fecha)}</span>
          ${f.nota ? `<span class="kw">${esc(f.nota)}</span>` : ""}
        </li>`,
          )
          .join("\n  ")}</ul>`;

  const tracksSection =
    tracks.length === 0
      ? ""
      : section({
          id: "t-tracks",
          title: "Tracks que lo citan",
          children: `<ul class="record-list">${tracks
            .map(
              (t) =>
                `<li><a href="/ui/tracks/${esc(t.id)}">${esc(t.titulo)}</a></li>`,
            )
            .join("\n  ")}</ul>`,
        });

  return layout(
    `${pageHead({
      title: "Record",
      line: estadoTag(d.estado),
      sub: `creado por <span class="mono">${esc(d.creadoPor ?? "?")}</span> · ${fmtDateTime(
        d.creadoEn,
      )} · actualizado ${fmtDateTime(d.actualizadoEn)}`,
      stats: stats([
        { label: "useful", value: d.feedbackResumen.useful },
        { label: "contradicts", value: d.feedbackResumen.contradicts },
      ]),
    })}
    ${disputedBanner}
    <p>${tipoChip(d.tipo)} ${d.keywords.length > 0 ? keywordsLine(d.keywords) : ""}</p>
    <div class="layout"><div class="layout__main">
      ${section({
        id: "t-contenido",
        title: "Contenido",
        children: `<div class="prose">${renderMarkdown(d.texto)}</div>`,
      })}
      ${section({ id: "t-feedback", title: "Últimas notas de feedback", children: notas })}
      ${section({ id: "t-evidencia", title: "Evidencia (provenance)", children: evidencia })}
      ${section({ id: "t-relaciones", title: "Relaciones", children: relaciones })}
      ${tracksSection}
      ${section({
        id: "t-historial",
        title: "Historial de estados",
        children: historial,
      })}
      <p><a href="/ui/records">← volver al listado</a></p>
    </div>
    ${accionesRecord(d, opts)}
    </div>`,
    { title: `Record ${d.id.slice(0, 8)}… — Agent Memory Hub Engine`, active: "/ui/records" },
  );
}

// --- Raw entry ---------------------------------------------------------

export function rawDetailView(
  raw: RawEntryRow,
  citando: RecordRow[],
  opts: { csrf?: string; canRestore?: boolean } = {},
): string {
  const list =
    citando.length === 0
      ? `<p class="hint">Ningún record cita esta evidencia todavía.</p>`
      : recordList(citando);
  const meta = kvList(
    [
      raw.agentId ? (["agente", esc(raw.agentId)] as [string, string]) : null,
      raw.sessionId ? (["sesión", esc(raw.sessionId)] as [string, string]) : null,
      raw.source ? (["fuente", chip(raw.source, { mono: true })] as [string, string]) : null,
      raw.origin ? (["origen", esc(raw.origin)] as [string, string]) : null,
      ["creado", fmtDateTime(raw.createdAt)] as [string, string],
    ].filter((x): x is [string, string] => x !== null),
  );
  const cuerpo =
    raw.archivedAt !== null && raw.text === ""
      ? `${note({
          kind: "warn",
          title: "Texto archivado",
          children: `Archivado el ${fmtDateTime(
            raw.archivedAt,
          )} para no crecer sin límite. <strong>Es recuperable</strong>: el archivo se verifica por sha256 al reponerlo.`,
        })}
        ${
          opts.canRestore === true
            ? form({
                action: `/ui/raw/${esc(raw.id)}/restore`,
                csrf: opts.csrf,
                children: `<div class="form__actions">${btn({
                  variant: "primary",
                  children: "Recuperar texto",
                })}</div>`,
              })
            : ""
        }`
      : `<div class="prose">${renderMarkdown(raw.text)}</div>`;
  return layout(
    `${pageHead({ title: "Raw entry" })}
<div class="layout layout--single"><div class="layout__main">
  ${meta}
  ${cuerpo}
  ${section({ id: "t-citando", title: "Records que lo citan", children: list })}
  <p><a href="/ui">← volver al inicio</a></p>
</div></div>`,
    { title: "Raw entry — Agent Memory Hub Engine", active: "" },
  );
}

// --- Tracks ------------------------------------------------------------

export function tracksListView(tracks: TrackSummary[]): string {
  const list =
    tracks.length === 0
      ? empty({
          glyph: "▢",
          title: "Sin topic tracks todavía",
          text: "Se crean con <code>amh curate --tareas tracks</code>.",
        })
      : tableStack({
          columns: ["Track", "Resumen", "Actualizado", "Evidencias"],
          children: tracks
            .map(
              (t) => `<tr>${td(
                "Track",
                `<a href="/ui/tracks/${esc(t.id)}">${esc(t.titulo)}</a>`,
              )}${td("Resumen", esc(truncate(t.resumen, 200)))}${td(
                "Actualizado",
                fmtDate(t.actualizadoEn),
                { cls: "nowrap" },
              )}${td(
                "Evidencias",
                `${t.evidenciaCount} evidencia(s)`,
                { cls: "num" },
              )}</tr>`,
            )
            .join("\n"),
        });
  return layout(
    `${pageHead({ title: "Topic tracks" })}
<div class="layout layout--single"><div class="layout__main">
  ${section({ id: "t-list", title: "Tracks", count: tracks.length, children: list })}
</div></div>`,
    { title: "Tracks — Agent Memory Hub Engine", active: "/ui/tracks" },
  );
}

export function trackDetailView(t: TrackDetail): string {
  const evidencia =
    t.evidencia.length === 0
      ? `<p class="hint">Sin evidencia.</p>`
      : `<ul class="record-list">${t.evidencia
          .map(
            (e) => `<li>
          <a href="/ui/records/${esc(e.recordId)}">${esc(e.recordId.slice(0, 8))}…</a>
          ${tipoChip(e.tipo)} ${estadoTag(e.estado)}
        </li>`,
          )
          .join("\n  ")}</ul>`;
  return layout(
    `${pageHead({
      title: esc(t.titulo),
      sub: `actualizado ${fmtDate(t.actualizadoEn)}`,
    })}
<div class="layout layout--single"><div class="layout__main">
  <p class="section__lead">${esc(t.resumen)}</p>
  ${section({
    id: "t-narrativa",
    title: "Narrativa",
    children: `<div class="prose">${renderMarkdown(t.narrativa)}</div>`,
  })}
  ${section({ id: "t-evidencia", title: "Evidencia", children: evidencia })}
  <p><a href="/ui/tracks">← volver a tracks</a></p>
</div></div>`,
    { title: `${t.titulo} — Agent Memory Hub Engine`, active: "/ui/tracks" },
  );
}

// --- Profile -----------------------------------------------------------

export function profileView(p: ProfileView): string {
  return layout(
    `${pageHead({
      title: "Profile",
      sub: `versión ${p.version} · ${fmtDateTime(p.actualizadoEn)}`,
    })}
<div class="layout layout--single"><div class="layout__main">
  ${section({
    id: "t-profile",
    title: "Contenido",
    children: `<div class="prose">${renderMarkdown(p.contenido)}</div>`,
  })}
</div></div>`,
    { title: "Profile — Agent Memory Hub Engine", active: "/ui/profile" },
  );
}

// --- Search ------------------------------------------------------------

export interface SearchFilters {
  capa: "records" | "raw" | "all";
  tipos: string[];
  estados: string[];
  limite: number;
}

function searchForm(q: string, f: SearchFilters): string {
  return formRow({
    action: "/ui/search",
    attrs:
      'hx-get="/ui/search" hx-trigger="change, submit" hx-target="#search-main" hx-swap="outerHTML" hx-push-url="true"',
    children: `
    ${field({ label: "q", name: "q", value: q, type: "search", required: true })}
    ${selectField({
      label: "capa",
      name: "capa",
      options: (["records", "raw", "all"] as const).map((c) => ({
        value: c,
        selected: f.capa === c,
      })),
    })}
    ${checksGroup({
      legend: "tipos",
      name: "tipo",
      items: TIPOS.map((t) => ({ value: t, checked: f.tipos.includes(t) })),
    })}
    ${checksGroup({
      legend: "estados",
      name: "estado",
      items: ESTADOS.map((e) => ({ value: e, checked: f.estados.includes(e) })),
    })}
    ${selectField({
      label: "límite",
      name: "limite",
      options: [5, 10, 20, 50].map((n) => ({
        value: String(n),
        selected: f.limite === n,
      })),
    })}
    ${btn({ variant: "primary", children: "Buscar" })}`,
  });
}

export function searchView(
  q: string,
  hits: SearchHit[],
  f: SearchFilters,
  opts: { fragment?: boolean } = {},
): string {
  const results =
    hits.length === 0
      ? q
        ? empty({
            glyph: "▢",
            title: `Sin resultados para «${esc(q)}»`,
            text: "Probá con otras palabras o ampliá los filtros.",
          })
        : `<p class="hint">Escribí una consulta para buscar (RRF híbrido, D5).</p>`
      : `<ul class="record-list">${hits
          .map((h) => {
            const badge =
              h.capa === "records" && h.tipo && h.estado
                ? `${tipoChip(h.tipo)} ${estadoTag(h.estado)}`
                : chip("raw", { mono: true });
            const link =
              h.capa === "records"
                ? `/ui/records/${esc(h.id)}`
                : `/ui/raw/${esc(h.id)}`;
            const faces =
              h.estado === "disputed" && h.relaciones.length > 0
                ? `<span class="kw">caras disputed: ${h.relaciones
                    .map(
                      (r) =>
                        `<a href="/ui/records/${esc(r.id)}">${esc(r.id.slice(0, 8))}… ${estadoTag(r.estado)}</a>`,
                    )
                    .join(" ")}</span>`
                : "";
            return `<li>
          <span class="score">score ${h.score.toFixed(4)}</span>
          ${badge}
          <a href="${link}">${esc(truncate(h.texto, 160))}</a>
          ${keywordsLine(h.keywords)}
          ${faces}
        </li>`;
          })
          .join("\n  ")}</ul>`;
  const main = `<div id="search-main">
  ${searchForm(q, f)}
  ${section({ id: "t-resultados", title: "Resultados", count: q ? hits.length : undefined, children: results })}
</div>`;
  if (opts.fragment === true) return main;
  return layout(
    `${pageHead({
      title: "Buscar",
      sub: q ? `${hits.length} resultado(s) para «${esc(q)}»` : undefined,
    })}
<div class="layout layout--single"><div class="layout__main">
  ${main}
</div></div>`,
    { title: "Buscar — Agent Memory Hub Engine", active: "/ui/search", hx: true },
  );
}

// --- Revisión ----------------------------------------------------------

/**
 * Explica en castellano qué haría aceptar un item.
 *
 * Es un `Record<ReviewActionType, …>`: si se agrega un tipo de acción en
 * `memory/types.ts` y no se documenta acá, ESTO NO COMPILA. Es la garantía de
 * que la UI y el ejecutor no se desincronicen.
 */
const ACCION_LEGIBLE: Record<ReviewActionType, (a: ReviewAction) => string> = {
  promotion: (a) =>
    `Aceptar <strong>promueve</strong> ${recDe(a)} a <code>${esc(a.estado ?? "?")}</code>.`,
  link: (a) => `Aceptar crea una <strong>relación</strong> con ${recDe(a)}.`,
  merge: (a) =>
    `Aceptar <strong>fusiona</strong> ${recDe(a)} con este: el contenido queda en un record nuevo enlazado y se une la proveniencia.`,
  update: (a) =>
    `Aceptar <strong>reemplaza el texto</strong> de ${recDe(a)} con el de este record (re-vectoriza) y une la proveniencia.`,
  retype: (a) =>
    `Aceptar <strong>cambia el tipo</strong> de ${recDe(a)} a <code>${esc(a.tipo_destino ?? "?")}</code>.`,
};

function recDe(a: ReviewAction): string {
  return a.record_id ? `«${a.record_id.slice(0, 8)}…»` : "el record del item";
}

function accionLegible(it: ReviewQueueItemDTO): string {
  const a = it.accion_sugerida;
  if (a === undefined) {
    return "No trae acción automática: aceptar solo lo marca como resuelto.";
  }
  const fn = ACCION_LEGIBLE[a.tipo];
  if (fn === undefined) {
    // No puede pasar en compilación; defensa por datos viejos en la DB.
    return "tipo de acción desconocido en este item: aceptar solo lo marca como resuelto.";
  }
  return fn(a);
}

/** ¿El item es una contradicción decidible (dos caras)? */
function esContradiccion(it: ReviewQueueItemDTO): boolean {
  return (
    (it.kind === "contradiction" || it.kind === "low_confidence") &&
    it.record_ids.length >= 2
  );
}

/** Escapa y acorta un id de record para mostrarlo. */
const recLabel = (id: string): string => esc(id.slice(0, 8)) + "…";

/**
 * Acciones de un item pendiente.
 *
 * Las contradicciones (incluye `low_confidence`) NO traen acción sugerida
 * —el curador no se anima a decidir—, así que acá se ofrecen las decisiones
 * de fondo: elegir la cara correcta, retirar una, o dejar ambas en disputa.
 * El resto de los kinds usan aceptar/descartar (con acción sugerida, si hay).
 */
function itemActions(
  it: ReviewQueueItemDTO,
  estado: string,
  csrf: string | undefined,
): string {
  if (estado !== "pending" || csrf === undefined) return "";
  // htmx (D15 fase 2): el POST reemplaza solo #review-main. Sin JS el
  // form POST clásico sigue funcionando (degradación elegante).
  const hx = 'hx-target="#review-main" hx-swap="outerHTML"';
  const descartar = form({
    action: `/ui/review/${esc(it.id)}/resolve`,
    csrf,
    hidden: { resolucion: "dismissed" },
    cls: "form__actions",
    attrs: `hx-post="/ui/review/${esc(it.id)}/resolve" ${hx}`,
    children: btn({ variant: "quiet", small: true, children: "Descartar" }),
  });

  if (!esContradiccion(it)) {
    // En un duplicado con dos records, además de aceptar la sugerencia
    // (merge) el humano puede preferir que el texto NUEVO reemplace al
    // existente: es la misma decisión que el pipeline toma solo con
    // confianza alta (`action: "update"`).
    const target = it.record_ids[1];
    const update =
      it.kind === "duplicate" && it.record_ids.length >= 2 && target !== undefined
        ? form({
            action: `/ui/review/${esc(it.id)}/action`,
            csrf,
            hidden: { accion: "update", record_id: target },
            cls: "form__actions",
            attrs: `hx-post="/ui/review/${esc(it.id)}/action" ${hx}`,
            children: btn({
              variant: "quiet",
              small: true,
              children: "Quedarme con el texto nuevo",
            }),
          })
        : "";
    return `<div class="form__actions">
        ${form({
          action: `/ui/review/${esc(it.id)}/resolve`,
          csrf,
          cls: "form__actions",
          attrs: `hx-post="/ui/review/${esc(it.id)}/resolve" ${hx}`,
          children:
            btn({ variant: "primary", small: true, name: "resolucion", value: "accepted", children: "Aceptar" }) +
            btn({ variant: "quiet", small: true, name: "resolucion", value: "dismissed", children: "Descartar" }),
        })}
        ${update}
      </div>`;
  }

  const filas = it.record_ids
    .map(
      (rid) => `<div class="form__actions">
        <span class="hint mono">«${recLabel(rid)}</span>
        ${form({
          action: `/ui/review/${esc(it.id)}/contradiction`,
          csrf,
          hidden: { accion: "keep", record_id: rid },
          cls: "form__actions",
          attrs: `hx-post="/ui/review/${esc(it.id)}/contradiction" ${hx}`,
          children: btn({
            variant: "primary",
            small: true,
            children: "✓ esta es la correcta",
          }),
        })}
        ${form({
          action: `/ui/review/${esc(it.id)}/contradiction`,
          csrf,
          hidden: { accion: "retire", record_id: rid },
          cls: "form__actions",
          attrs: `hx-post="/ui/review/${esc(it.id)}/contradiction" ${hx}`,
          children: btn({
            variant: "danger",
            small: true,
            children: "✗ retirar",
          }),
        })}
      </div>`,
    )
    .join("");
  return `<div class="form">
      ${filas}
      <div class="form__actions">
        ${form({
          action: `/ui/review/${esc(it.id)}/contradiction`,
          csrf,
          hidden: { accion: "both" },
          cls: "form__actions",
          attrs: `hx-post="/ui/review/${esc(it.id)}/contradiction" ${hx}`,
          children: btn({
            variant: "primary",
            small: true,
            children: "Ambas son válidas (disputed)",
          }),
        })}
        ${descartar}
      </div>
    </div>`;
}

export function reviewView(
  items: ReviewQueueItemDTO[],
  pendientesTotal: number,
  estado: string,
  opts: {
    csrf?: string;
    flash?: { ok?: string; errors?: string[] };
    /** Solo el fragmento actualizable (htmx, D15 fase 2): flash + filtros + lista. */
    fragment?: boolean;
  } = {},
): string {
  // El contador refleja lo que se está viendo: pendientes (cola viva) o
  // el listado accepted/dismissed (P2 review H7: no confundir).
  const mostrado = estado === "pending" ? pendientesTotal : items.length;
  const etiqueta =
    estado === "pending" ? "Cola de revisión" : `Revisión (${estado})`;
  const list =
    items.length === 0
      ? empty({
          glyph: "✓",
          title: `No hay items ${esc(estado)}`,
        })
      : items
          .map((it) => {
            const candidato =
              it.candidato_texto !== undefined
                ? `<p class="hint">contra: «${esc(truncate(it.candidato_texto, 200))}»</p>`
                : "";
            const acciones = itemActions(it, estado, opts.csrf);
            return `<div class="panel">
        <div class="panel__head">
          ${chip(it.kind, { mono: true })}
          ${it.confidence !== null ? `<span class="score">conf ${it.confidence.toFixed(2)}</span>` : ""}
          <span class="fold__meta">${fmtDateTime(it.creado_en)}</span>
        </div>
        <div class="panel__body">
          <p>${esc(it.resumen)}</p>
          ${candidato}
          ${
            it.record_ids.length > 0
              ? `<p class="hint">records: ${it.record_ids
                  .map((id) => `<a href="/ui/records/${esc(id)}">${recLabel(id)}</a>`)
                  .join(" ")}</p>`
              : ""
          }
          ${
            estado === "pending"
              ? `<p class="hint">${
                  esContradiccion(it)
                    ? "Dos caras que se contradicen: elegí cuál sostener, o dejá constancia de que ambas valen."
                    : accionLegible(it)
                }</p>`
              : ""
          }
          ${acciones}
        </div>
      </div>`;
          })
          .join("\n");

  const main = `<div id="review-main">
    ${flashNote(opts.flash ?? {})}
    <p class="section__lead">Aceptar ejecuta la acción sugerida (y queda auditado con tu decisión);
      descartar solo archiva el item. Nada se borra: el histórico queda en <code>accepted</code>/<code>dismissed</code>.</p>
    <div class="layout layout--single"><div class="layout__main">
      ${formRow({
        action: "/ui/review",
        attrs:
          'hx-get="/ui/review" hx-trigger="change, submit" hx-target="#review-main" hx-swap="outerHTML" hx-push-url="true"',
        children: `
        ${selectField({
          label: "estado",
          name: "estado",
          options: ["pending", "accepted", "dismissed"].map((s) => ({
            value: s,
            selected: estado === s,
          })),
        })}
        ${btn({ children: "Ver" })}`,
      })}
      ${list}
    </div></div>
  </div>`;
  if (opts.fragment === true) return main;
  return layout(
    `${pageHead({ title: etiqueta, stats: stats([{ label: estado, value: mostrado }]) })}
    ${main}`,
    { title: "Revisión — Agent Memory Hub Engine", active: "/ui/review", hx: true },
  );
}

// --- Configuración (H9) -------------------------------------------------
//
// Única superficie de escritura de la UI: modelos del curador (LLM +
// decision provider) y horario del schedule. Los formularios son POST
// clásicos (sin JS); el servidor valida y redirige con un flash.

export interface SettingsFormValues {
  curator?: { url: string; model: string; timeout_ms: string };
  decision?: {
    provider: string;
    url: string;
    model: string;
    high: string;
    low: string;
  };
  schedule?: { cron: string; enabled: boolean };
  scheduleNarrative?: { cron: string; enabled: boolean };
  ingest?: {
    enabled: boolean;
    window_days: string;
    retention_days: string;
    cap_chars: string;
    archive_dir: string;
    dirs: string;
  };
  embedding?: {
    provider: string;
    url: string;
    timeout_ms: string;
    model_id: string;
    vectorize_batch: string;
    vectorize_interval_ms: string;
    fallback_local: boolean;
  };
  search?: {
    min_similarity: string;
    rerank_enabled: boolean;
    rerank_candidates: string;
    rerank_model: string;
  };
  /** Draft del bind (pestaña Acceso) para re-renderizar sin guardar. */
  access?: { host: string; port: string; session_ttl_ms: string };
}

export interface SettingsFlash {
  ok?: string;
  errors?: string[];
}

function apiKeyField(hasApiKey: boolean, label: string): string {
  return `${field({
    label: `${label} (API key)`,
    name: "api_key",
    type: "password",
    placeholder: hasApiKey
      ? "(guardada: dejar vacío para conservar)"
      : "(sin configurar)",
    autocomplete: "new-password",
  })}
      ${check({
        name: "clear_api_key",
        label: "borrar la API key guardada",
      })}
      <p class="hint">Si está seteada, el hub envía
        <code>Authorization: Bearer &lt;key&gt;</code>. Nunca se vuelve a mostrar en la UI.</p>`;
}

/**
 * Pestañas de configuración.
 *
 * Es navegación por links (`/ui/config?tab=…`), no JS: el CSP es
 * `default-src 'none'`. Cada pestaña muestra UNA sección con SU único botón de
 * guardar, que es el punto: con seis formularios en una página era fácil
 * apretar el que no era.
 */
export const CONFIG_TABS = [
  { id: "curador", label: "Curador" },
  { id: "decisiones", label: "Decisiones" },
  { id: "horario", label: "Horario" },
  { id: "embeddings", label: "Embeddings" },
  { id: "busqueda", label: "Búsqueda" },
  { id: "ingesta", label: "Ingesta" },
  { id: "acceso", label: "Acceso" },
] as const;

export type ConfigTab = (typeof CONFIG_TABS)[number]["id"];

function configTabs(active: ConfigTab): string {
  const items = CONFIG_TABS.map(
    (t) =>
      `<a class="chip${t.id === active ? " chip--active" : ""}" href="/ui/config?tab=${t.id}"${
        t.id === active ? ' aria-current="page"' : ""
      }>${esc(t.label)}</a>`,
  ).join("\n      ");
  return `<nav class="tabs" aria-label="Secciones de configuración">
      ${items}
    </nav>`;
}

function schedulePreview(cron: string): string {
  try {
    const runs = nextRuns(parseCron(cron), new Date(), 3);
    if (runs.length === 0) {
      return `<p class="hint">Con el cron guardado no hay corridas en el próximo año.</p>`;
    }
    return `<p class="hint">Próximas corridas (hora local):</p>
      <ul class="record-list">${runs
        .map((r) => `<li><span class="mono">${esc(fmtLocalDateTime(r))}</span></li>`)
        .join("\n  ")}</ul>`;
  } catch {
    return `<p class="hint">El cron guardado no es válido; el scheduler no correrá.</p>`;
  }
}

function lastJobBlock(job: LastCuratorJob | null): string {
  if (!job) {
    return `<p class="hint">Todavía no hay ninguna corrida del curador.</p>`;
  }
  const enCurso = job.status === "running";
  // Fecha según el estado: terminado → finished_at; en curso → started_at;
  // programada → scheduled_at. (Antes era finished_at ?? scheduled_at, así que
  // una corrida en curso —sin finished_at ni scheduled_at— quedaba sin fecha.)
  const when = job.finished_at ?? job.started_at ?? job.scheduled_at;
  const whenStr = when ? fmtLocalDateTime(when) : "—";
  // Banner destacado mientras corre: el chip de estado, solito, se pasa por alto.
  const banner = enCurso
    ? note({
        kind: "info",
        title: "Corrida del curador en curso",
        children: `Empezó ${whenStr}. El estado se actualiza solo; no hace falta recargar.`,
      })
    : "";
  // Tareas que pidió la corrida (jobs anteriores a este campo no lo traen).
  const tareas =
    job.tareas !== null && job.tareas.length > 0
      ? ` · tareas: ${esc(job.tareas.join(", "))}`
      : "";
  return `${banner}
    <p>${chip(job.status, { mono: true })}
      <span class="hint">${whenStr}</span>
      <span class="hint">job <span class="mono">${esc(job.id.slice(0, 8))}…</span></span>
      ${tareas ? `<span class="hint">${tareas}</span>` : ""}
    </p>
    ${job.error ? note({ kind: "danger", title: "error", children: esc(job.error) }) : ""}`;
}

/**
 * Bloque «Última corrida» con auto-refresco. Mientras hay una corrida en curso
 * (`status === "running"`), el bloque se suscribe a un polling de 5s que
 * re-solicita `/ui/config/last-job` y se re-renderiza solo: cuando la corrida
 * termina, el server devuelve el bloque SIN el atributo de polling y el
 * refresco se corta solo. Sin corrida en curso, el bloque es estático.
 */
export function ultimaCorridaBlock(job: LastCuratorJob | null): string {
  const enCurso = job?.status === "running";
  const poll = enCurso
    ? ` hx-get="/ui/config/last-job" hx-trigger="every 5s" hx-target="#amh-last-job" hx-swap="outerHTML"`
    : "";
  return `<div id="amh-last-job"${poll}>${lastJobBlock(job)}</div>`;
}

/** Campos del modo local: el catálogo del paquete, con su dimensión. */
function embeddingLocalFields(
  s: SettingsSnapshot,
  v: SettingsFormValues,
): string {
  return `${selectField({
    label: "Modelo de embeddings (local)",
    name: "model_id",
    options: modelosParaElegir(undefined, s).map((m) => ({
      value: m.model_id,
      label:
        `${m.model_id} · ${m.dim}d` +
        (m.model_id === s.embedding.model_id ? " (activo)" : "") +
        (s.embedding.next?.model_id === m.model_id ? " (pendiente)" : ""),
      selected:
        (v.embedding?.model_id ||
          s.embedding.next?.model_id ||
          s.embedding.model_id) === m.model_id,
    })),
    hint: "Modelos que corren in-process. Cambiar queda pendiente hasta correr amh reindex.",
  })}
  <p class="hint">¿El modelo ya lo sirve tu servidor (vLLM/TEI/LiteLLM)? Cambiá
    arriba a «en un servidor propio» y detectá sus modelos.</p>`;
}

/**
 * Campos del modo servidor: URL/key/timeout/respaldo, detección de modelos del
 * SERVIDOR y prueba real. El catálogo local no aplica acá: el modelo lo define
 * el endpoint, y puede llamarse distinto de nuestros cuatro conocidos.
 */
function embeddingRemoteFields(opts: {
  s: SettingsSnapshot;
  v: SettingsFormValues;
  descubiertos?: { model_id: string; dim: number }[];
  hidden?: Record<string, string>;
  csrf?: string;
}): string {
  const { s, v } = opts;
  const campos = embeddingServerFields({
    provider: "http",
    url: v.embedding?.url ?? s.embedding.url,
    timeout_ms:
      v.embedding?.timeout_ms ??
      (s.embedding.timeout_ms === null ? "" : String(s.embedding.timeout_ms)),
    fallback_local: v.embedding?.fallback_local ?? s.embedding.fallbackLocal,
    hasApiKey: s.embedding.hasApiKey,
    hidden: opts.hidden,
    csrf: opts.csrf,
  });
  // Sin detección, la lista mínima es lo que ya conocemos del servidor: el
  // modelo activo y el pendiente. Nunca el catálogo local (no aplica a un
  // endpoint remoto).
  const conocidos: { model_id: string; dim: number }[] = [];
  const sumar = (id: string | undefined, dim: number | undefined) => {
    if (id === undefined || id === "") return;
    if (!conocidos.some((m) => m.model_id === id)) {
      conocidos.push({ model_id: id, dim: dim ?? 0 });
    }
  };
  sumar(s.embedding.model_id, s.embedding.dim);
  sumar(s.embedding.next?.model_id, s.embedding.next?.dim);
  const modelos = opts.descubiertos ?? conocidos;
  // Quién queda seleccionado: lo que el usuario eligió > lo pendiente > lo
  // activo. Si ese id NO está en la lista del servidor (p. ej. el activo es un
  // modelo local y el endpoint sirve otros), se elige el primero en vez de
  // dejar el `<select>` sin selección: eso mandaba el primer valor pero un
  // `model_dim` vacío, y guardar fallaba con "modelo desconocido".
  const preferido =
    v.embedding?.model_id || s.embedding.next?.model_id || s.embedding.model_id;
  const elegido = modelos.some((m) => m.model_id === preferido)
    ? preferido
    : (modelos[0]?.model_id ?? "");
  const selector = `${selectField({
          label: "Modelo del servidor",
          name: "model_id",
          options: modelos.map((m) => ({
            value: m.model_id,
            label:
              `${m.model_id} · ${m.dim}d` +
              (m.model_id === s.embedding.model_id ? " (activo)" : "") +
              (s.embedding.next?.model_id === m.model_id ? " (pendiente)" : ""),
            selected: elegido === m.model_id,
          })),
          hint:
            opts.descubiertos === undefined
              ? "Lo que ya está configurado. Pulsá «Detectar modelos del servidor» para ver todos los que sirve."
              : "Modelos descubiertos en el servidor. Elegí uno, probalo y guardá.",
        })}
        <input type="hidden" name="model_dim" value="${hashDim(modelos, elegido)}">
        <input type="hidden" name="embedding_detected" value="1">`;
  return `${campos}
  ${selector}
  <div class="form__actions">
    ${btn({
      variant: "quiet",
      name: "accion",
      value: "probar",
      children: "Probar el modelo elegido",
    })}
    <span class="hint">hace un embed real de prueba contra el servidor</span>
  </div>`;
}

export function settingsView(
  s: SettingsSnapshot,
  opts: {
    flash?: SettingsFlash;
    values?: SettingsFormValues;
    /** Token CSRF de la instancia (hidden en cada form POST). */
    csrf?: string;
    /** Modelos descubiertos del endpoint (dropdown en vez de texto). */
    models?: string[];
    /** Draft server-side con la API key ingresada para listar modelos. */
    draft?: string;
    /** Modelos de embeddings descubiertos en el servidor (dropdown). */
    embeddingModels?: { model_id: string; dim: number }[];
    /** Pestaña activa (una sección por vez). */
    tab?: ConfigTab;
    /** Hay lanzador de corrida (el hub corre en este proceso). */
    puedeCurar?: boolean;
  } = {},
): string {
  const v = opts.values ?? {};
  const tab: ConfigTab = CONFIG_TABS.some((t) => t.id === opts.tab)
    ? (opts.tab as ConfigTab)
    : "curador";
  const curator = v.curator ?? {
    url: s.curator.url,
    model: s.curator.model,
    timeout_ms: String(s.curator.timeout_ms),
  };
  const decision = v.decision ?? {
    provider: s.decision.provider,
    url: s.decision.url,
    model: s.decision.model,
    high: String(s.decision.thresholds.high),
    low: String(s.decision.thresholds.low),
  };
  const schedule = v.schedule ?? {
    cron: s.schedule.cron,
    enabled: s.schedule.enabled,
  };
  const scheduleNarrative = v.scheduleNarrative ?? {
    cron: s.schedule.narrative.cron,
    enabled: s.schedule.narrative.enabled,
  };
  const ingest = v.ingest ?? {
    enabled: s.ingest.enabled,
    window_days: String(s.ingest.window_days),
    retention_days: String(s.ingest.retention_days),
    cap_chars: String(s.ingest.cap_chars),
    archive_dir: s.ingest.archive_dir,
    dirs: s.ingest.dirs.join("\n"),
  };
  const embedding = v.embedding ?? {
    provider: s.embedding.provider,
    url: s.embedding.url,
    timeout_ms: s.embedding.timeout_ms === null ? "" : String(s.embedding.timeout_ms),
    model_id: s.embedding.model_id,
    vectorize_batch: String(s.vectors.batch),
    vectorize_interval_ms: String(s.vectors.interval_ms),
    fallback_local: s.embedding.fallbackLocal,
  };
  const search = v.search ?? {
    min_similarity: String(s.search.min_similarity),
    rerank_enabled: s.search.rerank.enabled,
    rerank_candidates: String(s.search.rerank.candidates),
    rerank_model: s.search.rerank.model_id,
  };
  const access = v.access ?? {
    host: s.access.host,
    port: String(s.access.port),
    session_ttl_ms: String(Math.round(s.auth.session_ttl_ms / 60000)),
  };

  const hidden: Record<string, string> = {};
  if (opts.csrf !== undefined) hidden.csrf = esc(opts.csrf);
  if (opts.draft !== undefined) hidden.draft = esc(opts.draft);
  const models = opts.models ?? [];
  const modelField =
    models.length > 0
      ? `${selectField({
          label: "Modelo",
          name: "model",
          options: models.map((m) => ({ value: m, selected: m === curator.model })),
        })}
        <p class="hint">${models.length} modelo(s) del endpoint.
          La API key ingresada se usará al guardar (no se muestra).
          <a href="/ui/config">Editar modelo manualmente</a>.</p>`
      : field({
          label: "Modelo",
          name: "model",
          value: curator.model,
          placeholder: "deepseek-chat",
          hint: "Escribilo a mano o usá <strong>Ver modelos</strong> para descubrirlos desde el endpoint.",
        });

  const flashBlock = opts.flash?.errors?.length
    ? note({
        kind: "danger",
        title: "No se guardó",
        children: `<ul>${opts.flash.errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`,
      })
    : opts.flash?.ok
      ? note({ kind: "ok", children: esc(opts.flash.ok) })
      : "";

  return layout(
    `${pageHead({
      title: "Configuración",
      sub: "Los cambios se guardan en la base del hub y aplican en la próxima corrida. El schedule se re-lee cada 30 s, sin reiniciar.",
    })}
    ${configTabs(tab)}
    ${flashBlock}
    <div class="layout layout--single"><div class="layout__main">

    ${tab !== "curador" ? "" : section({
      id: "t-modelos",
      title: "Modelos del curador",
      children: `
      ${facts([
        [
          "Embeddings",
          `${chip(s.embedding.model_id, { mono: true })} <span class="hint">${s.embedding.dim} dims</span>`,
        ],
      ])}
      <p class="hint">Solo lectura desde la UI: cambiar el modelo de
        embeddings exige reindexar la base (D4).</p>

      <h3>LLM generativo (OpenAI-compatible)</h3>
      ${form({
        action: "/ui/config/curator",
        hidden,
        children: `
        ${field({
          label: "URL del endpoint",
          name: "url",
          value: curator.url,
          placeholder: "https://api.deepseek.com",
          hint: "Acepta la base (<code>https://api.deepseek.com</code>, <code>http://localhost:4000</code>), <code>.../v1</code> o el endpoint completo <code>/chat/completions</code>: se normaliza sola. Vacío = curador sin LLM (solo corre <code>estados</code>).",
        })}
        ${modelField}
        ${apiKeyField(s.curator.hasApiKey, "LLM")}
        ${field({
          label: "Timeout por corrida (ms)",
          name: "timeout_ms",
          value: curator.timeout_ms,
          type: "number",
          min: 0,
          max: CURATOR_MAX_TIMEOUT_MS,
          hint: "<code>0</code> = sin timeout.",
        })}
        <div class="form__actions">
          ${btn({ variant: "primary", children: "Guardar LLM" })}
          ${btn({
            children: "Probar conexión",
            attrs: 'formaction="/ui/config/curator/test" formnovalidate',
          })}
          ${btn({
            children: "Ver modelos",
            attrs: 'formaction="/ui/config/curator/models" formnovalidate',
          })}
        </div>
        <p class="hint">Probar y ver modelos usan los valores de este
          formulario (no hace falta guardar) y no persisten nada.</p>`,
      })}`,
    })}

    ${tab !== "decisiones" ? "" : section({
      id: "t-decisiones",
      title: "Decisiones (dictámenes)",
      children: `
      <p class="section__lead">Quién responde «¿es duplicado? ¿se contradicen?
        ¿se corroboran?». Es un provider aparte del LLM que destila: puede ser
        el mismo servidor o uno distinto.</p>
      ${form({
        action: "/ui/config/decision",
        hidden,
        children: `
        ${field({
          label: "Provider",
          name: "provider",
          value: decision.provider,
          placeholder: "jev",
          hint: "<code>jev</code>/<code>typesafe</code> usa el contrato real de TypeSafe System One (<code>POST /v1/systemone</code>). Otro id usa el contrato legacy <code>POST {question}</code>.",
        })}
        ${field({
          label: "Modelo (TypeSafe)",
          name: "model",
          value: decision.model,
          placeholder: "jev-latest",
          hint: "Nombre de <code>GET https://api.typesafe.ai/v1/models</code> (ej. <code>jev-latest</code>). El legacy lo ignora.",
        })}
        ${field({
          label: "URL del endpoint",
          name: "url",
          value: decision.url,
          placeholder: "https://api.typesafe.ai",
          hint: "TypeSafe: base o <code>/v1/systemone</code> (se completa sola). Legacy: tu endpoint <code>POST {question}</code>.",
        })}
        ${apiKeyField(s.decision.hasApiKey, "Decision provider")}
        ${field({
          label: "Umbral alto",
          name: "high",
          value: decision.high,
          type: "number",
          min: 0,
          max: 1,
          step: "any",
          hint: "0 a 1, admite decimales (ej. 0.85). ≥ alto: acción autónoma auditada.",
        })}
        ${field({
          label: "Umbral bajo",
          name: "low",
          value: decision.low,
          type: "number",
          min: 0,
          max: 1,
          step: "any",
          hint: "0 a 1, admite decimales (ej. 0.45). Entre bajo y alto: va a la cola de revisión; debe ser &lt; alto.",
        })}
        <div class="form__actions">
          ${btn({ variant: "primary", children: "Guardar decisiones" })}
          ${btn({
            children: "Probar conexión",
            attrs: 'formaction="/ui/config/decision/test" formnovalidate',
          })}
        </div>
        <p class="hint">El probe usa los valores de este formulario y
          hace una pregunta trivial real; no persiste nada.</p>`,
      })}`,
    })}

    ${tab !== "horario" ? "" : section({
      id: "t-horario",
      title: "Horario del curador",
      children: `
      ${form({
        action: "/ui/config/schedule",
        hidden,
        children: `
        ${check({
          name: "enabled",
          label: "activar el schedule",
          checked: schedule.enabled,
        })}
        ${field({
          label: "Cron (minuto hora día mes día-semana)",
          name: "cron",
          value: schedule.cron,
          placeholder: "0 3 * * *",
          required: true,
          hint: "5 campos, hora local del proceso. Ejemplos: <code>0 3 * * *</code> (diario 03:00), <code>*/30 * * * *</code> (cada 30 min), <code>0 2 * * 1-5</code> (L-V 02:00).",
        })}
        <div class="form__actions">${btn({ variant: "primary", children: "Guardar horario" })}</div>`,
      })}
      ${fold({
        summary: "Estado del schedule",
        meta: `${schedule.enabled ? "activo" : "desactivado"} · ${s.schedule.cron}${s.schedule.narrative.enabled ? ` + narrativo ${s.schedule.narrative.cron}` : ""}`,
        open: true,
        children: `<p class="hint">zona local del proceso</p>${schedulePreview(s.schedule.cron)}`,
      })}
      ${form({
        action: "/ui/config/schedule/narrative",
        hidden,
        children: `
        <p class="section__lead">Horario narrativo (tracks + profile + estados)</p>
        <p class="hint">Cron APARTE para las tareas baratas: se gatean por
          novedad (solo corren si hubo records nuevos), así el profile se
          refresca aunque el backlog de destilado tarde varias corridas en
          drenar. Dejá el principal en diario y este cada pocas horas.</p>
        ${check({
          name: "enabled",
          label: "activar el schedule narrativo",
          checked: scheduleNarrative.enabled,
        })}
        ${field({
          label: "Cron narrativo (minuto hora día mes día-semana)",
          name: "cron",
          value: scheduleNarrative.cron,
          placeholder: "0 4 * * *",
          required: true,
          hint: "5 campos, hora local del proceso. Ejemplos: <code>0 */6 * * *</code> (cada 6 h), <code>*/30 * * * *</code> (cada 30 min).",
        })}
        <div class="form__actions">${btn({ variant: "primary", children: "Guardar horario narrativo" })}</div>
        <p class="hint">zona local del proceso</p>${schedulePreview(scheduleNarrative.cron)}`,
      })}
      ${fold({
        summary: "Última corrida",
        open: true,
        children: `${ultimaCorridaBlock(s.lastJob)}
        ${
          s.lastJob?.status === "running"
            ? `${form({
                action: "/ui/config/curate/cancel",
                hidden,
                children: `
                <p class="hint">Detiene la corrida en curso (cancelación
                  cooperativa: se materializa en el próximo checkpoint). El job
                  queda <strong>cancelled</strong>; lo commiteado se conserva.</p>
                <div class="form__actions">
                  ${btn({ variant: "danger", children: "Detener corrida" })}
                </div>`,
              })}`
            : opts.puedeCurar === true
              ? `${form({
                  action: "/ui/config/curate",
                  hidden,
                  children: `
                  <p class="hint">Lanza una corrida en <strong>segundo plano</strong>:
                    el hub sigue respondiendo y el progreso aparece acá arriba.
                    Con un corpus grande puede tardar minutos.</p>
                  ${selectField({
                    label: "Tareas de la corrida",
                    name: "preset",
                    options: [
                      { value: "todas", label: "Todas (completa, por defecto)" },
                      { value: "destilado", label: "Solo destilado (drena el backlog de raws)" },
                      { value: "narrativas", label: "Solo narrativas (estados, tracks, profile)" },
                    ],
                    hint: "Las narrativas están gateadas por novedad: si no hubo records nuevos, no gastan LLM.",
                  })}
                  <div class="form__actions">
                    ${btn({ variant: "primary", children: "Lanzar una corrida ahora" })}
                  </div>`,
                })}`
              : `<p class="hint">Para forzar una corrida ahora:
                   <code>amh curate</code> o la tool MCP <code>run_curator</code>.</p>`
        }`,
      })}`,
    })}

    ${tab !== "embeddings" ? "" : section({
      id: "t-embeddings",
      title: "Embeddings (dónde se calculan)",
      children: `
      <p class="section__lead">Modelo activo: <strong>${s.embedding.model_id}</strong>
        (${s.embedding.dim}d)${s.embedding.provider === "http" ? " · calculado en un servidor" : " · calculado en esta máquina"}.</p>
      ${
        s.embedding.next === null
          ? ""
          : `<p class="notice"><strong>Cambio de modelo pendiente:</strong> ${s.embedding.next.model_id}
             (${s.embedding.next.dim}d). Se aplica re-vectorizando con el hub parado:
             <code>amh reindex</code>. Hasta entonces se sigue usando ${s.embedding.model_id}.</p>`
      }
      <p class="hint">Cambiar solo <strong>dónde</strong> se calculan (local ↔ servidor)
        con el <strong>mismo modelo</strong> no requiere reindexar: los vectores son
        compatibles. Cambiar de <strong>modelo</strong> sí: hay que re-vectorizar.</p>
      ${vectorsBlock(s)}
      ${form({
        action: "/ui/config/embedding",
        hidden,
        children: `
        ${/**
         * Sin JS a propósito: el CSP es `default-src 'none'` y el layout sólo
         * carga htmx si la vista lo pide, así que un `<select hx-post>` no
         * hace nada. El link con `?emb=` es un borrador: muestra los campos
         * del modo elegido y se persiste al guardar.
         */ ""}
        <div class="field">
          <label>Dónde se calculan</label>
          <p class="hint">
            ${embedding.provider === "http"
              ? `<strong>en un servidor propio (OpenAI-compatible)</strong> · <a href="/ui/config?emb=local">cambiar a esta máquina</a>`
              : `<strong>en esta máquina (in-process)</strong> · <a href="/ui/config?emb=http">calcular en un servidor propio</a>`}
          </p>
          <input type="hidden" name="provider" value="${embedding.provider === "http" ? "http" : "local"}">
        </div>

        ${embedding.provider === "http"
          ? embeddingRemoteFields({
              s,
              v,
              descubiertos: opts.embeddingModels,
              hidden,
              csrf: opts.csrf,
            })
          : embeddingLocalFields(s, v)}

        ${field({
          label: "Intervalo del goteo (min)",
          name: "vectorize_interval_ms",
          value: String(Math.round(Number(embedding.vectorize_interval_ms || 0) / 60000) || 5),
          type: "number",
          min: 0,
          hint: "Cada cuánto vectoriza pendientes en background. 0 = apagado.",
        })}
        ${field({
          label: "Vectores por tanda",
          name: "vectorize_batch",
          value: embedding.vectorize_batch,
          type: "number",
          min: 0,
          max: 500,
          hint: "Cuántos por cada tick. 0 = apagado.",
        })}
        <p class="hint">Cambiar de <strong>modelo</strong> o de dimensión no se
          hace acá: exige migrar el esquema y re-vectorizar. Queda
          <em>pendiente</em> y se aplica con el hub parado:
          <code>amh reindex</code>.</p>
        <div class="form__actions">${btn({ variant: "primary", children: "Guardar" })}</div>`,
      })}`,
    })}

    ${tab !== "busqueda" ? "" : section({
      id: "t-busqueda",
      title: "Búsqueda",
      children: `
      <p class="section__lead">Cómo se rankean los resultados de <code>search</code>.
        El <strong>reranker</strong> es un cross-encoder que re-puntúa los mejores
        candidatos del ranking híbrido: mejora mucho el orden, pero suma latencia.</p>
      ${form({
        action: "/ui/config/search",
        hidden,
        children: `
        ${field({
          label: "Piso de similitud",
          name: "min_similarity",
          value: search.min_similarity,
          type: "number",
          min: "0.01",
          max: "1",
          step: "0.01",
          required: true,
          hint: "0.3 por defecto. Más alto = menos ruido, menos recall.",
        })}
        ${check({
          name: "rerank_enabled",
          label: "re-rankear con cross-encoder (más preciso, más lento)",
          checked: search.rerank_enabled,
        })}
        ${selectField({
          label: "Modelo del reranker",
          name: "rerank_model",
          options: [
            {
              value: "ms-marco-MiniLM-L-6-v2",
              label: "ms-marco-MiniLM-L-6-v2 · inglés (23 MB)",
              selected: search.rerank_model === "ms-marco-MiniLM-L-6-v2",
            },
            {
              value: "bge-reranker-base",
              label: "bge-reranker-base · multilingüe (267 MB)",
              selected: search.rerank_model === "bge-reranker-base",
            },
          ],
          hint: "Cada uno gana en su idioma: con corpus en inglés, ms-marco; en español, bge.",
        })}
        ${field({
          label: "Candidatos a re-puntuar",
          name: "rerank_candidates",
          value: search.rerank_candidates,
          type: "number",
          min: 1,
          max: 100,
          required: true,
          hint: "Cuántos hits del ranking híbrido se re-ordenan antes de cortar.",
        })}
        <p class="hint">El reranker es <strong>independiente</strong> del modelo de
          embeddings: no comparte dimensiones ni índice, así que cambiar de modelo
          de embeddings no lo rompe. Lo que sí importa es el <strong>idioma</strong>:
          con corpus en español conviene <code>bge-reranker-base</code>, no el de
          inglés.</p>
        <p class="hint"><strong>Medido</strong> (<code>docs/bench.md</code>):<br/>
          · inglés (LoCoMo): sin rerank R@5 50,1% · ms-marco R@5 66,7% (~0,5 s)<br/>
          · español (corpus real): sin rerank R@5 85,2% · ms-marco R@5 83,5%
          (empeora) · bge R@5 93,0% (~5,7 s; con 8 candidatos 89,6% ~2 s)<br/>
          El modelo se descarga en la primera búsqueda; si falla, la búsqueda
          sigue con el ranking híbrido.</p>
        <div class="form__actions">${btn({ variant: "primary", children: "Guardar búsqueda" })}</div>`,
      })}`,
    })}

    ${tab !== "ingesta" ? "" : section({
      id: "t-ingesta",
      title: "Ingesta y retención",
      children: `
      <p class="section__lead">El hub lee los <code>.jsonl</code> que los agentes ya
        escriben en disco (sin hooks). Corre al arrancar y antes de cada corrida
        programada del curador.</p>
      ${form({
        action: "/ui/config/ingest",
        hidden,
        children: `
        ${check({
          name: "enabled",
          label: "capturar transcripts automáticamente",
          checked: ingest.enabled,
        })}
        ${field({
          label: "Ventana (días)",
          name: "window_days",
          value: ingest.window_days,
          type: "number",
          min: 1,
          max: 3650,
          required: true,
          hint: "Solo se ingieren turnos de los últimos N días. Es el único filtro por defecto (no se filtra por rutas: un proyecto renombrado tiene un cwd que ya no existe y esa es la memoria que más sirve).",
        })}
        ${field({
          label: "Retención (días, 0 = nunca archivar)",
          name: "retention_days",
          value: ingest.retention_days,
          type: "number",
          min: 0,
          max: 3650,
          required: true,
          hint: "A los N días el texto sale de la base y se mueve a un archivo restaurable. Nada se borra: <code>amh raw restore &lt;id&gt;</code> o el botón de <code>/ui/raw/:id</code> lo repone.",
        })}
        ${field({
          label: "Tope por turno (caracteres)",
          name: "cap_chars",
          value: ingest.cap_chars,
          type: "number",
          min: 200,
          max: 200000,
          required: true,
        })}
        ${field({
          label: "Directorio del archivo",
          name: "archive_dir",
          value: ingest.archive_dir,
          placeholder: "(default: <data-dir>/archive)",
          hint: "Para mandar el archivo a otro disco o un NAS. Vacío = dentro del data dir.",
        })}
        ${textareaField({
          label: "Directorios extra (un harness que no detectamos, una ruta por línea)",
          name: "dirs",
          value: esc(ingest.dirs),
          rows: 3,
          placeholder: "/ruta/a/sesiones",
        })}
        <p class="hint">Los harness conocidos (pi, Claude Code, Codex) se
          detectan solos; acá solo van los que no.</p>
        <div class="form__actions">${btn({ variant: "primary", children: "Guardar ingesta" })}</div>`,
      })}
      ${fold({
        summary: "Estado guardado",
        open: true,
        children: `<p class="hint">
          ${s.ingest.enabled ? "captura activa" : "captura desactivada"} ·
          ventana ${s.ingest.window_days} días ·
          retención ${s.ingest.retention_days === 0 ? "desactivada" : `${s.ingest.retention_days} días`} ·
          archivo <code>${esc(s.ingest.archive_dir || "(data-dir)/archive")}</code>
        </p>
        <p class="hint">Estado real y medición: <a href="/ui/estado">/ui/estado</a>.</p>`,
      })}`,
    })}

    ${tab !== "acceso" ? "" : section({
      id: "t-acceso",
      title: "Acceso y seguridad",
      children: `
      <p class="section__lead">Quién entra a la UI, con qué tokens se conectan
        los agentes al MCP y desde qué interfaces escucha el hub.</p>

      <h3>Clave del operador (UI)</h3>
      <p class="hint">La primera vez que se abre la UI se pide asignar una clave
        (pantalla de alta). Después, cada sesión vence y vuelve a pedirla.
        ${s.auth.passwordConfigured
          ? "<strong>Hay una clave configurada.</strong>"
          : "Todavía <strong>no hay clave</strong>: la primera visita a /ui muestra el alta."}</p>
      ${form({
        action: "/ui/config/password",
        hidden,
        children: `
        ${
          s.auth.passwordConfigured
            ? field({
                label: "Clave actual",
                name: "current",
                type: "password",
                autocomplete: "current-password",
                required: true,
              })
            : ""
        }
        ${field({
          label: s.auth.passwordConfigured ? "Clave nueva" : "Clave",
          name: "password",
          type: "password",
          autocomplete: "new-password",
          required: true,
        })}
        ${field({
          label: "Repetí la clave",
          name: "confirm",
          type: "password",
          autocomplete: "new-password",
          required: true,
        })}
        <div class="form__actions">
          ${btn({ variant: "primary", children: s.auth.passwordConfigured ? "Cambiar clave" : "Asignar clave" })}
        </div>
        <p class="hint">Mínimo 8 caracteres. Se guarda como hash scrypt; no hay
          recuperación si se olvida (se resetea borrando el data dir). Al
          cambiarla, todas las sesiones abiertas se cierran.</p>`,
      })}

      <h3>Duración de sesión</h3>
      ${form({
        action: "/ui/config/session",
        hidden,
        children: `
        ${field({
          label: "Sesión válida (minutos)",
          name: "session_ttl_ms",
          value: access.session_ttl_ms,
          type: "number",
          min: 5,
          max: 43200,
          required: true,
          hint: "Deslizante: mientras uses la UI, la sesión se renueva. Entre 5 minutos y 30 días (default 1440 = 24 h). Al reiniciar el hub, todas las sesiones se cierran.",
        })}
        <div class="form__actions">${btn({ variant: "primary", children: "Guardar duración" })}</div>`,
      })}

      <h3>Tokens de autenticación (MCP)</h3>
      <p class="section__lead">Cada agente puede conectarse al endpoint <code>/mcp</code>
        con su propio token (<code>Authorization: Bearer &lt;token&gt;</code>).
        Se revocan individualmente sin tocar el token maestro
        ${s.access.hasToken ? "(<code>config.server.token</code> está configurado)" : "(sin token maestro configurado)"}.
        Los cambios aplican al instante, sin reiniciar.</p>
      ${
        s.access.mcpTokens.length === 0
          ? `<p class="hint">No hay tokens MCP adicionales.</p>`
          : `<table class="table">
              <thead><tr><th>Nombre</th><th>Token</th><th>Alta</th><th></th></tr></thead>
              <tbody>
              ${s.access.mcpTokens
                .map(
                  (t) => `<tr>
                    <td>${esc(t.name || "(sin nombre)")}</td>
                    <td><code>${esc(t.token)}</code></td>
                    <td>${esc(fmtDate(new Date(t.created_at)))}</td>
                    <td>${form({
                      action: "/ui/config/mcp-tokens/delete",
                      hidden,
                      children: `<input type="hidden" name="id" value="${esc(t.id)}">
                        ${btn({ variant: "danger", children: "Revocar" })}`,
                    })}</td>
                  </tr>`,
                )
                .join("\n")}
              </tbody>
            </table>`
      }
      ${form({
        action: "/ui/config/mcp-tokens/add",
        hidden,
        children: `
        ${field({
          label: "Nombre (opcional)",
          name: "name",
          placeholder: "p. ej. laptop, agente-ci",
          hint: "Para reconocerlo en la lista. El token se genera automáticamente con prefijo <code>amh_</code> y se muestra acá mismo al crearse.",
        })}
        <div class="form__actions">${btn({ variant: "primary", children: "Generar token" })}</div>`,
      })}

      <h3>Exposición de red (bind)</h3>
      <p class="section__lead">Desde dónde acepta conexiones el hub. <code>127.0.0.1</code>
        = solo esta máquina. <code>0.0.0.0</code> = todas las interfaces: LAN,
        Tailscale, etc. <strong>Requiere reiniciar el hub</strong> y está
        protegido por la auth: sin clave ni token, el bind se fuerza a loopback.</p>
      ${form({
        action: "/ui/config/access",
        hidden,
        children: `
        ${field({
          label: "Host",
          name: "host",
          value: access.host,
          placeholder: "0.0.0.0",
          required: true,
          hint: "<code>0.0.0.0</code> (todas las interfaces), una IP concreta (p. ej. la de Tailscale) o <code>127.0.0.1</code>.",
        })}
        ${field({
          label: "Puerto",
          name: "port",
          value: access.port,
          type: "number",
          min: 1,
          max: 65535,
          required: true,
        })}
        <div class="form__actions">${btn({ variant: "primary", children: "Guardar bind" })}</div>
        <p class="hint">Bind actual: <code>${esc(s.access.host)}:${s.access.port}</code>${
          s.access.host === "127.0.0.1" || s.access.host === "localhost"
            ? " · solo loopback"
            : ""
        } Para entrar desde la intranet/Tailscale con <code>0.0.0.0</code>, conectate por
          la IP de esa interfaz (<code>ip addr</code> / <code>tailscale ip</code>).
          Si entrás por un proxy inverso con TLS propio, declará sus Host/Origin en
          <code>config.server.allowed_hosts</code> / <code>allowed_origins</code>.</p>`,
      })}`,
    })}

    </div></div>`,
    { title: "Configuración — Agent Memory Hub Engine", active: "/ui/config" },
  );
}

// --- Estado / puesta en marcha (onboarding en el dashboard) -------------
//
// El CLI sirve para un operador; el que instala la app necesita ver en un
// solo lugar: qué falta, cuál es el siguiente paso y qué comando copiar.
// Además el dashboard puede mostrar cosas que ningún comando puede saber:
// si algún agente se conectó al MCP (`initialize`), el modelo cacheado y el
// resultado de la medición de transcripts.

export interface EstadoProviders {
  curator: { configured: boolean; url: string; model: string };
  decision: { configured: boolean; url: string; provider: string };
  schedule: { enabled: boolean; cron: string };
}

export interface EstadoData {
  version: string;
  dataDir: string;
  model: { id: string; cached: boolean };
  migrationsApplied: number;
  providers: EstadoProviders;
  stats: MemoryStats;
  lastJob: LastCuratorJob | null;
  bind: { host: string; port: number; hasToken: boolean };
  mcp: McpStats;
  /** Resultado de la medición de transcripts, si se pidió (?scan=1). */
  plan: IngestPlan | null;
  /** Si la escritura de la ingesta está implementada. */
  ingestWritable: boolean;
  /** La ingesta está cableada en este hub (no depende de haber escaneado). */
  ingestAvailable?: boolean;
  /** Raws ingeridos hasta ahora (de `ingest_state`): estado real del paso 5. */
  ingestTurns?: number;
  /** Última pasada de ingesta (null = nunca corrió). */
  ingestLastAt?: Date | null;
  /**
   * Progreso vivo de la ingesta en este proceso (lo escribe runBackfill).
   * Si está activa, /ui/estado muestra el banner con polling (se refresca
   * solo cada 5 s vía htmx, igual que «Última corrida» en /ui/config).
   */
  ingestProgress?: IngestProgressState | null;
  /**
   * Estado del goteo de vectores: tanda en curso (lo escribe
   * vectorizePending) + pendientes vivos del esquema. Sin esto el banner
   * sólo cubre ingesta.
   */
  vectorProgress?: VectorProgressView | null;
  /** Token CSRF para el formulario de ingesta. */
  csrf?: string;
  /** Resultado/flash tras una ingesta. */
  flash?: { ok?: string; errors?: string[] };
}

type StepStatus = "done" | "todo" | "optional" | "blocked";

const STEP_MARK: Record<StepStatus, string> = {
  done: `<span class="tag tag--ok"><span class="tag__glyph" aria-hidden="true">✓</span>listo</span>`,
  todo: `<span class="tag tag--warn"><span class="tag__glyph" aria-hidden="true">!</span>pendiente</span>`,
  optional: `<span class="chip">opcional</span>`,
  blocked: `<span class="chip">no disponible aún</span>`,
};

function step(n: number, title: string, status: StepStatus, body: string): string {
  return `<article class="panel" id="paso-${n}" data-status="${status}">
  <div class="panel__head"><h3>${n}. ${esc(title)}</h3>${STEP_MARK[status]}</div>
  <div class="panel__body">
  ${body}
  </div>
</article>`;
}

/** Snippets de conexión con los valores REALES del hub. */
export function mcpSnippets(bind: {
  host: string;
  port: number;
  hasToken: boolean;
}): { url: string; pi: string; claude: string; json: string } {
  const wildcard = bind.host === "0.0.0.0" || bind.host === "::" || bind.host === "[::]";
  const host = wildcard ? "127.0.0.1" : bind.host;
  const url = `http://${host}:${bind.port}/mcp`;
  const auth = bind.hasToken
    ? ` --bearer-token-env-var AMH_TOKEN`
    : "";
  const pi =
    (bind.hasToken ? `export AMH_TOKEN='<el token del hub>'\n` : "") +
    `pi mcp add amh --url ${url}${auth}`;
  const claude =
    (bind.hasToken ? `export AMH_TOKEN='<el token del hub>'\n` : "") +
    `claude mcp add --transport http amh ${url}` +
    (bind.hasToken
      ? ` --header "Authorization: Bearer $AMH_TOKEN"`
      : "");
  const headers = bind.hasToken
    ? `, "headers": { "Authorization": "Bearer $AMH_TOKEN" }`
    : "";
  const json = `{\n  "mcpServers": {\n    "amh": {\n      "type": "http",\n      "url": "${url}"${headers}\n    }\n  }\n}`;
  return { url, pi, claude, json };
}

/** Tanda de vectorización en curso + pendientes vivos del esquema. */
export interface VectorProgressView extends VectorProgressState {
  /** Filas con texto sin embedding (fuente de verdad: el esquema). */
  pending: number;
  /** Intervalo del goteo (ms; <= 0 = desactivado). */
  intervalMs: number;
}

const INACTIVO_INGESTA: IngestProgressState = {
  active: false,
  startedAt: null,
  finishedAt: null,
  error: null,
  sources: 0,
  files: 0,
  turns: 0,
  ingested: 0,
  duplicates: 0,
  errors: 0,
};

/**
 * Banner de trabajo en background (ingesta + goteo de vectores) con
 * auto-refresco. Mismo patrón que `ultimaCorridaBlock`: mientras haya
 * trabajo activo (o pendientes de vectorizar), el bloque se suscribe a un
 * polling de 5 s que re-renderiza solo; cuando no queda nada, el server
 * devuelve el bloque SIN el atributo de polling y el refresco se corta
 * solo. Los fallos de la última pasada se muestran como nota roja.
 */
export function ingestaProgresoBlock(
  p: IngestProgressState = INACTIVO_INGESTA,
  v: VectorProgressView | null = null,
): string {
  const partes: string[] = [];
  if (p.active) {
    const haceMin =
      p.startedAt === null
        ? ""
        : ` · desde hace ${Math.max(0, Math.round((Date.now() - p.startedAt) / 60_000))} min`;
    partes.push(note({
      kind: "warn",
      title: "Ingesta en curso",
      children: `<p>El hub está ingiriendo transcripts: <strong>${p.turns}</strong> turnos leídos · <strong>${p.ingested}</strong> raws nuevos` +
        (p.duplicates > 0 ? ` · ${p.duplicates} ya estaban` : "") +
        (p.errors > 0 ? ` · ${p.errors} archivos con error` : "") +
        `</p>
       <p class="hint">corre en segundo plano; esta página se actualiza sola cada 5 s${haceMin}. El detalle también se loguea en la consola del hub.</p>`,
    }));
  } else if (p.error !== null) {
    partes.push(note({
      kind: "danger",
      title: "La última ingesta falló",
      children: esc(p.error),
    }));
  }
  if (v !== null) {
    if (v.active) {
      const de =
        v.alEmpezar !== null && v.alEmpezar > 0
          ? ` de ${v.alEmpezar}`
          : "";
      partes.push(note({
        kind: "warn",
        title: "Vectorizando (goteo)",
        children: `<p>Creando embeddings: <strong>${v.hechos}</strong>${de} vectores en la tanda · quedan <strong>${v.pending}</strong> pendientes</p>
       <p class="hint">esta página se actualiza sola cada 5 s. Orden: records primero (la búsqueda los usa), raws al final.</p>`,
      }));
    } else if (v.error !== null) {
      partes.push(note({
        kind: "danger",
        title: "La vectorización falló",
        children: esc(v.error),
      }));
    } else if (v.pending > 0) {
      // Hub con filas sin vectorizar y ninguna tanda corriendo: el goteo
      // las toma en la próxima pasada (o está desactivado: avisarlo, porque
      // «quedan N» sin que nada las procese es un estado que hay que ver).
      const cuando =
        v.intervalMs > 0
          ? `El goteo las procesa en tandas en segundo plano (~cada ${Math.max(1, Math.round(v.intervalMs / 60_000))} min).`
          : "El goteo está DESACTIVADO (config.embedding.vectorize_interval_ms = 0): nada se vectoriza solo.";
      partes.push(note({
        kind: "info",
        title: "Indexación pendiente",
        children: `<p>Quedan <strong>${v.pending}</strong> filas por vectorizar.</p>
       <p class="hint">${cuando} La búsqueda usa records primero; los raws (evidencia) son los últimos.</p>`,
      }));
    }
  }
  // Polling mientras haya trabajo activo O pendientes que el goteo tomará
  // (así el contador «quedan N» se mantiene vivo y se atrapa el arranque
  // de la próxima tanda sin recargar a mano).
  const poll =
    p.active || (v !== null && (v.active || v.pending > 0))
      ? ` hx-get="/ui/estado/ingesta" hx-trigger="every 5s" hx-target="#amh-ingesta" hx-swap="outerHTML"`
      : "";
  return `<div id="amh-ingesta"${poll}>${partes.join("\n")}</div>`;
}

export function estadoView(d: EstadoData): string {
  const s = d.stats;
  const hayMemoria = s.raws + s.records > 0;
  const providersOk = d.providers.curator.configured && d.providers.decision.configured;
  const snip = mcpSnippets(d.bind);

  const statuses: { n: number; done: boolean; label: string }[] = [
    { n: 1, done: d.model.cached, label: "hub y modelo" },
    { n: 3, done: d.mcp.everConnected, label: "conectar tu agente" },
    { n: 4, done: hayMemoria, label: "primera memoria" },
    {
      n: 5,
      // Si la ingesta no está cableada, el paso no aplica (no es "el siguiente").
      done: d.ingestAvailable !== true || (d.ingestTurns ?? 0) > 0,
      label: "capturar los transcripts",
    },
    { n: 6, done: d.lastJob?.status === "done", label: "correr el curador" },
  ];
  const next = statuses.find((x) => !x.done);
  const nextBanner =
    next === undefined
      ? note({
          kind: "ok",
          children: "Todo lo indispensable está listo. La memoria se llena y se destila sola.",
        })
      : note({
          kind: "warn",
          children: `Siguiente paso: <a href="#paso-${next.n}">${esc(next.label)}</a>`,
        });

  const mcpLine = d.mcp.everConnected
    ? `sí — ${d.mcp.activeSessions} sesión(es) activa(s)` +
      (d.mcp.lastActivity
        ? `, última actividad ${fmtDateTime(new Date(d.mcp.lastActivity))}`
        : "")
    : "nunca — ningún cliente MCP hizo `initialize` todavía";

  // Primera puesta en marcha: el hub arranca la ingesta en PAUSA para que
  // el usuario pueda elegir el modelo de embeddings antes de indexar
  // (cambiarlo después exige reindexar). La UI no puede decir "corre sola"
  // mientras ese momento de decisión está abierto.
  const enPausa = !hayMemoria && d.ingestAvailable === true;

  const ingest =
    d.plan === null
      ? enPausa
        ? `<p class="hint">Primera puesta en marcha: la ingesta automática arranca <strong>en pausa</strong> para que puedas elegir el modelo de embeddings antes de que se indexe nada.</p>
           <p>${btn({ href: "/ui/estado?scan=1", children: "Medir ahora" })}
              <span class="hint">lee los transcripts locales; no escribe nada</span></p>`
        : `<p class="hint">Todavía no se midió cuánto hay en disco (es opcional: la captura ya corre sola).</p>
           <p>${btn({ href: "/ui/estado?scan=1", children: "Medir ahora" })}
              <span class="hint">lee los transcripts locales; no escribe nada</span></p>`
      : renderIngest(d.plan, d.ingestWritable, d.csrf);

  return layout(
    `${pageHead({
      title: "Estado y puesta en marcha",
      stats: stats([
        { label: "raws", value: s.raws },
        { label: "raws pendientes", value: s.pendingRaws },
        { label: "records", value: s.records },
        { label: "tracks", value: s.tracks },
        { label: "profile", value: s.profileVersion === null ? "—" : `v${s.profileVersion}` },
        { label: "revisión pendiente", value: s.reviewPending },
      ]),
    })}
    ${flashNote(d.flash ?? {})}
    ${ingestaProgresoBlock(d.ingestProgress ?? INACTIVO_INGESTA, d.vectorProgress ?? null)}
    ${nextBanner}

    <div class="layout layout--single"><div class="layout__main">

    ${section({
      id: "t-resumen",
      title: "Resumen",
      children: `
      ${kvList([
        ["versión", esc(d.version)],
        ["data dir", `<code>${esc(d.dataDir)}</code>`],
        ["modelo", `<code>${esc(d.model.id)}</code> (${d.model.cached ? "cacheado" : "sin cachear"})`],
      ])}
      <p class="hint">migraciones aplicadas: <strong>${d.migrationsApplied}</strong></p>`,
    })}

    ${section({
      id: "t-pasos",
      title: "Pasos",
      children: `
      <div class="form">
      ${step(
        1,
        "Hub y modelo de embeddings",
        d.model.cached ? "done" : "todo",
        `<p>El hub abre el data dir, aplica migraciones y deja el modelo de embeddings cacheado (sin él, ni recordar ni buscar funcionan).</p>
       ${kvList([
         ["migraciones", String(d.migrationsApplied)],
         ["modelo", d.model.cached ? "cacheado" : "falta"],
       ])}
       ${d.model.cached ? "" : codeBlock({ caption: "amh init", code: "amh init" })}`,
      )}
      ${step(
        2,
        "Modelos del curador (opcional)",
        providersOk ? "done" : "optional",
        `<p>Sin esto la memoria <strong>funciona igual</strong>: se pueden guardar y buscar records. Lo que no corre es el destilado (tracks, profile, dedupe por juicio).</p>
       ${kvList([
         ["LLM", d.providers.curator.configured ? esc(d.providers.curator.model || d.providers.curator.url) : "sin configurar"],
         ["decisiones", d.providers.decision.configured ? esc(d.providers.decision.provider || d.providers.decision.url) : "sin configurar"],
         ["schedule", d.providers.schedule.enabled ? esc(d.providers.schedule.cron) : "desactivado"],
       ])}
       <p><a href="/ui/config">Configurar en /ui/config</a> (hay botón «Probar conexión»).</p>`,
      )}
      ${step(
        3,
        "Conectar tu agente",
        d.mcp.everConnected ? "done" : "todo",
        `<p>El harness no se conecta solo: hay que agregarle la entrada MCP una vez. Conecta al iniciar cada sesión.</p>
       ${kvList([
         ["conexiones", esc(mcpLine)],
         ["endpoint", `<code>${esc(snip.url)}</code>`],
       ])}
       ${d.bind.hasToken ? `<p class="hint">El endpoint exige un bearer token y su valor no se muestra acá: usá el token maestro (<code>config.server.token</code>) o creá uno por agente en <a href="/ui/config?tab=acceso">/ui/config → Acceso</a> (los cambios aplican al instante, sin reiniciar).</p>` : ""}
       <h4>pi</h4>${codeBlock({ caption: "pi", code: snip.pi })}
       <h4>Claude Code</h4>${codeBlock({ caption: "Claude Code", code: snip.claude })}
       <h4>Cualquier otro cliente MCP</h4>${codeBlock({ caption: "mcpServers JSON", code: snip.json })}
       <p class="hint">Verificación rápida: <code>curl -fsS ${esc(snip.url.replace("/mcp", "/ui"))} -o /dev/null &amp;&amp; echo OK</code></p>
       <h4>Reglas de uso para el agente</h4>
       <p class="hint">El hub ya le manda estas reglas al agente por el propio MCP (campo <code>instructions</code> del <code>initialize</code>). Claude Code y Codex las inyectan al modelo; <strong>pi solo muestra la primera línea</strong>, así que para pi —y para dejar constancia— escribilas en el archivo de reglas del proyecto:</p>
       ${codeBlock({ caption: "amh", code: "amh memory-file --harness ag    # --harness claude para CLAUDE.md" })}
       ${fold({ summary: "Ver las reglas que recibe el agente", meta: `${agentRulesBlock().split("\n").length} líneas`, children: codeBlock({ caption: "reglas (idénticas a las del MCP instructions)", code: agentRulesBlock() }) })}`, 
      )}
      ${step(
        4,
        "Primera memoria",
        hayMemoria ? "done" : "todo",
        `<p>Pedile al agente que guarde algo, o creá el primer record desde la API.</p>
       ${hayMemoria
         ? `${kvList([
             ["último raw", s.lastRawAt ? fmtDateTime(s.lastRawAt) : "—"],
             ["último record", s.lastRecordAt ? fmtDateTime(s.lastRecordAt) : "—"],
           ])}
           <p><a href="/ui/records">Ver records</a> · <a href="/ui/search">Buscar</a></p>`
         : `<p>Regla para el agente: <code>remember</code> para conclusiones, <code>capture</code> para material crudo, <code>search</code> antes de afirmar.</p>`}`,
      )}
      ${step(
        5,
        "Captura automática de transcripts",
        d.ingestAvailable !== true
          ? "blocked"
          : (d.ingestTurns ?? 0) > 0
            ? "done"
            : "todo",
        `<p>El hub lee los <code>.jsonl</code> que los agentes ya escriben en disco
        (sin hooks). Corre <strong>sola</strong>: al arrancar y en cada corrida del
        curador${d.ingestAvailable === true ? ' (activada en <a href="/ui/config">/ui/config</a>)' : ""}.</p>
       ${enPausa
         ? note({
             kind: "info",
             children:
               "Primera puesta en marcha: la captura arranca <strong>en pausa</strong>. Elegí el modelo de embeddings en <a href=\"/ui/config\">/ui/config</a> —hub vacío: el cambio se aplica al instante, sin reindexar— y después medí e ingestá desde acá.",
           })
         : ""}
       ${d.ingestAvailable === true ? kvList([
         ["raws ingeridos", String(d.ingestTurns ?? 0)],
         ["última pasada", d.ingestLastAt ? fmtDateTime(d.ingestLastAt) : "nunca"],
       ]) : ""}
       ${ingest}`,
      )}
      ${step(
        6,
        "Correr el curador",
        d.lastJob?.status === "done" ? "done" : "todo",
        `<p>Destila los raws en records, y actualiza tracks y profile.</p>
       ${d.lastJob ? kvList([
         ["última corrida", esc(d.lastJob.status)],
         ["fecha", d.lastJob.finished_at ? fmtDateTime(d.lastJob.finished_at) : "en curso"],
         ...(d.lastJob.error
           ? ([["error", esc(truncate(d.lastJob.error, 120))]] as [string, string][])
           : []),
       ]) : `<p class="hint">Todavía no corrió nunca.</p>`}
       ${codeBlock({ caption: "amh", code: "amh curate --tareas destilar,reconciliar" })}
       <p class="hint">El schedule se configura en <a href="/ui/config">/ui/config</a>; si está desactivado, solo corre manualmente.</p>`,
      )}
      </div>`,
    })}

    </div></div>`,
    { title: "Estado — Agent Memory Hub Engine", active: "/ui/estado", hx: true },
  );
}

function renderIngest(
  plan: IngestPlan,
  writable: boolean,
  csrf?: string,
): string {
  const fuentes = plan.sources.length
    ? tableStack({
        columns: ["Fuente", "Directorio", "Archivos", "Turnos", "Tamaño"],
        children: plan.sources
          .map(
            (s) => `<tr>${td("Fuente", `<strong>${esc(s.label)}</strong>`)}${td(
              "Directorio",
              `<code>${esc(s.dir)}</code>`,
            )}${td("Archivos", `${s.files} (${s.filesWithTurns} con turnos)`, {
              cls: "num",
            })}${td("Turnos", String(s.turns), { cls: "num" })}${td(
              "Tamaño",
              `${Math.round(s.cappedChars / 1024)} KB`,
              { cls: "num" },
            )}</tr>`,
          )
          .join("\n"),
      })
    : note({
        kind: "warn",
        children:
          "No se detectó ningún harness conocido. Si usás uno distinto, apuntá su directorio: <code>amh ingest --dir &lt;path&gt;</code>.",
      });

  const warnings = plan.warnings.length
    ? note({
        kind: "warn",
        title: "Avisos",
        children: `<ul>${plan.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>`,
      })
    : "";

  const estado = writable
    ? form({
        action: "/ui/estado/ingest",
        csrf,
        children: `
        ${check({
          name: "dry_run",
          label: "solo contar (no escribir)",
        })}
        <div class="form__actions">
          ${btn({ variant: "primary", children: `Ingestar ${plan.turns} raws` })}
          <span class="hint">idempotente y reanudable; los secretos se redactan antes de guardar</span>
        </div>`,
      })
    : note({
        kind: "info",
        children: `<span class="chip">sin escritura</span> Este hub no tiene la ingesta cableada (arrancalo con <code>amh start</code>).`,
      });

  return `${kvList([
      ["proyectos", String(plan.origins)],
      ["raws", String(plan.turns)],
      ["tamaño", `${plan.kbCapped} KB`],
      ["ventana", plan.windowDays === null ? "todo" : `${plan.windowDays} días`],
      ["secretos", String(plan.secretHits)],
    ])}
    ${fuentes}
    <p class="hint">excluido: ${plan.excludedTemp.turns} turnos en directorios temporales del SO · ${plan.filesWithoutTurns} archivos sin turnos · costo estimado: ${plan.batches} lotes de destilado</p>
    ${warnings}
    ${estado}
    <p><a href="/ui/estado?scan=1">Volver a medir</a></p>`;
}
