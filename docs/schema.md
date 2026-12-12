# Schema SQL — Agent Memory Hub Engine (borrador para revisión)

> Materialización de `diseno.md`. Convenciones:
> - IDs `uuid` generados en la app (no `gen_random_uuid()` para permitir
>   inserciones offline/replays).
> - Todo timestamp en `timestamptz`, UTC.
> - Nada se borra físicamente: no hay `DELETE` en el flujo normal; `debunked`
>   conserva el registro (D9).
> - FTS con configuración `simple` (contenido mixto es/en; el stemming
>   de `spanish`/`english` separados complica el índice único).

## 1. Enums

```sql
CREATE TYPE record_type AS ENUM
  ('fact', 'event', 'instruction', 'preference', 'decision', 'link');

CREATE TYPE record_state AS ENUM
  ('learning', 'backed', 'verified', 'disputed', 'superseded', 'debunked');

CREATE TYPE job_kind AS ENUM ('curate', 'reindex', 'validate');
CREATE TYPE job_status AS ENUM ('queued', 'running', 'done', 'failed');

CREATE TYPE feedback_verdict AS ENUM ('useful', 'contradicts');

CREATE TYPE relation_kind AS ENUM
  ('supports', 'contradicts', 'supersedes', 'merged_into', 'related'); -- 019
```

## 2. `config` — capa de configuración (D4, D6)

