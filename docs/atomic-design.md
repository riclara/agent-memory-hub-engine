# Diseño atómico — componentes reutilizables de la UI

> Extraído del prototipo estático «Pantallas HTML» (agent-memory-hub).
> Referencia para la refactorización de `src/ui/` (css.ts + render.ts + views.ts).
> Principio rector (igual que el prototipo): **HTML progresivo, cero JS**.
> Los componentes se expresan como funciones TS puras que devuelven strings
> escapados (`esc()`), y el CSS vive en un único string embebido offline-safe.

Convención de nombres en código:

- CSS: BEM plano del prototipo (`.btn`, `.btn--primary`, `.panel__body`).
  No renombrar: el prototipo es la fuente de verdad visual.
- TS: funciones en `render.ts` (o un futuro `components.ts`), una por
  componente, en minúsculas (`btn()`, `tag()`, `field()`), prefijo de
  variante cuando aplica (`btnDanger()`, `tagOk()`).

---

## 0. Tokens (átomos del átomo)

Custom properties en `:root` + override en `@media (prefers-color-scheme: dark)`.
Sin `url()`, sin fuentes web.

| Familia | Tokens |
|---|---|
| Superficies | `--bg`, `--surface`, `--surface-2`, `--muted-bg`, `--code-bg` |
| Bordes | `--border`, `--border-strong` |
| Texto | `--text`, `--text-2`, `--text-3` |
| Acento | `--accent`, `--accent-ink`, `--accent-bg`, `--focus` |
| Estados | `--ok/-bg`, `--warn/-bg/-line`, `--danger/-ink/-bg/-line` |
| Tipografía | `--font`, `--mono`, `--fs-xs..--fs-xl` (12→24, base 14), `--lh: 1.45` |
| Espacio | `--s1..--s7` (4, 8, 12, 16, 24, 32, 48) |
| Forma | `--radius` (6), `--radius-sm` (4), `--side` (340px), `--maxw` (1240px) |

Regla de oro: **ningún valor hardcodeado fuera de los tokens** (el CSS actual
del repo viola esto con montones de hex en badges; la refactorización los
reemplaza por tokens de estado).

---

## 1. Átomos

Piezas indivisibles, sin contexto.

| Componente | Clases | Detalle |
|---|---|---|
| Botón | `.btn` | Variante `--primary`, `--quiet`, `--small`, `--danger`. Acepta `<a>` o `<button>`. |
| Tag de estado | `.tag` | Píldora glifo+texto+color. Variantes `--ok --info --warn --danger --muted`, `--strike`. Glifo en `.tag__glyph` (forma+color+texto: accesible sin depender del color). |
| Chip de valor | `.chip` | Valor neutro no-estado (permisos, tipo LLM). `.chips` = contenedor flex. |
| Campo de entrada | `input/select/textarea` | Estilo global por tipo; `input.mono`, `input[aria-invalid]`, `input:disabled`, `.field--narrow`. |
| Checkbox/radio | `input[type=checkbox\|radio]` | `accent-color: var(--accent)`, 16px. |
| Etiqueta de campo | `.label`, `.field__opt` | Label 600, `(opcional)` en `--text-3`. |
| Ayuda corta | `.hint` | Texto secundario bajo controles. |
| Texto mono | `.mono`, `code`, `kbd` | Monospace 0.92em. |
| URL en línea | `.url` | Mono sobre `--code-bg`, seleccionable. |
| Código bloque | `.code`, `.select-all` | `pre` con `--code--nowrap`/`--scroll`; `.select-all` = un clic selecciona todo. |
| Secreto | `.secret` | Token/clave: borde `--warn-line`, un clic selecciona. |
| Glifo decorativo | `.panel__glyph`, `.note__glyph`, `.empty__glyph`, `.brand__mark` | Caracteres ◆ ＋ ● ▢ con `aria-hidden`. |
| Utilidades | `.visually-hidden`, `.skip` | SR-only y enlace «saltar al contenido». |
| Título de grupo | `.group-title` | Para listas agrupadas sin tabla. |

## 2. Moléculas

Combinaciones de átomos con una responsabilidad.

