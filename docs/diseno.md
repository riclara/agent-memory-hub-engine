# Agent Memory Hub Engine — Diseño (v1)

> Basado en la propuesta NapMem ("Navigate over Pyramid Memory", arXiv 2607.05794),
> adaptada a un hub de memoria personal para agentes.

## Propósito

Hub central de memoria a largo plazo para los agentes del usuario (Claude, pi,
orca workers, etc.). Los agentes consultan y escriben memorias vía MCP.

## Decisiones tomadas

### D1. Storage: PGlite (embebido)
- PGlite (Postgres WASM en Node) con extensión **pgvector**
  (`@electric-sql/pglite-pgvector`).
- FTS (`tsvector`) del core de Postgres para keywords.
- Cero Docker / cero Postgres gestionado (dolor de la versión anterior:
  ~170 intervenciones de permisos setgid, ~160 dumps de logs).

### D2. Topología: hub único, un proceso dueño del data dir
- PGlite permite **un solo proceso** por directorio de datos (sin red,
  sin acceso concurrente multi-proceso).
- El hub es un proceso long-running que sirve **MCP por Streamable
  HTTP** (transporte por defecto): los agentes se conectan desde el
  mismo host o desde la LAN/otros hosts. Stdio queda como opción
  local/dev, no como transporte principal.
- Auth mínima en v1: **token bearer estático** en `config` (`server.token`);
  sin token, el servidor solo bind a 127.0.0.1. TLS/usuarios: fase 2.
- Dev: PGlite local, data dir dentro del proyecto.
- Multi-máquina real (sync de data dirs, multi-hub): affair aparte
  (fase 2). No resolver en v1.

### D3. Embeddings in-process
- Modelo: **`paraphrase-multilingual-MiniLM-L12-v2`** (384 dims),
  contenido mixto español/inglés.
- Runtime: `@huggingface/transformers` (transformers.js, ONNX). Sin
  Python/CUDA/APIs externas. Modelo cacheado tras la primera descarga
  (en `<dataDir>/models`).
- **Modelo por defecto: `bge-m3` (1024d, ~560 MB q8)** desde dic 2026, por
  medición en el corpus real: +6,1 R@5 / +10,4 R@1 en español sobre MiniLM
  (`bench.md`). El coste es la ingesta (4,3 s por raw largo), no la búsqueda.
  Los embeddings siguen siendo locales e in-process.
- Quantización **q8** (~125 MB en vez de ~470 MB fp32): calidad de
  retrieval prácticamente idéntica y más rápida en CPU. Decidido en H2.
- Latencia esperada: ~50–150 ms por embed en CPU — aceptable para
  vectorizar la query en cada búsqueda.
- Se descarta el modelo del paper (Qwen3-Embedding-0.6B): inviable
  in-process para búsqueda interactiva (1–3 s por embed en CPU).
  **Verificado en dic 2026** (`bench.md`): **1,2 s por texto** y 492 ms por
  consulta, y en nuestro corpus español rinde *peor* que `bge-m3`. La
  intuición era correcta; ahora hay número.

### D4. Reglas anti-corrupción
1. Interface `EmbeddingProvider`: `embed(texts[]) => float32[][]`.
   Cambiar de modelo no toca el resto del sistema.
2. Tabla `config` en PGlite con `model_id` + `dimensión`. Al arrancar,
   validar que el modelo configurado == modelo con el que se vectorizó
   la data. Si no matchean: fail loud + re-indexación explícita.
   **Nunca** mezclar vectores de modelos distintos en un mismo índice.
   La identidad del índice se persiste en `index_meta` (singleton):
   config + provider + data deben matchear los tres (review A1).

### D5. Retrieval híbrido
- Búsqueda = pgvector (similitud coseno) + FTS (keywords), combinadas
  con **RRF** (reciprocal rank fusion), siguiendo a NapMem.
- Cada entrada de conocimiento tiene texto + keywords explícitas.

### D6. Capa de configuración con agente curador LLM externo (resuelve P1/P4)
- El hub NO trae LLM propio: tiene una **capa de configuración** con la
  URL del agente, protocolo **compatible OpenAI** (`/v1/chat/completions`).
- Modelos previstos: **Qwen 35B** o **DeepSeek Flash 4.1** (modelos
  grandes: el curador hace tareas de juicio — reconciliar, resumir —).
- El curador cumple el rol de NapMem/Hex Knowledge Engine: destilar
  records desde raw, reconciliar (store/skip/update/merge), escribir topic
  tracks y refrescar el profile.
- **Corre por horario** (schedule tipo cron, ej. nocturno), como el
  Curator Agent de Hex — no en el camino de una búsqueda. Además de un
  trigger manual vía herramienta MCP (`run_curator`).
