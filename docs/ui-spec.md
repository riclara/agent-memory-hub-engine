# Especificación de la interfaz MD — Agent Memory Hub Engine

> Materializa D11 (y D13 para la sección de revisión), con la excepción
> de configuración de H9. **Lectura general**: navegar, ver, buscar. La
> escritura de conocimiento y la resolución de revisión siguen vía MCP.
> **Única superficie de escritura**: `/ui/config` (modelos del curador +
> horario del schedule), agregada en H9 y acotada a la tabla `config`.
> Server-rendered, sin framework frontend; comparte proceso y config
> `server` con el MCP server (D2). MCP en `/mcp`, UI en `/ui`.
> Stack: Hono + `markdown-it`, CSS mínimo, sin build step.

## Rutas

| Ruta | Vista |
|---|---|
| `GET /health` | Chequeo barato (sin auth): `SELECT 1` + versión + uptime + stats MCP; 200/503. Lo usa el `ExecStartPost` de `amh install-service --health-port` y monitores externos |
| `GET /ui` | Inicio (below) |
| `GET /ui/records` | Lista de records, filtrable |
| `GET /ui/records/:id` | Record completo + provenance |
| `GET /ui/raw/:id` | Raw entry (evidencia cruda); si está archivado, avisa y ofrece recuperarlo |
| `POST /ui/raw/:id/restore` | Repone el texto archivado (CSRF; verifica sha256) |
| `GET /ui/tracks` | Lista de topic tracks |
| `GET /ui/tracks/:id` | Track: narrativa MD + evidencia |
| `GET /ui/profile` | Profile renderizado |
| `GET /ui/search?q=...` | Resultados del search híbrido |
| `GET /ui/review` | Cola de revisión (D13): explica cada item y lo resuelve |
| `POST /ui/review/:id/resolve` | Acepta/descarta un item (CSRF): `accepted` ejecuta la acción sugerida |
| `POST /ui/review/:id/contradiction` | Resuelve una contradicción: `keep` / `retire` / `both` (CSRF) |
| `POST /ui/review/:id/action` | Aplica una acción elegida por el humano (p.ej. `update`) y cierra el item |
| `GET /ui/estado` | **Puesta en marcha** (onboarding): checklist, snippets MCP, contadores |
| `GET /ui/estado?scan=1` | Igual + medición de transcripts (lee disco, no escribe) |
| `GET /ui/estado/ingesta` | Fragmento del banner de trabajo en background (ingesta + goteo de vectores), para el polling htmx |
| `POST /ui/estado/ingest` | **Ingesta** de los turnos nuevos (CSRF; escribe en `raw_entries`, en segundo plano) |
| `GET /ui/config` | Configuración: modelos del curador + horario (H9) |
| `POST /ui/config/curator` | Guarda LLM del curador (url/model/api_key/timeout) |
| `POST /ui/config/decision` | Guarda decision provider + umbrales |
| `POST /ui/config/schedule` | Guarda cron + enabled |
| `POST /ui/config/schedule/narrative` | Guarda el cron narrativo (estados/tracks/profile); conserva el principal |
| `POST /ui/config/ingest` | Guarda la política de ingesta/retención (`config.ingest`) |
| `POST /ui/setup`, `POST /ui/login`, `POST /ui/logout` | Auth de la UI: alta de la clave del operador, sesión (cookie HttpOnly, TTL deslizante) y cierre |
| `POST /ui/config/password` | Setear/cambiar la clave del operador (verifica la actual; cambia la invalida todas las sesiones) |
| `POST /ui/config/session` | Guarda la duración del TTL de sesión (`config.auth.session_ttl_ms`) |
| `POST /ui/config/access` | Guarda el bind (`config.server.host/port`; aplica al reiniciar) |
| `POST /ui/config/mcp-tokens/add`, `POST /ui/config/mcp-tokens/delete` | Tokens MCP por agente (`config.server.mcp_tokens`): se muestran una vez al crearse; aplican sin reiniciar |
| `POST /ui/config/curate/cancel` | Detener la corrida del curador en curso (cancelación cooperativa) |
| `GET /ui/config/last-job` | Fragmento «Última corrida» con polling htmx (mismo patrón que `/ui/estado/ingesta`) |

