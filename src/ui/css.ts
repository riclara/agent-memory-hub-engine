// Sistema de diseño del dashboard — D15 / docs/atomic-design.md.
// Port del prototipo «Pantallas HTML» (styles.css) a un único CSS
// embebido. Sin fuentes externas ni CDN: el hub puede correr offline.
// Claro/oscuro por prefers-color-scheme. HTML progresivo: <details>,
// :target, :has(); ningún componente depende de JS.
//
// Convención: BEM plano del prototipo (.btn, .btn--primary, .panel__body).
// Los componentes TS que generan estos marks viven en components.tsx.

export const UI_CSS = `
/* ---------- 1. Tokens ---------- */
:root {
  color-scheme: light dark;
  --bg: #f5f5f2;
  --surface: #ffffff;
  --surface-2: #edede8;
  --border: #d6d6cf;
  --border-strong: #a9a9a0;
  --text: #1b1c1e;
  --text-2: #4d4f54;
  --text-3: #63656b;
  --accent: #1d5aa0;
  --accent-ink: #ffffff;
  --accent-bg: #e4ecf7;
  --ok: #1b6535;
  --ok-bg: #e2f1e6;
  --warn: #7f4c00;
  --warn-bg: #fbefd6;
  --warn-line: #d29a35;
  --danger: #a8231b;
  --danger-ink: #ffffff;
  --danger-bg: #fae8e6;
  --danger-line: #d98c85;
  --muted-bg: #e9e9e3;
  --code-bg: #f0efea;
  --focus: #1d5aa0;

  --font: system-ui, -apple-system, "Segoe UI", "Noto Sans", "Helvetica Neue", sans-serif;
  --mono: ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Menlo, Consolas, monospace;
  --fs-xs: 0.75rem;   /* 12 */
  --fs-sm: 0.8125rem; /* 13 */
  --fs-base: 0.875rem;/* 14 */
  --fs-md: 1rem;      /* 16 */
  --fs-lg: 1.25rem;   /* 20 */
  --fs-xl: 1.5rem;    /* 24 */
  --lh: 1.45;

  --s1: 4px; --s2: 8px; --s3: 12px; --s4: 16px; --s5: 24px; --s6: 32px; --s7: 48px;
  --radius: 6px;
  --radius-sm: 4px;
  --side: 340px;
  --maxw: 1240px;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131416;
    --surface: #1b1c1f;
    --surface-2: #232529;
    --border: #33353a;
    --border-strong: #55585f;
    --text: #e8e8e5;
    --text-2: #b4b6bb;
    --text-3: #9a9ca2;
    --accent: #86b4ee;
    --accent-ink: #0b1828;
    --accent-bg: #1a2839;
    --ok: #77d197;
    --ok-bg: #14281b;
    --warn: #ecbc62;
    --warn-bg: #2d2311;
    --warn-line: #8a6a2c;
    --danger: #f2948a;
    --danger-ink: #2a0a07;
    --danger-bg: #331817;
    --danger-line: #874640;
    --muted-bg: #292b30;
    --code-bg: #101113;
    --focus: #86b4ee;
  }
}

/* ---------- 2. Base ---------- */
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: var(--fs-base)/var(--lh) var(--font);
}
h1, h2, h3, h4 { margin: 0; line-height: 1.25; text-wrap: balance; }
h1 { font-size: var(--fs-xl); font-weight: 650; }
h2 { font-size: var(--fs-md); font-weight: 650; }
h3 { font-size: var(--fs-base); font-weight: 650; }
p { margin: 0; text-wrap: pretty; }
a { color: var(--accent); text-underline-offset: 2px; }
a:hover { text-decoration-thickness: 2px; }
code, kbd, samp, .mono { font-family: var(--mono); font-size: 0.92em; }
code { overflow-wrap: anywhere; }
ul, ol { margin: 0; padding-left: 1.25em; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; border-radius: 2px; }
.visually-hidden {
  position: absolute; width: 1px; height: 1px; overflow: hidden;
  clip: rect(0 0 0 0); white-space: nowrap;
}
.skip { position: absolute; left: var(--s2); top: -40px; padding: var(--s2) var(--s3); background: var(--surface); z-index: 10; }
.skip:focus { top: var(--s2); }

/* ---------- 3. Cabecera y menú ---------- */
.topbar { background: var(--surface); border-bottom: 1px solid var(--border); position: sticky; top: 0; z-index: 5; }
.topbar__inner {
  max-width: var(--maxw); margin: 0 auto; padding: 0 var(--s5);
  display: flex; align-items: center; gap: var(--s5); min-height: 48px;
}
.brand { font-family: var(--mono); font-size: var(--fs-sm); font-weight: 600; color: var(--text); text-decoration: none; white-space: nowrap; display: flex; align-items: center; gap: var(--s2); }
.brand svg.brand__mark { width: 1.5em; height: 1.5em; flex: none; }
.nav { flex: 1; min-width: 0; overflow-x: auto; }
.nav ul { list-style: none; margin: 0; padding: 0; display: flex; gap: var(--s1); }
.nav a {
  display: block; padding: 14px var(--s3) 12px; color: var(--text-2); text-decoration: none;
  white-space: nowrap; border-bottom: 2px solid transparent;
}
.nav a:hover { color: var(--text); background: var(--surface-2); }
.nav a[aria-current="page"] { color: var(--text); font-weight: 600; border-bottom-color: var(--accent); }
.session { display: flex; align-items: center; gap: var(--s3); white-space: nowrap; }

/* ---------- 4. Página ---------- */
.page { max-width: var(--maxw); margin: 0 auto; padding: var(--s5) var(--s5) var(--s7); }
.crumbs ol { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: var(--s1) var(--s2); font-size: var(--fs-sm); color: var(--text-3); }
.crumbs li + li::before { content: "/"; margin-right: var(--s2); color: var(--border-strong); }
.crumbs a { color: var(--text-2); }
.crumbs [aria-current="page"] { color: var(--text); }

.page-head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: var(--s4); margin: var(--s3) 0 var(--s5); padding-bottom: var(--s4); border-bottom: 1px solid var(--border); }
.page-head__title { display: flex; flex-direction: column; gap: var(--s2); min-width: 0; }
.page-head__line { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2) var(--s3); }
.page-head__sub { color: var(--text-2); }
.page-head__actions { display: flex; flex-wrap: wrap; gap: var(--s2); }

/* lo que hay (main) | lo que puedo hacer (side) */
.layout { display: grid; grid-template-columns: minmax(0, 1fr) var(--side); gap: var(--s6); align-items: start; }
.layout__main { display: flex; flex-direction: column; gap: var(--s6); min-width: 0; }
.layout__side { display: flex; flex-direction: column; gap: var(--s4); min-width: 0; }
.layout--single { grid-template-columns: minmax(0, 1fr); }

.section { display: flex; flex-direction: column; gap: var(--s3); min-width: 0; }
.section__head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: var(--s2) var(--s4); }
.section__head h2 { display: flex; align-items: baseline; gap: var(--s2); }
.section__count { color: var(--text-3); font-weight: 400; font-size: var(--fs-sm); }
.section__lead { color: var(--text-2); max-width: 70ch; }
.group-title { font-size: var(--fs-sm); font-weight: 600; color: var(--text-2); display: flex; align-items: baseline; gap: var(--s2); padding-top: var(--s2); }

/* ---------- 5. Panel de acción (formularios) ---------- */
.panel { background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--radius); scroll-margin-top: 64px; }
.panel__head { padding: var(--s3) var(--s4); border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: var(--s2); }
.panel__head h2, .panel__head h3 { font-size: var(--fs-base); }
.panel__glyph { color: var(--accent); font-weight: 700; width: 1em; text-align: center; }
.panel__body { padding: var(--s4); display: flex; flex-direction: column; gap: var(--s4); }
.panel:target { outline: 2px solid var(--accent); outline-offset: 2px; }
.panel:target .panel__head { background: var(--accent-bg); }

/* ---------- 6. Formularios ---------- */
form { margin: 0; }
.form { display: flex; flex-direction: column; gap: var(--s4); }
.form--row { flex-direction: row; flex-wrap: wrap; align-items: flex-end; gap: var(--s3); }
.form--row .field { flex: 1 1 160px; }
.field { display: flex; flex-direction: column; gap: var(--s1); min-width: 0; }
.field > label, .label { font-weight: 600; font-size: var(--fs-sm); }
.field:focus-within > label { color: var(--accent); }
.field__opt { font-weight: 400; color: var(--text-3); }
.hint { font-size: var(--fs-sm); color: var(--text-3); }
input[type="text"], input[type="password"], input[type="number"], input[type="search"], select, textarea {
  font: inherit; color: var(--text); background: var(--surface);
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  padding: 7px 10px; min-height: 36px; width: 100%; min-width: 0;
}
input.mono { font-family: var(--mono); }
input:disabled, select:disabled { opacity: 0.6; cursor: not-allowed; }
input[aria-invalid="true"] { border-color: var(--danger); box-shadow: 0 0 0 1px var(--danger); }
input[type="checkbox"], input[type="radio"] { width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--accent); flex: none; }
.field--narrow { max-width: 9rem; }
.form__actions { display: flex; flex-wrap: wrap; gap: var(--s2); align-items: center; }
.field-error { font-size: var(--fs-sm); color: var(--danger); font-weight: 600; }

.check { display: flex; gap: var(--s2); align-items: flex-start; cursor: pointer; }
.check__text { display: flex; flex-direction: column; }
.check__text small { color: var(--text-3); font-size: var(--fs-sm); }
.checks { border: 1px solid var(--border); border-radius: var(--radius); padding: var(--s3); margin: 0; display: flex; flex-direction: column; gap: var(--s3); background: var(--surface); min-width: 0; }
.checks legend { font-weight: 600; font-size: var(--fs-sm); padding: 0 var(--s1); }
.checks__group { display: flex; flex-direction: column; gap: var(--s2); }
.checks__group-title { font-size: var(--fs-xs); text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); font-weight: 600; }
.checks__list { display: grid; grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr)); gap: var(--s2) var(--s3); }

/* ---------- 7. Botones ---------- */
.btn {
  font: inherit; font-weight: 600; display: inline-flex; align-items: center; justify-content: center; gap: var(--s2);
  min-height: 36px; padding: 6px 14px; border-radius: var(--radius-sm); cursor: pointer;
  border: 1px solid var(--border-strong); background: var(--surface); color: var(--text); text-decoration: none; white-space: nowrap;
}
.btn:hover { background: var(--surface-2); border-color: var(--text-3); }
.btn--primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
.btn--primary:hover { background: var(--accent); filter: brightness(1.08); border-color: var(--accent); }
.btn--quiet { border-color: transparent; background: transparent; color: var(--accent); padding-inline: var(--s2); }
.btn--quiet:hover { background: var(--accent-bg); border-color: transparent; }
.btn--small { min-height: 30px; padding: 3px 10px; font-size: var(--fs-sm); }
.btn--danger { color: var(--danger); border-color: var(--danger-line); background: var(--surface); }
.btn--danger:hover { background: var(--danger-bg); border-color: var(--danger); }
/* Confirmación: el botón se "enciende" al marcar la casilla. El servidor valida siempre. */
.confirm-form .btn--danger { opacity: 0.6; }
.confirm-form:has(.confirm input:checked) .btn--danger { opacity: 1; background: var(--danger); border-color: var(--danger); color: var(--danger-ink); }
.confirm { display: flex; gap: var(--s2); align-items: flex-start; font-size: var(--fs-sm); cursor: pointer; padding: var(--s2) var(--s3); background: var(--surface); border: 1px solid var(--danger-line); border-radius: var(--radius-sm); }
.confirm input { accent-color: var(--danger); }
.confirm-form { display: flex; flex-direction: column; gap: var(--s2); align-items: flex-start; }

/* ---------- 8. Etiquetas de estado (forma + texto + color) ---------- */
.tag {
  display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
  font-size: var(--fs-xs); font-weight: 600; line-height: 1; padding: 4px 8px 4px 6px;
  border-radius: 999px; border: 1px solid transparent; background: var(--muted-bg); color: var(--text-2);
}
.tag__glyph { font-size: 0.95em; width: 1em; text-align: center; }
.tag--ok { background: var(--ok-bg); color: var(--ok); }
.tag--info { background: var(--accent-bg); color: var(--accent); }
.tag--warn { background: var(--warn-bg); color: var(--warn); }
.tag--danger { background: var(--danger-bg); color: var(--danger); }
.tag--muted { background: transparent; border-color: var(--border-strong); color: var(--text-2); }
.tag--muted.tag--strike { text-decoration: line-through; }
/* Etiquetas de valor (no estado): permisos, tipo */
.chip { display: inline-block; font-size: var(--fs-xs); padding: 2px 6px; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--border); color: var(--text-2); white-space: nowrap; }
.chip.mono { font-family: var(--mono); }
/* Pestañas de /ui/config: navegación por links (sin JS, el CSP bloquea scripts). */
.tabs { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0 0 var(--space-4); padding: 0 0 var(--space-3); border-bottom: 1px solid var(--border); }
.tabs .chip { text-decoration: none; padding: 6px 12px; font-size: var(--fs-sm); }
.tabs .chip:hover { background: var(--accent-bg); color: var(--accent); border-color: var(--accent); }
.tabs .chip--active { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); font-weight: 600; }
.chips { display: flex; flex-wrap: wrap; gap: var(--s1); }

/* ---------- 9. Tablas ---------- */
.table-wrap { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); overflow-x: auto; }
.table { width: 100%; border-collapse: collapse; font-size: var(--fs-base); }
.table th, .table td { text-align: left; padding: 8px 12px; vertical-align: top; border-bottom: 1px solid var(--border); }
.table th { font-size: var(--fs-xs); font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-3); background: var(--surface-2); white-space: nowrap; }
.table tbody tr:last-child td { border-bottom: 0; }
.table tbody tr:hover td, .table tbody tr:focus-within td { background: color-mix(in srgb, var(--accent-bg) 50%, transparent); }
.table .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.table .nowrap { white-space: nowrap; }
.table .cell-actions { text-align: right; white-space: nowrap; }
.table tbody th[scope="rowgroup"] { background: var(--bg); text-transform: none; letter-spacing: 0; font-size: var(--fs-sm); color: var(--text); padding-top: 12px; }
.table .muted-row td { color: var(--text-3); }
.cell-sub { display: block; color: var(--text-3); font-size: var(--fs-sm); }
.cell-empty { color: var(--text-3); font-style: italic; }
.score { font-variant-numeric: tabular-nums; color: var(--text-3); font-size: var(--fs-sm); white-space: nowrap; }

/* Formulario en celda */
.cell-form { display: flex; gap: var(--s2); align-items: center; }
.cell-form select { width: auto; min-height: 30px; padding: 3px 8px; font-size: var(--fs-sm); }

/* Menú de fila plegable (confirmación de quitar / revocar) */
.rowmenu { display: inline-block; text-align: left; }
.rowmenu > summary { list-style: none; cursor: pointer; }
.rowmenu > summary::-webkit-details-marker { display: none; }
.rowmenu[open] > summary { background: var(--danger-bg); border-color: var(--danger); }
.rowmenu__body { margin-top: var(--s2); padding: var(--s3); border: 1px solid var(--danger-line); background: var(--danger-bg); border-radius: var(--radius-sm); width: 17rem; max-width: 80vw; white-space: normal; display: flex; flex-direction: column; gap: var(--s2); font-size: var(--fs-sm); }

/* Segmentado (enlaces GET) */
.segmented { display: inline-flex; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); overflow: hidden; font-size: var(--fs-sm); }
.segmented a { padding: 4px 10px; text-decoration: none; color: var(--text-2); }
.segmented a + a { border-left: 1px solid var(--border-strong); }
.segmented a[aria-current="true"] { background: var(--text); color: var(--bg); font-weight: 600; }

/* ---------- 10. Ficha de metadatos y contadores ---------- */
.facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 0; margin: 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); overflow: hidden; }
.facts dt, .facts dd { padding: 8px 12px; border-bottom: 1px solid var(--border); margin: 0; }
.facts dt { color: var(--text-3); font-size: var(--fs-sm); background: var(--surface-2); }
.facts dd { min-width: 0; overflow-wrap: anywhere; }
.facts dt:last-of-type, .facts dd:last-of-type { border-bottom: 0; }

.stats { display: flex; flex-wrap: wrap; gap: var(--s2) var(--s5); margin: 0; }
.stats div { display: flex; flex-direction: column-reverse; }
.stats dt { font-size: var(--fs-xs); color: var(--text-3); }
.stats dd { margin: 0; font-size: var(--fs-lg); font-weight: 600; font-variant-numeric: tabular-nums; }

.counts { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: 1px; background: var(--danger-line); border: 1px solid var(--danger-line); border-radius: var(--radius-sm); overflow: hidden; }
.counts li { background: var(--surface); padding: 6px 10px; display: flex; justify-content: space-between; gap: var(--s2); font-size: var(--fs-sm); }
.counts b { font-variant-numeric: tabular-nums; }
.counts .zero { color: var(--text-3); }

/* ---------- 11. Notas (tres niveles) ---------- */
.note { display: flex; gap: var(--s3); align-items: flex-start; padding: var(--s3) var(--s4); border-radius: var(--radius); border: 1px solid var(--border); background: var(--surface); }
.note__glyph { flex: none; width: 20px; height: 20px; border-radius: 50%; display: grid; place-items: center; font-size: var(--fs-xs); font-weight: 700; background: var(--accent-bg); color: var(--accent); }
.note__body { display: flex; flex-direction: column; gap: var(--s1); min-width: 0; }
.note__title { font-weight: 650; }
.note--warn { background: var(--warn-bg); border-color: var(--warn-line); }
.note--warn .note__glyph { background: var(--warn); color: var(--warn-bg); }
.note--danger { background: var(--danger-bg); border-color: var(--danger-line); }
.note--danger .note__glyph { background: var(--danger); color: var(--danger-bg); }
.note--ok { background: var(--ok-bg); border-color: var(--ok); }
.note--ok .note__glyph { background: var(--ok); color: var(--ok-bg); }
/* Explicación opcional: plegada, nunca en gris suelto */
.help { font-size: var(--fs-sm); color: var(--text-2); }
.help > summary { cursor: pointer; color: var(--text-3); width: fit-content; }
.help > summary:hover { color: var(--accent); }
.help[open] > summary { margin-bottom: var(--s2); }
.help__body { display: flex; flex-direction: column; gap: var(--s2); max-width: 70ch; }

/* ---------- 12. Sección plegable ---------- */
.fold { border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); }
.fold > summary { list-style: none; cursor: pointer; padding: var(--s3) var(--s4); display: flex; align-items: center; gap: var(--s2); font-weight: 600; }
.fold > summary::-webkit-details-marker { display: none; }
.fold > summary::before { content: "▸"; color: var(--text-3); transition: transform 0.12s; }
.fold[open] > summary::before { transform: rotate(90deg); }
.fold > summary:hover { background: var(--surface-2); }
.fold__meta { margin-left: auto; font-weight: 400; color: var(--text-3); font-size: var(--fs-sm); }
.fold__body { padding: 0 var(--s4) var(--s4); display: flex; flex-direction: column; gap: var(--s4); }
.fold[open] > summary { border-bottom: 1px solid var(--border); margin-bottom: var(--s4); }

/* ---------- 13. Zona de peligro (dos niveles) ---------- */
.danger-zone { display: flex; flex-direction: column; gap: var(--s3); }
.danger-zone > h2 { color: var(--danger); display: flex; align-items: center; gap: var(--s2); }
.danger-item { border: 1px solid var(--border-strong); border-radius: var(--radius); background: var(--surface); padding: var(--s4); display: flex; flex-direction: column; gap: var(--s3); }
.danger-item__head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s2); }
.danger-item__head h3 { margin-right: auto; }
.level { font-size: var(--fs-xs); font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; padding: 3px 7px; border-radius: var(--radius-sm); }
.danger-item--reversible { border-color: var(--warn-line); border-style: dashed; }
.danger-item--reversible .level { background: var(--warn-bg); color: var(--warn); }
.danger-item--irreversible { border: 2px solid var(--danger); background: var(--danger-bg); }
.danger-item--irreversible .level { background: var(--danger); color: var(--danger-ink); }

/* ---------- 14. Código, tokens y URLs ---------- */
.code { margin: 0; font-family: var(--mono); font-size: var(--fs-sm); line-height: 1.55; background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--s3); white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 2; color: var(--text); }
.code--nowrap { white-space: pre; overflow-x: auto; overflow-wrap: normal; }
.code--scroll { max-height: 22rem; overflow: auto; }
.code-block { margin: 0; display: flex; flex-direction: column; gap: var(--s1); min-width: 0; }
.code-block figcaption { font-size: var(--fs-xs); color: var(--text-3); display: flex; justify-content: space-between; gap: var(--s2); flex-wrap: wrap; }
.code-block figcaption b { color: var(--text-2); font-weight: 600; }
/* Un clic selecciona todo el bloque */
.select-all { user-select: all; -webkit-user-select: all; cursor: text; }
.secret { font-family: var(--mono); font-size: var(--fs-md); font-weight: 600; letter-spacing: 0.02em; padding: var(--s4); background: var(--surface); border: 2px solid var(--warn-line); border-radius: var(--radius); overflow-wrap: anywhere; margin: 0; }
.url { font-family: var(--mono); font-size: var(--fs-sm); overflow-wrap: anywhere; background: var(--code-bg); padding: 1px 4px; border-radius: 3px; }
.kv-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: var(--s2); }
.kv-list li { display: grid; grid-template-columns: 7rem minmax(0, 1fr); gap: var(--s3); align-items: baseline; }
.kv-list li > span:first-child { color: var(--text-3); font-size: var(--fs-sm); }

/* ---------- 15. Estado vacío ---------- */
.empty { border: 1px dashed var(--border-strong); border-radius: var(--radius); padding: var(--s6) var(--s5); display: flex; flex-direction: column; align-items: center; text-align: center; gap: var(--s3); background: var(--surface); }
.empty__glyph { font-size: 28px; color: var(--text-3); line-height: 1; }
.empty p { color: var(--text-2); max-width: 46ch; }
.empty--inline { padding: var(--s3) var(--s4); flex-direction: row; text-align: left; align-items: center; justify-content: space-between; flex-wrap: wrap; }

/* ---------- 16. Fuera de sesión ---------- */
.auth { min-height: 100vh; display: grid; place-items: center; padding: var(--s5) var(--s4); }
.auth__card { width: 100%; max-width: 400px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: var(--s5); display: flex; flex-direction: column; gap: var(--s5); }
.auth__brand { font-family: var(--mono); font-size: var(--fs-sm); color: var(--text-2); display: flex; gap: var(--s2); }
.auth__brand svg.brand__mark { width: 1.5em; height: 1.5em; flex: none; }
.auth__head { display: flex; flex-direction: column; gap: var(--s2); }
.auth__head p { color: var(--text-2); }
.auth__foot { font-size: var(--fs-sm); color: var(--text-3); border-top: 1px solid var(--border); padding-top: var(--s4); }
.auth .btn--primary { width: 100%; }

/* ---------- 17. Resultado ---------- */
.result { max-width: 640px; margin: var(--s6) auto 0; display: flex; flex-direction: column; gap: var(--s5); }
.result__links { display: flex; flex-wrap: wrap; gap: var(--s2); }

/* ---------- 18. Prose (markdown renderizado) ---------- */
.prose { max-width: 70ch; display: flex; flex-direction: column; gap: var(--s3); }
.prose > :first-child { margin-top: 0; }
.prose h1, .prose h2, .prose h3 { margin-top: var(--s4); }
.prose pre { background: var(--code-bg); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--s3); overflow-x: auto; }
.prose code { background: var(--code-bg); border-radius: 3px; padding: 1px 4px; }
.prose pre code { background: none; padding: 0; }
.prose ul, .prose ol { display: flex; flex-direction: column; gap: var(--s1); }

/* ---------- 19. Lista de records (fila compacta) ---------- */
.record-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.record-list > li { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s2) var(--s3); padding: var(--s2) 0; border-bottom: 1px solid var(--border); }
.record-list > li:last-child { border-bottom: 0; }
.record-list .kw { color: var(--text-3); font-size: var(--fs-sm); width: 100%; }
.kw { color: var(--text-3); font-size: var(--fs-sm); }

/* ---------- 20. Responsive ---------- */
@media (max-width: 960px) {
  .layout { grid-template-columns: minmax(0, 1fr); gap: var(--s6); }
  .topbar__inner { flex-wrap: wrap; gap: 0 var(--s3); padding: 0 var(--s3); }
  .brand { padding: var(--s3) 0; }
  .session { margin-left: auto; }
  .nav { order: 3; flex-basis: 100%; margin: 0 calc(var(--s3) * -1); padding: 0 var(--s2); border-top: 1px solid var(--border); }
  .nav a { padding: 10px var(--s3) 8px; }
}
@media (max-width: 720px) {
  .topbar { position: static; }
  .page { padding: var(--s4) var(--s3) var(--s7); }
  h1 { font-size: var(--fs-lg); }
  .page-head { align-items: flex-start; }
  .panel__body { padding: var(--s3); }
  /* Tablas apiladas: cada fila es una ficha */
  .table-wrap:has(.table--stack) { border: 0; background: none; overflow: visible; }
  .table--stack thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .table--stack, .table--stack tbody { display: block; }
  .table--stack tbody { display: flex; flex-direction: column; gap: var(--s2); }
  .table--stack tr { display: block; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface); padding: var(--s2) 0; }
  .table--stack td { display: grid; grid-template-columns: 7.5rem minmax(0, 1fr); gap: var(--s3); border: 0; padding: 4px 12px; text-align: left; }
  .table--stack td::before { content: attr(data-label); font-size: var(--fs-xs); color: var(--text-3); padding-top: 2px; }
  .table--stack td.num, .table--stack td.cell-actions { text-align: left; }
  .table--stack td.cell-actions { white-space: normal; }
  .table--stack td:first-child { font-weight: 600; }
  .table--stack tbody th[scope="rowgroup"] { display: block; background: none; padding: var(--s3) 0 0; border: 0; }
  .table--stack tr:hover td, .table--stack tbody tr:focus-within td { background: none; }
  .table--stack tr.group-row { border: 0; background: none; padding: 0; }
  .facts { grid-template-columns: minmax(0, 1fr); }
  .facts dt { border-bottom: 0; padding-bottom: 2px; background: none; }
  .facts dd { padding-top: 0; }
  .kv-list li { grid-template-columns: minmax(0, 1fr); gap: 2px; }
}
`;