- Los trabajos del schedule se encolan en PGlite (tabla de jobs) para
  idempotencia y reintentos.

### D7. Pirámide completa — 4 capas (resuelve P2)
1. **Raw entries** — append-only, fuente de evidencia (JSONL-like en SQL).
2. **Records** — unidades semánticas tipadas con estado (ver D8/D9).
3. **Topic tracks** — narrativas de mediano plazo (máx ~20), con links a
   records de evidencia.
4. **Profile** — resumen de atributos/preferencias estables, presupuesto
   de largo, con restore del anterior si la validación falla.
- Capas 3 y 4 las escribe el agente curador (D6), no los agentes clientes.

### D8. Tipos de record (resuelve P3)
`fact` | `event` | `instruction` | `preference` | `decision` | `link`
(decision y link agregadas sobre la lista de NapMem).

### D9. Estado epistémico del record (concepto Knowledge Engine, hex.tech)
Cada record lleva un **estado** que expresa su nivel de confianza:

| Estado | Significado |
|---|---|
| `learning` | Apprendido de una fuente única; default al insertar |
| `backed` | Corroborado por evidencia adicional / múltiples fuentes |
| `verified` | Validado (por el curador o por un humano) |
| `disputed` | Evidencia contradictoria detectada; se conservan ambas caras |
| `superseded` | Reemplazado por un record más nuevo (viejo, NO falso); sale del retrieval por defecto (v0.5.0) |
| `debunked` | Refutado/falso; se conserva pero sale del retrieval por defecto |

- **Transiciones**: las setea el curador (en su corrida de schedule) al
  reconciliar (ej: nueva evidencia contradictoria → `disputed`), y los
  agentes/humanos vía herramienta MCP (`set_state` con justificación +
  provenance).
- **Nunca borrar**: `debunked` y `superseded` se conservan (provenance e
  histórico); el retrieval por defecto excluye ambos (solo vigentes) y
  de-prioriza `disputed` (sigue visible). El intervalo de validez
  (`t_valid`/`t_invalid`) permite consultar `as_of`.
- **Disputed es visible**: si un search devuelve records `disputed`, se
  retornan ambas versiones marcadas, para que el agente sepa del gap en
  vez de elegir un bando en silencio (idea central de Hex KE).
- Tracking de uso (v0.5.0, gap 2.7): `access_count`/`last_accessed_at`
  refuerzan lo recuperado; `config.search.recency_weight` (off por defecto)
  de-prioriza lo viejo/nunca accedido, sin borrar.

### D10. Superficie de herramientas MCP (resuelve P5)
Síntesis: **NapMem** aporta la navegación granular con provenance;
**Hex KE** aporta captura barata + curador programado + bucle de feedback.

**Escritura — dos vías:**
- `capture(texto, fuente?)` → raw entry. Barato, sin juicio, append-only;
  el curador lo destila en su corrida (como el Curator Agent de Hex).
- `remember(texto, tipo, keywords[])` → record directo, estado
  `learning`. Para cuando el agente ya destiló.

**Mantenimiento:**
- `update_record(id, texto?, tipo?, keywords?)`
- `set_state(id, estado, justificacion)` — agentes/humanos.
- `feedback(id, "useful" | "contradicts", nota?)` — el agente reporta el
  uso real de una memoria: `useful` empuja hacia `backed`/`verified`,
  `contradicts` marca `disputed`. Los estados los mueve tanto el curador
  en batch como el uso real (bucle de confianza de Hex).

**Lectura — navegación descendente:**
- `search(query, {tipos, estados, layer: records|raw|all, limit})` →
  híbrido RRF; excluye `debunked` y `superseded` por defecto; `disputed`
  retorna ambas caras marcadas (de-priorizado en el orden); `as_of` consulta
  el estado vigente en un instante. Cada hit trae `id, tipo, estado, texto, keywords,
  refs_provenance`.
- `get(id)` → record completo + evidencia raw enlazada (provenance).
- `read(track_id | "profile")` → capa narrativa alta.
- Fallback estilo Hex: si `search` sobre records no da nada, el agente
  puede buscar en raw (`layer=raw`) — el grafo primero, la evidencia
  cruda solo para descubrir algo nuevo.

**Ops:**
- `run_curator` — trigger manual del schedule (D6).
- `review_queue` / `resolve_review` — cola de revisión humana (D13).

### D11. Interfaz de navegación MD — lectura + configuración (H9)
- Servidor HTTP mínimo **dentro del mismo proceso del hub** (comparte
  proceso y config `server` con el MCP server, D2: mismo host/puerto
  base, rutas bajo `/ui`). Sin auth propia en v1; si el hub tiene
  `server.token`, la UI también lo requiere.