| Componente | Clases | Detalle |
|---|---|---|
| Campo de formulario | `.field` | label + input + hint en columna; focus del label vía `:focus-within`. |
| Casilla con texto | `.check` | checkbox + `.check__text` (+`<small>`). |
| Grupo de casillas | `.checks`, `.checks__list`, `.checks__group(-title)` | `<fieldset>` con grilla auto-fill. |
| Casilla que revela | `.reveal`, `.reveal__toggle`, `.reveal__body` | Campos dependientes con `:has()` + fallback visible sin soporte. |
| Confirmación destructiva | `.confirm`, `.confirm-form` | Casilla que «enciende» el `.btn--danger` (CSS puro; el servidor valida siempre). |
| Menú de fila | `.rowmenu`, `.rowmenu__body` | `<details>` inline en celda con formulario de confirmación dentro. |
| Formulario en celda | `.cell-form` | select + botón compactos dentro de `<td>`. |
| Nota | `.note` | glifo + `.note__body` (título+cuerpo). Variantes `--warn --danger --ok`. |
| Ayuda plegada | `.help`, `.help__body` | Explicación opcional como `<details>`, nunca gris suelta. |
| Sección plegable | `.fold`, `.fold__meta`, `.fold__body` | `<details>` grande con ▸ rotatorio. |
| Ficha de metadatos | `.facts` | `<dl>` dt/dd en grilla 2 columnas. |
| Contadores | `.stats` | `<dl>` con dd grande + dt abajo (`column-reverse`). |
| Conteos destructivos | `.counts`, `.counts .zero` | Lista lo-que-se-borrará. |
| Lista clave-valor | `.kv-list` | grid 7rem/1fr. |
| Estado vacío | `.empty`, `.empty--inline` | Borde punteado, glifo + texto + CTA. |
| Bloque de código con pie | `.code-block` | `figure` + figcaption. |
| Segmentado | `.segmented` | Enlaces GET como tabs (sin JS), `aria-current`. |
| Pasos | `.steps` | `<ol>` de recetas. |
| Celdas auxiliares | `.cell-sub`, `.cell-empty` | Subtexto y «ninguno» en celdas. |

## 3. Organismos

Secciones con layout propio.

| Componente | Clases | Detalle |
|---|---|---|
| Topbar | `.topbar`, `.topbar__inner`, `.brand`, `.nav`, `.session` | Sticky; nav horizontal con `aria-current`; sesión + logout. En ≤960px el nav baja a fila propia. |
| Página | `.page` | Container max 1240px. |
| Migas | `.crumbs` | `<ol>` con `/` por CSS. |
| Cabecera de página | `.page-head`, `__title`, `__line`, `__sub`, `__actions` | h1+tag, subtítulo, y acciones a la derecha; borde inferior. |
| Layout 2 col | `.layout`, `.layout__main`, `.layout__side`, `.layout--single` | Grid «lo que hay \| lo que puedo hacer» (side 340px → apilado ≤960px). |
| Sección | `.section`, `.section__head`, `.section__count`, `.section__lead` | Contenido principal. |
| Panel de acción | `.panel`, `.panel__head`, `.panel__body` | Formulario en sidebar; `:target` lo resalta (anclas desde `__actions`). |
| Formulario | `.form`, `.form--row`, `.form__actions` | Columna o fila con `align-items: flex-end`. |
| Tabla | `.table-wrap`, `.table`, `.table--stack`, `.num`, `.nowrap`, `.muted-row`, `group-row` | En ≤720px se apila en fichas vía `data-label` en cada `<td>` (obligatorio ponerlo). |
| Zona de peligro | `.danger-zone`, `.danger-item`, `.danger-item--reversible/--irreversible`, `.level` | Dos niveles con checkbox de confirmación. |
| Autenticación | `.auth`, `.auth__card`, `.auth__brand`, `.auth__head`, `.auth__foot` | Login/olvido/token fuera de sesión. |
| Resultado | `.result`, `.result__links` | Post-acción (token emitido, éxito). |
| Índice de ayuda | `.toc`, `.recipe` | Pastillas de recetas con `:target`. |