Filtros siempre por querystring (links, sin JS):
`/ui/records?tipo=decision&estado=learning&q=...&limite=50`.

### Auth de la UI (clave del operador)

- **Primera visita** (sin clave asignada): todo `/ui` redirige a `/ui/setup`
  para asignar una clave (mín. 8 chars; hash **scrypt** en `config.auth`,
  nunca en claro; sin recuperación si se olvida).
- Después cada acceso abre una **sesión**: cookie HttpOnly `amh_session`
  (id opaco, `SameSite=Strict`) con TTL **deslizante** configurable
  (`config.auth.session_ttl_ms`, default 24 h). Al vencer —o al cerrar el
  navegador o pulsar «Cerrar sesión» (`POST /ui/logout`)— la próxima
  request vuelve a `/ui/login`. Cambiar la clave invalida todas las
  sesiones. Las sesiones viven en memoria: reiniciar el hub las cierra.
- El token maestro (`config.server.token`) sigue funcionando como
  credencial legacy (bearer/cookie/`?token=`); los **tokens MCP**
  (`config.server.mcp_tokens`) son solo para `/mcp`, no abren la UI.
- Bind: sin auth (ni clave ni token) el bind se fuerza a `127.0.0.1`;
  con auth se respeta el host configurado (pestaña Acceso).

## Vistas

### Inicio (`/ui`)
1. **Pendiente de revisión** (D13): badge con conteo de `review_items`
   `pending` + lista corta (kind, resumen, enlace a `/ui/review`).
   Si hay 0, se muestra "nada pendiente" en una línea.
2. **Profile**: render MD (colapsable si es largo).
3. **Topic tracks**: tarjetas con título, resumen, links.
4. **Records recientes**: últimas N records con badge de estado/tipo. Los
   badges cubren los 6 estados (incluye `superseded` ⤳, v0.5.0); el listado
   por defecto excluye `debunked` y `superseded` (vigentes) y se ven con
   `?estado=` explícito.

### Estado / puesta en marcha (`/ui/estado`)

El CLI sirve a un operador; el que **instala** la app necesita el dashboard.
Esta vista es un checklist que refleja el estado real y dice cuál es el
siguiente paso (banner arriba con ancla al paso pendiente):

| # | Paso | Estado "listo" cuando | Chip |
|---|---|---|---|
| 1 | Hub y modelo de embeddings | el modelo está cacheado (si el hub sirve, las migraciones ya se aplicaron) | listo / pendiente |
| 2 | Modelos del curador | `curator.url` y `decision.url` configuradas | listo / **opcional** |
| 3 | Conectar tu agente | alguna sesión MCP hizo `initialize` desde que arrancó el proceso | listo / pendiente |
| 4 | Primera memoria | `raws + records > 0` | listo / pendiente |
| 5 | Captura automática de transcripts | `ingest_state.turns > 0` (independiente de haber escaneado) | listo / pendiente / sin escritura |
| 6 | Correr el curador | hay un job `curate` en `done` | listo / pendiente |

Cosas que solo el dashboard puede mostrar:

- **Si algún agente se conectó**: `createMcpHandler().stats()` expone
  `everConnected` / `activeSessions` / `lastActivity`. Es la única forma de
  responderlo (una sesión se poda a los 30 min y parecería que nunca hubo
  nadie).
- **Snippets con los valores reales**: `pi mcp add amh --url
  http://<host>:<port>/mcp`, `claude mcp add --transport http …` y el JSON de
  `mcpServers`, generados con el bind resuelto. Si hay token, aparece
  `$AMH_TOKEN` como placeholder: **el valor nunca se renderiza** (misma
  política que las API keys en `/ui/config`). Un bind wildcard (`0.0.0.0`)
  se propone como `127.0.0.1`, que es lo que el cliente necesita.