- **Lectura general**: navegar, ver, buscar. La escritura de
  conocimiento sigue vía herramientas MCP; no se construye CRUD web.
- **Excepción H9 — `/ui/config`**: única superficie de escritura,
  acotada a la tabla `config`: modelos del curador (LLM
  OpenAI-compatible + decision provider, con `api_key` opcional) y
  horario (`cron` + `enabled`). El scheduler re-lee el horario cada
  30 s, así que no hace falta reiniciar. Embeddings y bind del server
  quedan fuera (cambiarlos exige reindexar / reiniciar, D4).
- Vistas:
  - Inicio: profile + topic tracks + lista de records filtrable por
    tipo/estado + **sección "Pendiente de revisión"** (items `pending`
    de `review_items`, D13) con badge de conteo.
  - Record: renderizado MD + metadatos (tipo, estado, keywords, fechas)
    y links navegables a evidencia raw y records relacionados
    (`supports`/`contradicts`/`supersedes`).
  - Buscador: reutiliza el `search` híbrido (D5/D10).
  - Configuración: modelos del curador + horario (H9).
- Stack mínimo propuesto: Hono/Fastify + `markdown-it`, server-rendered,
  sin framework frontend.
- El export a vault MD / disco queda para fases posteriores (la vista
  lee siempre del schema, nunca se desincroniza).
- Especificación completa de rutas/vistas/render: ver `ui-spec.md`.

### D12. Curaduría en dos niveles: decisiones (Jev) + generación (LLM local)
Patrón "System One" (typesafe.ai/Jev) aplicado a la curaduría (D6):

1. **Embeddings in-process** (gratis): proponen candidatas — pares
   raw↔record con similitud coseno alta (posible duplicado) o records
   que podrían contradictirse.
2. **`DecisionProvider`** (Jev o similar): dictamina cada candidata con
   decisiones tipadas + confianza calibrada: ¿duplica? (store/skip/merge),
   ¿contradice? (→ `disputed`), ¿corrobora? (→ `backed`/`verified`),
   ¿qué tipo? Confianza alta → acción autónoma; baja → `disputed` o cola
   de revisión (encaja con D9: nunca borrar, gap visible).
3. **`CuratorLLMProvider`** (Qwen 35B / DeepSeek Flash 4.1, local,
   OpenAI-compatible): destilación **progresiva** en dos etapas (dic 2026,
   v0.4.0) — 4a extracción (raw → records candidatos, sin ver la memoria) y
   4b grounding (cada candidato vs su vecindario dirigido → hint
   store/skip/merge/update) — más la consolidación **incremental** de topic
   tracks y la revisión del profile (dic 2026, v0.4.3): cada record nuevo se
   juzga contra sus tracks más relevantes (update/create/skip) y el profile
   se revisa desde la capa de tracks, no desde los records crudos.

Trade-off aceptado: el dictamen epistémico (¿duplica?/¿contradice?/¿corrobora?/
¿reemplaza?) pasa por API externa (Jev); el texto de las memorias no sale de
la máquina (embedding y LLM generativo son locales/in-process). Desde la
destilación progresiva (dic 2026), el grounding 4b suma una decisión local de
acción (store/skip/merge/update) contra un contexto dirigido acotado —
abarata el prompt y descarta casi-duplicados antes de llegar a Jev. El mismo
patrón de contexto dirigido + edición localizada se aplicó a tracks/profile
(v0.4.3): el monolito de tracks (100 records + 20 tracks en una llamada)
superaba el timeout HTTP de 180 s con un reasoning model (medido: >180 s en
la corrida real); la consolidación incremental hace llamadas de 13–21 s y es
retomable por checkpoint.

Regla anti-dependencia: ambos providers detrás de interfaces
(`DecisionProvider`, `CuratorLLMProvider`) y configurables en `config`
(D6). Si Jev no convence, se reemplaza por una alternativa local
(modelo chico con structured output + confianza vía logprobs) sin tocar
el resto.

### D13. Cola de revisión y visibilidad humana
- El curador puede **promover estados solo** (hasta `verified`) cuando
  la confianza del dictamen es alta (umbral configurable).
- Dictámenes de confianza media/baja **no se descartan**: entran a la
  cola de revisión (`review_items`, schema §8b) con su evidencia.
- **Visibilidad humana por dos vías**:
  1. La interfaz MD (D11) muestra en el inicio los items `pending`
     (sección "Pendiente de revisión" + badge con el conteo).
  2. Herramientas MCP `review_queue` / `resolve_review` (D10): cualquier
     agente puede avisarle al humano que hay N items pendientes y
     canalizar su decisión.
- Resolución (`accepted`/`dismissed`) queda histórica; nunca se borra.