## 4. Templates (patrones de página)

| Plantilla | Composición | Pantallas del prototipo |
|---|---|---|
| **Auth** | `.auth` > `.auth__card` (brand + head + form + foot) | 02-login (+error, +bloqueado), 08-olvidadas, 09-olvidada, 07-token-emitido, 01-primer-acceso |
| **Lista** | topbar + page-head (con `.stats`) + layout[ `.section`>tabla agrupada \| `.panel`×n de creación ] + `.help` | 03-proyectos (+vacio), 05-agentes (+vacio) |
| **Detalle** | topbar + crumbs + page-head (h1+tag+stats) + layout[ secciones con tablas/facts/kv-list \| paneles de acción ] + danger-zone | 04-proyecto, 06-agente |
| **Cola/operativa** | topbar + page-head + form--row de filtros (segmented) + tabla + rowmenu/confirm | 08-olvidadas, 10-extractor, 11-auditoria, cola de `/ui/review` |
| **Resultado** | topbar + `.result` (nota + code/secret + links) | 13-resultado (+error) |
| **Ayuda** | topbar + toc + recipes (steps + code-block) | 12-ayuda |
| **Muestrario** | doc + swatches/specimen (solo dev) | sistema.html — vale replicarlo como ruta `/ui/sistema` en dev |

---

## 5. Mapeo al repo actual

| Actual (`src/ui/`) | Destino |
|---|---|
| `css.ts` (`UI_CSS`, hex sueltos, `form.stack`, `.badge-*`) | Sección 0 (tokens) + secciones 2–19 del `styles.css` del prototipo, adaptadas. Los `badge-estado-*` se reconvierten en `.tag--*` (learning→muted, backed→info, verified→ok, disputed→warn, debunked→danger+strike). |
| `render.ts` `layout()` | Organismos `.topbar` + `.page` (NAV actual: Inicio, Estado, Records, Tracks, Profile, Buscar, Revisión, Configuración). `errorPage()`/`loginPage()` → templates Auth/Resultado. |
| `render.ts` `estadoBadge()`/`tipoBadge()` | `tag()` (estado, con glifo) y `chip()` (tipo). |
| `views.ts` (`.block`, `.plain`, `.filtros`, `.banner`, `.chip-*`, `.count-pill`, `.step`) | Cada vista se recompone con los componentes de arriba: banners→`.note`, count-pill→`.counts`/`section__count`, filtros→`.form--row`+`.segmented`, acciones de revisión→`.rowmenu`+`.confirm-form`, checklist de `/ui/estado`→`.fold`/`.steps`+tags. |
| (nuevo) `components.ts` | Funciones puras por componente: `topbar(active)`, `pageHead()`, `section()`, `panel()`, `field()`, `check()`, `btn()`, `tag()`, `chip()`, `tableStack()`, `rowmenu()`, `confirmForm()`, `note()`, `help()`, `fold()`, `facts()`, `stats()`, `empty()`, `kvList()`, `codeBlock()`, `dangerZone()`, `authCard()`, `result()`. |
| (nuevo) `sistema.css`→ dev | Página muestrario tipo `sistema.html` tras `/ui/sistema` (solo si no hay token o con flag), para validar tokens y variantes sin levantar datos. |

## 6. Reglas de uso (heredadas del prototipo)

1. Estado siempre = **forma + glifo + color + texto** (`.tag`), nunca solo color.
2. Destructivo en dos pasos: `.confirm` (checkbox) + `.confirm-form`; el servidor
   re-valida siempre (el CSS solo «enciende» visualmente).
3. Explicaciones opcionales van en `.help` plegada, no en gris permanente.
4. Todo `<td>` de `.table--stack` lleva `data-label` (ficha móvil).
5. Filtra por querystring con links (`.segmented`); nada de JS de cliente.
6. Anclas `#id` + `:target` para resaltar paneles/recetas creados desde
   `.page-head__actions`.
7. Identificadores (slug, id, token, url) en `.mono`/`.url`/`.code` con
   `.select-all`; secretos nunca persisten en la vista (igual que la política
   de API keys de `/ui/config`).
