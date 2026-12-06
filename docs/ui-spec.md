# Especificación de la interfaz MD — Agent Memory Hub

> Materializa D11 (y D13 para la sección de revisión). **Solo lectura**:
> navegar, ver, buscar. Escritura y resolución de revisión vía MCP.
> Server-rendered, sin framework frontend; comparte proceso y config
> `server` con el MCP server (D2). MCP en `/mcp`, UI en `/ui`.
> Stack: Hono + `markdown-it`, CSS mínimo, sin build step.

## Rutas

| Ruta | Vista |
|---|---|
| `GET /ui` | Inicio (below) |
| `GET /ui/records` | Lista de records, filtrable |
| `GET /ui/records/:id` | Record completo + provenance |
| `GET /ui/raw/:id` | Raw entry (evidencia cruda) |
| `GET /ui/tracks` | Lista de topic tracks |
| `GET /ui/tracks/:id` | Track: narrativa MD + evidencia |
| `GET /ui/profile` | Profile renderizado |
| `GET /ui/search?q=...` | Resultados del search híbrido |
| `GET /ui/review` | Cola de revisión (D13) |

Filtros siempre por querystring (links, sin JS):
`/ui/records?tipo=decision&estado=learning&q=...&limite=50`.

## Vistas

### Inicio (`/ui`)
1. **Pendiente de revisión** (D13): badge con conteo de `review_items`
   `pending` + lista corta (kind, resumen, enlace a `/ui/review`).
   Si hay 0, se muestra "nada pendiente" en una línea.
2. **Profile**: render MD (colapsable si es largo).
3. **Topic tracks**: tarjetas con título, resumen, links.
4. **Records recientes**: últimas N records con badge de estado/tipo.

### Lista de records (`/ui/records`)
- Filtros: `tipo`, `estado` (multi), `q` (texto), orden por
  `actualizado_en` (default) o `creado_en`.
- `debunked` visible solo con filtro explícito (igual que el search).
- Cada fila: tipo, estado (badge), texto truncado, keywords, fecha.

### Record (`/ui/records/:id`)
- **Cuerpo**: `texto` renderizado como MD (markdown-it).
- **Metadatos**: tipo, estado (badge coloreado), keywords, creado por,
  fechas.
- **Provenance descendente** (links navegables):
  - Evidencia: lista de raw entries (`/ui/raw/:id`) con texto corto.
  - Relaciones: `supports` / `contradicts` / `supersedes` /
    `merged_into` → cada una linquea al record destino con su estado.
  - Si el estado es `disputed`: banner destacando las dos caras
    (D9) con enlace a la otra versión.
- **Historial de estados**: tabla de `record_state_changes`
  (de → a, actor, fecha, justificación).
- **Feedback**: conteo useful/contradicts + últimas notas.
- Si el record es parte de un track: enlace al track
  (vía `track_evidence` inverso).

### Raw entry (`/ui/raw/:id`)
- Texto tal cual (MD si aplica), metadatos (agente, sesión, fuente,
  fecha) y lista de records que lo citan como evidencia.

### Tracks (`/ui/tracks`, `/ui/tracks/:id`)
- Lista: título, resumen, fecha, conteo de evidencia.
- Detalle: narrativa MD + lista de records de evidencia linkeados.

### Profile (`/ui/profile`)
- Contenido MD renderizado + versión + fecha.

### Search (`/ui/search?q=...`)
- Mismos resultados que la herramienta MCP `search` (RRF híbrido,
  D5): hits con score, badge tipo/estado, texto, keywords, y links a
  `/ui/records/:id` o `/ui/raw/:id`.
- Caras `disputed` mostradas juntas y marcadas (D9).
- Filtros `capa`, `tipos`, `estados`, `limite` (mismos que MCP).

### Revisión (`/ui/review`)
- Items `pending` de `review_items` (D13): kind, confidence, resumen
  del dictamen, records involucrados linkeados.
- **Solo lectura en v1**: la resolución (`accepted`/`dismissed`) se
  hace vía agente/MCP (`resolve_review`) o, si se quiere botones en
  la UI, es fase 2 (rompería el "solo lectura" — decisión consciente).

## Render y estilo

- `markdown-it` con `html: false` (sanitize: el contenido lo escriben
  agentes, no se confía en HTML embebido).
- Badges de estado con color: `learning` (gris), `backed` (azul),
  `verified` (verde), `disputed` (ámbar), `debunked` (rojo, tachado
  suave). Badges de tipo en tono neutro.
- CSS único embebido o `public/ui.css`; sin fuentes externas ni CDN
  (el hub puede correr offline).
- Endurecimiento: encabezados `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` y CSP
  `default-src 'none'` (sin JS) + `img-src 'self' data:` — el contenido
  MD **no puede generar requests remotos** (offline estricto; las
  imágenes remotas se bloquean).
- Accesibilidad básica: HTML semántico, contraste de badges, links
  navegables con teclado.

## Auth

- Si `config.server.token` existe, `/ui` exige el mismo token
  (header `Authorization: Bearer` —esquema case-insensitive—, cookie
  HttpOnly, o query param `?token=` recordado en cookie al entrar).
- Sin token (o `token: ""`, que se normaliza a `null`): **el bind se
  fuerza a `127.0.0.1`** aunque `server.host` sea `0.0.0.0` (`resolveUiBind`,
  D2). La UI nunca queda expuesta en la red sin autenticación.

## Fuera de alcance (fase 2+)

- Edición/creación desde la UI.
- Resolver revisión con botones.
- Grafos de relaciones visuales (typeahead de backlinks).
- Export a vault MD.