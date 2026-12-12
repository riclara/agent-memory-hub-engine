// Componentes del sistema de diseño (docs/atomic-design.md, D15).
//
// Filo sofat de integración: cada componente devuelve un string de HTML ya
// escapado (Hono JSX escapa los children automáticamente). Así las views
// siguen componiendo páginas con template strings y `server.ts` no cambia.
//
// Convenciones (heredadas del prototipo / atomic-design.md §6):
// - Estado siempre = forma + glifo + color + texto (`.tag`), nunca solo color.
// - Destructivo en dos pasos: `.confirm` + `.confirm-form` (el servidor
//   re-valida siempre; el CSS solo «enciende» el botón).
// - Explicaciones opcionales en `.help` plegada, no en gris suelta.
// - Todo <td> de `.table--stack` lleva `data-label` (ficha móvil).

import type { RecordState, RecordType } from "../memory/types.js";
import type { JSXNode } from "hono/jsx";

/** Convierte un nodo JSX a string. Todos los children que usamos son
 *  síncronos (string/number/JSXNode), nunca promesas. */
export function h(node: unknown): string {
  if (node === null || node === undefined || node === false) return "";
  const s = (node as JSXNode).toString();
  if (typeof s !== "string") {
    throw new Error("components.tsx: child asíncrono no soportado");
  }
  return s;
}

export type Child = string | number | JSXNode | null | undefined | false;

// ---------- Átomos ----------

/**
 * Logo: chip (hub) + cerebro (memoria). Colores = tokens del design system
 * vía var() con fallback (docs/atomic-design.md §0); el cerebro usa
 * --surface → queda en negativo y se adapta al tema.
 * Fuente única de verdad: la copia standalone vive en src/ui/static/logo.svg.
 * Cerebro: path de SVG Repo (www.svgrepo.com), licencia CC BY 4.0.
 */
