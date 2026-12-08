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
 * Logo: rombo de memoria (núcleo) conectado a 4 nodos (agentes).
 * `currentColor` → hereda el acento del tema. Fuente única de verdad:
 * la copia standalone para README/docs vive en src/ui/static/logo.svg.
 */
export const LOGO_SVG = `<svg class="brand__mark" viewBox="0 0 32 32" width="16" height="16" role="img" aria-label="Agent Memory Hub Engine">
  <g stroke="currentColor" stroke-width="1.6" opacity="0.55">
    <line x1="16" y1="16" x2="5" y2="6"/>
    <line x1="16" y1="16" x2="27" y2="6"/>
    <line x1="16" y1="16" x2="5" y2="26"/>
    <line x1="16" y1="16" x2="27" y2="26"/>
  </g>
  <circle cx="5" cy="6" r="2.6" fill="currentColor"/>
  <circle cx="27" cy="6" r="2.6" fill="currentColor"/>
  <circle cx="5" cy="26" r="2.6" fill="currentColor"/>
  <circle cx="27" cy="26" r="2.6" fill="currentColor"/>
  <path d="M16 7.5 L24.5 16 L16 24.5 L7.5 16 Z" fill="currentColor"/>
  <path d="M16 12 L20 16 L16 20 L12 16 Z" fill="var(--surface, #fff)" opacity="0.9"/>
</svg>`;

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
}): string {
  const options = opts.options
    .map(
      (o) =>
        `<option value="${o.value}"${o.selected ? " selected" : ""}>${o.label ?? o.value}</option>`,
    )
    .join("");
  return `<div class="field">
  <label>${opts.label}</label>
  <select name="${opts.name}">${options}</select>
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