- **El botón «Ingestar»** aparece cuando la escritura está habilitada: hace
  `POST /ui/estado/ingest` con `--dry-run` opcional («solo contar»). La
  ingesta real corre en **segundo plano** y la respuesta manda al dashboard
  con el banner «Ingesta en curso» (el «solo contar» sigue síncrono: no
  escribe ni embebe). Una segunda pasada en paralelo se rechaza: el
  progreso es de proceso. La ingesta es idempotente y reanudable (ver
  `ingesta.md` §6).
- **El paso 5 refleja la disponibilidad real**, no el hecho de haber
  escaneado: si el hub tiene la ingesta cableada, el chip es `pendiente`
  (o `listo` si ya ingirió raws) y muestra `raws ingeridos` + `última pasada`
  desde `ingest_state`. El chip `sin escritura` queda solo para un hub
  arrancado sin ingesta (`amh start` la cablea).
- **La medición de transcripts** solo corre con `?scan=1` (recorre cientos de
  MB): muestra por harness archivos/turnos/KB, excluidos, secretos detectados,
  costo estimado del curador y advertencias (drift de formato, cwd
  inexistente, claves privadas). Es **opcional**: la captura ya corre sola.
- **Banners de trabajo en background** (arriba de todo, con auto-refresco
  htmx cada 5 s mientras hay actividad, mismo patrón que «Última corrida»
  en `/ui/config`): **«Ingesta en curso»** (turnos leídos, raws nuevos,
  duplicados y errores; un fallo de la última pasada se muestra como nota
  roja) y **«Vectorizando» / «Indexación pendiente»** (X de Y vectores,
  cuántos quedan y el intervalo del goteo; si el goteo está apagado lo
  dice explícitamente). Al terminar el trabajo el polling se corta solo.
  Fuentes: `src/ingest/progress.ts` y `src/memory/vector-progress.ts`
  (singletons de proceso; los caminos CLI `amh ingest`/`vectorize`/`reindex`
  corren fuera del hub y su indicador es la consola).
- **Contadores**: raws, **raws pendientes** (posteriores al watermark del
  curador, mismo criterio de orden que `listRawAfter`), records, tracks,
  versión de profile, pendientes de revisión, en una sola query
  (`MemoryService.stats()`).

La portada (`/ui`) muestra un banner hacia esta vista cuando el hub está
vacío (`raws + records === 0`), para que la primera pantalla no sea una cola
de revisión vacía.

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
- **Acciones** (escritura desde la UI, todas con CSRF y auditadas):
  - *Editar contenido* (`POST /ui/records/:id/edit`): texto, tipo y keywords.
    Si el texto cambia se **re-vectoriza** (la búsqueda semántica queda al
    día). Errores del contrato → 400/404/409 con el motivo y sin cambios.
  - *Cambiar estado* (`POST /ui/records/:id/state`): selector con las
    transiciones válidas desde el estado actual (matriz D9) + justificación
    **obligatoria**. Es la vía para **reactivar un `debunked`**, que el
    contrato exige justificar; queda en el historial con actor `ui`.
- **Historial de estados**: tabla de `record_state_changes`
  (de → a, actor, fecha, justificación).
- **Feedback**: conteo useful/contradicts + últimas notas.
- Si el record es parte de un track: enlace al track
  (vía `track_evidence` inverso).

### Raw entry (`/ui/raw/:id`)
- Texto tal cual (MD si aplica), metadatos (agente, sesión, fuente,
  fecha) y lista de records que lo citan como evidencia.
- Si el texto está **archivado** (retención, ver `ingesta.md` §8): aviso con
  la fecha + botón «Recuperar texto» (`POST /ui/raw/:id/restore`, CSRF).
  La restauración verifica `sha256` y re-vectoriza; la fila y la provenance
  nunca se borraron.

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

