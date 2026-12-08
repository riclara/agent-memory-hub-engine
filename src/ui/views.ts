// Vistas de la UI MD (ui-spec.md). Funciones puras: reciben datos del
// servicio y devuelven la página completa (layout + contenido). Todo
// valor dinámico pasa por esc() o renderMarkdown() (html:false).

import type { ReviewQueueItemDTO } from "../memory/reviews.js";
import type { McpStats } from "../mcp/server.js";
import type { IngestPlan } from "../ingest/index.js";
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
import {
  estadoBadge,
  esc,
  fmtDate,
  fmtDateTime,
  fmtLocalDateTime,
  layout,
  renderMarkdown,
  tipoBadge,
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

function keywordsLine(keywords: string[]): string {
  if (!keywords || keywords.length === 0) return "";
  return `<span class="kw">${keywords.map((k) => esc(k)).join(", ")}</span>`;
}

/** Fila compacta de un record (listado / inicio). */
function recordLine(r: RecordRow, opts?: { showDate?: boolean }): string {
  const date =
    opts?.showDate === false ? "" : ` <span class="muted small">${fmtDate(r.updatedAt)}</span>`;
  return `<li>
  ${tipoBadge(r.type)} ${estadoBadge(r.state)}
  <a href="/ui/records/${esc(r.id)}">${esc(truncate(r.text))}</a>${date}
  ${keywordsLine(r.keywords)}
</li>`;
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
  const countClass = d.pendientesTotal === 0 ? "count-pill cero" : "count-pill";
  // Hub recién instalado: lo primero que necesita el usuario no es la cola
  // de revisión (vacía) sino saber qué hacer. El dashboard lo guía.
  const empty =
    d.stats !== undefined && d.stats.raws + d.stats.records === 0
      ? `<p class="banner">El hub está vacío. <a href="/ui/estado">Ver la puesta en marcha</a> para conectarlo y darle memoria.</p>`
      : "";
  const reviewSection =
    d.pendientesTotal === 0
      ? `<p class="muted">Nada pendiente de revisión.</p>`
      : `<p><span class="${countClass}">${d.pendientesTotal}</span>
         <a href="/ui/review">ver cola de revisión</a></p>
        <ul class="plain">
          ${d.reviewItems
            .map(
              (it) => `<li>
            <span class="badge badge-tipo">${esc(it.kind)}</span>
            ${esc(truncate(it.resumen, 120))}
            ${it.confidence !== null ? `<span class="score small"> conf ${it.confidence.toFixed(2)}</span>` : ""}
          </li>`,
            )
            .join("\n          ")}
        </ul>`;

  const profileSection = d.profile
    ? `<details${d.profile.contenido.length > 600 ? "" : " open"}>
        <summary><strong>Profile</strong> <span class="muted small">v${d.profile.version} · ${fmtDate(d.profile.actualizadoEn)}</span></summary>
        <div class="prose">${renderMarkdown(d.profile.contenido)}</div>
      </details>`
    : `<p class="muted">Profile aún no existe (se crea con la primera corrida del curador).</p>`;

  const tracksSection =
    d.tracks.length === 0
      ? `<p class="muted">Sin topic tracks todavía.</p>`
      : d.tracks
          .map(
            (t) => `<div class="card">
        <h3><a href="/ui/tracks/${esc(t.id)}">${esc(t.titulo)}</a></h3>
        <div class="muted small">${esc(truncate(t.resumen, 160))}</div>
      </div>`,
          )
          .join("\n      ");

  const recentSection =
    d.recent.length === 0
      ? `<p class="muted">Sin records todavía.</p>`
      : `<ul class="plain">${d.recent.map((r) => recordLine(r)).join("\n        ")}</ul>`;

  return layout(
    `<h1>Inicio</h1>
    ${empty}
    <section class="block">
      <h2>Pendiente de revisión <span class="${countClass}">${d.pendientesTotal}</span></h2>
      ${reviewSection}
    </section>
    <section class="block">
      <h2>Profile</h2>
      ${profileSection}
    </section>
    <section class="block">
      <h2>Topic tracks</h2>
      ${tracksSection}
    </section>
    <section class="block">
      <h2>Records recientes</h2>
      ${recentSection}
    </section>`,
    { title: "Inicio — Agent Memory Hub", active: "/ui" },
  );
}

// --- Lista de records --------------------------------------------------

function recordsForm(f: RecordsFilters): string {
  return `<form class="filtros" method="GET" action="/ui/records">
    <label>tipo
      <select name="tipo">
        <option value="">(todos)</option>
        ${["fact", "event", "instruction", "preference", "decision", "link"]
          .map(
            (t) =>
              `<option value="${t}"${f.tipo === t ? " selected" : ""}>${t}</option>`,
          )
          .join("")}
      </select>
    </label>
    <label>q <input type="search" name="q" value="${esc(f.q)}" placeholder="texto…"></label>
    <label>orden
      <select name="orden">
        <option value="actualizado"${f.orden === "actualizado" ? " selected" : ""}>actualizado</option>
        <option value="creado"${f.orden === "creado" ? " selected" : ""}>creado</option>
      </select>
    </label>
    <label>límite
      <select name="limite">
        ${[20, 50, 100, 200]
          .map((n) => `<option value="${n}"${f.limite === n ? " selected" : ""}>${n}</option>`)
          .join("")}
      </select>
    </label>
    <fieldset style="border:none;margin:0;padding:0;display:flex;gap:0.5rem;align-items:center;">
      ${["learning", "backed", "verified", "disputed", "debunked"]
        .map(
          (e) =>
            `<label class="small"><input type="checkbox" name="estado" value="${e}"${f.estado.includes(e) ? " checked" : ""}> ${e}</label>`,
        )
        .join("")}
    </fieldset>
    <button type="submit">Filtrar</button>
  </form>`;
}

export function recordsListView(records: RecordRow[], f: RecordsFilters): string {
  const list =
    records.length === 0
      ? `<p class="muted">Sin records para estos filtros.</p>`
      : `<ul class="plain">${records.map((r) => recordLine(r)).join("\n        ")}</ul>`;
  return layout(
    `<h1>Records</h1>
    ${recordsForm(f)}
    <p class="muted small">${records.length} resultado(s). <code>debunked</code> solo aparece con filtro explícito.</p>
    ${list}`,
    { title: "Records — Agent Memory Hub", active: "/ui/records" },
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
  const csrfField = `<input type="hidden" name="csrf" value="${esc(opts.csrf)}">`;
  const flash =
    opts.flash?.ok !== undefined
      ? `<p class="banner ok">${esc(opts.flash.ok)}</p>`
      : (opts.flash?.errors ?? [])
          .map((e) => `<p class="banner">${esc(e)}</p>`)
          .join("");
  // Transiciones válidas desde el estado actual (matriz D9), sin el propio.
  const destinos = STATE_TRANSITIONS[d.estado].filter((e) => e !== d.estado);
  return `<h2>Acciones</h2>
    ${flash}
    <section class="block">
      <h3>Editar contenido</h3>
      <form class="stack" method="post" action="/ui/records/${esc(d.id)}/edit">
        ${csrfField}
        <label>Texto
          <textarea name="texto" rows="5" required>${esc(d.texto)}</textarea>
        </label>
        <label>Tipo
          <select name="tipo">
            ${RECORD_TYPES.map(
              (t) =>
                `<option value="${t}"${t === d.tipo ? " selected" : ""}>${t}</option>`,
            ).join("")}
          </select>
        </label>
        <label>Keywords (separadas por coma)
          <input name="keywords" value="${esc(d.keywords.join(", "))}">
        </label>
        <p class="muted small">Si el texto cambia, se re-vectoriza (la búsqueda semántica queda al día).</p>
        <button type="submit">Guardar cambios</button>
      </form>
    </section>
    <section class="block">
      <h3>Cambiar estado</h3>
      ${d.estado === "debunked" ? `<p class="muted small">Este record está <code>debunked</code>. Reactivarlo exige justificación: queda auditado en el historial.</p>` : ""}
      <form class="stack" method="post" action="/ui/records/${esc(d.id)}/state">
        ${csrfField}
        <label>Estado destino
          <select name="estado">
            ${destinos
              .map((e) => `<option value="${e}">${e}</option>`)
              .join("")}
          </select>
        </label>
        <label>Justificación (obligatoria, queda auditada)
          <input name="justificacion" required placeholder="por qué cambia de estado">
        </label>
        <p class="muted small">Transiciones válidas desde <code>${esc(d.estado)}</code>: ${destinos
          .map((e) => `<code>${e}</code>`)
          .join(", ")} (matriz D9).</p>
        <button type="submit">Aplicar transición</button>
      </form>
    </section>`;
}

export function recordDetailView(
  d: RecordDetail,
  tracks: TrackSummary[],
  feedback: FeedbackNote[] = [],
  opts: { csrf?: string; flash?: { ok?: string; errors?: string[] } } = {},
): string {
  const disputedBanner =
    d.estado === "disputed"
      ? `<div class="banner"><strong>Estado disputed (D9):</strong> este record tiene una contradicción abierta. Las dos caras se muestran juntas, sin elegir bando:
        ${d.relaciones
          .filter((r) => r.kind === "contradicts")
          .map(
            (r) =>
              ` <a href="/ui/records/${esc(r.id)}">${esc(r.id.slice(0, 8))}… ${estadoBadge(r.estado)}</a>`,
          )
          .join("") || " (sin relation contradicts registrada)"}
      </div>`
      : "";

  const evidencia =
    d.evidencia.length === 0
      ? `<p class="muted">Sin evidencia raw.</p>`
      : `<ul class="plain">${d.evidencia
          .map(
            (e) => `<li>
          <a href="/ui/raw/${esc(e.rawId)}">raw ${esc(e.rawId.slice(0, 8))}…</a>
          <span class="muted small">${esc(truncate(e.texto, 100))}</span>
          ${e.fuente ? `<span class="kw">${esc(e.fuente)}</span>` : ""}
          <span class="muted small">${fmtDate(e.fecha)}</span>
        </li>`,
          )
          .join("\n        ")}</ul>`;

  const relaciones =
    d.relaciones.length === 0
      ? `<p class="muted">Sin relaciones.</p>`
      : `<ul class="plain">${d.relaciones
          .map(
            (r) => `<li>
          <span class="badge badge-tipo">${esc(r.kind)}</span>
          <a href="/ui/records/${esc(r.id)}">${esc(r.id.slice(0, 8))}…</a>
          ${tipoBadge(r.tipo)} ${estadoBadge(r.estado)}
        </li>`,
          )
          .join("\n        ")}</ul>`;

  const historial =
    d.historialEstados.length === 0
      ? `<p class="muted">Sin cambios de estado.</p>`
      : `<table class="data"><thead><tr><th>de</th><th>a</th><th>actor</th><th>fecha</th><th>justificación</th></tr></thead><tbody>
        ${d.historialEstados
          .map(
            (h) => `<tr>
          <td>${h.de ? estadoBadge(h.de) : "<span class='muted'>(nuevo)</span>"}</td>
          <td>${estadoBadge(h.a)}</td>
          <td>${esc(h.actor)}</td>
          <td class="small">${fmtDateTime(h.fecha)}</td>
          <td class="small">${h.justificacion ? esc(h.justificacion) : "<span class='muted'>—</span>"}</td>
        </tr>`,
          )
          .join("")}
        </tbody></table>`;

  // ui-spec: “conteo useful/contradicts + últimas notas” (P2 review H7).
  const notas =
    feedback.length === 0
      ? `<p class="muted small">Sin notas de feedback todavía.</p>`
      : `<ul class="plain">${feedback
          .map(
            (f) => `<li>
          <span class="badge badge-estado-${f.veredicto === "useful" ? "verified" : "disputed"}">${esc(f.veredicto)}</span>
          <span class="muted small">${esc(f.agente)}</span>
          <span class="muted small">${fmtDateTime(f.fecha)}</span>
          ${f.nota ? `<div class="small">${esc(f.nota)}</div>` : ""}
        </li>`,
          )
          .join("\n        ")}</ul>`;

  const tracksSection =
    tracks.length === 0
      ? ""
      : `<h2>Tracks que lo citan</h2>
        <ul class="plain">${tracks
          .map(
            (t) =>
              `<li><a href="/ui/tracks/${esc(t.id)}">${esc(t.titulo)}</a></li>`,
          )
          .join("")}</ul>`;

  return layout(
    `<h1>Record</h1>
    ${disputedBanner}
    <div class="meta">
      ${tipoBadge(d.tipo)} ${estadoBadge(d.estado)}
      <span class="muted small">creado por ${esc(d.creadoPor ?? "?")}</span>
      <span class="muted small">${fmtDateTime(d.creadoEn)}</span>
      <span class="muted small">actualizado ${fmtDateTime(d.actualizadoEn)}</span>
    </div>
    ${d.keywords.length > 0 ? `<p class="kw">${d.keywords.map((k) => esc(k)).join(", ")}</p>` : ""}
    <div class="prose">${renderMarkdown(d.texto)}</div>
    <h2>Feedback</h2>
    <p><span class="badge badge-estado-verified">useful ${d.feedbackResumen.useful}</span>
       <span class="badge badge-estado-disputed">contradicts ${d.feedbackResumen.contradicts}</span></p>
    <h3>Últimas notas</h3>
    ${notas}
    <h2>Evidencia (provenance)</h2>
    ${evidencia}
    <h2>Relaciones</h2>
    ${relaciones}
    ${tracksSection}
    ${accionesRecord(d, opts)}
    <h2>Historial de estados</h2>
    ${historial}
    <p><a href="/ui/records">← volver al listado</a></p>`,
    { title: `Record ${d.id.slice(0, 8)}… — Agent Memory Hub`, active: "/ui/records" },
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
      ? `<p class="muted">Ningún record cita esta evidencia todavía.</p>`
      : `<ul class="plain">${citando.map((r) => recordLine(r)).join("\n        ")}</ul>`;
  return layout(
    `<h1>Raw entry</h1>
    <div class="meta">
      ${raw.agentId ? `<span class="muted small">agente ${esc(raw.agentId)}</span>` : ""}
      ${raw.sessionId ? `<span class="muted small">sesión ${esc(raw.sessionId)}</span>` : ""}
      ${raw.source ? `<span class="badge badge-tipo">${esc(raw.source)}</span>` : ""}
      ${raw.origin ? `<span class="muted small">origen ${esc(raw.origin)}</span>` : ""}
      <span class="muted small">${fmtDateTime(raw.createdAt)}</span>
    </div>
    ${
      raw.archivedAt !== null && raw.text === ""
        ? `<p class="banner">Texto archivado el ${fmtDateTime(raw.archivedAt)} para no crecer sin límite. <strong>Es recuperable</strong>: el archivo se verifica por sha256 al reponerlo.</p>
           ${
             opts.canRestore === true
               ? `<form method="post" action="/ui/raw/${esc(raw.id)}/restore">
                    ${opts.csrf ? `<input type="hidden" name="csrf" value="${esc(opts.csrf)}">` : ""}
                    <p><button type="submit">Recuperar texto</button></p>
                  </form>`
               : ""
           }`
        : `<div class="prose">${renderMarkdown(raw.text)}</div>`
    }
    <h2>Records que lo citan</h2>
    ${list}
    <p><a href="/ui">← volver al inicio</a></p>`,
    { title: "Raw entry — Agent Memory Hub", active: "" },
  );
}

// --- Tracks ------------------------------------------------------------

export function tracksListView(tracks: TrackSummary[]): string {
  const list =
    tracks.length === 0
      ? `<p class="muted">Sin topic tracks todavía (se crean con <code>amh curate --tareas tracks</code>).</p>`
      : tracks
          .map(
            (t) => `<div class="card">
        <h3><a href="/ui/tracks/${esc(t.id)}">${esc(t.titulo)}</a>
          <span class="count-pill${t.evidenciaCount === 0 ? " cero" : ""}">${t.evidenciaCount}</span>
        </h3>
        <div class="muted small">${esc(truncate(t.resumen, 200))}</div>
        <div class="muted small">actualizado ${fmtDate(t.actualizadoEn)} · ${t.evidenciaCount} evidencia(s)</div>
      </div>`,
          )
          .join("\n      ");
  return layout(
    `<h1>Topic tracks</h1>
    ${list}`,
    { title: "Tracks — Agent Memory Hub", active: "/ui/tracks" },
  );
}

export function trackDetailView(t: TrackDetail): string {
  const evidencia =
    t.evidencia.length === 0
      ? `<p class="muted">Sin evidencia.</p>`
      : `<ul class="plain">${t.evidencia
          .map(
            (e) => `<li>
          <a href="/ui/records/${esc(e.recordId)}">${esc(e.recordId.slice(0, 8))}…</a>
          ${tipoBadge(e.tipo)} ${estadoBadge(e.estado)}
        </li>`,
          )
          .join("\n        ")}</ul>`;
  return layout(
    `<h1>${esc(t.titulo)}</h1>
    <div class="meta"><span class="muted small">actualizado ${fmtDate(t.actualizadoEn)}</span></div>
    <p class="muted">${esc(t.resumen)}</p>
    <div class="prose">${renderMarkdown(t.narrativa)}</div>
    <h2>Evidencia</h2>
    ${evidencia}
    <p><a href="/ui/tracks">← volver a tracks</a></p>`,
    { title: `${t.titulo} — Agent Memory Hub`, active: "/ui/tracks" },
  );
}

// --- Profile -----------------------------------------------------------

export function profileView(p: ProfileView): string {
  return layout(
    `<h1>Profile</h1>
    <div class="meta"><span class="muted small">versión ${p.version} · ${fmtDateTime(p.actualizadoEn)}</span></div>
    <div class="prose">${renderMarkdown(p.contenido)}</div>`,
    { title: "Profile — Agent Memory Hub", active: "/ui/profile" },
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
  return `<form class="filtros" method="GET" action="/ui/search">
    <label>q <input type="search" name="q" value="${esc(q)}" required></label>
    <label>capa
      <select name="capa">
        ${["records", "raw", "all"].map((c) => `<option value="${c}"${f.capa === c ? " selected" : ""}>${c}</option>`).join("")}
      </select>
    </label>
    <fieldset style="border:none;margin:0;padding:0;display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;">
      <span class="small muted">tipos:</span>
      ${["fact", "event", "instruction", "preference", "decision", "link"]
        .map(
          (t) =>
            `<label class="small"><input type="checkbox" name="tipo" value="${t}"${f.tipos.includes(t) ? " checked" : ""}> ${t}</label>`,
        )
        .join("")}
    </fieldset>
    <fieldset style="border:none;margin:0;padding:0;display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;">
      <span class="small muted">estados:</span>
      ${["learning", "backed", "verified", "disputed", "debunked"]
        .map(
          (e) =>
            `<label class="small"><input type="checkbox" name="estado" value="${e}"${f.estados.includes(e) ? " checked" : ""}> ${e}</label>`,
        )
        .join("")}
    </fieldset>
    <label>límite
      <select name="limite">
        ${[5, 10, 20, 50].map((n) => `<option value="${n}"${f.limite === n ? " selected" : ""}>${n}</option>`).join("")}
      </select>
    </label>
    <button type="submit">Buscar</button>
  </form>`;
}

export function searchView(
  q: string,
  hits: SearchHit[],
  f: SearchFilters,
): string {
  const results =
    hits.length === 0
      ? q
        ? `<p class="muted">Sin resultados para «${esc(q)}».</p>`
        : `<p class="muted">Escribí una consulta para buscar (RRF híbrido, D5).</p>`
      : `<ul class="plain">${hits
          .map((h) => {
            const badge =
              h.capa === "records" && h.tipo && h.estado
                ? `${tipoBadge(h.tipo)} ${estadoBadge(h.estado)}`
                : `<span class="badge badge-tipo">raw</span>`;
            const link =
              h.capa === "records"
                ? `/ui/records/${esc(h.id)}`
                : `/ui/raw/${esc(h.id)}`;
            const faces =
              h.estado === "disputed" && h.relaciones.length > 0
                ? `<div class="small muted">caras disputed: ${h.relaciones
                    .map(
                      (r) =>
                        `<a href="/ui/records/${esc(r.id)}">${esc(r.id.slice(0, 8))}… ${estadoBadge(r.estado)}</a>`,
                    )
                    .join(" ")}</div>`
                : "";
            return `<li>
          <span class="score">score ${h.score.toFixed(4)}</span>
          ${badge}
          <a href="${link}">${esc(truncate(h.texto, 160))}</a>
          ${keywordsLine(h.keywords)}
          ${faces}
        </li>`;
          })
          .join("\n        ")}</ul>`;
  return layout(
    `<h1>Buscar</h1>
    ${searchForm(q, f)}
    ${q ? `<p class="muted small">${hits.length} resultado(s) para «${esc(q)}».</p>` : ""}
    ${results}`,
    { title: "Buscar — Agent Memory Hub", active: "/ui/search" },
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
    return "Acción desconocida en este item: aceptar solo lo marca como resuelto.";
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
  const csrfField = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const descartar = `<form method="post" action="/ui/review/${esc(it.id)}/resolve" class="inline-form">
        ${csrfField}
        <input type="hidden" name="resolucion" value="dismissed">
        <button type="submit" class="secundario">Descartar</button>
      </form>`;

  if (!esContradiccion(it)) {
    // En un duplicado con dos records, además de aceptar la sugerencia
    // (merge) el humano puede preferir que el texto NUEVO reemplace al
    // existente: es la misma decisión que el pipeline toma solo con
    // confianza alta (`action: "update"`).
    const target = it.record_ids[1];
    const update =
      it.kind === "duplicate" && it.record_ids.length >= 2 && target !== undefined
        ? ` <form method="post" action="/ui/review/${esc(it.id)}/action" class="inline-form">
              ${csrfField}
              <input type="hidden" name="accion" value="update">
              <input type="hidden" name="record_id" value="${esc(target)}">
              <button type="submit" class="secundario">Quedarme con el texto nuevo</button>
            </form>`
        : "";
    return `<form class="acciones" method="post" action="/ui/review/${esc(it.id)}/resolve">
        ${csrfField}
        <button type="submit" name="resolucion" value="accepted">Aceptar</button>
        <button type="submit" name="resolucion" value="dismissed" class="secundario">Descartar</button>
      </form>${update ? `<div class="acciones">${update}</div>` : ""}`;
  }

  const filas = it.record_ids
    .map(
      (rid) => `<div class="acciones">
        <span class="small muted">«${recLabel(rid)}</span>
        <form method="post" action="/ui/review/${esc(it.id)}/contradiction" class="inline-form">
          ${csrfField}
          <input type="hidden" name="accion" value="keep">
          <input type="hidden" name="record_id" value="${esc(rid)}">
          <button type="submit">✓ esta es la correcta</button>
        </form>
        <form method="post" action="/ui/review/${esc(it.id)}/contradiction" class="inline-form">
          ${csrfField}
          <input type="hidden" name="accion" value="retire">
          <input type="hidden" name="record_id" value="${esc(rid)}">
          <button type="submit" class="secundario">✗ retirar</button>
        </form>
      </div>`,
    )
    .join("");
  return `<div class="stack">
      ${filas}
      <div class="acciones">
        <form method="post" action="/ui/review/${esc(it.id)}/contradiction" class="inline-form">
          ${csrfField}
          <input type="hidden" name="accion" value="both">
          <button type="submit">Ambas son válidas (disputed)</button>
        </form>
        ${descartar}
      </div>
    </div>`;
}

export function reviewView(
  items: ReviewQueueItemDTO[],
  pendientesTotal: number,
  estado: string,
  opts: { csrf?: string; flash?: { ok?: string; errors?: string[] } } = {},
): string {
  // El contador refleja lo que se está viendo: pendientes (cola viva) o
  // el listado accepted/dismissed (P2 review H7: no confundir).
  const mostrado = estado === "pending" ? pendientesTotal : items.length;
  const etiqueta =
    estado === "pending" ? "Cola de revisión" : `Revisión (${estado})`;
  const list =
    items.length === 0
      ? `<p class="muted">No hay items ${esc(estado)}.</p>`
      : `<ul class="plain">${items
          .map((it) => {
            const candidato =
              it.candidato_texto !== undefined
                ? `<div class="small muted">contra: «${esc(truncate(it.candidato_texto, 200))}»</div>`
                : "";
            const acciones = itemActions(it, estado, opts.csrf);
            return `<li>
          <span class="badge badge-tipo">${esc(it.kind)}</span>
          ${it.confidence !== null ? `<span class="score small">conf ${it.confidence.toFixed(2)}</span>` : ""}
          <div>${esc(it.resumen)}</div>
          ${candidato}
          ${
            it.record_ids.length > 0
              ? `<div class="small">records: ${it.record_ids
                  .map(
                    (id) =>
                      `<a href="/ui/records/${esc(id)}">${esc(id.slice(0, 8))}…</a>`,
                  )
                  .join(" ")}</div>`
              : ""
          }
          ${
            estado === "pending"
              ? `<div class="small muted">${esContradiccion(it) ? "Dos caras que se contradicen: elegí cuál sostener, o dejá constancia de que ambas valen." : accionLegible(it)}</div>`
              : ""}
          ${acciones}
          <div class="muted small">${fmtDateTime(it.creado_en)}</div>
        </li>`;
          })
          .join("\n        ")}</ul>`;

  const flash =
    opts.flash?.ok !== undefined
      ? `<p class="banner ok">${esc(opts.flash.ok)}</p>`
      : (opts.flash?.errors ?? [])
          .map((e) => `<p class="banner">${esc(e)}</p>`)
          .join("");

  return layout(
    `<h1>${etiqueta} <span class="count-pill${mostrado === 0 ? " cero" : ""}">${mostrado}</span></h1>
    ${flash}
    <p class="muted small">Aceptar ejecuta la acción sugerida (y queda auditado con tu decisión);
      descartar solo archiva el item. Nada se borra: el histórico queda en <code>accepted</code>/<code>dismissed</code>.</p>
    <form class="filtros" method="GET" action="/ui/review">
      <label>estado
        <select name="estado">
          ${["pending", "accepted", "dismissed"]
            .map((s) => `<option value="${s}"${estado === s ? " selected" : ""}>${s}</option>`)
            .join("")}
        </select>
      </label>
      <button type="submit">Ver</button>
    </form>
    ${list}`,
    { title: "Revisión — Agent Memory Hub", active: "/ui/review" },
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
  ingest?: {
    enabled: boolean;
    window_days: string;
    retention_days: string;
    cap_chars: string;
    archive_dir: string;
    dirs: string;
  };
}

export interface SettingsFlash {
  ok?: string;
  errors?: string[];
}

function field(
  label: string,
  name: string,
  value: string,
  opts: {
    type?: string;
    placeholder?: string;
    required?: boolean;
    min?: number;
    max?: number;
    /** Necesario para decimales: sin esto el navegador asume step=1. */
    step?: string | number;
    hint?: string;
  } = {},
): string {
  const attrs = [
    `name="${esc(name)}"`,
    `type="${esc(opts.type ?? "text")}"`,
    `value="${esc(value)}"`,
    opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : "",
    opts.required ? "required" : "",
    opts.min !== undefined ? `min="${opts.min}"` : "",
    opts.max !== undefined ? `max="${opts.max}"` : "",
    opts.step !== undefined ? `step="${esc(String(opts.step))}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<label>${esc(label)}
        <input ${attrs}>
      </label>${opts.hint ? `<p class="muted small">${opts.hint}</p>` : ""}`;
}

function apiKeyField(hasApiKey: boolean, label: string): string {
  return `<label>${esc(label)} (API key)
        <input name="api_key" type="password" autocomplete="new-password"
               placeholder="${hasApiKey ? "(guardada: dejar vacío para conservar)" : "(sin configurar)"}">
      </label>
      <label class="small check"><input type="checkbox" name="clear_api_key" value="1">
        borrar la API key guardada</label>
      <p class="muted small">Si está seteada, el hub envía
        <code>Authorization: Bearer &lt;key&gt;</code>. Nunca se vuelve a mostrar en la UI.</p>`;
}

function schedulePreview(s: SettingsSnapshot): string {
  try {
    const runs = nextRuns(parseCron(s.schedule.cron), new Date(), 3);
    if (runs.length === 0) {
      return `<p class="muted small">Con el cron guardado no hay corridas en el próximo año.</p>`;
    }
    return `<p class="small">Próximas corridas (hora local):</p>
      <ul class="plain">${runs
        .map((r) => `<li>${esc(fmtLocalDateTime(r))}</li>`)
        .join("\n        ")}</ul>`;
  } catch {
    return `<p class="muted small">El cron guardado no es válido; el scheduler no correrá.</p>`;
  }
}

function lastJobBlock(job: LastCuratorJob | null): string {
  if (!job) {
    return `<p class="muted">Todavía no hay ninguna corrida del curador.</p>`;
  }
  const when = job.finished_at ?? job.scheduled_at;
  return `<div class="meta">
      <span class="badge badge-tipo">${esc(job.status)}</span>
      <span class="muted small">${fmtLocalDateTime(when)}</span>
      <span class="muted small">job ${esc(job.id.slice(0, 8))}…</span>
    </div>
    ${job.error ? `<p class="banner"><strong>error:</strong> ${esc(job.error)}</p>` : ""}`;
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
  } = {},
): string {
  const v = opts.values ?? {};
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
  const ingest = v.ingest ?? {
    enabled: s.ingest.enabled,
    window_days: String(s.ingest.window_days),
    retention_days: String(s.ingest.retention_days),
    cap_chars: String(s.ingest.cap_chars),
    archive_dir: s.ingest.archive_dir,
    dirs: s.ingest.dirs.join("\n"),
  };

  const csrfField = opts.csrf
    ? `<input type="hidden" name="csrf" value="${esc(opts.csrf)}">`
    : "";
  const draftField = opts.draft
    ? `<input type="hidden" name="draft" value="${esc(opts.draft)}">`
    : "";
  const models = opts.models ?? [];
  const modelField =
    models.length > 0
      ? `<label>Modelo
          <select name="model">
            ${models
              .map(
                (m) =>
                  `<option value="${esc(m)}"${m === curator.model ? " selected" : ""}>${esc(m)}</option>`,
              )
              .join("\n            ")}
          </select>
        </label>
        <p class="muted small">${models.length} modelo(s) del endpoint.
          La API key ingresada se usará al guardar (no se muestra).
          <a href="/ui/config">Editar modelo manualmente</a>.</p>`
      : field("Modelo", "model", curator.model, {
          placeholder: "deepseek-chat",
          hint: "Escribilo a mano o usá <strong>Ver modelos</strong> para descubrirlos desde el endpoint.",
        });

  const flash = opts.flash?.errors?.length
    ? `<div class="banner"><strong>No se guardó:</strong>
        <ul class="plain">${opts.flash.errors
          .map((e) => `<li>${esc(e)}</li>`)
          .join("")}</ul>
      </div>`
    : opts.flash?.ok
      ? `<p class="banner ok">${esc(opts.flash.ok)}</p>`
      : "";

  return layout(
    `<h1>Configuración</h1>
    ${flash}
    <p class="muted small">Los cambios se guardan en la base del hub y aplican
      en la próxima corrida. El schedule se re-lee cada 30 s, sin reiniciar.</p>

    <section class="block">
      <h2>Modelos del curador</h2>
      <div class="card">
        <h3>Embeddings (in-process)</h3>
        <div class="meta">
          <span class="badge badge-tipo">${esc(s.embedding.model_id)}</span>
          <span class="muted small">${s.embedding.dim} dims</span>
        </div>
        <p class="muted small">Solo lectura desde la UI: cambiar el modelo de
          embeddings exige reindexar la base (D4).</p>
      </div>

      <form class="stack" method="POST" action="/ui/config/curator">
        ${csrfField}
        ${draftField}
        <h3>LLM generativo (OpenAI-compatible)</h3>
        ${field("URL del endpoint", "url", curator.url, {
          placeholder: "https://api.deepseek.com",
          hint: "Acepta la base (<code>https://api.deepseek.com</code>, <code>http://localhost:4000</code>), <code>.../v1</code> o el endpoint completo <code>/chat/completions</code>: se normaliza sola. Vacío = curador sin LLM (solo corre <code>estados</code>).",
        })}
        ${modelField}
        ${apiKeyField(s.curator.hasApiKey, "LLM")}
        ${field("Timeout por corrida (ms)", "timeout_ms", curator.timeout_ms, {
          type: "number",
          min: 0,
          max: CURATOR_MAX_TIMEOUT_MS,
          hint: "<code>0</code> = sin timeout.",
        })}
        <div class="acciones">
          <button type="submit">Guardar LLM</button>
          <button type="submit" formaction="/ui/config/curator/test"
                  formnovalidate>Probar conexión</button>
          <button type="submit" formaction="/ui/config/curator/models"
                  formnovalidate>Ver modelos</button>
        </div>
        <p class="muted small">Probar y ver modelos usan los valores de este
          formulario (no hace falta guardar) y no persisten nada.</p>
      </form>

      <form class="stack" method="POST" action="/ui/config/decision">
        ${csrfField}
        <h3>Decision provider (Jev/System One)</h3>
        ${field("Provider", "provider", decision.provider, {
          placeholder: "jev",
          hint: "<code>jev</code>/<code>typesafe</code> usa el contrato real de TypeSafe System One (<code>POST /v1/systemone</code>). Otro id usa el contrato legacy <code>POST {question}</code>.",
        })}
        ${field("Modelo (TypeSafe)", "model", decision.model, {
          placeholder: "jev-latest",
          hint: "Nombre de <code>GET https://api.typesafe.ai/v1/models</code> (ej. <code>jev-latest</code>). El legacy lo ignora.",
        })}
        ${field("URL del endpoint", "url", decision.url, {
          placeholder: "https://api.typesafe.ai",
          hint: "TypeSafe: base o <code>/v1/systemone</code> (se completa sola). Legacy: tu endpoint <code>POST {question}</code>.",
        })}
        ${apiKeyField(s.decision.hasApiKey, "Decision provider")}
        ${field("Umbral alto", "high", decision.high, {
          type: "number",
          min: 0,
          max: 1,
          step: "any",
          hint: "0 a 1, admite decimales (ej. 0.85). ≥ alto: acción autónoma auditada.",
        })}
        ${field("Umbral bajo", "low", decision.low, {
          type: "number",
          min: 0,
          max: 1,
          step: "any",
          hint: "0 a 1, admite decimales (ej. 0.45). Entre bajo y alto: va a la cola de revisión; debe ser &lt; alto.",
        })}
        <div class="acciones">
          <button type="submit">Guardar decisiones</button>
          <button type="submit" formaction="/ui/config/decision/test"
                  formnovalidate>Probar conexión</button>
        </div>
        <p class="muted small">El probe usa los valores de este formulario y
          hace una pregunta trivial real; no persiste nada.</p>
      </form>
    </section>

    <section class="block">
      <h2>Horario del curador</h2>
      <form class="stack" method="POST" action="/ui/config/schedule">
        ${csrfField}
        <label class="check"><input type="checkbox" name="enabled" value="1"${schedule.enabled ? " checked" : ""}>
          activar el schedule</label>
        ${field("Cron (minuto hora día mes día-semana)", "cron", schedule.cron, {
          placeholder: "0 3 * * *",
          required: true,
          hint: "5 campos, hora local del proceso. Ejemplos: <code>0 3 * * *</code> (diario 03:00), <code>*/30 * * * *</code> (cada 30 min), <code>0 2 * * 1-5</code> (L-V 02:00).",
        })}
        <button type="submit">Guardar horario</button>
      </form>
      <div class="card">
        <h3>Estado del schedule</h3>
        <p class="muted small">Guardado: ${schedule.enabled ? "activo" : "desactivado"} · <code>${esc(s.schedule.cron)}</code> · zona local del proceso</p>
        ${schedulePreview(s)}
      </div>
      <div class="card">
        <h3>Última corrida</h3>
        ${lastJobBlock(s.lastJob)}
        <p class="muted small">Para forzar una corrida ahora:
          <code>amh curate</code> o la tool MCP <code>run_curator</code>.</p>
      </div>
    </section>

    <section class="block">
      <h2>Ingesta y retención</h2>
      <p class="muted small">El hub lee los <code>.jsonl</code> que los agentes ya
        escriben en disco (sin hooks). Corre al arrancar y antes de cada corrida
        programada del curador.</p>
      <form class="stack" method="POST" action="/ui/config/ingest">
        ${csrfField}
        <label class="check"><input type="checkbox" name="enabled" value="1"${ingest.enabled ? " checked" : ""}>
          capturar transcripts automáticamente</label>
        ${field("Ventana (días)", "window_days", ingest.window_days, {
          type: "number",
          min: 1,
          max: 3650,
          required: true,
          hint: "Solo se ingieren turnos de los últimos N días. Es el único filtro por defecto (no se filtra por rutas: un proyecto renombrado tiene un cwd que ya no existe y esa es la memoria que más sirve).",
        })}
        ${field("Retención (días, 0 = nunca archivar)", "retention_days", ingest.retention_days, {
          type: "number",
          min: 0,
          max: 3650,
          required: true,
          hint: "A los N días el texto sale de la base y se mueve a un archivo restaurable. Nada se borra: <code>amh raw restore &lt;id&gt;</code> o el botón de <code>/ui/raw/:id</code> lo repone.",
        })}
        ${field("Tope por turno (caracteres)", "cap_chars", ingest.cap_chars, {
          type: "number",
          min: 200,
          max: 200000,
          required: true,
        })}
        ${field("Directorio del archivo", "archive_dir", ingest.archive_dir, {
          placeholder: "(default: <data-dir>/archive)",
          hint: "Para mandar el archivo a otro disco o un NAS. Vacío = dentro del data dir.",
        })}
        <label>Directorios extra (un harness que no detectamos, una ruta por línea)
          <textarea name="dirs" rows="3" placeholder="/ruta/a/sesiones">${esc(ingest.dirs)}</textarea>
        </label>
        <p class="muted small">Los harness conocidos (pi, Claude Code, Codex) se
          detectan solos; acá solo van los que no.</p>
        <button type="submit">Guardar ingesta</button>
      </form>
      <div class="card">
        <h3>Estado guardado</h3>
        <p class="muted small">
          ${s.ingest.enabled ? "captura activa" : "captura desactivada"} ·
          ventana ${s.ingest.window_days} días ·
          retención ${s.ingest.retention_days === 0 ? "desactivada" : `${s.ingest.retention_days} días`} ·
          archivo <code>${esc(s.ingest.archive_dir || "(data-dir)/archive")}</code>
        </p>
        <p class="muted small">Estado real y medición: <a href="/ui/estado">/ui/estado</a>.</p>
      </div>
    </section>`,
    { title: "Configuración — Agent Memory Hub", active: "/ui/config" },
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
  /** Token CSRF para el formulario de ingesta. */
  csrf?: string;
  /** Resultado/flash tras una ingesta. */
  flash?: { ok?: string; errors?: string[] };
}

type StepStatus = "done" | "todo" | "optional" | "blocked";

const CHIP: Record<StepStatus, { label: string; cls: string }> = {
  done: { label: "listo", cls: "chip chip-done" },
  todo: { label: "pendiente", cls: "chip chip-todo" },
  optional: { label: "opcional", cls: "chip chip-optional" },
  blocked: { label: "no disponible aún", cls: "chip chip-blocked" },
};

function step(
  n: number,
  title: string,
  status: StepStatus,
  body: string,
): string {
  const chip = CHIP[status];
  return `<article class="card step" id="paso-${n}" data-status="${status}">
  <h3>${n}. ${esc(title)} <span class="${chip.cls}">${chip.label}</span></h3>
  ${body}
</article>`;
}

function code(text: string): string {
  return `<pre><code>${esc(text)}</code></pre>`;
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
    (bind.hasToken
      ? `export AMH_TOKEN='<valor de config.server.token>'\n`
      : "") + `pi mcp add amh --url ${url}${auth}`;
  const claude =
    (bind.hasToken
      ? `export AMH_TOKEN='<valor de config.server.token>'\n`
      : "") +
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
      ? `<p class="banner ok">Todo lo indispensable está listo. La memoria se llena y se destila sola.</p>`
      : `<p class="banner">Siguiente paso: <a href="#paso-${next.n}">${esc(next.label)}</a></p>`;

  const mcpLine = d.mcp.everConnected
    ? `sí — ${d.mcp.activeSessions} sesión(es) activa(s)` +
      (d.mcp.lastActivity
        ? `, última actividad ${fmtDateTime(new Date(d.mcp.lastActivity))}`
        : "")
    : "nunca — ningún cliente MCP hizo `initialize` todavía";

  const ingest =
    d.plan === null
      ? `<p class="muted">Todavía no se midió cuánto hay en disco (es opcional: la captura ya corre sola).</p>
         <p><a class="button" href="/ui/estado?scan=1">Medir ahora</a>
            <span class="muted small">lee los transcripts locales; no escribe nada</span></p>`
      : renderIngest(d.plan, d.ingestWritable, d.csrf);

  const flash =
    d.flash?.ok !== undefined
      ? `<p class="banner ok">${esc(d.flash.ok)}</p>`
      : (d.flash?.errors ?? [])
          .map((e) => `<p class="banner">${esc(e)}</p>`)
          .join("");

  return layout(
    `<h1>Estado y puesta en marcha</h1>
  ${flash}
  ${nextBanner}

  <section class="block">
    <h2>Resumen</h2>
    <p class="meta">
      <span>raws <strong>${s.raws}</strong></span>
      <span>records <strong>${s.records}</strong></span>
      <span>tracks <strong>${s.tracks}</strong></span>
      <span>profile <strong>${s.profileVersion === null ? "—" : `v${s.profileVersion}`}</strong></span>
      <span>revisión pendiente <strong>${s.reviewPending}</strong></span>
    </p>
    <p class="muted small">versión ${esc(d.version)} · data dir <code>${esc(d.dataDir)}</code> · modelo <code>${esc(d.model.id)}</code>${d.model.cached ? " (cacheado)" : " (sin cachear)"}</p>
  </section>

  <section class="block">
    <h2>Pasos</h2>
    ${step(
      1,
      "Hub y modelo de embeddings",
      d.model.cached ? "done" : "todo",
      `<p>El hub abre el data dir, aplica migraciones y deja el modelo de embeddings cacheado (sin él, ni recordar ni buscar funcionan).</p>
       <p class="meta"><span>migraciones aplicadas <strong>${d.migrationsApplied}</strong></span><span>modelo <strong>${d.model.cached ? "cacheado" : "falta"}</strong></span></p>
       ${d.model.cached ? "" : code("amh init")}`,
    )}
    ${step(
      2,
      "Modelos del curador (opcional)",
      providersOk ? "done" : "optional",
      `<p>Sin esto la memoria <strong>funciona igual</strong>: se pueden guardar y buscar records. Lo que no corre es el destilado (tracks, profile, dedupe por juicio).</p>
       <p class="meta"><span>LLM <strong>${d.providers.curator.configured ? esc(d.providers.curator.model || d.providers.curator.url) : "sin configurar"}</strong></span><span>decisiones <strong>${d.providers.decision.configured ? esc(d.providers.decision.provider || d.providers.decision.url) : "sin configurar"}</strong></span><span>schedule <strong>${d.providers.schedule.enabled ? esc(d.providers.schedule.cron) : "desactivado"}</strong></span></p>
       <p><a href="/ui/config">Configurar en /ui/config</a> (hay botón «Probar conexión»).</p>`,
    )}
    ${step(
      3,
      "Conectar tu agente",
      d.mcp.everConnected ? "done" : "todo",
      `<p>El harness no se conecta solo: hay que agregarle la entrada MCP una vez. Conecta al iniciar cada sesión.</p>
       <p class="meta"><span>conexiones <strong>${esc(mcpLine)}</strong></span><span>endpoint <strong>${esc(snip.url)}</strong></span></p>
       ${d.bind.hasToken ? `<p class="muted small">Hay token configurado: no se muestra acá. Copialo de <code>config.server.token</code> (<a href="/ui/config">/ui/config</a>).</p>` : ""}
       <h4>pi</h4>${code(snip.pi)}
       <h4>Claude Code</h4>${code(snip.claude)}
       <h4>Cualquier otro cliente MCP</h4>${code(snip.json)}
       <p class="muted small">Verificación rápida: <code>curl -fsS ${esc(snip.url.replace("/mcp", "/ui"))} -o /dev/null &amp;&amp; echo OK</code></p>`,
    )}
    ${step(
      4,
      "Primera memoria",
      hayMemoria ? "done" : "todo",
      `<p>Pedile al agente que guarde algo, o creá el primer record desde la API.</p>
       ${hayMemoria
         ? `<p class="meta"><span>último raw <strong>${s.lastRawAt ? fmtDateTime(s.lastRawAt) : "—"}</strong></span><span>último record <strong>${s.lastRecordAt ? fmtDateTime(s.lastRecordAt) : "—"}</strong></span></p>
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
       ${d.ingestAvailable === true ? `<p class="meta"><span>raws ingeridos <strong>${d.ingestTurns ?? 0}</strong></span><span>última pasada <strong>${d.ingestLastAt ? fmtDateTime(d.ingestLastAt) : "nunca"}</strong></span></p>` : ""}
       ${ingest}`,
    )}
    ${step(
      6,
      "Correr el curador",
      d.lastJob?.status === "done" ? "done" : "todo",
      `<p>Destila los raws en records, y actualiza tracks y profile.</p>
       ${d.lastJob ? `<p class="meta"><span>última corrida <strong>${esc(d.lastJob.status)}</strong></span><span>${d.lastJob.finished_at ? fmtDateTime(d.lastJob.finished_at) : "en curso"}</span>${d.lastJob.error ? `<span>error: ${esc(truncate(d.lastJob.error, 120))}</span>` : ""}</p>` : `<p class="muted">Todavía no corrió nunca.</p>`}
       ${code("amh curate --tareas destilar,reconciliar")}
       <p class="muted small">El schedule se configura en <a href="/ui/config">/ui/config</a>; si está desactivado, solo corre manualmente.</p>`,
    )}
  </section>`,
    { title: "Estado — Agent Memory Hub", active: "/ui/estado" },
  );
}

function renderIngest(
  plan: IngestPlan,
  writable: boolean,
  csrf?: string,
): string {
  const fuentes = plan.sources.length
    ? `<ul class="plain">${plan.sources
        .map(
          (s) =>
            `<li><strong>${esc(s.label)}</strong> <span class="muted small">${esc(s.dir)}</span><br>
        ${s.files} archivos (${s.filesWithTurns} con turnos) · ${s.turns} turnos · ${Math.round(s.cappedChars / 1024)} KB</li>`,
        )
        .join("")}</ul>`
    : `<p class="banner">No se detectó ningún harness conocido. Si usás uno distinto, apuntá su directorio: <code>amh ingest --dir &lt;path&gt;</code>.</p>`;

  const warnings = plan.warnings.length
    ? `<ul class="plain">${plan.warnings.map((w) => `<li>! ${esc(w)}</li>`).join("")}</ul>`
    : "";

  const estado = writable
    ? `<form method="post" action="/ui/estado/ingest">
         ${csrf ? `<input type="hidden" name="csrf" value="${esc(csrf)}">` : ""}
         <p class="meta"><label><input type="checkbox" name="dry_run" value="1"> solo contar (no escribir)</label></p>
         <p><button type="submit">Ingestar ${plan.turns} raws</button>
            <span class="muted small">idempotente y reanudable; los secretos se redactan antes de guardar</span></p>
       </form>`
    : `<p><span class="chip chip-blocked">sin escritura</span> Este hub no tiene la ingesta cableada (arrancalo con <code>amh start</code>).</p>`;

  return `<p class="meta">
      <span>proyectos <strong>${plan.origins}</strong></span>
      <span>raws <strong>${plan.turns}</strong></span>
      <span>tamaño <strong>${plan.kbCapped} KB</strong></span>
      <span>ventana <strong>${plan.windowDays === null ? "todo" : `${plan.windowDays} días`}</strong></span>
      <span>secretos <strong>${plan.secretHits}</strong></span>
    </p>
    ${fuentes}
    <p class="muted small">excluido: ${plan.excludedTemp.turns} turnos en directorios temporales del SO · ${plan.filesWithoutTurns} archivos sin turnos · costo estimado: ${plan.batches} lotes de destilado</p>
    ${warnings}
    ${estado}
    <p><a href="/ui/estado?scan=1">Volver a medir</a></p>`;
}