```sql
CREATE TABLE config (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

Claves previstas (validadas al arrancar):

| key | contenido |
|---|---|
| `embedding` | `{"model_id": "paraphrase-multilingual-MiniLM-L12-v2", "dim": 384}` |
| `curator` | `{"url": "...", "model": "qwen-35b \| deepseek-flash-4.1", "api_key": "...", "timeout_ms": 1800000}` — LLM generativo (D12); `api_key` opcional (`Authorization: Bearer`); `timeout_ms` entero 0..86400000 (**default 1800000 = 30 min**; `0` = sin timeout) |
| `decision` | `{"provider": "jev", "url": "...", "model": "jev-latest", "api_key": "...", "thresholds": {...}}` — decisiones tipadas (D12); `provider=jev\|typesafe` usa el contrato real de TypeSafe System One (`model` obligatorio para ese provider); `api_key` opcional |
| `schedule` | `{"cron": "0 3 * * *", "enabled": true, "narrative": {"cron": "0 4 * * *", "enabled": false}}` — se re-lee cada 30 s (H9: editable en `/ui/config`). `narrative` es un cron aparte para las tareas baratas (estados/tracks/profile); opcional (configs legacy no lo tienen) |
| `server` | `{"host": "127.0.0.1", "port": 8787, "token": "...", "maxSessions": 100, "allowed_hosts": [], "allowed_origins": [], "probe_allowed_hosts": [], "mcp_tokens": [{"id": "uuid", "name": "laptop", "token": "amh_...", "created_at": 1733800000000}]}` — transporte MCP HTTP (D2); las listas extra se leen al arrancar (proxy/hostname; también `AMH_ALLOWED_HOSTS`/`AMH_ALLOWED_ORIGINS`). `mcp_tokens` (opcional): tokens bearer adicionales para `/mcp`, uno por agente, generables/revocables desde `/ui/config?tab=acceso` (se re-leen por request, aplican sin reiniciar). `host`/`port` también se editan desde esa pestaña (aplican al reiniciar). `probe_allowed_hosts` (opcional, solo CLI — no editable desde la UI, D11; ej.: `amh config set server '{"probe_allowed_hosts":["10.0.0.5"]}'`, valida antes de persistir): hosts/IPs a las que el guard SSRF de `/ui/config` permite probar o listar modelos aunque sean privadas (10/8, 172.16/12, 192.168/16); los rangos de metadata (169.254/16, 100.100.100.200, fe80::/10, fd00:ec2::254) y los redirects nunca se permiten |
| `auth` | `{"password_hash": null, "session_ttl_ms": 86400000}` — seguridad de la UI: `password_hash` es el hash scrypt de la clave del operador (`null` = no asignada todavía; la primera visita a `/ui` muestra el alta en `/ui/setup`); `session_ttl_ms` es el TTL deslizante de las sesiones (entero 300000..2592000000 = 5 min..30 días, default 24 h). Editable desde `/ui/config?tab=acceso` (la clave se setea/cambia con verificación de la actual; las sesiones viven en memoria y mueren al reiniciar) |
| `dedupe` | `{"remember_threshold": 0.5, "candidate_threshold": 0.45}` — umbral de escritura (contrato MCP) y de candidatas del curador (curator.md). Calibrado con MiniLM multilingual (dic 2026, reproducible con `npm run calibrate`): paráfrasis mismo hecho 0.44–0.88; distintos cross-domain −0.14–0.11; distintos mismo dominio 0.42–0.95. 0.5 es un aviso advisory, no un clasificador (el record se crea siempre) |
| `ingest` | `{"enabled": true, "window_days": 90, "retention_days": 180, "archive_dir": "", "dirs": [], "cap_chars": 6000}` — política de captura de transcripts y retención (tiering: el texto va a `<dataDir>/archive/raw-AAAA-MM.jsonl.gz` y se recupera con `amh raw restore`). `retention_days: 0` desactiva el archivado; `enabled: false` apaga la captura automática. `archive_dir` permite apuntar el archivo a otro disco/NAS |
| `search` | `{"min_similarity": 0.3, "max_vector_only": 2}` — 5d (C3/C5): piso de similitud de la rama vectorial de `search` (número finito `0 < x ≤ 1`; reemplaza la constante hardcodeada `SEARCH_MIN_SIMILARITY`) y límite OPCIONAL de hits **solo-vector** que entran al resultado (entero ≥ 0; 0 = ninguno; ausente = sin límite). Se setea con `amh config set search '{"min_similarity":0.28}'` — valida antes de persistir, sin recompilar (el servicio lo re-lee por request). `ensureDefaults` siembra la clave al arrancar (DBs existentes no requieren migración) |

**Regla D4**: al arrancar, `embedding.model_id` + `dim` deben matchear
con lo vectorizado en `records`/`raw_entries`; si no, fail loud.

**H9**: `curator`, `decision` y `schedule` son editables desde
`/ui/config` (validación por clave con los mismos validadores de
`validateConfig`). `embedding` sigue siendo solo-CLI/DB; de `server` la UI
edita `host`/`port` (pestaña Acceso, aplican al reiniciar),
`mcp_tokens` y `auth` (pestaña Acceso).

## 3. `jobs` — cola del curador (D6)

```sql
CREATE TABLE jobs (
  id          uuid PRIMARY KEY,
  kind        job_kind NOT NULL,
  status      job_status NOT NULL DEFAULT 'queued',
  payload     jsonb NOT NULL DEFAULT '{}',
  attempts    int NOT NULL DEFAULT 0,
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz,
  error       text
);
CREATE INDEX jobs_pending_idx ON jobs (scheduled_at)
  WHERE status = 'queued';
