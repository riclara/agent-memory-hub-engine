// Render HTML server-side (D15 + docs/atomic-design.md). Sin framework
// frontend: funciones puras que devuelven strings de HTML ya escapado.
// El contenido lo escriben agentes → markdown-it con `html:false` y
// `esc()` en todo valor que va a texto/atributo.
//
// El layout usa los componentes del sistema de diseño (components.tsx).

import MarkdownIt from "markdown-it";
import { brand, btn } from "./components.js";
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
export function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s === "" ? "" : `?${s}`;
}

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
  /**
   * Carga htmx (vendorizado, same-origin) para actualización parcial de
   * secciones (D15 fase 2). Solo en las vistas que emiten hx-*; sin él,
   * los forms POST/GET clásicos siguen operativos (degradación elegante).
   */
  hx?: boolean;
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

function topbar(active: string | undefined): string {
  const nav = NAV.map(
    (n) =>
      `<li><a href="${n.href}"${active === n.href ? ' aria-current="page"' : ""}>${n.label}</a></li>`,
  ).join("\n        ");
  return `<header class="topbar">
  <div class="topbar__inner">
    ${brand("/ui")}
    <nav class="nav" aria-label="Principal">
      <ul>
        ${nav}
      </ul>
    </nav>
    <div class="session">
      <span class="hint">operador</span>
    </div>
  </div>
</header>`;
}

/** Página completa con chrome de consola: topbar + main. */
export function layout(content: string, opts: LayoutOptions): string {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(opts.title)}</title>
<link rel="icon" type="image/svg+xml" href="/ui/static/logo.svg">
<style>${UI_CSS}</style>
</head>
<body>
<a class="skip" href="#contenido">Saltar al contenido</a>
${topbar(opts.active)}
<main class="page" id="contenido">
${content}
</main>
${opts.hx ? '<script src="/ui/static/htmx.js" defer></script>' : ""}
</body>
</html>`;
}

/** Página fuera de sesión (login): sin chrome, card centrada. */
export function layoutAuth(content: string, opts: LayoutOptions): string {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(opts.title)}</title>
<link rel="icon" type="image/svg+xml" href="/ui/static/logo.svg">
<style>${UI_CSS}</style>
</head>
<body>
<main class="auth">
${content}
</main>
</body>
</html>`;
}

/** Página de error amigable (ToolError del contrato MCP). */
export function errorPage(code: string, message: string): string {
  return layout(
    `<div class="result">
  <div class="page-head"><div class="page-head__title"><h1>Error</h1></div></div>
  <div class="note note--danger" role="note">
    <span class="note__glyph" aria-hidden="true">!</span>
    <div class="note__body"><p class="note__title">${esc(code)}</p><p>${esc(message)}</p></div>
  </div>
  <div class="result__links">${btn({ href: "/ui", variant: "primary", children: "Volver al inicio" })}</div>
</div>`,
    { title: `Error ${code}`, active: "" },
  );
}

/**
 * Página de login. Dos modos:
 * - `password` (default): la clave del operador (sesión vencida/cerrada),
 *   POST a /ui/login con CSRF.
 * - `token`: flujo legacy con `server.token` (form GET `?token=`), para
 *   despliegues que solo usan el token maestro sin clave de operador.
 */
export function loginPage(
  opts: { error?: string; csrf?: string; mode?: "password" | "token" } = {},
): string {
  if ((opts.mode ?? "password") === "token") {
    return layoutAuth(
      `<div class="auth__card">
  <div class="auth__brand">${brand("")}</div>
  <div class="auth__head">
    <h1>Acceso restringido</h1>
    <p>Este hub tiene un token configurado. Ingresalo para continuar.</p>
  </div>
  <form class="form" method="GET" action="">
    <div class="field">
      <label for="token">Token</label>
      <input id="token" name="token" type="password" autocomplete="off" required autofocus>
    </div>
    ${btn({ variant: "primary", children: "Entrar" })}
  </form>
  <p class="auth__foot">El token se recuerda en una cookie HttpOnly. También podés usar el header <code>Authorization: Bearer &lt;token&gt;</code>.</p>
</div>`,
      { title: "Acceso", active: "" },
    );
  }
  const hidden =
    opts.csrf !== undefined
      ? `<input type="hidden" name="csrf" value="${esc(opts.csrf)}">`
      : "";
  const error = opts.error
    ? `<p class="note note--danger" role="alert">${esc(opts.error)}</p>`
    : "";
  return layoutAuth(
    `<div class="auth__card">
  <div class="auth__brand">${brand("")}</div>
  <div class="auth__head">
    <h1>Acceso restringido</h1>
    <p>La sesión venció o se cerró. Ingresá la clave del hub para continuar.</p>
  </div>
  ${error}
  <form class="form" method="POST" action="/ui/login">
    ${hidden}
    <div class="field">
      <label for="password">Clave</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    </div>
    ${btn({ variant: "primary", children: "Entrar" })}
  </form>
  <p class="auth__foot">La sesión dura 24 h y se renueva con el uso. También podés usar el header <code>Authorization: Bearer &lt;token&gt;</code> con el token del hub.</p>
</div>`,
    { title: "Acceso", active: "" },
  );
}

/**
 * Pantalla de ALTA de clave: se muestra la primera vez que se instala/abre
 * la UI (todavía no hay clave asignada). Todo el resto de /ui redirige acá
 * hasta que se guarde una.
 */
export function setupPage(opts: { error?: string; csrf?: string } = {}): string {
  const hidden =
    opts.csrf !== undefined
      ? `<input type="hidden" name="csrf" value="${esc(opts.csrf)}">`
      : "";
  const error = opts.error
    ? `<p class="note note--danger" role="alert">${esc(opts.error)}</p>`
    : "";
  return layoutAuth(
    `<div class="auth__card">
  <div class="auth__brand">${brand("")}</div>
  <div class="auth__head">
    <h1>Bienvenido</h1>
    <p>Este es el primer acceso a tu hub de memoria. Asigná una <strong>clave</strong>:
       la UI la pedirá cada vez que la sesión venza o se cierre.</p>
  </div>
  ${error}
  <form class="form" method="POST" action="/ui/setup">
    ${hidden}
    <div class="field">
      <label for="password">Clave</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required autofocus>
    </div>
    <div class="field">
      <label for="confirm">Repetí la clave</label>
      <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required>
    </div>
    <p class="hint">Mínimo 8 caracteres. Se guarda como hash scrypt en la base del hub;
       si se pierde, no hay recuperación: se resetea con <code>amh</code> o borrando el data dir.</p>
    ${btn({ variant: "primary", children: "Crear clave y entrar" })}
  </form>
</div>`,
    { title: "Primera configuración", active: "" },
  );
}

/**
 * Marca que el layout deja en la topbar (ver `topbar`). Sirve para inyectar
 * el botón «Cerrar sesión» desde el server sin atravesar csrf por cada vista.
 */
export const SESSION_SLOT = '<span class="hint">operador</span>';

/**
 * Inyecta el form de logout (POST con CSRF) junto al marcador de sesión de la
 * topbar. Solo se usa en páginas ya autenticadas; si el marcador no está
 * (p. ej. páginas de error), devuelve el HTML igual.
 */
export function withLogout(html: string, csrf: string): string {
  const form = `<form class="logout" method="POST" action="/ui/logout">` +
    `<input type="hidden" name="csrf" value="${esc(csrf)}">` +
    `<button class="btn btn--quiet" type="submit">Cerrar sesión</button></form>`;
  return html.replace(SESSION_SLOT, `${SESSION_SLOT}\n      ${form}`);
}
