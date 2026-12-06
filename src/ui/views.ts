// Vistas de la UI MD (ui-spec.md). Funciones puras: reciben datos del
// servicio y devuelven la página completa (layout + contenido). Todo
// valor dinámico pasa por esc() o renderMarkdown() (html:false).

import type { ReviewQueueItemDTO } from "../memory/reviews.js";
import type {
  FeedbackNote,
  ProfileView,
  RawEntryRow,
  RecordDetail,
  RecordRow,
  SearchHit,
  TrackDetail,
  TrackSummary,
} from "../memory/types.js";
import {
  estadoBadge,
  esc,
  fmtDate,
  fmtDateTime,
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
  profile: ProfileView | null;
  tracks: TrackSummary[];
  recent: RecordRow[];
}

export function homeView(d: HomeData): string {
  const countClass = d.pendientesTotal === 0 ? "count-pill cero" : "count-pill";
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

export function recordDetailView(
  d: RecordDetail,
  tracks: TrackSummary[],
  feedback: FeedbackNote[] = [],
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
    <h2>Historial de estados</h2>
    ${historial}
    <p><a href="/ui/records">← volver al listado</a></p>`,
    { title: `Record ${d.id.slice(0, 8)}… — Agent Memory Hub`, active: "/ui/records" },
  );
}

// --- Raw entry ---------------------------------------------------------

export function rawDetailView(raw: RawEntryRow, citando: RecordRow[]): string {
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
    <div class="prose">${renderMarkdown(raw.text)}</div>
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

export function reviewView(
  items: ReviewQueueItemDTO[],
  pendientesTotal: number,
  estado: string,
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
          .map(
            (it) => `<li>
          <span class="badge badge-tipo">${esc(it.kind)}</span>
          ${it.confidence !== null ? `<span class="score small">conf ${it.confidence.toFixed(2)}</span>` : ""}
          <div>${esc(it.resumen)}</div>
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
          <div class="muted small">${fmtDateTime(it.creado_en)}</div>
        </li>`,
          )
          .join("\n        ")}</ul>`;
  return layout(
    `<h1>${etiqueta} <span class="count-pill${mostrado === 0 ? " cero" : ""}">${mostrado}</span></h1>
    <p class="muted small">Solo lectura en v1: la resolución (<code>accepted</code>/<code>dismissed</code>) se hace vía MCP (<code>resolve_review</code>).</p>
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