Superficie del **humano** (D13): la cola se resuelve desde acá (antes solo por
MCP, lo que dejaba al operador sin salida). Filtro por estado
(`pending`/`accepted`/`dismissed`) y, para cada pendiente:

- **qué es**: kind, confianza, resumen y —si vino— el texto del candidato
  («contra: …»), que es lo que hace decidible una contradicción;
- **qué pasa si aceptás**: una línea en castellano generada desde
  `accion_sugerida` (promueve / fusiona / crea relación / cambia el tipo), o
  «no trae acción automática»;
- **Contradicciones** (kinds `contradiction` y `low_confidence` con dos
  records): el curador NO sugiere acción —no elige bando— así que la UI ofrece
  las decisiones de fondo (`POST /ui/review/:id/contradiction`, CSRF):
  - **✓ esta es la correcta** (`keep`): el elegido pasa a `backed`, el otro a
    `debunked` y queda la relación `supersedes` (huella visible en
    `/ui/records/:id`);
  - **✗ retirar** (`retire`): solo ese record pasa a `debunked`;
  - **Ambas son válidas** (`both`): las dos a `disputed` (la duda queda
    visible, no se elige bando).
  Todo en una transacción con el cierre del item (nota automática con lo
  decidido) y auditoría `review:ui` en `record_state_changes`. Si la matriz D9
  rechaza una transición o un record no es del item → rollback y el item sigue
  pendiente.

- **Duplicados** con dos records: además de aceptar la sugerencia (`merge`),
  **«Quedarme con el texto nuevo»** (`POST /ui/review/:id/action`,
  `accion=update`): el texto y las keywords del record nuevo reemplazan a los
  del existente, se re-vectoriza, se une la proveniencia y el record nuevo
  queda `merged_into`. Es la misma decisión que el pipeline toma solo cuando
  el dictamen de duplicado viene con confianza alta y `action: "update"`.
- **Aceptar / Descartar** (`POST /ui/review/:id/resolve`, CSRF). `accepted`
  ejecuta la acción sugerida en la MISMA transacción —si la matriz D9 o un
  target inválido la rechazan, la resolución se revierte— y atribuye la
  transición a `review:<actor>`; `dismissed` solo archiva;
- el item resuelto sale de la cola pero queda en el histórico (nada se borra).

Los DTO de `review_queue` son aditivos: suman `accion_sugerida` y
`candidato_texto` para que el humano vea la consecuencia y la evidencia.

### Revisión (detalle)
- Items `pending` de `review_items` (D13): kind, confidence, resumen
  del dictamen, records involucrados linkeados.
- **Solo lectura en v1**: la resolución (`accepted`/`dismissed`) se
  hace vía agente/MCP (`resolve_review`) o, si se quiere botones en
  la UI, es fase 2 (rompería el "solo lectura" — decisión consciente).

### Configuración (`/ui/config`) — H9
Única superficie de escritura de la UI; persiste en la tabla `config`.

- **Modelos del curador**:
  - Embeddings: **solo lectura** (modelo + dims); cambiarlo exige
    reindexar (D4), no disponible en la UI.
  - LLM generativo (OpenAI-compatible): `url` (acepta base, `.../v1` o
    endpoint completo; se normaliza a `/v1/chat/completions`), `model`,
    `api_key` opcional (se envía como `Authorization: Bearer`),
    `timeout_ms` (default 30 min = `1800000`; `0` = sin timeout).
  - Decision provider: `provider` (`jev`/`typesafe` = contrato real de
    TypeSafe System One; otro id = legacy `POST {question}`), `url`
    (TypeSafe: base o `/v1/systemone`), `model` (ej. `jev-latest`,
    requerido por TypeSafe), `api_key` opcional, umbrales `high`/`low`
    (0 < low < high ≤ 1).
  - La API key **nunca se re-renderiza**: la UI solo indica si hay una
    guardada; dejar el campo vacío la conserva y `clear_api_key` la borra.
    Se persiste en texto plano en `config` (igual que `server.token`):
    proteger el data dir.