```

Idempotencia: un job `curate` procesa hasta un watermark guardado en
`curator_state` (sección 3b); reintentos no re-procesan. El watermark
vive FUERA de `jobs.payload` a propósito: es estado del pipeline
(compartido por corridas manuales y scheduler), no del job puntual.

## 3b. `curator_state` — estado del pipeline del curador (migración 004)

```sql
CREATE TABLE curator_state (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

Claves actuales (escritas por `src/curator/pipeline.ts`):

| key | valor | para qué |
|---|---|---|
| `watermark` | `{ at, id }` (compuesto) | último `raw_entries` procesado; el id desempata timestamps empatados |
| `last_tracks_at` | ISO 8601 | checkpoint de la etapa 7 (tracks): el `updated_at` más nuevo del lote procesado (retoma exacta de la consolidación incremental); si un chunk falla retrocede a 1 ms debajo del fallo. También trigger de novedad |
| `last_profile_at` | ISO 8601 | trigger de la etapa 8 (profile); el profile también se refresca si los tracks se movieron después de esta marca |

El watermark es **compuesto** `(created_at, id)` y se avanza **dentro de
la misma transacción** que consolida el lote: si un provider cae, el lote
revierte completo y el watermark no avanza → reintentar un job `curate`
fallido no re-procesa lo ya consolidado (aceptación H6). La comparación
es `(created_at, id) > ($1, $2)` en `listRawAfter`. Desde 007 hay índice
`(created_at, id)`: sin él cada lote ordenaba la tabla entera.

**Dos fases (007, escala):** el I/O de red (dictámenes + embeddings) se
resuelve ANTES de abrir la tx del lote; la tx contiene solo escrituras.
PGlite usa una única conexión protegida por un mutex, así que el I/O
dentro de la tx congelaba el hub completo (ver `bench.md`).

**Lock de corrida (P0-1):** el hub es un solo proceso (D2), así que la
exclusión de corridas concurrentes es un mutex in-process en `runCurator`
(scheduler + CLI + MCP pasan por ahí). Dos corridas simultáneas no
procesan el mismo raw dos veces.

También en 004: `CREATE INDEX rec_source_raw_idx ON record_sources
(raw_id)` — acelera la consulta inversa provenance (raw → records) que
usa el merge.

### 007 — índices de paginación del curador

```sql
CREATE INDEX raw_created_id_idx ON raw_entries (created_at, id);
CREATE INDEX rec_updated_idx     ON records (updated_at);
ANALYZE raw_entries; ANALYZE records;
```

`listRawAfter` (curador) pagina por `(created_at, id)` y
`listRecordsForCurator` (tracks/profile) pagina por `updated_at DESC`:
sin estos índices ambas leían y ordenaban la tabla completa en cada
corrida (31 ms y 39 ms por llamada a 50k filas; con índice 0.45 ms y
0.93 ms). Mediciones y método en `bench.md`.

## 3d. Índice de texto con stemming (migración 010)

```sql
CREATE INDEX rec_tsv_en_idx ON records USING gin (
  to_tsvector('english'::regconfig, coalesce(text,'') || ' ' || amh_join_keywords(keywords))
);
CREATE INDEX raw_tsv_en_idx ON raw_entries USING gin (
  to_tsvector('english'::regconfig, coalesce(text,''))
);
```

Segunda rama de texto de `search`: `tsv_fold` (migración 006) usa `simple` +
unaccent y no hace stemming; ésta usa el stemmer inglés ("moved" matchea
"move"). Las dos conviven y se fusionan con RRF — el hub es bilingüe y el
stemmer inglés degrada palabras españolas. Es un índice de **expresión**, no
una columna: no duplica el almacenamiento del tsvector y solo recalcula el
vector de las filas candidatas. Medido: R@5 en LoCoMo 50,1% → 58,5%
(`bench.md`).

## 3c. `curator_decisions` — auditoría de dictámenes (migración 005, P2-8)

```sql
CREATE TABLE curator_decisions (
  id          uuid PRIMARY KEY,
  job_id      uuid NOT NULL,
  kind        text NOT NULL
              CHECK (kind IN ('duplicate','contradiction','corroboration','type')),
  a           text,
  b           text,
  answer      jsonb NOT NULL,
  confidence  numeric,
  provider    text,
  thresholds  jsonb NOT NULL DEFAULT '{}'::jsonb,
  record_ids  uuid[] NOT NULL DEFAULT '{}',
  raw_ids     uuid[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
```

Una fila por **cada llamada al DecisionProvider** del curador (preguntas
duplicate/contradiction/corroboration/type), incluida la acción `skip` de
confianza alta — antes el `skip` descartaba un record sin dejar rastro más
allá del raw. Se inserta **dentro de la misma transacción** que aplica la
acción: si el insert falla, el lote revierte (no hay decisiones sin
auditoría). Sin FK a `jobs` (el borrado de jobs no depende de esto);
`job_id` indexado junto a `created_at`.

| columna | contenido |
|---|---|
| `kind` | la pregunta (`duplicate`, `contradiction`, `corroboration`, `type`) |
| `a` / `b` | textos comparados (`a`=texto destilado o record; `b`=candidata o evidencia; `null` en `type`) |
| `answer` | el `Decision` completo (yes/action/confidence/type/reason) |
| `confidence` | `answer.confidence` (columna aparte para filtrar rápido) |
| `provider` | `DecisionProvider.id` de quien dictaminó (http:… / typesafe:… / mock) |
| `thresholds` | `{high, low}` vigentes al decidir (la config puede cambiar después) |
| `record_ids` / `raw_ids` | contexto: records involucrados y provenance del lote |

Notas operativas: la auditoría se escribe **antes** de aplicar la acción,
por eso `record_ids` lleva la candidata existente y el record nuevo (si
se crea) queda trazable vía `raw_ids`. Retención: la tabla crece sin
límite (deuda operativa anotada; sin purga por ahora).

## 4. Capa 1 — `raw_entries` (append-only, D7)

```sql
CREATE TABLE raw_entries (
  id         uuid PRIMARY KEY,
  agent_id   text,                      -- quién capturó (claude, pi, ...)
  session_id text,
  source     text,                      -- tipo de captura: 'capture'|'session'|'manual'
  origin     text,                      -- origen libre (url, sesión, archivo...) — review A3
  text       text NOT NULL,
  embedding  vector(384) NOT NULL,
  tsv        tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, text)) STORED,
  -- 006 (P2-10): FTS sin acentos; `tsv` queda para lectura con binarios
  -- pre-5b hasta la migración 007 (un binario pre-5b NO puede escribir:
  -- ver Nota 006 más abajo).
  tsv_fold   tsvector GENERATED ALWAYS AS (
               to_tsvector('simple'::regconfig, amh_unaccent(text))
             ) STORED,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX raw_vec_idx  ON raw_entries USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX raw_tsv_idx  ON raw_entries USING gin (tsv);
CREATE INDEX raw_tsv_fold_idx ON raw_entries USING gin (tsv_fold); -- 006
```

## 5. Capa 2 — `records` (D7, D8, D9)

```sql
CREATE TABLE records (
  id         uuid PRIMARY KEY,
  type       record_type NOT NULL,
  state      record_state NOT NULL DEFAULT 'learning',
  text       text NOT NULL,
  keywords   text[] NOT NULL DEFAULT '{}',
  embedding  vector(384) NOT NULL,
  source     text,                      -- origen libre (remember.fuente; review A2)
  tsv        tsvector GENERATED ALWAYS AS (
               to_tsvector('simple'::regconfig, text || ' ' || amh_join_keywords(keywords))
             ) STORED,
  -- 006 (P2-10): FTS sin acentos (texto + keywords plegados);
  -- `tsv` queda para lectura con binarios pre-5b hasta la migración 007
  -- (un binario pre-5b NO puede escribir: ver Nota 006 más abajo).
  tsv_fold   tsvector GENERATED ALWAYS AS (
               to_tsvector('simple'::regconfig,
                           amh_unaccent(text || ' ' || amh_join_keywords(keywords)))
             ) STORED,
  created_by text,                      -- agente/humano que lo escribió
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- 017 (gap 2.3 fase 2): EVENT-TIME (intervalo de validez, modelo Zep).
  -- t_valid  = fecha del raw más reciente que respalda el hecho.
  -- t_invalid= cuándo dejó de regir (al pasar a `superseded`); NULL = vigente.
  t_valid    timestamptz NOT NULL DEFAULT now(),
  t_invalid  timestamptz,
  -- 018 (gap 2.7): refuerzo al recordar (MemoryBank). Nunca borra.
  access_count     integer NOT NULL DEFAULT 0,
  last_accessed_at timestamptz
);
CREATE INDEX rec_vec_idx ON records USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX rec_tsv_idx ON records USING gin (tsv);
CREATE INDEX rec_tsv_fold_idx ON records USING gin (tsv_fold); -- 006
CREATE INDEX rec_state_idx ON records (state) WHERE state <> 'debunked';
CREATE INDEX rec_event_time_idx ON records (t_valid, t_invalid); -- 017
CREATE INDEX rec_access_idx ON records (last_accessed_at); -- 018
```

Notas:
- El search default excluye `debunked` y `superseded` (filtro de aplicación
  + índice parcial). `superseded` (015, gap 2.3) = reemplazado por un record
  más nuevo; `debunked` = falso/retirado. Se pueden consultar con el filtro
  explícito `estados`.
- **Consulta temporal (017, gap 2.3 fase 2)**: `search({ asOf })` devuelve lo
  válido en ese instante (`t_valid <= asOf AND (t_invalid IS NULL OR
  t_invalid > asOf)`), incluyendo `superseded` que lo era entonces.
- **Refuerzo / olvido suave (018, gap 2.7)**: cada retrieve hace
  `access_count += 1` y `last_accessed_at = now()` (refuerzo, best-effort).
  `config.search.recency_weight` (0..1, **default 0 = off**) de-prioriza en
  el orden lo viejo/nunca accedido (curva de 30 días). Nunca borra.
- **006 — FTS sin acentos (P2-10)**: la columna generada `tsv_fold`
  pliega acentos con `amh_unaccent(text)` (wrapper `IMMUTABLE` de
  `unaccent('unaccent'::regdictionary, $1)`; la forma de 2 args del
  `unaccent` nativo es *stable* y las columnas generadas requieren
  *immutable*). Las queries FTS usan `tsv_fold` y pliegan el tsquery
  con el mismo diccionario (`amh_unaccent($2)::tsquery`), así no hay
  divergencia JS/Postgres. Ojo: las reglas default pliegan `ñ→n`
  ("año" y "ano" colisionan; documentado y aceptado). La extensión
  `unaccent` se registra en `PGlite.create` (`src/db/store.ts`).
  `ADD COLUMN ... GENERATED ... STORED` reescribe la tabla: en un data
  dir grande, aplicar en ventana (hub detenido) y con backup.
- **Rollback con 006 (review B1/B2)**: `tsv` y sus índices
  `rec_tsv_idx`/`raw_tsv_idx` siguen existiendo y permiten **leer** la
  DB con binarios pre‑5b, y sirven de red de seguridad hasta 007. Pero
  un binario pre‑5b **no puede escribir** en una DB con 006: cualquier
  `INSERT`/`UPDATE` evalúa la columna generada `tsv_fold`, que requiere
  la extensión `unaccent` no registrada por el binario viejo
  (`could not access file "unaccent"`). El rollback *completo* es
  restaurar el backup previo a 006 o publicar un parche del binario
  viejo que registre `unaccent` en `PGlite.create`. El `DROP` de `tsv`
  va en la migración 007 (release siguiente).
- **Herramientas externas (B2)**: abrir el data dir 006 con PGlite
  directo exige registrar las mismas contribs (`{ extensions: { vector,
  unaccent } }`); un `new PGlite(dir)` “pelado” solo sirve para
  `SELECT` de columnas almacenadas, no para escribir ni llamar
  `amh_unaccent`. Usar `openStore` de `src/db/store.ts`.
- **Upgrade del diccionario (B3)**: `amh_unaccent` es IMMUTABLE pero
  depende de `unaccent.rules`. Si una actualización de PGlite cambia el
  diccionario, los `tsv_fold` ya escritos quedan con el plegado viejo y
  las queries usan el nuevo (mismatch índice/query): recomputar con
  `UPDATE records SET text = text;` / `UPDATE raw_entries SET text =
  text;` (reescribe las columnas generadas) tras el upgrade.
- `disputed` se resuelve vía `record_relations` (below), no con un flag:
  las dos caras siguen siendo records independientes enlazados
  `contradicts`.

## 6. Provenance — grafo de relaciones (NapMem + Hex KE)

```sql
-- record <-> evidencia raw (many-to-many, preservada en update/merge)
CREATE TABLE record_sources (
  record_id  uuid NOT NULL REFERENCES records(id),
  raw_id     uuid NOT NULL REFERENCES raw_entries(id),
  PRIMARY KEY (record_id, raw_id)
);

-- relaciones entre records: supports / contradicts / supersedes / related /
-- merged_into. Las relaciones track->record viven en track_evidence
-- (sección 9), para evitar from/to polymorphic.
CREATE TABLE record_relations (
  id         uuid PRIMARY KEY,
  from_id    uuid NOT NULL REFERENCES records(id),
  to_id      uuid NOT NULL REFERENCES records(id),
  kind       relation_kind NOT NULL,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rel_to_idx ON record_relations (to_id, kind);
CREATE INDEX rel_from_idx ON record_relations (from_id, kind);
```

`get(id)` arma la provenance descendente: record → `record_sources` →
raw, y relations `supports`/`contradicts`/`supersedes` para el contexto
epistémico (qué lo respalda, qué lo disputa, qué lo reemplaza).

## 7. Historial de estados — auditoría (D9)

```sql
CREATE TABLE record_state_changes (
  id         uuid PRIMARY KEY,
  record_id  uuid NOT NULL REFERENCES records(id),
  from_state record_state,
  to_state   record_state NOT NULL,
  actor      text NOT NULL,             -- 'curator' | agent_id | 'human:...'
  justification text,                   -- obligatorio en set_state/feedback
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rsc_record_idx ON record_state_changes (record_id, created_at);
```

Toda transición (curador, `set_state`, `feedback`) escribe acá. El
estado actual vive en `records.state`; esto es el histórico inmutable.

## 8. Feedback (D10, bucle de confianza)

```sql
CREATE TABLE feedback (
  id         uuid PRIMARY KEY,
  record_id  uuid NOT NULL REFERENCES records(id),
  verdict    feedback_verdict NOT NULL,
  note       text,
  agent_id   text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- migración 003 (H5, decisión A): objetivo opcional de un
  -- contradicts; sin él, se encola un review_item contradiction.
  target_record_id uuid REFERENCES records(id)
);
CREATE INDEX fb_record_idx ON feedback (record_id, created_at);
CREATE INDEX fb_target_idx ON feedback (target_record_id)
  WHERE target_record_id IS NOT NULL;
```

Efecto: `useful` cuenta corroboraciones (curador puede promover a
`backed`/`verified` con umbral, p.ej. 2 feedbacks distintos);
`contradicts` genera relation `contradicts` + transición a `disputed`
del record fuente (el target NO cambia: lo reconcilia el curador).
La relación no se duplica: índice único
`record_relations (from_id, to_id, kind)` (migración 003) + chequeo
previo en la transacción.

## 8b. `review_items` — cola de revisión humana (D13)

```sql
CREATE TYPE review_kind AS ENUM
  ('promotion', 'contradiction', 'duplicate', 'low_confidence', 'type');
CREATE TYPE review_status AS ENUM ('pending', 'accepted', 'dismissed');

CREATE TABLE review_items (
  id          uuid PRIMARY KEY,
  kind        review_kind NOT NULL,
  status      review_status NOT NULL DEFAULT 'pending',
  record_ids  uuid[] NOT NULL,          -- records involucrados
  payload     jsonb NOT NULL,           -- evidencia: dictamen, confianza,
                                        -- textos cortos, candidatas
  confidence  numeric,                  -- confianza del dictamen Jev
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text,                     -- 'human:...' | agent_id
  resolution_note text                  -- migración 003 (H5)
);
CREATE INDEX review_pending_idx ON review_items (created_at)
  WHERE status = 'pending';
```

Contrato de `payload` (jsonb, fijado en H5 — ver `mcp-contract.md`):
`resumen` obligatorio (texto corto para UI/agente); `evidencia` y
`accion_sugerida` opcionales. `confidence` se serializa como número
(PG lo devuelve string).

- El curador encola acá todo dictamen de confianza media/baja y toda
  promoción que quiera escalarse (D13).
- Resolución: `resolve_review` (MCP) o desde la UI; `accepted`/
  `dismissed` nunca borran el item (histórico).
- La UI (D11) muestra los `pending` en el inicio; los agentes ven la
  cola vía `review_queue`.

## 9. Capa 3 — `topic_tracks` (D7)

```sql
CREATE TABLE topic_tracks (
  id         uuid PRIMARY KEY,
  title      text NOT NULL,
  summary    text NOT NULL,
  narrative  text NOT NULL,
  embedding  vector(384),               -- usado por la consolidación incremental (searchTracks) y re-embedeado en cada update
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- máximo ~20 tracks: enforce en aplicación (conteo al crear)
```

Evidencia track→record en tabla aparte (FKs limpias, sin polymorphic
from/to):

```sql
CREATE TABLE track_evidence (
  track_id uuid NOT NULL REFERENCES topic_tracks(id),
  record_id uuid NOT NULL REFERENCES records(id),
  PRIMARY KEY (track_id, record_id)
);
```

## 10. Capa 4 — `profile` (D7)

```sql
CREATE TABLE profile (
  id         int PRIMARY KEY DEFAULT 1 CHECK (id = 1),  -- singleton
  content    text NOT NULL,
  version    int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE profile_history (
  id         uuid PRIMARY KEY,
  profile_id int NOT NULL REFERENCES profile(id),
  content    text NOT NULL,
  version    int NOT NULL,
  valid      boolean NOT NULL,          -- false si falló validación
  created_at timestamptz NOT NULL DEFAULT now()
);
```

Restore si la validación falla (D7): la corrida del curador escribe una
nueva versión; si no valida, se marca `valid=false` y queda la anterior.

## 10b. `index_meta` — identidad del índice de embeddings (review A1)

```sql
CREATE TABLE index_meta (
  id         int PRIMARY KEY DEFAULT 1 CHECK (id = 1),  -- singleton
  model_id   text NOT NULL,
  dim        int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

- Se sella con el modelo/proveedor en la primera escritura (migración
  002). `config.embedding`, el provider activo y `index_meta` deben
  matchear; si no, `embedding_mismatch` fail-loud. Cierra el hueco A1:
  cambiar a otro modelo de la misma dimensión ya no pasa desapercibido.

## 11. Búsqueda híbrida (D5) — forma de la query

RRF en SQL (k=60, como NapMem):

```sql
WITH vec AS (
  SELECT id, row_number() OVER (ORDER BY embedding <=> $1) AS r
  FROM records
  WHERE state NOT IN ('debunked', 'superseded') /* + filtros tipos/estados */
  LIMIT 50
),
kw AS (
  SELECT id, row_number() OVER (ORDER BY tsv_rank DESC) AS r
  FROM records_ts_rank($1)  -- ts_rank sobre tsv_fold + tsquery plegado (006)
  WHERE state NOT IN ('debunked', 'superseded')
  LIMIT 50
)
SELECT r.id, sum(1.0 / (60 + coalesce(v.r, 999) + coalesce(k.r, 999))) AS score
FROM vec v FULL JOIN kw k USING (id)
GROUP BY r.id ORDER BY score DESC LIMIT $2;
```

(El `LIMIT 50` por rama es recorte de canditados; se ajusta con datos.)

## Decisiones de revisión (aceptadas)

0. **Detalle de implementación (descubierto en H1)**: el literal
   `'simple'` resuelve a la overload *stable* de `to_tsvector` y
   `array_to_string` también es *stable* (collation); para columnas
   generadas hace falta `'simple'::regconfig` y un wrapper
   `amh_join_keywords(text[])` declarado `IMMUTABLE` (seguro: solo
   concatena con separador fijo).
1. **Índice vectorial: HNSW** (`m=16, ef_construction=64`) sobre
   `vector_cosine_ops` en `records` y `raw_entries`. (IVFFlat descartado.)
2. **Keywords: array libre** de texto en v1; el curador puede
   normalizarlas después (sin vocabulario controlado inicial).
3. **`agent_id`/`session_id` opcionales** en `raw_entries` (permiten
   replay de sesión sin identidad).

## Pendientes menores

- ~~`records_ts_rank($1)`: pseudofunción del ejemplo de la sección
  11~~ — resuelto en H4: la implementación usa `ts_rank(tsv,
  plainto_tsquery('simple'::regconfig, $2))` inline en la rama FTS de
  `searchRecords`/`searchRaw` (sin función SQL adicional).
- `schema_migrations` lleva `checksum` sha256 por migración (review
  M9): el runner falla con `MigrationChecksumError` si una migración
  ya aplicada cambia.
- El build copia `src/db/migrations` → `dist/db/migrations` y el runner
  resuelve `./migrations` relativo a su módulo (funciona en dev y
  build).