### D14. Stack y distribución
- **Lenguaje: TypeScript sobre Node LTS actual** (la LTS vigente al
  escribir esto; `engines: node >=22`, probado en la LTS vigente —
  en la máquina de desarrollo es Node 24). Determinado por las
  dependencias del diseño: PGlite (WASM/JS), transformers.js
  (onnxruntime), SDK MCP (TS-first, transporte Streamable HTTP),
  Hono + markdown-it para la UI.
- **Paquete npm `agent-memory-hub-engine`**, binario CLI **`amh`**:
  - `amh init` — crea data dir
    (`~/.local/share/agent-memory-hub/` por defecto) + config, baja y
    cachea el modelo de embeddings (~250 MB, una vez), corre la
    validación (`job validate`).
  - `amh start` — corre el hub (MCP HTTP + UI).
  - `amh install-service` — **genera** el unit de systemd e imprime los
    comandos `systemctl --user` para habilitarlo (no ejecuta systemctl:
    sin side-effects en containers/CI; también corre como proceso normal
    sin systemd). Decisión D14 revisada en H8.
  - `amh doctor` — diagnostica (config, modelo, providers, jobs).
- **Instalación** (de menor a mayor compromiso):
  1. `npx agent-memory-hub` — cero instalación, para probar.
  2. `npm install -g agent-memory-hub` — vía recomendada.
  3. Docker opcional (contenedor único del hub, PGlite adentro; no es
     la gestión de Postgres que dolió en la versión anterior).
- **Salvedad**: onnxruntime-node trae binarios nativos por plataforma
  (optional deps de npm). Sin single-binary portable en v1; Bun
  compile / Node SEA = fase 2, no bloqueante.

### D15. Interfaz: componentes atómicos con Hono JSX (+ htmx en fase 2)
- **Sin framework de cliente.** El dashboard es CRUD server-rendered con
  validación en servidor (D11/D14): un SPA agregaría build step, estado
  cliente duplicado y rompería la restricción de un solo proceso offline.
- **Sistema de componentes atómico** (tokens → átomos → moléculas →
  organismos → templates) extraído del prototipo «Pantallas HTML».
  Taxonomía y reglas de uso: `docs/atomic-design.md`.
- **Hono JSX (`hono/jsx`, ya en las dependencias)** como motor de las
  vistas: componentes TS tipados que devuelven HTML escapado, compilados
  por el `tsc` existente — cero build step de frontend. CSS único
  embebido, offline-safe (sin CDNs ni fuentes web), claro/oscuro por
  `prefers-color-scheme`.
- **Interactividad progresiva, sin JS donde se pueda**: `<details>`,
  `:target`, `:has()` y formularios POST clásicos (igual que el
  prototipo). Tablas apiladas en móvil vía `data-label`.
- **Fase 2 (implementada)**: `htmx` 2.0.4 vendorizado en `src/ui/static/`
  (se sirve same-origin en `/ui/static/htmx.js`, sin CDN). Con el header
  `HX-Request` el servidor responde solo el fragmento actualizable
  (`#review-main`, `#records-main`, `#search-main`): la cola de revisión
  se resuelve sin recargar la página y los filtros actualizan en vivo.
  Sin JS / sin htmx todo sigue operando igual (forms POST/GET clásicos).
  Pendiente: SSE para el estado del curador.
- **Fase 3 (NO planificada — solo bajo demanda): `Alpine.js`.** El
  dashboard es CRUD server-rendered: htmx cubre lo que depende del
  servidor y el CSS puro (`<details>`, `:target`, `:has()`) lo local.
  Alpine solo se agrega cuando aparezca un caso concreto de estado
  cliente (p. ej. feedback «copiado» en code-blocks, panels que
  recuerdan su estado entre navegadas). Si alguna vez se necesita
  estado cliente complejo, la señal es islands con Preact, no más
  sprinkles.

## Fuera de alcance v1
- Sincronización multi-máquina (data dir local).
- Creación de records desde la interfaz web (la UI **sí** edita: config,
  revisión, estado de un record y recuperación de texto archivado; D11
  revisada).
- Export del vault MD / a disco (fase posterior, D11).
- Señales de confianza automáticas por frecuencia de uso (fase 2; el
  feedback explícito sí está en v1, ver D10).

## Próximos pasos (diseño, sin código)
1. Schema SQL de PGlite: ver `schema.md` (aprobado).
2. Contrato de cada herramienta MCP: ver `mcp-contract.md` (aprobado).
3. Prompt/contrato del curador: ver `curator.md` (aprobado).
4. Especificación de la interfaz MD: ver `ui-spec.md`.

Con los cuatro docs, el diseño está completo; la ejecución se sigue
en `plan.md` (hitos H1–H8 con criterios de aceptación).