- **Horario del curador**: `enabled` + cron de 5 campos (hora local del
  proceso), con vista previa de las próximas 3 corridas y estado de la
  última corrida (`jobs`). El scheduler re-lee la config cada 30 s, así
  que el cambio aplica sin reiniciar.
- **Probar conexión** (botón en cada formulario): usa los valores
  tipeados (cae a los guardados si están vacíos) y hace una request real
  (LLM: chat mínimo de 16 tokens; decision: pregunta trivial de duplicado
  por el mismo adaptador de la curaduría). Resultado en el flash
  (latencia, `yes`/`confidence` o HTTP/error). No persiste nada.
  **Política key/URL (P1-2)**: la API key **guardada** solo se envía a
  la URL guardada (misma URL normalizada al endpoint); probar otra URL
  exige tipear la key explícitamente (si no, `400` sin hacer fetch).
  **Guard SSRF**: antes del fetch se valida el destino — se rechazan
  metadata/link-local/CGNAT (169.254/16, 100.100.100.200, fe80::/10,
  fd00:ec2::254), los redirects (3xx no se siguen) y los hosts privados
  (10/8, 172.16/12, 192.168/16) salvo que estén en
  `server.probe_allowed_hosts` (solo CLI — `amh config set`, no editable desde la UI,
  D11). El body de la respuesta se lee con cap de 8 KB.
- **Ver modelos** (solo LLM): consulta `GET /v1/models` con la URL/key
  del formulario y re-renderiza el campo Modelo como `<select>` con los
  modelos reales (ordenados). No persiste nada. La key tipeada se guarda
  en un draft server-side (TTL 10 min, nunca se re-renderiza) y viaja
  como id opaco para que "Guardar" la conserve. TypeSafe/Jev no tiene
  dropdown: su `model` es texto (`jev-latest`).
- **Validación**: misma que `validateConfig`, pero por clave (guardar
  modelos no falla por un índice D4 preexistente). Un POST inválido
  devuelve `400` con los errores y los valores ingresados; uno válido
  redirige `303` a `/ui/config?saved=<sección>` con un flash.
- **CSRF**: cada formulario incluye un **token CSRF** (hidden, por
  instancia del proceso) que el POST verifica; un sitio ajeno no puede
  leerlo (SOP), así que protege incluso cuando el navegador manda
  `Origin: null` (iframe sandbox, webview, `file://`). Además, la cookie
  de auth es `SameSite=Strict` y el middleware valida `Origin` contra la
  allowlist del bind (403 si es ajeno). Se aceptan: origins listados,
  same-origin (`Origin` con el mismo authority que el `Host` ya validado)
  y loopback en cualquier puerto (túneles/port-forward); `Origin: null`
  solo se deja pasar en los POST de `/ui/config` porque el handler exige
  el token CSRF. Para un hostname o TLS propio detrás de un proxy, sumar
  el origen a `server.allowed_origins` (o `AMH_ALLOWED_ORIGINS`) y
  reiniciar. El 403 incluye el `Origin` recibido y la allowlist para
  diagnosticar sin adivinar. Si el hub se reinicia, un formulario viejo
  falla con "token CSRF inválido": recargar `/ui/config`.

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
- **Host/Origin** (DNS rebinding): el `Host` debe estar en la allowlist
  derivada del bind. Un `Origin` presente y distinto del permitido → 403. Un
  **`Origin: null`** (origen opaco: webview, iframe `sandbox`, `file://`) se
  trata como "sin Origin": no se puede validar, el Host ya se validó y toda
  escritura exige el token CSRF del HTML.

## Fuera de alcance (fase 2+)

