/**
 * CSS único embebido (ui-spec.md §Render y estilo). Sin fuentes externas
 * ni CDN: el hub puede correr offline. Accesibilidad básica: HTML
 * semántico, contraste suficiente en los badges, links navegables con
 * teclado.
 */
export const UI_CSS = `
:root {
  --bg: #ffffff;
  --fg: #1a1f24;
  --muted: #5b6670;
  --line: #d9dee3;
  --card: #f6f8fa;
  --link: #0b5cad;
  --code-bg: #f0f2f4;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14181c;
    --fg: #e6e9ec;
    --muted: #9aa4ad;
    --line: #2c333a;
    --card: #1c2126;
    --link: #6db3f2;
    --code-bg: #22272c;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
a { color: var(--link); }
a:focus, button:focus { outline: 2px solid var(--link); outline-offset: 2px; }
header.site {
  border-bottom: 1px solid var(--line);
  padding: 0.75rem 1.25rem;
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  align-items: baseline;
}
header.site .brand { font-weight: 700; font-size: 1.05rem; }
header.site nav { display: flex; flex-wrap: wrap; gap: 0.9rem; }
header.site nav a { text-decoration: none; }
header.site nav a[aria-current="page"] { font-weight: 700; text-decoration: underline; }
main { max-width: 60rem; margin: 0 auto; padding: 1.25rem; }
h1 { font-size: 1.5rem; margin: 0.25rem 0 1rem; }
h2 { font-size: 1.2rem; margin: 1.5rem 0 0.5rem; }
.muted { color: var(--muted); }
.small { font-size: 0.85rem; }
section.block {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 1rem;
  margin: 1rem 0;
  background: var(--card);
}
section.block > h2 { margin-top: 0; }
ul.plain { list-style: none; margin: 0; padding: 0; }
ul.plain > li { padding: 0.5rem 0; border-bottom: 1px solid var(--line); }
ul.plain > li:last-child { border-bottom: none; }
.badge {
  display: inline-block;
  padding: 0.05rem 0.5rem;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  border: 1px solid transparent;
  white-space: nowrap;
}
/* Los 5 colores de estado del spec (ui-spec.md). */
.badge-estado-learning  { background: #e3e6e9; color: #3d444b; border-color: #c9ced3; }
.badge-estado-backed    { background: #dbeafe; color: #1e40af; border-color: #bfdbfe; }
.badge-estado-verified  { background: #d1fae5; color: #065f46; border-color: #a7f3d0; }
.badge-estado-disputed  { background: #fef3c7; color: #92400e; border-color: #fde68a; }
.badge-estado-debunked  { background: #fee2e2; color: #991b1b; border-color: #fecaca; text-decoration: line-through; }
/* Badges de tipo en tono neutro. */
.badge-tipo { background: var(--card); color: var(--muted); border-color: var(--line); }
@media (prefers-color-scheme: dark) {
  .badge-estado-learning  { background: #2c333a; color: #c9ced3; border-color: #3a424a; }
  .badge-estado-backed    { background: #1e3a5f; color: #bfdbfe; border-color: #2c4a70; }
  .badge-estado-verified  { background: #14352b; color: #a7f3d0; border-color: #1f4a3c; }
  .badge-estado-disputed  { background: #3a2f14; color: #fde68a; border-color: #4a3c1a; }
  .badge-estado-debunked  { background: #3a1a1a; color: #fecaca; border-color: #4a2222; }
}
table.data { border-collapse: collapse; width: 100%; margin: 0.5rem 0; }
table.data th, table.data td {
  text-align: left;
  padding: 0.4rem 0.6rem;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}
table.data th { color: var(--muted); font-weight: 600; font-size: 0.85rem; }
form.filtros { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin: 0.75rem 0; }
form.filtros input, form.filtros select {
  padding: 0.35rem 0.5rem;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
}
form.filtros button {
  padding: 0.35rem 0.9rem;
  border: 1px solid var(--link);
  border-radius: 6px;
  background: var(--link);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
/* Formularios de configuración (H9): una columna, label arriba. */
form.stack {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  margin: 0.75rem 0 1.5rem;
}
form.stack label { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.9rem; }
form.stack label.check { flex-direction: row; align-items: center; gap: 0.4rem; font-size: 0.9rem; }
form.stack input {
  padding: 0.4rem 0.55rem;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
  font: inherit;
}
form.stack input[type=checkbox] { width: auto; }
form.stack button {
  align-self: flex-start;
  padding: 0.45rem 1rem;
  border: 1px solid var(--link);
  border-radius: 6px;
  background: var(--link);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
form.stack p { margin: 0; }
.acciones { display: flex; flex-wrap: wrap; gap: 0.5rem; }
form.stack .acciones button {
  padding: 0.45rem 1rem;
  border: 1px solid var(--link);
  border-radius: 6px;
  background: var(--link);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
/* Botones secundarios (probar/ver modelos) dentro de form.stack. */
form.stack .acciones button[formaction] {
  background: transparent;
  color: var(--link);
}
.banner.ok {
  border-left-color: #047857;
  background: #d1fae5;
  color: #065f46;
}
@media (prefers-color-scheme: dark) {
  .banner.ok { background: #14352b; color: #a7f3d0; }
}
.card { border: 1px solid var(--line); border-radius: 8px; padding: 0.9rem; margin: 0.75rem 0; }
.card h3 { margin: 0 0 0.25rem; font-size: 1.05rem; }
.meta { color: var(--muted); font-size: 0.85rem; display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; }
.prose { max-width: 46rem; }
.prose pre, .prose code { background: var(--code-bg); border-radius: 4px; }
.prose pre { padding: 0.75rem; overflow-x: auto; }
.prose code { padding: 0.1rem 0.3rem; }
.prose pre code { padding: 0; }
.banner {
  border-left: 4px solid #d97706;
  background: #fef3c7;
  color: #92400e;
  padding: 0.6rem 0.9rem;
  border-radius: 0 6px 6px 0;
  margin: 0.75rem 0;
}
@media (prefers-color-scheme: dark) {
  .banner { background: #3a2f14; color: #fde68a; }
}
.count-pill {
  display: inline-block;
  min-width: 1.4rem;
  text-align: center;
  padding: 0 0.4rem;
  border-radius: 999px;
  background: #b91c1c;
  color: #fff;
  font-size: 0.8rem;
  font-weight: 700;
}
.count-pill.cero { background: var(--line); color: var(--muted); }
footer.site { border-top: 1px solid var(--line); color: var(--muted); font-size: 0.8rem; padding: 1rem 1.25rem; text-align: center; }
.kw { color: var(--muted); font-size: 0.8rem; }
.score { font-variant-numeric: tabular-nums; color: var(--muted); font-size: 0.8rem; }

/* Puesta en marcha (/ui/estado): checklist de pasos */
.step { border-left: 4px solid var(--line); }
.step h3 { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.step h4 { margin: 0.75rem 0 0.25rem; font-size: 0.9rem; color: var(--muted); }
.step[data-status="done"] { border-left-color: #047857; }
.step[data-status="todo"] { border-left-color: #d97706; }
.step[data-status="blocked"] { border-left-color: var(--muted); opacity: 0.9; }
.chip {
  font-size: 0.75rem; font-weight: 600; padding: 0.05rem 0.5rem;
  border-radius: 999px; border: 1px solid var(--line);
}
.chip-done { background: #d1fae5; color: #065f46; border-color: #6ee7b7; }
.chip-todo { background: #fef3c7; color: #92400e; border-color: #fcd34d; }
.chip-optional { background: var(--card); color: var(--muted); }
.chip-blocked { background: var(--card); color: var(--muted); font-style: italic; }
@media (prefers-color-scheme: dark) {
  .chip-done { background: #14352b; color: #a7f3d0; border-color: #065f46; }
  .chip-todo { background: #3a2a10; color: #fcd34d; border-color: #92400e; }
}
/* Acciones de la cola de revisión: varios forms chicos en línea */
.acciones { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; margin: 0.4rem 0; }
.inline-form { display: inline-block; margin: 0; }
.inline-form button { padding: 0.15rem 0.55rem; font-size: 0.85rem; }
.acciones button + button { margin-left: 0.25rem; }
button.secundario { background: transparent; color: var(--muted); }
.step pre { background: var(--code-bg); padding: 0.75rem; border-radius: 6px; overflow-x: auto; }
.step pre code { padding: 0; }
`;