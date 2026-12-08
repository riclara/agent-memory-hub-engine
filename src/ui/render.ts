// Render HTML server-side (ui-spec.md §Render y estilo). Sin framework
// frontend: funciones puras que devuelven strings de HTML ya escapado.
// El contenido lo escriben agentes → markdown-it con `html:false` y
// `esc()` en todo valor que va a texto/atributo.

import MarkdownIt from "markdown-it";
import type { RecordState, RecordType } from "../memory/types.js";
import { UI_CSS } from "./css.js";

/** markdown-it con HTML embebido deshabilitado (sanitize por diseño). */
const md = new MarkdownIt({ html: false, linkify: false, breaks: false });

/** Escapa texto para interpolarlo de forma segura en HTML. */
export function esc(value: string | null | undefined): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Renderiza markdown a HTML (ya sanitizado: html:false). */
export function renderMarkdown(text: string): string {
  return md.render(text ?? "");
}

/** Badge de estado con uno de los 5 colores del spec (D9). */
export function estadoBadge(estado: RecordState): string {
  return `<span class="badge badge-estado-${esc(estado)}">${esc(estado)}</span>`;
}

/** Badge de tipo en tono neutro. */
export function tipoBadge(tipo: RecordType | string | null): string {
  if (!tipo) return "";
  return `<span class="badge badge-tipo">${esc(tipo)}</span>`;
}

/** Fecha corta (YYYY-MM-DD) a partir de un Date o string ISO. */
export function fmtDate(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toISOString().slice(0, 10);
}

/** Fecha y hora cortas (YYYY-MM-DD HH:MM). */
export function fmtDateTime(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)}`;
}

/**
 * Fecha y hora en la zona local del proceso (a diferencia de
 * `fmtDateTime`, que es UTC). El cron del curador se evalúa en hora
 * local, así que la UI de configuración muestra las próximas corridas
 * con esta función para no confundir al operador.
 */
export function fmtLocalDateTime(d: Date | string): string {
  const date = typeof d === "string" ? new Date(d) : d;
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
}

/** Trunca texto para listados (sin cortar entidades escapadas). */
export function truncate(text: string, max = 160): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** Construye un querystring omitiendo valores vacíos/undefined. */
/**
 * Parsea una cabecera Cookie simple a un objeto clave→valor. Un valor
 * malformado (p. ej. `amh_token=%`) se descarta en vez de propagar un
 * `URIError` → 500 (robustez, P2 review H7).
 */
export function parseCookie(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // Cookie malformada: se ignora el par (no se tira la request).
    }
  }
  return out;
}

export interface LayoutOptions {
  /** Ruta activa para marcar el link de navegación. */
  active?: string;
  /** Título del documento. */
  title: string;
}

const NAV: { href: string; label: string }[] = [
  { href: "/ui", label: "Inicio" },
  { href: "/ui/estado", label: "Estado" },
  { href: "/ui/records", label: "Records" },
  { href: "/ui/tracks", label: "Tracks" },
  { href: "/ui/profile", label: "Profile" },
  { href: "/ui/search", label: "Buscar" },
  { href: "/ui/review", label: "Revisión" },
  { href: "/ui/config", label: "Configuración" },
];

/** Página completa: head + CSS embebido + nav + contenido + footer. */
export function layout(content: string, opts: LayoutOptions): string {
  const nav = NAV.map(
    (n) =>
      `<a href="${n.href}"${opts.active === n.href ? ' aria-current="page"' : ""}>${n.label}</a>`,
  ).join("\n      ");
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(opts.title)}</title>
<style>${UI_CSS}</style>
</head>
<body>
<header class="site">
  <span class="brand">Agent Memory Hub</span>
  <nav>
      ${nav}
  </nav>
</header>
<main>
${content}
</main>
<footer class="site">Agent Memory Hub — la memoria se escribe vía MCP; desde acá se resuelve la
  <a href="/ui/review">revisión</a>, se recupera el texto archivado y se <a href="/ui/config">configura</a> el curador y la ingesta.</footer>
</body>
</html>`;
}

/** Página de error amigable (ToolError del contrato MCP). */
export function errorPage(code: string, message: string): string {
  return layout(
    `<h1>Error</h1>
<p class="banner"><strong>${esc(code)}</strong>: ${esc(message)}</p>
<p><a href="/ui">Volver al inicio</a></p>`,
    { title: `Error ${code}`, active: "" },
  );
}

/** Página de login cuando hay token configurado y falta credencial. */
export function loginPage(): string {
  return layout(
    `<h1>Acceso restringido</h1>
<p>Este hub tiene un token configurado. Ingresalo para continuar.</p>
<form class="filtros" method="GET" action="">
  <label for="token">Token</label>
  <input id="token" name="token" type="password" autocomplete="off" required>
  <button type="submit">Entrar</button>
</form>
<p class="small muted">El token se recuerda en una cookie HttpOnly. También podés usar el header <code>Authorization: Bearer &lt;token&gt;</code>.</p>`,
    { title: "Acceso", active: "" },
  );
}