- Creación de records desde la UI (se crean vía MCP/ingesta).
- Borrado de records o de raws (el archivado es tiering, no borrado).
- Grafos de relaciones visuales (typeahead de backlinks).
- Export a vault MD.
- Cambiar el modelo de embeddings desde la UI con datos existentes
  (queda *pendiente* hasta `amh reindex`, D4); con el hub vacío sí se
  aplica directo al guardar.
## Pestañas de `/ui/config`

La configuración se separa en **una sección por pestaña**, para que cada
formulario tenga su único botón de guardar y no haya dudas de qué se está
guardando:

| pestaña | `tab=` | formulario |
|---|---|---|
| Curador | `curador` | `/ui/config/curator` (+ probar / ver modelos) |
| Decisiones | `decisiones` | `/ui/config/decision` (+ probar) |
| Horario | `horario` | `/ui/config/schedule` + `/ui/config/schedule/narrative` + **«Lanzar una corrida ahora»** (`/ui/config/curate`, con preset de tareas) |
| Embeddings | `embeddings` | `/ui/config/embedding` (+ detectar modelos del servidor) |
| Búsqueda | `busqueda` | `/ui/config/search` |
| Ingesta | `ingesta` | `/ui/config/ingest` |
| Acceso | `acceso` | `/ui/config/password` + `/ui/config/session` + `/ui/config/access` + `/ui/config/mcp-tokens/add|delete` (clave del operador, TTL de sesión, bind y tokens MCP) |

Es navegación por **links** (`/ui/config?tab=…`), no JS: el CSP del hub es
`default-src 'none'` y bloquea scripts. El redirect después de guardar y los
re-render de error conservan la pestaña, así no se pierde el contexto.

### Qué modelo muestra el selector de embeddings

No lo adivina: hay tres fuentes, en este orden.

| modo | lista del dropdown | opción seleccionada |
|---|---|---|
| **local** | catálogo del paquete (`EMBED_MODEL_DIMS`): modelos que sabemos cargar in-process, con su dimensión | lo pendiente (`embedding_next`) > lo activo (`config.embedding.model_id`) |
| **servidor, sin detectar** | sólo lo que ya conocemos de ese endpoint: el activo y el pendiente | igual que arriba |
| **servidor, tras «Detectar»** | `GET /models` del endpoint, filtrado por los que **responden** `POST /embeddings` (los de chat se descartan), con la dimensión **medida** | lo elegido > lo pendiente > lo activo; si no está en la lista, el primero |

El catálogo local **nunca** aparece en modo servidor: un modelo local no tiene
por qué existir en el endpoint remoto. Y un modelo remoto puede tener un nombre
que no está en el catálogo (`nomic-embed`, `e5-small-server`): su dimensión se
descubre con la detección y viaja en el formulario (`model_dim`).

«Probar el modelo elegido» cierra el círculo: hace un embed real y reporta
dimensión y latencia **antes** de dejar el cambio pendiente.

### Lanzar una corrida desde la UI

En la pestaña **Horario**, dentro de «Última corrida», hay un botón
**«Lanzar una corrida ahora»** (sólo si el hub corre con curador en el mismo
proceso, o sea `amh start`).

- **Corre en segundo plano**: el POST responde al instante (medido: 9 ms) y la
  corrida sigue; el progreso aparece en la misma tarjeta («Última corrida») con
  el estado del job.
- **La preparación se espera**: leer la config y armar las deps pasa *antes* de
  responder, así un curador sin URL se informa con un 409 explicativo en vez de
  decir «lanzada» y fallar en un log.
- **No encola**: si ya hay una corrida en vuelo, responde 409 con el mismo
  criterio que `run_curator` (`curator_busy`).
- Si el hub está ingiriendo transcripts, el POST puede tardar: PGlite serializa
  todas las queries con un mutex y las de la UI esperan detrás de la ingesta.

Para automatizarlo, dos caminos: el cron (`/ui/config` → Horario) o
`amh curate` / `run_curator` (MCP).