export const LOGO_SVG = `<svg class="brand__mark" viewBox="0 0 32 32" role="img" aria-label="Agent Memory Hub Engine"><rect x="8.9" y="1.9" width="2.2" height="3.7" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="8.9" y="26.4" width="2.2" height="3.7" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="1.9" y="8.9" width="3.7" height="2.2" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="26.4" y="8.9" width="3.7" height="2.2" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="12.9" y="1.9" width="2.2" height="3.7" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="12.9" y="26.4" width="2.2" height="3.7" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="1.9" y="12.9" width="3.7" height="2.2" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="26.4" y="12.9" width="3.7" height="2.2" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="16.9" y="1.9" width="2.2" height="3.7" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="16.9" y="26.4" width="2.2" height="3.7" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="1.9" y="16.9" width="3.7" height="2.2" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="26.4" y="16.9" width="3.7" height="2.2" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="20.9" y="1.9" width="2.2" height="3.7" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="20.9" y="26.4" width="2.2" height="3.7" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="1.9" y="20.9" width="3.7" height="2.2" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="26.4" y="20.9" width="3.7" height="2.2" rx="0.7" fill="var(--text-3, #63656b)"/><rect x="5" y="5" width="22" height="22" rx="4.5" fill="var(--accent, #1d5aa0)"/><circle cx="8.9" cy="8.9" r="1.15" fill="var(--accent-ink, #ffffff)"/><g transform="translate(4.83 0.12) scale(0.15)"><path fill-rule="evenodd" clip-rule="evenodd" d="M129.49 114.51C129.121 116.961 128.187 119.293 126.762 121.322C125.337 123.351 123.461 125.021 121.28 126.2C120.676 126.535 120.043 126.816 119.39 127.04C120.22 138.04 102.74 142.04 93.32 139.42L96.82 151.66L87.82 151.98L72.07 129.43C66.76 130.93 60.49 131.65 56.44 125.15C56.0721 124.553 55.7382 123.935 55.44 123.3C54.4098 123.51 53.3614 123.617 52.31 123.62C49.31 123.62 44.31 122.72 41.77 120.96C39.7563 119.625 38.1588 117.75 37.16 115.55C31.75 116.29 27.16 115.02 24.16 111.88C20.36 107.97 19.28 101.51 21.26 94.58C23.87 85.33 31.81 74.91 47.59 71C48.9589 69.2982 50.5972 67.8322 52.44 66.66C62.35 60.31 78.44 59.76 90.65 65.79C95.3836 64.9082 100.27 65.376 104.75 67.14C113.53 70.43 119.91 77.31 121.11 84.3C123.487 85.5317 125.433 87.4568 126.69 89.82C129.32 94.76 129.69 99.71 127.92 103.71C129.587 107.049 130.138 110.835 129.49 114.51ZM123.01 109.31C121.612 110.048 120.056 110.434 118.475 110.434C116.894 110.434 115.338 110.048 113.94 109.31L114.67 104.46C117.75 104.76 120.26 103.8 121.57 101.83C123.04 99.64 122.81 96.39 120.95 92.9C118.87 88.99 114.38 88.37 111.89 88.34H111.73C105.49 88.34 99.13 91.89 96.56 96.52L92.82 94.73C93.5553 92.3449 94.8046 90.15 96.48 88.3C95.0376 87.0754 93.9474 85.4887 93.3217 83.703C92.696 81.9173 92.5574 79.9971 92.92 78.14L96.61 77.8C96.7789 79.302 97.4 80.7172 98.3911 81.8583C99.3822 82.9994 100.697 83.8125 102.16 84.19C105.238 82.8161 108.58 82.1335 111.95 82.19C112.43 82.19 112.89 82.24 113.36 82.27C110.969 78.0312 107.18 74.7545 102.64 73C91.56 68.7 84.09 75.37 82.38 77.67C78.26 83.19 80.9 88.41 82.91 91.8L79.61 94.8C76.736 92.314 74.8075 88.9127 74.15 85.17C69.92 86.44 64.24 86.17 61.06 80.74L64.06 78.68C67.43 81.2 72.78 80.98 75.32 77.87C75.9252 76.4949 76.6905 75.1959 77.6 74C79.044 72.093 80.7864 70.4316 82.76 69.08C74.47 66.82 62.76 67.19 55.68 71.73C53.7668 72.841 52.192 74.4517 51.1244 76.3895C50.0569 78.3274 49.5368 80.5192 49.62 82.73C49.62 86.3 52.42 91.94 56.19 92.82L54 97.07C51.5946 96.5129 49.4109 95.2487 47.73 93.44L44.48 97.58L41.23 96L44.41 87.68C43.8904 86.064 43.624 84.3774 43.62 82.68C43.628 81.3361 43.7687 79.9963 44.04 78.68C34.04 82.81 29.1 89.68 27.29 95.96C25.9 100.79 26.44 105.15 28.72 107.49C30.53 109.35 33.3 109.79 35.91 109.62L42.91 104.17L45.21 106.11L43.13 112.93C44.22 116.4 47.79 118.19 54.3 116.93C54.6375 114.169 55.7272 111.554 57.45 109.37C58.7133 107.552 60.3846 106.056 62.33 105L65.75 95.79L69.17 95.64L68.8 103.19C74.55 102.6 80.98 103.77 86.97 102.87L88.07 106.87C79.29 110.93 70.3 104.31 62.15 113.04C59.22 116.18 60.34 118.91 62.15 121.66C64.76 125.59 69.66 123.23 74.67 121.66C82.26 119.34 87.77 117.66 98.16 118.51C95.68 113.8 95.92 108.11 99.24 101.85L104.13 103.78C100.7 111.69 103.91 116.27 106.13 118.29C109.56 121.41 114.72 122.35 118.13 120.47C119.436 119.749 120.559 118.737 121.412 117.513C122.265 116.289 122.825 114.885 123.05 113.41C123.275 112.051 123.258 110.663 123 109.31H123.01Z" fill="var(--surface, #ffffff)"/></g></svg>`;

/** Marca del producto (link a la portada). href="" → sin link. */
export function brand(href: string): string {
  if (href === "") return `<span class="brand">${LOGO_SVG}Agent Memory Hub Engine</span>`;
  return `<a class="brand" href="${href}">${LOGO_SVG}Agent Memory Hub Engine</a>`;
}

export type TagKind = "ok" | "info" | "warn" | "danger" | "muted";

/** Tag de estado: píldora glifo+texto+color. */
export function tag(opts: {
  kind: TagKind;
  glyph?: string;
  text: string;
  strike?: boolean;
}): string {
  const cls = ["tag", `tag--${opts.kind}`, opts.strike ? "tag--strike" : ""]
    .filter(Boolean)
    .join(" ");
  return `<span class="${cls}">${
    opts.glyph ? `<span class="tag__glyph" aria-hidden="true">${opts.glyph}</span>` : ""
  }${opts.text}</span>`;
}

