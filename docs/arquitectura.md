# Agent Memory Hub Engine — Arquitectura

> Este documento es el **mapa**. Qué componentes hay, qué hace cada uno, de
> qué es dueño, cómo se conectan y cómo se depura cada uno.
>
> - El porqué y el alcance → [`proposito.md`](proposito.md)
> - Las decisiones de diseño y su justificación → [`diseno.md`](diseno.md)
> - Contrato de tools → [`mcp-contract.md`](mcp-contract.md) · Esquema SQL → [`schema.md`](schema.md)

Los diagramas están en **Mermaid** (GitHub, VS Code y la mayoría de los
editores los renderizan). Si tu visor no los soporta, el texto de alrededor
alcanza para entender cada pieza: cada diagrama tiene su tabla de
responsabilidades al lado.

## Índice

1. [Vista de procesos](#1-vista-de-procesos)
2. [Componentes y responsabilidades](#2-componentes-y-responsabilidades)
3. [La capa de datos](#3-la-capa-de-datos)
4. [Escritura: `capture` y `remember`](#4-escritura-capture-y-remember)
5. [Lectura: `search`, `get`, `read`](#5-lectura-search-get-read)
6. [El curador](#6-el-curador)
7. [La ingesta](#7-la-ingesta)
8. [Máquina de estados del record](#8-máquina-de-estados-del-record)
9. [Superficies: MCP y UI](#9-superficies-mcp-y-ui)
10. [Arranque del hub](#10-arranque-del-hub)
11. [Guía de depuración](#11-guía-de-depuración)
12. [Cómo extender](#12-cómo-extender)

---

## 1. Vista de procesos

Un solo proceso (`amh start`) es dueño del data dir, y **todo** pasa por él:
el MCP, la UI, el scheduler y la ingesta. No hay worker aparte.

```mermaid
flowchart LR
    subgraph Agentes["Agentes (MCP)"]
        A1["pi"]
        A2["Claude Code"]
        A3["Codex"]
        A4["otro cliente MCP"]
    end

    subgraph Humano["Humano"]
        H1["navegador"]
        H2["terminal"]
    end

    subgraph Hub["amh start — proceso único, dueño del data dir"]
        MCP["/mcp<br/>Streamable HTTP"]
        UI["/ui<br/>HTML server-rendered"]
        HC["/health<br/>sin token"]
        SCH["scheduler<br/>cron del curador"]
        ING["ingesta<br/>lectura de .jsonl"]
        CUR["curador<br/>pipeline 2 fases"]
    end

    subgraph Disco["data dir"]
        DB[("PGlite<br/>Postgres + pgvector")]
        ARC["archive/<br/>raw-AAAA-MM.jsonl.gz"]
        MOD["models/<br/>ONNX q8"]
        LOCK["hub.lock<br/>(lo toma el proceso)"]
    end

    subgraph Externo["Fuera del proceso"]
        TXT[".jsonl de cada harness"]
        LLM["LLM OpenAI-compatible<br/>(destilación)"]
        DEC["Decision provider<br/>(dictámenes tipados)"]
    end

    A1 & A2 & A3 & A4 -->|JSON-RPC| MCP
    H1 -->|HTTP| UI
    H2 -->|CLI| Hub
    MCP --> DB
    UI --> DB
    HC --> DB
    SCH --> CUR
    ING -->|lee| TXT
    ING --> DB
    CUR --> LLM
    CUR --> DEC
    CUR --> DB
    DB -.->|retención| ARC
    DB -.-> MOD
```

**Por qué importa el proceso único**: PGlite no tiene servidor de red; el
data dir lo abre un proceso y los demás quedan bloqueados (`hub.lock` con el
pid). Consecuencias prácticas:

- `amh curate`, `amh backup`, `amh restore` y `amh doctor` **requieren el hub
  parado** (o tropezarse con `StoreLockedError`, que dice qué hacer).
- La ingesta que se dispara desde el dashboard corre **dentro** del proceso
  del hub: no hay conflicto de lock.
- Dos `amh start` sobre el mismo data dir no es un caso a resolver: es un
  error, y el lock lo detecta antes de corromper nada.

---

## 2. Componentes y responsabilidades

Una fila por módulo. "Es dueño de" es lo que nadie más debería escribir.

| componente | archivos | responsabilidad | es dueño de | falla si |
|---|---|---|---|---|
| **CLI** | `src/cli.ts` | superficie de operador: `init`, `start`, `doctor`, `curate`, `ingest`, `raw archive/restore`, `backup`, `restore`, `install-service`, `config get/set` | el ciclo de vida del proceso y los comandos de mantenimiento | el data dir está lockeado por el hub |
| **Store** | `src/db/store.ts` | abrir PGlite, tomar el lock, aplicar migraciones con checksum, cerrar ordenado | el lock y `schema_migrations` | checksum de migración distinto (archivo editado) |
| **Migraciones** | `src/db/migrations/001..009` | esquema, índices y FTS | el esquema | una migración vieja se editó (checksum) |
| **Config** | `src/config.ts` | claves (`embedding`, `curator`, `decision`, `schedule` —incl. `schedule.narrative`—, `server`, `dedupe`, `search`, `ingest`, `auth`), defaults y validadores por clave | la tabla `config` | un valor no valida |
| **Embeddings** | `src/embeddings/` | cargar el modelo ONNX (o cliente HTTP), cachearlo en `models/`, embed in-process, sellar `index_meta`. El provider es **dinámico** (`dynamic.ts`): se resuelve de `config.embedding` en cada uso (cacheado por snapshot), así que cambiar local↔http/URL/modelo no exige reiniciar | `index_meta` (modelo + dimensión) | el modelo cambia sin re-indexar |
| **Memoria (dominio)** | `src/memory/service.ts` | casos de uso: `capture`, `remember`, `search`, `get`, `read`, `updateRecord`, `setState`, `feedback`, `reviewQueue`, `resolveReview`, `stats`; `vector-progress.ts` publica el progreso del goteo de vectores | las reglas de negocio | un input no cumple el contrato (`validation`) |
| **Repositorio** | `src/memory/repository.ts` | SQL: híbrido vector+FTS con RRF, hidratación, paginación por cursor | las queries | un índice falta o el embedding no coincide en dimensión |
| **Estados** | `src/memory/states.ts`, `types.ts` | matriz de transiciones y auditoría obligatoria | `record_state_changes` | transición inválida (`invalid_transition`) |
| **Feedback / reviews** | `src/memory/feedback.ts`, `reviews.ts`, `review-actions.ts` | corroboración, promoción, resolución de la cola | `feedback`, `review_items` | resolver algo ya resuelto |
| **Archivo (tiering)** | `src/memory/archive.ts` | mover texto a gzip, verificar sha256, restaurar | `archive/` y `archive_ref` | el archivo no coincide con el sha guardado |
| **Presenters** | `src/memory/presenters.ts` | traducir dominio (camelCase/Date) al contrato (snake_case/ISO) | la forma de la respuesta MCP | — |
| **Curador** | `src/curator/pipeline.ts` | orquestar las etapas; dos fases (preparar / aplicar) | el watermark en `curator_state` | el LLM o el decision provider no responden |
| **Curador: store** | `src/curator/store.ts` | lecturas/escrituras del pipeline (lotes, tracks, profile) | las queries del curador | — |
| **Curador: providers** | `src/curator/providers.ts` | cliente OpenAI-compatible (`destilar`, `groundTracks`, `refreshProfile`) y provider de dictámenes (`decide`, `decideTriplet`) | nada persistente | timeout HTTP, respuesta con forma inesperada |
| **Curador: schedule** | `src/curator/schedule.ts` | cron de 5 campos, tick, disparo de corridas; dos schedulers (principal + `schedule.narrative` para estados/tracks/profile), fuente dinámica re-leída cada 30 s | el timer | cron inválido |
| **Ingesta** | `src/ingest/` | detectar fuentes, escanear (con cache), planificar, redactar secretos, backfill idempotente, automatización (`runAutoIngest`); `progress.ts` publica el progreso de la pasada para los banners de `/ui/estado` | `ingest_state` y `raw_entries` | un harness cambió el formato (se reporta, no falla) |
| **Ingesta: adapters** | `src/ingest/adapters/` | formato de pi, Claude, Codex y genérico → turnos | la interpretación de cada `.jsonl` | — |
| **MCP** | `src/mcp/server.ts`, `tools.ts` | transporte Streamable HTTP, 12 tools, sesiones, validación de input | las sesiones MCP | se supera `server.maxSessions` |
| **UI** | `src/ui/server.ts` | rutas `/ui`, auth (clave del operador + sesiones, o token legacy), CSRF, allowlist de Host/Origin | la sesión y el CSRF | Host/Origin no permitido |
| **Auth (UI)** | `src/auth/index.ts` | clave del operador (hash scrypt, `config.auth`), sesiones en memoria con TTL deslizante, tokens MCP (`config.server.mcp_tokens`) | `config.auth` y las sesiones vivas | — |
| **Reranker** | `src/embeddings/reranker.ts`, `rerank-models.ts` | cross-encoder opcional: re-puntúa el top-N de RRF (medido: +17 pts de R@5) | nada persistente (lee `config.search`) | el modelo no carga → fail-open con el orden de RRF |
| **UI: interacción** | `src/ui/views.ts` | formularios y links; **sin JS**: el CSP es `default-src 'none'` y el layout sólo carga htmx si la vista lo pide, así que toda interacción es navegación o POST | — | — |
| **UI: vistas** | `src/ui/views.ts`, `render.ts`, `components.tsx` | HTML server-rendered, markdown escapado | nada (funciones puras) | markdown malformado (se escapa, no rompe) |
| **Settings** | `src/settings/` | `/ui/config` + probes de conectividad | nada persistente (guardan via `config`) | el provider no responde (se reporta) |
| **Guard SSRF** | `src/net/probe-guard.ts` | validar a qué host se puede probar conectividad | nada | el host no está en `probe_allowed_hosts` |
| **Systemd / backup** | `src/systemd.ts`, `src/db/backup.ts` | generar la unit; snapshot consistente y restore | `archive` de backups `.tar.gz` | sin root para `--system` |

Regla de capas (para no crear ciclos): `config` no importa de `settings`;
los helpers neutros (`net/probe-guard`, `http/read-capped`) existen
justamente para que las capas bajas no dependan de las altas.

---

## 3. La capa de datos

```mermaid
erDiagram
    raw_entries ||--o{ record_sources : "es evidencia de"
    records ||--o{ record_sources : "cita"
    records ||--o{ record_relations : "from"
    records ||--o{ record_relations : "to"
    records ||--o{ record_state_changes : "audita"
    records ||--o{ feedback : "recibe"
    records ||--o{ review_items : "en revision"
    topic_tracks ||--o{ track_evidence : "evidencia"
    records ||--o{ track_evidence : "aparece en"
    jobs ||--o{ curator_decisions : "audita"
    profile ||--o{ profile_history : "versiones"
    raw_entries ||--o{ ingest_state : "offset de origen"

    raw_entries {
        uuid id PK
        text text
        text origin_event_id
        text source
        vector embedding
        text text_sha256
        text archive_ref
    }
    records {
        uuid id PK
        text text
        text type
        text state
        vector embedding
        text_array keywords
        timestamptz t_valid
        timestamptz t_invalid
        int access_count
        timestamptz last_accessed_at
    }
    record_sources {
        uuid record_id FK
        uuid raw_id FK
    }
    record_relations {
        uuid from_id FK
        uuid to_id FK
        text kind
    }
    record_state_changes {
        uuid record_id FK
        text from_state
        text to_state
        text actor
        text reason
    }
    topic_tracks {
        uuid id PK
        text title
        text summary
        text narrative
        vector embedding
    }
    track_evidence {
        uuid track_id FK
        uuid record_id FK
    }
    feedback {
        uuid id PK
        uuid record_id FK
        text verdict
    }
    review_items {
        uuid id PK
        text kind
        text status
        jsonb evidencia
    }
    curator_state {
        text key PK
        jsonb value
    }
    curator_decisions {
        uuid id PK
        text kind
        numeric confidence
        bool yes
    }
    jobs {
        uuid id PK
        text kind
        text status
    }
    ingest_state {
        text source_id PK
        bigint offset_bytes
        int turns
    }
    profile {
        int id PK
        text content
        int version
    }
    profile_history {
        uuid id PK
        bool valid
        text content
    }
```

Tablas y para qué (el detalle de columnas vive en [`schema.md`](schema.md)):

| tabla | rol |
|---|---|
| `raw_entries` | evidencia cruda. Nunca se borra; su `text` puede emigrar a `archive/` |
| `records` | hechos atómicos: la capa de recuperación |
| `record_sources` | provenance record → raw (permite `get` con de dónde salió) |
| `record_relations` | `supports`, `contradicts`, `supersedes`, `merged_into` |
| `record_state_changes` | auditoría de cada transición epistémica (actor + motivo) |
| `feedback` | `useful` / `contradicts` de los agentes; alimenta la promoción |
| `review_items` | cola de lo que el curador **no** decidió solo |
| `topic_tracks` + `track_evidence` | capa narrativa por tema |
| `profile` + `profile_history` | identidad y preferencias, con historial de versiones |
| `curator_state` | watermark del pipeline y marcas de última corrida narrativa |
| `curator_decisions` | auditoría de dictámenes (qué preguntó, qué respondió, con qué confianza) |
| `ingest_state` | offset en bytes por fuente: reanudar sin duplicar |
| `jobs` | corridas del curador (status, error, resumen) |
| `index_meta` | modelo y dimensión del índice (sello anti-mezcla) |
| `config` | la configuración, versionada por clave |

`curator_decisions` es la tabla que más ayuda a depurar: si el curador hizo
algo raro, ahí está la pregunta, la respuesta y la confianza que la produjo.

---

## 4. Escritura: `capture` y `remember`

```mermaid
sequenceDiagram
    participant Ag as Agente
    participant MCP as MCP /ui
    participant S as MemoryService
    participant E as Embeddings
    participant DB as PGlite

    Ag->>MCP: capture {texto, fuente?}
    MCP->>S: capture()
    Note over S: sólo valida (texto no vacío, fuente válida).<br/>Redacción de secretos y cap de 6000: son de la INGESTA
    S->>E: embed(texto)
    E-->>S: vector 384
    S->>DB: INSERT raw_entries (origin_event_id UNIQUE)
    S-->>Ag: {id, capa:"raw"}

    Ag->>MCP: remember {texto, tipo}
    MCP->>S: remember()
    S->>E: embed(texto)
    S->>DB: candidatos por similitud (dedupe.candidate_threshold)
    alt hay candidatos >= candidate_threshold
        S-->>Ag: crea el record IGUAL<br/>y devuelve "duplicados" como aviso
    else
        S->>DB: INSERT records (state='learning') + record_sources
        S-->>Ag: {accion:"created", id}
    end
```

Puntos que se rompen si se tocan sin cuidado:

- El **embedding se calcula antes** de abrir la transacción (PGlite serializa
  todo: un embed adentro congela el hub).
- `origin_event_id` es `UNIQUE` parcial: es lo que hace la ingesta
  idempotente. Un re-intento no duplica el raw.
- `capture` **no** destila ni decide: guarda evidencia. La destilación es del
  curador (o de `remember`, que es explícito del agente).
- `capture` **no** redacta secretos ni recorta: eso lo hace la ingesta
  (`ingest/redact.ts`), que es la que lee texto que el usuario no eligió.
- `remember` **siempre crea** el record y sólo *avisa* de duplicados por
  similitud. Se probó lo contrario (no crear si había un duplicado) y no
  funcionó con paráfrasis reales: la memoria de un agente repite el mismo
  hecho con otras palabras, y descartarlo perdía el hecho nuevo.

---

## 5. Lectura: `search`, `get`, `read`

```mermaid
flowchart TD
    Q["search (query, capa, limite, asOf?)"] --> EMB["embed(query)"]
    EMB --> V["rama vectorial<br/>pgvector, 50 candidatos"]
    Q --> FTS["rama texto<br/>tsvector + unaccent, 50 candidatos"]
    V --> RRF["fusion RRF (k=60)"]
    FTS --> RRF
    RRF --> FILT["filtro: vigencia (excluye debunked+superseded;<br/>disputed de-priorizado) · capa · tipo · origen"]
    FILT --> TEMP{"¿asOf?"}
    TEMP -->|"sí"| WINDOW["ventana event-time:<br/>t_valid <= asOf < t_invalid"]
    TEMP -->|"no"| HITS["hits con score + rama de origen"]
    WINDOW --> HITS
    HITS --> REF["refuerzo: access_count += 1<br/>(best-effort, gap 2.7)"]
    REF --> HITS
    HITS -->|"si config.search.rerank"| RR["cross-encoder<br/>re-puntua top-N y corta"]
    RR --> HITS
    HITS --> G["get (id)"]
    G --> PR["provenance: los raws que lo dicen<br/>+ relaciones + historial de estados"]
    HITS -->|"subir a la capa narrativa"| LT["list_tracks"]
    LT --> RD["read (destino=track, id)"]
    RD --> CTX["narrativa del tema (1.1-1.9 KB)<br/>en vez de 40 records"]
    RD2["read (destino=profile)"] --> P["identidad y preferencias<br/>(budget 8 KB)"]
```

Tres herramientas, tres intenciones:

| tool | pregunta que responde | devuelve |
|---|---|---|
| `search` | "¿qué sé de esto?" | records ordenados por RRF, con score y de qué rama vino |
| `get` | "¿de dónde salió y qué se dijo después?" | el record + sus raws de evidencia + relaciones + historial de estados |
| `read` | "¿cuál es el panorama de este tema?" | **la capa narrativa**: `destino:"track"` (narrativa del hilo) o `destino:"profile"` (identidad) |
| `list_tracks` | "¿qué temas hay?" | el índice de tracks para elegir cuál leer |

O sea: `search` baja a los hechos, `get` baja a la evidencia, `read` sube a
la narrativa. Ese es el "navegar la pirámide" de NapMem. `search` tiene que
ser barato (lo llama un agente en cada turno) y los raws no recuperan bien
(§1.4 de [`proposito.md`](proposito.md)); por eso la búsqueda vive en la capa
de records y no en la de raws.

Retrieve consciente de validez (v0.5.0): por defecto devuelve **solo
vigentes** (excluye `debunked` y `superseded`) y de-prioriza `disputed`
(×0,5 en el orden, sigue visible). Con `asOf` (ISO 8601) consulta el
**event-time**: lo que regía en ese instante, incluyendo `superseded` de
entonces (`t_valid <= asOf < t_invalid`). El refuerzo (`access_count`,
`last_accessed_at`) se actualiza al devolver hits; `config.search.
recency_weight` (off por defecto) puede de-priorizar lo viejo/nunca accedido.

---

## 6. El curador

El componente con más superficie. Una corrida = **una transacción corta por
escritura**, nunca una transacción abierta mientras se espera al LLM.

```mermaid
sequenceDiagram
    participant SCH as Scheduler / amh curate
    participant P as pipeline.ts
    participant ST as CuratorStore
    participant LLM as CuratorLLM (destilar/tracks/profile)
    participant DEC as Decision provider (Jev)
    participant DB as PGlite

    SCH->>P: runCurator({tareas, timeout})
    P->>P: beforeRun (ingesta de transcripts nuevos)
    P->>ST: createJob + markRunning
    loop por lote (batch_chars / batch_size)
        rect rgb(235,245,255)
        Note over P,DEC: FASE 1 — preparar (SIN transacción)
        P->>ST: listRawAfter(watermark)
        P->>LLM: 4a extracción (raws → candidatos, SIN ver la memoria)
        P->>ST: contexto dirigido (top-3 vecinos por candidato, piso 0.5)
        P->>LLM: 4b grounding (candidato vs contexto → store/skip/merge/update)
        P->>LLM: verificación de fidelidad (1 por lote) → no-fiel va a revisión
        P->>DEC: dictamen Jev para los no cortocircuitados<br/>duplicate + contradiction + corroboration + supersede<br/>(el auto-skip consulta contradiction/supersede antes de descartar)
        P->>P: embed candidatos + armar ops
        end
        rect rgb(235,255,235)
        Note over P,DB: FASE 2 — aplicar (transacción corta)
        P->>DB: aplicar ops + auditoría + watermark
        end
        Note over P: si se acaba el tiempo de lote: corta ordenado (queda para la próxima)
    end
    P->>P: estados (promociones por corroboración)
    P->>LLM: tracks (consolidación incremental: records nuevos vs<br/>su vecindario dirigido → update/create/skip)
    P->>LLM: profile (revisa el profile actual desde los tracks + records frescos)
    P->>ST: markJobDone
    P->>P: afterRun (retención/archivo)
```

Etapas y cuándo corren:

| etapa | qué hace | puede saltarse si… |
|---|---|---|
| `destilar` | destilación progresiva: 4a extracción (raws → candidatos) + 4b grounding (contexto dirigido → store/skip/merge/update) + verificación de fidelidad por lote (no-fiel → revisión) | no hay raws nuevos |
| `reconciliar` | dictámenes contra el candidato más similar (decisiones); los records sin señal fuerte se enlazan al vecino como `related` | no hay candidatos similares |
| `estados` | promueve/degradar según corroboración y feedback | no hay cambios |
| `tracks` | consolidación incremental: los records nuevos desde el checkpoint se juzgan contra su vecindario dirigido de tracks (update/create/skip, ≤20 tracks) | no hay records nuevos desde `last_tracks_at` |
| `profile` | revisa identidad y preferencias desde los tracks + records frescos (≤8 KB) | no hay records nuevos ni los tracks se movieron |

Detalles que existen por bugs medidos (no tocar sin leer el comentario en el
código):

- **Verificación de fidelidad (gap 2.2, v0.5.0)**: la provenance valida que los
  `raw_ids` existan; la fidelidad valida que el **contenido** se siga del raw.
  Una llamada por lote (`verificarFidelidad`); lo no-fiel entra como
  `learning` + revisión `low_confidence` (no se descarta). Config
  `curator.fidelity_check` (ausente = on).
- **Auto-skip consciente (gap 2.1)**: antes de descartar un duplicado de
  confianza media por similitud, consulta los dictámenes de
  `contradiction`/`supersede` del mismo par (ya cacheados con
  `decideTriplet`). Solo salta si es duplicado **y** no hay conflicto alto.
- **Links asociativos (gap 2.8)**: un record que entra sin señal fuerte se
  enlaza al vecino más similar como `related` (no afirma verdad; un link por
  record). Ver §8 y `schema.md`.
- **`makeJudge`**: pide los cuatro dictámenes de un par en **una** llamada
  cuando el provider soporta `decideTriplet`, y los cachea. Sin eso, la
  cascada costaba 2,6 llamadas por record.
- **Destilación progresiva (4a/4b, dic 2026)**: la extracción no ve la memoria
  y el grounding usa un contexto dirigido por candidato (top-3, tope 12, piso
  0.5), acotado por N. Reemplaza al `existing` por lote, que crecía sin cota
  (29–41 KB) y dominaba el prompt.
- **Reintentos de red (`postJson`)**: hasta 3 intentos con backoff exponencial
  ante `UND_ERR_SOCKET`/`ECONNRESET`/etc. y HTTP 502/503/504. Mitiga el cierre
  de conexiones keep-alive idle del proxy.
- **Reserva de tiempo** (`batchReserveMs`): el bucle de lotes se corta al
  80% del presupuesto para que `estados`/`tracks`/`profile` **lleguen a
  correr**. Antes, con backlog, nunca corrían.
- **Consolidación incremental de tracks (dic 2026, v0.4.3)**: el monolito
  (100 records + 20 tracks en una llamada, 50–85 KB) superaba el timeout
  HTTP de 180 s con un reasoning model (medido: >180 s en la corrida real).
  Ahora cada record nuevo se juzga contra sus 2 tracks más relevantes
  (contexto dirigido, tope 8), agrupados por vecindario y trozados en
  chunks de ≤25 (un grupo gigante —cold start sin tracks— medido: 103
  records en una sola llamada, timeout), con dictamen localizado
  update/create/skip. El checkpoint (`last_tracks_at`) es el `updated_at`
  más nuevo del lote; si un chunk falla la etapa se detiene y el checkpoint
  retrocede (nunca avanza sobre trabajo no hecho). `updateTrack`
  re-embedea la narrativa. Validado sobre copia de producción: 14 tracks
  temáticos + profile válido en ~7 min.
- **Ventana narrativa determinista**: tracks ordena por
  `(updated_at DESC, id DESC)`; sin el desempate, la ingesta en lotes (mismo
  timestamp) hacía que cada corrida viera un conjunto distinto.
- **Evidencia que no se erosiona**: al actualizar un track se conservan los
  links a records que el LLM no vio (sólo reemplaza lo que pudo juzgar).
- **Watermark en `curator_state`**, no en `jobs.payload`: el job puede
  fallar, el avance queda.
- **Hooks `beforeRun`/`afterRun`**: ingesta antes, retención después. Corren
  en las tres vías (cron, `amh curate`, `run_curator` por MCP) y son
  best-effort: si fallan, no rompen la corrida.

---

## 7. La ingesta

```mermaid
flowchart LR
    REG["registry.ts<br/>detecta fuentes"] --> SCAN["scan.ts<br/>solo lectura + cache por archivo"]
    SCAN --> PLAN["plan.ts<br/>qué se haría y cuánto cuesta"]
    PLAN -->|"usuario confirma"| BF["backfill.ts<br/>escribe"]
    BF --> FMT["format.ts<br/>turnos + offsets"]
    FMT --> RED["redact.ts<br/>secretos"]
    RED --> CAP["cap de chars<br/>6000"]
    CAP --> EMB["embed (fuera de tx)"]
    EMB --> INS["INSERT raw (origin_event_id UNIQUE)<br/>+ ingest_state.offset"]
    SCAN -.->|"topPrefixes"| DESC["descubrimiento:<br/>prefijos repetidos"]
    DESC -.->|"el usuario declara"| CFG["config.ingest<br/>skip_patterns / include_origins"]
    CFG -.-> BF
```

| pieza | responsabilidad | por qué está separada |
|---|---|---|
| `registry.ts` + `adapters/` | dónde vive el historial de cada harness y cómo se parsea | agregar un agente = un adapter |
| `scan.ts` | medir sin escribir (y con cache: 3.869 ms → 57 ms) | se puede correr con el hub arriba |
| `plan.ts` | decir **antes** qué se va a hacer, con costo estimado y advertencias | el proceso tiene que ser comprensible para alguien que recién instala |
| `redact.ts` | `[REDACTED:name]`, `<private>` descartado, PEM cortado | la memoria no debe convertirse en una filtración |
| `backfill.ts` | escribir de forma idempotente y reanudable | un re-intento no puede duplicar memoria |
| `auto.ts` | `runAutoIngest`: ingesta + retención, con fases independientes | lo llaman el arranque y el curador |

Dos garantías que sostienen todo:

1. **Idempotencia**: `origin_event_id` UNIQUE + `ingest_state.offset_bytes`.
   Correr dos veces la misma ingesta no duplica nada (medido: 16 s la
   segunda pasada, 0 inserts nuevos).
2. **Nada se ingesta sin evidencia de que sirve**: el `--dry-run` y el plan
   existen para que el usuario decida antes de escribir.

---

## 8. Máquina de estados del record

```mermaid
stateDiagram-v2
    [*] --> learning: remember / curador
    learning --> backed: 1 corroboración
    learning --> verified: >=2 corroboraciones
    backed --> verified: nueva corroboración
    learning --> disputed: contradicción
    backed --> disputed: contradicción
    verified --> disputed: contradicción
    disputed --> verified: se resuelve a favor
    disputed --> debunked: se resuelve en contra
    learning --> debunked: refutado
    backed --> debunked: refutado
    verified --> debunked: refutado
    learning --> superseded: llega un record más nuevo
    backed --> superseded: llega un record más nuevo
    verified --> superseded: llega un record más nuevo
    disputed --> superseded: llega un record más nuevo
    superseded --> verified: reactivación (el nuevo era falso)
    superseded --> debunked: el nuevo era falso
    debunked --> learning: reactivación (con justificación)
    debunked --> disputed: nueva evidencia
    debunked --> superseded: corrección (no era falso, era viejo)
    note right of superseded
        Viejo, NO falso: deja de ser
        vigente pero se conserva como
        historial (t_invalid).
    end note
    note right of debunked
        Nunca se borra: queda visible
        con su historia y su motivo.
    end note
```

Toda transición pasa por `setState`/`resolveReview` con:
`record_state_changes` (actor, motivo, estado anterior), validación de la
matriz **dentro** de la transacción, y justificación obligatoria. La
reactivación desde `debunked`/`superseded` existe a propósito: refutar es una
hipótesis, no una lápida, y un «viejo» puede volver si el reemplazo resultó
falso.

`superseded` (gap 2.3, v0.5.0) separa **viejo** de **falso**: el curador lo
aplica cuando un record es reemplazado por uno más nuevo (relación
`supersedes`, con `t_invalid` seteado); `debunked` queda para lo refutado.
Antes ambos compartían `debunked` y se perdía la diferencia.

---

## 9. Superficies: MCP y UI

Las dos son clientes de la **misma** capa de dominio. Ninguna escribe SQL por
su cuenta.

```mermaid
flowchart TD
    subgraph Tools["12 tools MCP"]
        T1["capture · remember · update_record · set_state"]
        T2["search · get · read · list_tracks"]
        T3["feedback · review_queue · resolve_review · run_curator"]
    end
    subgraph Routes["UI (/ui)"]
        R1["/ui/records · /ui/raw/:id · /ui/tracks · /ui/profile"]
        R2["/ui/search · /ui/review · /ui/estado · /ui/config"]
        R3["POST: resolve · action · contradiction · edit · state · restore · ingest · config/*"]
    end
    T1 & T2 & T3 --> S["MemoryService<br/>(+ SettingsService)"]
    R1 & R2 & R3 --> S
    S --> REPO["PgMemoryRepository"]
    S --> CUR["runCurator"]
    S --> ING["runBackfill / runAutoIngest"]
    REPO --> DB[("PGlite")]
```

Diferencias de seguridad, que no son cosméticas:

| | `/mcp` | `/ui` |
|---|---|---|
| auth | bearer estático (`config.server.token`), o loopback si no hay token | cookie derivada del token + **CSRF** en cada POST |
| Host/Origin | allowlist (DNS rebinding) | allowlist + `Origin: null` tratado como "sin Origin" |
| escritura | las 12 tools | sólo resolución de revisión, edición de record, estado y configuración. **Crear** records es de `remember`/ingesta; **borrar** no existe |
| `/health` | — | 200/503, sin token, sin datos de la memoria |

El dashboard (`/ui/estado`) es parte del producto, no un extra: checklist de
6 pasos, siguiente paso resaltado, snippets MCP con los valores reales, y el
botón que dispara la ingesta dentro del proceso.

---

## 10. Arranque del hub

```mermaid
sequenceDiagram
    participant CLI as amh start
    participant ST as Store
    participant CFG as Config
    participant EMB as Embeddings
    participant HTTP as HTTP + MCP
    participant SCH as Scheduler

    CLI->>ST: openStore(dataDir)  (lock + migraciones)
    CLI->>CFG: ensureDefaults (claves nuevas sin pisar)
    CLI->>CFG: validateConfig → si falla, NO arranca
    CLI->>EMB: warmup (falla de red = aviso, modelo inválido = aborta)
    CLI->>ST: recuperar jobs 'running' huérfanos → failed
    CLI->>SCH: startScheduler(getSchedule dinámico)
    CLI->>HTTP: serve (/mcp, /ui, /health)
    CLI->>CLI: runAutoIngest en background
```

Orden importa: si se sirve HTTP antes de validar la config, el hub queda
"arriba" pero roto. Si el warmup del modelo falla por red, arranca y avisa
(la primera búsqueda la pagará); si el `model_id` es desconocido, aborta
(es un error de configuración, no de red).

---

## 11. Guía de depuración

De síntoma a componente, con el comando concreto.

| síntoma | dónde mirar | qué correr |
|---|---|---|
| No arranca | validación de config, lock, migraciones | `amh doctor --no-migrate`, `journalctl -u agent-memory-hub -n 50` |
| Arranca pero `/ui` no responde | bind/host/token | `curl -i localhost:8787/health`, revisar `config.server` |
| "data dir bloqueado" | otro proceso con el lock | `amh backup`/`curate` requieren el hub parado; el error trae el pid |
| Un agente no ve memorias | token, Host/Origin, o la memoria realmente no existe | `initialize` + `tools/list` a mano; `search` desde `/ui/search` |
| `search` no trae lo esperado | modelo de embeddings, índice, umbral | `docs/bench.md`; verificar `index_meta` vs `config.embedding` |
| Embeddings raros o error de dimensión | `index_meta` sin sellar o modelo cambiado | `amh doctor` (reporta el índice), `docs/schema.md` §3 |
| El curador no avanza | watermark, timeout, provider caído | `jobs` (status/error) y `curator_state`; `--tareas` para aislar una etapa |
| El curador decide mal | dictámenes crudos | tabla `curator_decisions` (kind, yes, confidence) |
| La cola de revisión no baja | items sin resolver o acción inválida | `/ui/review`; `review_items.status` |
| No aparecen tracks/profile | ventana narrativa, records nuevos, reserva de tiempo | `curator_state.last_tracks`/`last_profile`; con `--tareas tracks,profile` aislás la etapa |
| Un track perdió evidencia | fusión de evidencia (no debería) | contar `track_evidence` por track antes/después |
| Ingesta no trae nada | fuentes detectadas, ventana, filtros | `amh ingest --scan` (con cache), `config.ingest` |
| Ingesta trae ruido | boferplate inyectado | `topPrefixes` del scan → declarar `skip_patterns` |
| Un raw archivado no se lee | texto archivado | `/ui/raw/:id` → "Recuperar"; `amh raw restore <id>` |
| La base creció y no baja | espacio no reclamado | `VACUUM FULL` (bloquea) — ver [`ingesta.md`](ingesta.md) §8 |
| Quiero ver por qué un record existe | provenance | `get {id}` o `/ui/records/:id` |

Para medir recuperación sobre un dataset público (LoCoMo), `npm run
bench:recall` — arnés en `tools/bench-recall.mts`, resultados y método en
[`bench.md`](bench.md).

Tests como documentación ejecutable: `test/h1..h9` son las historias del
diseño, `test/ingest-*`, `test/ui-*`, `test/raw-archive`, `test/backup-restore`
cubren los subsistemas, y `npm run test:hermetic` (516 tests) es lo que tiene
que estar verde antes de tocar nada.

---

## 12. Cómo extender

| quiero… | toco | no toco |
|---|---|---|
| soportar un harness nuevo | `src/ingest/adapters/<nuevo>.ts` + registrarlo en `registry.ts` + un test con un `.jsonl` real | nada del pipeline |
| agregar una tool MCP | `src/mcp/tools.ts` + presenter en `src/memory/presenters.ts` + contrato en `mcp-contract.md` | el transporte |
| agregar una acción de revisión | `REVIEW_ACTION_TYPES` (fuente única) + ejecutor + la UI (el `Record<ReviewActionType,…>` no compila si falta) | la cola |
| agregar una clave de config | `CONFIG_KEYS` + validator en el `Record<ConfigKey,…>` + defaults + `/ui/config` | los consumidores existentes |
| cambiar el prompt del curador | `src/curator/providers.ts` (y `docs/curator.md`) | el pipeline |
| agregar una etapa del curador | `pipeline.ts` (tareas + resumen) + `curator/types.ts` | las etapas existentes |
| agregar una vista de UI | `src/ui/views.ts` + ruta en `server.ts` + `docs/ui-spec.md` | la capa de dominio |
| una migración | `src/db/migrations/NNN_*.sql` (nunca editar una aplicada: el checksum lo detecta) | el código hasta migrar |

Convenciones que sostienen esto: una migración aplicada no se edita
(`schema_migrations` guarda checksum); los errores de dominio son `ToolError`
con código del contrato (`validation`, `not_found`, `invalid_transition`, …)
y se mapean a HTTP/MCP en un solo lugar; las escrituras que tocan más de una
tabla van en una transacción y el I/O de red va **fuera**.