/** Glifo + tono por estado epistémico (matriz D9). */
const ESTADO_UI: Record<RecordState, { kind: TagKind; glyph: string; strike?: boolean }> = {
  learning: { kind: "muted", glyph: "◌" },
  backed: { kind: "info", glyph: "↻" },
  verified: { kind: "ok", glyph: "✓" },
  disputed: { kind: "warn", glyph: "!" },
  superseded: { kind: "muted", glyph: "⤳", strike: true },
  debunked: { kind: "danger", glyph: "✕", strike: true },
};

export function estadoTag(estado: RecordState): string {
  const ui = ESTADO_UI[estado];
  return tag({ kind: ui.kind, glyph: ui.glyph, text: estado, strike: ui.strike });
}

/** Chip de valor neutro (tipo de record, kind de review, etc.). */
export function chip(text: string, opts: { mono?: boolean } = {}): string {
  return `<span class="chip${opts.mono ? " mono" : ""}">${text}</span>`;
}

export function tipoChip(tipo: RecordType | string | null | undefined): string {
  if (!tipo) return "";
  return chip(tipo, { mono: true });
}

export function chips(items: string[]): string {
  return `<span class="chips">${items.map((i) => chip(i, { mono: true })).join("")}</span>`;
}

export function btn(opts: {
  href?: string;
  type?: "submit" | "button";
  variant?: "primary" | "quiet" | "danger";
  small?: boolean;
  name?: string;
  value?: string;
  attrs?: string;
  children: Child;
}): string {
  const cls = [
    "btn",
    opts.variant ? `btn--${opts.variant}` : "",
    opts.small ? "btn--small" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const inner = h(opts.children);
  if (opts.href !== undefined) {
    return `<a class="${cls}" href="${opts.href}">${inner}</a>`;
  }
  const attrs = [
    `type="${opts.type ?? "submit"}"`,
    opts.name ? `name="${opts.name}"` : "",
    opts.value !== undefined ? `value="${opts.value}"` : "",
    opts.attrs ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<button class="${cls}" ${attrs}>${inner}</button>`;
}

/** Glifo decorativo (aria-hidden). */
export function glyph(char: string, cls: string): string {
  return `<span class="${cls}" aria-hidden="true">${char}</span>`;
}

// ---------- Moléculas ----------

/** Campo: label + input + hint. */
export function field(opts: {
  label: string;
  name: string;
  value?: string;
  type?: string;
  placeholder?: string;
  required?: boolean;
  min?: number | string;
  max?: number | string;
  step?: string | number;
  hint?: string;
  mono?: boolean;
  autocomplete?: string;
  narrow?: boolean;
}): string {
  const attrs = [
    `name="${opts.name}"`,
    `type="${opts.type ?? "text"}"`,
    opts.value !== undefined ? `value="${opts.value}"` : "",
    opts.placeholder ? `placeholder="${opts.placeholder}"` : "",
    opts.required ? "required" : "",
    opts.min !== undefined ? `min="${opts.min}"` : "",
    opts.max !== undefined ? `max="${opts.max}"` : "",
    opts.step !== undefined ? `step="${opts.step}"` : "",
    opts.autocomplete ? `autocomplete="${opts.autocomplete}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<div class="field${opts.narrow ? " field--narrow" : ""}">
  <label>${opts.label}</label>
  <input ${attrs}${opts.mono ? ` class="mono"` : ""}>
  ${opts.hint ? `<span class="hint">${opts.hint}</span>` : ""}
</div>`;
}

/** Campo select. */
export function selectField(opts: {
  label: string;
  name: string;
  options: { value: string; label?: string; selected?: boolean }[];
  hint?: string;
  /** Atributos crudos del <select> (htmx, disabled…). */
  attrs?: string;
}): string {
  const options = opts.options
    .map(
      (o) =>
        `<option value="${o.value}"${o.selected ? " selected" : ""}>${o.label ?? o.value}</option>`,
    )
    .join("");
  return `<div class="field">
  <label>${opts.label}</label>
  <select name="${opts.name}"${opts.attrs ? ` ${opts.attrs}` : ""}>${options}</select>
  ${opts.hint ? `<span class="hint">${opts.hint}</span>` : ""}
</div>`;
}

/** Campo textarea. */
export function textareaField(opts: {
  label: string;
  name: string;
  value?: string;
  rows?: number;
  hint?: string;
  required?: boolean;
  placeholder?: string;
}): string {
  return `<div class="field">
  <label>${opts.label}</label>
  <textarea name="${opts.name}" rows="${opts.rows ?? 4}"${opts.required ? " required" : ""}${
    opts.placeholder ? ` placeholder="${opts.placeholder}"` : ""
  }>${opts.value ?? ""}</textarea>
  ${opts.hint ? `<span class="hint">${opts.hint}</span>` : ""}
</div>`;
}

/** Casilla con texto descriptivo. */
export function check(opts: {
  name: string;
  value?: string;
  checked?: boolean;
  label: string;
  small?: string;
}): string {
  return `<label class="check">
  <input type="checkbox" name="${opts.name}" value="${opts.value ?? "1"}"${opts.checked ? " checked" : ""}>
  <span class="check__text">${opts.label}${opts.small ? `<small>${opts.small}</small>` : ""}</span>
</label>`;
}

/** Grupo de casillas (fieldset + grilla). */
export function checksGroup(opts: {
  legend: string;
  name: string;
  items: { value: string; label?: string; checked?: boolean }[];
}): string {
  const items = opts.items
    .map(
      (i) =>
        `<label class="check"><input type="checkbox" name="${opts.name}" value="${i.value}"${
          i.checked ? " checked" : ""
        }><span class="mono">${i.label ?? i.value}</span></label>`,
    )
    .join("");
  return `<fieldset class="checks"><legend>${opts.legend}</legend>
  <div class="checks__list">${items}</div>
</fieldset>`;
}

/** Nota de feedback (info/warn/danger/ok). */
export function note(opts: {
  kind?: "info" | "warn" | "danger" | "ok";
  title?: string;
  children: Child;
}): string {
  const kind = opts.kind ?? "info";
  const g = kind === "ok" ? "✓" : kind === "info" ? "i" : "!";
  return `<div class="note${kind === "info" ? "" : ` note--${kind}`}" role="note">
  <span class="note__glyph" aria-hidden="true">${g}</span>
  <div class="note__body">${opts.title ? `<p class="note__title">${opts.title}</p>` : ""}${h(
    opts.children,
  )}</div>
</div>`;
}

/** Flash de resultado: nota ok/danger con mensaje simple. */
export function flash(opts: { ok?: string; errors?: string[] }): string {
  if (opts.ok !== undefined) return note({ kind: "ok", children: opts.ok });
  return (opts.errors ?? [])
    .map((e) => note({ kind: "danger", children: e }))
    .join("\n");
}

/** Explicación opcional plegada. */
export function help(opts: { summary: string; children: Child }): string {
  return `<details class="help"><summary>${opts.summary}</summary>
  <div class="help__body">${h(opts.children)}</div>
</details>`;
}

/** Sección plegable grande. */
export function fold(opts: {
  summary: string;
  meta?: string;
  open?: boolean;
  children: Child;
}): string {
  return `<details class="fold"${opts.open ? " open" : ""}>
  <summary>${opts.summary}${opts.meta ? `<span class="fold__meta">${opts.meta}</span>` : ""}</summary>
  <div class="fold__body">${h(opts.children)}</div>
</details>`;
}

/** Ficha de metadatos (dl). */
export function facts(pairs: [string, string][]): string {
  return `<dl class="facts">${pairs
    .map(([dt, dd]) => `<dt>${dt}</dt><dd>${dd}</dd>`)
    .join("")}</dl>`;
}

/** Contadores grandes (page-head). */
export function stats(items: { label: string; value: string | number }[]): string {
  return `<dl class="stats">${items
    .map((i) => `<div><dt>${i.label}</dt><dd>${i.value}</dd></div>`)
    .join("")}</dl>`;
}

/** Lista clave-valor. */
export function kvList(pairs: [string, string][]): string {
  return `<ul class="kv-list">${pairs
    .map(([k, v]) => `<li><span>${k}</span><span>${v}</span></li>`)
    .join("")}</ul>`;
}

/** Estado vacío. */
export function empty(opts: {
  glyph?: string;
  title: string;
  text?: string;
  cta?: { href: string; label: string };
}): string {
  return `<div class="empty">
  ${opts.glyph ? glyph(opts.glyph, "empty__glyph") : ""}
  <h3>${opts.title}</h3>
  ${opts.text ? `<p>${opts.text}</p>` : ""}
  ${opts.cta ? btn({ href: opts.cta.href, variant: "primary", children: opts.cta.label }) : ""}
</div>`;
}

/** Bloque de código con pie (un clic selecciona todo). */
export function codeBlock(opts: { caption: string; hint?: string; code: string }): string {
  return `<figure class="code-block">
  <figcaption><b>${opts.caption}</b>${opts.hint ? `<span>${opts.hint}</span>` : ""}</figcaption>
  <pre class="code select-all">${opts.code}</pre>
</figure>`;
}

// ---------- Organismos ----------

/** Formulario en columna (dentro de panel o section). */
export function form(opts: {
  action: string;
  method?: "post" | "get";
  csrf?: string;
  hidden?: Record<string, string>;
  /** Clase del form (default "form"; ej. "form__actions" para acciones inline). */
  cls?: string;
  /** Atributos extra (ej. hx-* de htmx para actualización parcial). */
  attrs?: string;
  children: Child;
}): string {
  const hiddenFields = Object.entries(opts.hidden ?? {})
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${v}">`)
    .join("");
  const csrf =
    opts.csrf !== undefined
      ? `<input type="hidden" name="csrf" value="${opts.csrf}">`
      : "";
  return `<form class="${opts.cls ?? "form"}" method="${opts.method ?? "post"}" action="${opts.action}"${
    opts.attrs ? ` ${opts.attrs}` : ""
  }>${csrf}${hiddenFields}${h(opts.children)}</form>`;
}

/** Formulario de filtros en fila (GET, links/querystring). */
export function formRow(opts: {
  action: string;
  /** Atributos extra (ej. hx-* de htmx para actualización parcial). */
  attrs?: string;
  children: Child;
}): string {
  return `<form class="form form--row" method="GET" action="${opts.action}"${
    opts.attrs ? ` ${opts.attrs}` : ""
  }>${h(opts.children)}</form>`;
}

/** Sección de contenido con head (título + count + acciones). */
export function section(opts: {
  id?: string;
  title: string;
  count?: string | number;
  actions?: Child;
  children: Child;
}): string {
  return `<section class="section"${opts.id ? ` aria-labelledby="${opts.id}-t"` : ""}>
  <div class="section__head">
    <h2${opts.id ? ` id="${opts.id}-t"` : ""}>${opts.title}${
      opts.count !== undefined ? ` <span class="section__count">${opts.count}</span>` : ""
    }</h2>
    ${opts.actions !== undefined ? h(opts.actions) : ""}
  </div>
  ${h(opts.children)}
</section>`;
}

/** Panel de acción (sidebar de formularios; :target lo resalta). */
export function panel(opts: {
  id?: string;
  title: string;
  glyphChar?: string;
  children: Child;
}): string {
  return `<section class="panel"${opts.id ? ` id="${opts.id}"` : ""}>
  <div class="panel__head">${
    opts.glyphChar !== undefined ? glyph(opts.glyphChar, "panel__glyph") : ""
  }<h2>${opts.title}</h2></div>
  <div class="panel__body">${h(opts.children)}</div>
</section>`;
}

/** Tabla responsive (se apila en fichas ≤720px). */
export function tableStack(opts: {
  columns: string[];
  caption?: string;
  children: Child;
}): string {
  const head = opts.columns
    .map((c, i) => `<th scope="col"${i === 0 ? "" : ""}>${c}</th>`)
    .join("");
  return `<div class="table-wrap"><table class="table table--stack">
  ${opts.caption ? `<caption class="visually-hidden">${opts.caption}</caption>` : ""}
  <thead><tr>${head}</tr></thead>
  ${h(opts.children)}
</table></div>`;
}

/** Celda de tabla (con data-label para el apilado móvil). */
export function td(label: string, children: Child, opts: { cls?: string } = {}): string {
  return `<td${opts.cls ? ` class="${opts.cls}"` : ""} data-label="${label}">${h(children)}</td>`;
}
