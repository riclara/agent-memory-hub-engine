# Contrato de herramientas MCP — Agent Memory Hub Engine

> Materializa D10 de `diseno.md`. Convenciones:
> - IDs son UUID (v4) tal como se guardan en el schema.
> - Toda escritura exige identidad del agente: el hub conoce al cliente
>   por la conexión MCP; si el cliente no se identifica, se usa
>   `anonymous` (configurable).
> - Errores: toda respuesta de error trae `{ error: { code, message } }`.
>   Incluye **tipos incorrectos** (p.ej. `texto: 123`, `limite: "5"`) y
>   campos obligatorios ausentes: el borde MCP valida contra el schema de
>   `tools/list` y devuelve este formato, nunca el `-32602` del SDK.
> - `tools/list` publica un `inputSchema` (JSON Schema draft-7) con
>   `type`, `enum` y `required` reales por campo: los agentes/LLMs ven
>   exactamente qué mandar. Ningún mensaje de error usa otro formato.

## Códigos de error (comunes)

| code | cuándo |
|---|---|
| `not_found` | id inexistente |
| `validation` | input inválido (tipo desconocido, texto vacío, etc.) |
| `invalid_transition` | transición de estado no permitida (ver matriz) |
| `embedding_mismatch` | modelo de embeddings ≠ modelo con el que se indexó (D4) |
| `curator_unavailable` | `run_curator` sin URL de curador configurada o endpoint caído |
| `curator_busy` | `run_curator` mientras **otra** corrida está en vuelo (cron o otro agente). El candado es el índice parcial `jobs_una_corrida_curate` (013); nunca se solapan dos corridas |
| `curator_timeout` | `run_curator` excedió su timeout (`timeout_ms`); la corrida se abortó de verdad y el job queda `failed` |
| `internal` | error inesperado |

## Matriz de transiciones de estado (D9)

| desde \ hacia | learning | backed | verified | disputed | superseded | debunked |
|---|---|---|---|---|---|---|
| `learning`   | — | ✅ | ✅ | ✅ | ✅ | ✅ |
| `backed`     | ✅ | — | ✅ | ✅ | ✅ | ✅ |
| `verified`   | ✅ | ✅ | — | ✅ | ✅ | ✅ |
| `disputed`   | ✅ | ✅ | ✅ | — | ✅ | ✅ |
| `superseded` | ✅* | ✅* | ✅* | ✅* | — | ✅ |
| `debunked`   | ✅* | ✅* | ✅* | ✅* | ✅* | — |

\* Reactivación desde `debunked`/`superseded` exige `justificacion` no vacía y
queda auditada en `record_state_changes`. El resto de transiciones también se
audita (actor + justificación).

`superseded` (v0.5.0, gap 2.3) = **viejo** (reemplazado por un record más
nuevo), distinto de `debunked` = **falso**. Ambos se excluyen del retrieve por
defecto y se consultan con el filtro `estados` o con `as_of`.

---

## Escritura

### `remember`
Crea un record curado directamente (estado inicial `learning`).

**Input**
```json
{
  "texto": "string, obligatorio, markdown permitido",
  "tipo": "fact|event|instruction|preference|decision|link, OBLIGATORIO",
  "keywords": ["string"],
  "fuente": "string opcional (url, archivo, sesión...)"
}
```

> `remember.tipo` es obligatorio tanto en el `inputSchema` (required del
> contrato machine-readable) como en `MemoryService` (review post-fix P2):
> omitirlo devuelve `{ error: { code: "validation" } }` en el borde MCP.

**Output**
```json
{
  "id": "uuid",
  "tipo": "fact",
  "estado": "learning",
  "duplicados_posibles": [
    { "id": "uuid", "similitud": 0.94, "texto_corto": "..." }
  ]
}
```

- Dedupe lite (NapMem): si existe un record con similitud coseno
  ≥ **remember_threshold**, se retorna en `duplicados_posibles` pero el
  record **se crea igual**. El agente puede luego `update_record` en vez
  de duplicar.
- **Similitud pura, sin exigir keywords** (recalibrado dic 2026, dogfood):
  antes se exigía además solape exacto de keywords y umbral 0.92; con el
  modelo real (MiniLM multilingual) las paráfrasis equivalentes miden
  ~0.6 y el dedupe nunca disparaba. Medición (12 pares por clase,
  reproducible con `npm run calibrate -- --samples docs/calibration-samples.jsonl`):
  paráfrasis del mismo hecho **0.44–0.88** (mediana 0.69); hechos
  distintos cross-domain **−0.14–0.11**; hechos distintos **del mismo
  dominio** (hard negatives, p. ej. mismo texto con otro puerto/cron)
  **0.42–0.95**. Por eso 0.5 es un **aviso advisory** (recall 8/12 en
  esta muestra), no un clasificador: el record se crea siempre. Misma
  decisión que P0-4 en el curador.
- Umbrales configurables en `config.dedupe` (`remember_threshold` para
  la escritura, `candidate_threshold` para las candidatas del curador;
  defaults 0.5 / 0.45).
- `fuente` se persiste en `records.source` (review A2).

### `capture`
Vuelcado barato a la capa raw; lo destila el curador (D6/D10).

**Input**
```json
{
  "texto": "string, obligatorio",
  "fuente": "string opcional (origen libre → raw_entries.origin)",
  "source": "capture|session|manual (opcional, default capture → raw_entries.source)",
  "session_id": "string opcional"
}
```

**Output**
```json
{ "id": "uuid", "capa": "raw" }
```

`source` es el tipo de captura; `fuente` es el origen libre (review
A3: antes se sobrecargaba la misma columna).

### `update_record`
Edita contenido/metadata. **No cambia el estado** (eso es `set_state`).
Re-vectoriza solo si cambió el texto; un no-op real (mismos valores)
no toca `updated_at` (review M3). v1: sobrescribe sin historial de
diffs (auditar ediciones de texto = fase 2).

**Input**
```json
{
  "id": "uuid",
  "texto": "string opcional",
  "tipo": "record_type opcional",
  "keywords": ["string"] 
}
```

**Output**
```json
{ "id": "uuid", "updated_at": "timestamptz", "changed": true }
```

### `set_state`
Cambia el estado epistémico con justificación obligatoria.

**Input**
```json
{
  "id": "uuid",
  "estado": "learning|backed|verified|disputed|superseded|debunked",
  "justificacion": "string, obligatoria, no vacía"
}
```

**Output**
```json
{ "id": "uuid", "estado_anterior": "learning", "estado": "backed" }
```

Errores: `not_found`, `invalid_transition`, `validation`.

### `feedback`
Reporta uso real de un record (bucle de confianza, D10).

**Input**
```json
{
  "id": "uuid",
  "veredicto": "useful|contradicts",
  "nota": "string opcional",
  "contradice_id": "uuid opcional (solo con veredicto=contradicts)"
}
```

**Output**
```json
{ "id": "uuid", "registrado": true }
```

Efectos inmediatos (síncronos y transaccionales; la consolidación
posterior es del curador):
- `useful` → fila en `feedback`; el curador puede promover a
  `backed`/`verified` según umbral de corroboraciones distintas.
  `useful` con `contradice_id` → `validation` (no se descarta en
  silencio).
- `contradicts` **con** `contradice_id` → fila en `feedback` (con
  `target_record_id`) + relación `contradicts` (no se duplica si ya
  existe) + transición automática del record fuente a `disputed`
  (auditada, actor=`feedback`, justificación=`nota` o
  `feedback:contradicts`). El target NO cambia de estado: la
  reconciliación la hace el curador. Todo en una transacción; el
  estado de origen se lee DENTRO de la transacción (dos feedbacks
  concurrentes no auditan desde un snapshot viejo).
- `contradicts` **sin** `contradice_id` → fila en `feedback` +
  transición a `disputed` + item en `review_items` (`kind=
  "contradiction"`) para que el curador/humano enlace la otra cara
  (D13: nada se pierde). Si ya existe un item `contradiction`
  **pendiente** para el mismo record, no se duplica (dedupe).
- Feedback repetido se permite (es señal); la relación `contradicts`
  no se duplica.
- Ids (record, contradice_id, review item) con formato inválido →
  `validation`, nunca `internal`.

---

## Lectura

### `search`
Búsqueda híbrida (pgvector + FTS, RRF k=60, D5).

> **Nota (P2-9, QA dic2026):** una query sin tokens de contenido — vacía,
> solo whitespace, o compuesta únicamente de stopwords/puntuación según
> `buildFtsTsquery` — devuelve `hits: []` sin llamar al embedder ni escanear
> el índice. Esto incluye el caso extremo de un record cuyo texto sea
> exactamente una stopword (p. ej. `"que"`): la query no matchea y el
> resultado es vacío por contrato, no un fallback semántico.

**Input**
```json
{
  "query": "string, obligatoria",
  "capa": "records|raw|all",        // default "records"
  "tipos": ["record_type"],          // solo aplica a capa records
  "estados": ["record_state"],       // default: todos menos debunked y superseded
  "as_of": "ISO 8601 opcional",      // v0.5.0: estado válido en ese instante (event-time)
  "limite": 10                       // default 10, máx 50
}
```

**Output**
```json
{
  "hits": [
    {
      "id": "uuid",
      "capa": "records",
      "tipo": "decision",
      "estado": "disputed",
      "score": 0.0328,
      "origen": "ambas",            // 5d: "vec" | "fts" | "ambas"
      "rerank_score": -3.42,        // opcional: sólo con config.search.rerank
      "texto": "...",                 // completo; el agente decide
      "keywords": ["..."],
      "provenance": ["uuid-raw", ...],
      "relaciones": [
        { "kind": "contradicts", "id": "uuid", "estado": "disputed" },
        // kind ∈ supports | contradicts | supersedes | merged_into | related
        // `related` (v0.5.0) = link asociativo neutro: NO afirma verdad.
      ]
    }
  ]
}
```

- `debunked` excluido salvo que se pida explícitamente en `estados`.
- **Piso de relevancia** (dogfood dic 2026): la rama vectorial exige
  similitud ≥ `config.search.min_similarity` (default 0.3; 5d: antes era
  la constante hardcodeada `SEARCH_MIN_SIMILARITY`). Se cambia sin
  recompilar con `amh config set search '{"min_similarity":0.28}'`
  (el servicio lo re-lee por request; no requiere reiniciar el hub).
  Medición real:
  fuera de dominio 0.05–0.26 y relevantes 0.24–0.65, así que el margen es
  ~0.04: el piso filtra la mayoría del ruido, pero puede ocultar
  respuestas correctas (p. ej. una consulta relevante con coseno 0.24) y
  alguna consulta fuera de dominio puede colarse (medido: 0.331). El piso
  NO aplica a la rama FTS: un match exacto de keywords (ej. "405") entra
  igual.
- **FTS con tsquery OR construido en la app** (`buildFtsTsquery`):
  antes `plainto_tsquery` unía TODAS las palabras con `&`, así que una
  pregunta como "qué modelos puedo usar con litellm" no matcheaba nada
  por texto y el híbrido degradaba a vector-only en silencio
  (`websearch_to_tsquery` tampoco servía: también produce `&`). Ahora se
  tokenizea la consulta, se filtran stopwords ES y se unen con `|`.
- **Acentos plegados (P2-10, migración 006)**: los acentos se pliegan
  en el índice — la columna generada `tsv_fold` pasa texto y keywords
  por `amh_unaccent` (extensión `unaccent`) — y el tsquery se pliega
  en SQL con el mismo diccionario (`amh_unaccent($2)::tsquery`), así
  `search("pagina")` encuentra "página" y viceversa. Con las reglas
  default `ñ→n`: "año" y "ano" colisionan (aceptado; un diccionario
  custom queda fuera de alcance). El plegado lo hace Postgres, no la
  app: no hay divergencia JS/SQL.
- Si un hit está `disputed`, `relaciones` incluye la otra cara
  (D9: el agente ve el gap, no se elige un bando).
- Capa `all`: **grafo primero** (D10). Los hits de `records` van
  siempre primeros; `raw` solo rellena los slots que `records` no
  llenó (las ramas RRF de cada capa no están calibradas entre sí, por
  eso no se mezclan por score). Raw viene sin `tipo`/`estado`.
- `score` es RRF (k=60): **relativo, no una probabilidad 0–1**. Dos
  hits en ambas ramas al tope dan ~0.033; un hit en una rama al tope,
  ~0.016. Sirve para ordenar, no para umbrales absolutos. `score` es
  RRF relativo; `origen` (5d, aditivo) dice de qué rama salió el hit:
  `rerank_score` (opcional) aparece sólo cuando `config.search.rerank.enabled`
  está activo: es el logit crudo del cross-encoder y explica el orden (mayor =
  más relevante). Con rerank activo, `search` pide al repositorio
  `max(limite, candidates)` filas, las re-puntúa y recién ahí corta a `limite`;
  si el modelo falla, se devuelve el orden de RRF sin `rerank_score`. Medido en
  LoCoMo: R@5 50,1% → 66,7% (`docs/bench.md`).
  `vec` (solo similitud vectorial), `fts` (solo match de texto) o
  `ambas` — permite al consumidor filtrar vecinos semánticos.
- **`config.search`** (5d): `{"min_similarity": 0.3, "max_vector_only": N}`.
  `min_similarity` es el piso de la rama vectorial (0 < x ≤ 1);
  `max_vector_only` (opcional) limita cuántos hits **solo-vector**
  entran al resultado — tras ordenar por score, se conservan los N
  mejores solo-vector y todos los `fts`/`ambas` (0 = ninguno
  solo-vector; ausente = sin límite, comportamiento histórico). Se
  setea con `amh config set search '...'` (valida antes de persistir).

### `get`
Record completo + provenance descendente (NapMem: exact-fetch).

**Input**
```json
{ "id": "uuid" }
```

**Output**
```json
{
  "id": "uuid",
  "tipo": "fact",
  "estado": "backed",
  "texto": "...",
  "keywords": ["..."],
  "creado_por": "pi",
  "creado_en": "...",
  "actualizado_en": "...",
  "evidencia": [
    { "raw_id": "uuid", "texto": "...", "fuente": "...", "fecha": "..." }
  ],
  "relaciones": [
    { "kind": "supports", "id": "uuid", "tipo": "fact", "estado": "verified" }
  ],
  "historial_estados": [
    { "de": null, "a": "learning", "actor": "pi", "fecha": "..." },
    { "de": "learning", "a": "backed", "actor": "curator", "fecha": "..." }
  ],
  "feedback_resumen": { "useful": 3, "contradicts": 0 }
}
```

### `read`
Capa narrativa alta: un topic track o el profile.

**Input**
```json
{ "destino": "profile" }
```
```json
{ "destino": "track", "id": "uuid-track" }
```

**Output (track)**
```json
{
  "id": "uuid",
  "titulo": "...",
  "resumen": "...",
  "narrativa": "...",   // markdown
  "evidencia": [ { "record_id": "uuid", "tipo": "...", "estado": "..." } ],
  "actualizado_en": "..."
}
```

**Output (profile)**
```json
{
  "version": 3,
  "contenido": "...",   // markdown
  "actualizado_en": "..."
}
```

### `list_tracks`
(Complemento de `read` para navegar la capa 3.)

**Input**: `{}`

**Output**
```json
{ "tracks": [ { "id": "uuid", "titulo": "...", "resumen": "...", "actualizado_en": "..." } ] }
```

### `review_queue` (D13)
Lista los items pendientes de revisión humana (promociones, contradicciones,
duplicados, baja confianza).

**Input**
```json
{
  "estado": "pending",   // pending|accepted|dismissed; default pending
  "limite": 20           // default 20, máx 100
}
```

**Output**
```json
{
  "items": [
    {
      "id": "uuid",
      "kind": "promotion|contradiction|duplicate|low_confidence|type",
      "record_ids": ["uuid"],
      "confidence": 0.71,
      "resumen": "texto corto con la evidencia del dictamen",
      "creado_en": "..."
    }
  ],
  "pendientes_total": 5
}
```

- Orden: `created_at DESC`. `pendientes_total` es el conteo de
  pendientes **independiente del filtro** (sirve para paginar).
- `confidence` se serializa como número (PG lo devuelve string).

**Contrato de `review_items.payload`** (jsonb, obligatorio):
```json
{
  "resumen": "string obligatorio — texto corto para UI/agente",
  "evidencia": { "...": "opcional — datos crudos del dictamen" },
  "accion_sugerida": {
    "tipo": "promotion|link|merge|update|retype",
    "record_id": "uuid opcional (objetivo para link/merge/update)",
    "estado": "record_state opcional (para promotion)",
    "tipo_destino": "record_type opcional (para retype)"
  }
}
```
`resumen` es obligatorio para todo item que cree el sistema (H5/H6);
no es una convención implícita. `tipo_destino` lo agrega H6 para la
acción `retype` (cambio de tipo del record del item).

`tipo` tiene una **fuente única** en el código (`REVIEW_ACTION_TYPES` en
`memory/types.ts`): el ejecutor valida contra esa lista y la UI arma su
explicación con un mapa exhaustivo sobre ese tipo, así que agregar un tipo sin
implementarlo no compila. `update` (0.2.2) reemplaza el texto y las keywords
del record objetivo con los del record del item, re-vectoriza y une la
proveniencia; el record del item queda relacionado `merged_into`.

### `resolve_review` (D13)
Cierra un item de revisión (decisión del humano, canalizada por el agente).

**Input**
```json
{
  "id": "uuid",
  "resolucion": "accepted|dismissed",
  "nota": "string opcional"
}
```

**Output**
```json
{ "id": "uuid", "resolucion": "accepted" }
```

- `accepted`/`dismissed` marca el item (`resolved_at`,
  `resolved_by` = actor de la conexión, `resolution_note` = nota).
  Nunca se borra el item.
- **Ejecución (H6)**: si la resolución es `accepted` y el item trae
  `payload.accion_sugerida`, la acción se ejecuta **en la misma
  transacción** que la resolución (`promotion` valida la matriz D9 y
  audita con actor=`review:<actor>`; `link` crea relación `supports`;
  `merge` crea `merged_into`; `update` pisa texto/keywords del objetivo y
  re-vectoriza; `retype` exige `tipo_destino`). Si la
  acción falla, la resolución se revierte completa (el item sigue
  `pending`).
- Resolver un item ya resuelto → `validation` (no se sobrescribe una
  decisión humana sin explícitamente reabrir).
- La resolución es **atómica**: `UPDATE ... WHERE status='pending'
  RETURNING`; dos resoluciones concurrentes sobre el mismo item no
  pueden ganar ambas (la segunda recibe `validation`).

---

## Ops

### `run_curator`
Dispara una corrida del curador manualmente (el schedule ya corre solo,
D6). Bloqueante hasta terminar o con timeout configurable.

**Input**
```json
{
  "tareas": ["destilar", "reconciliar", "tracks", "profile", "estados"],
  "batch_size": 20,
  "timeout_ms": 60000
}
// todos opcionales; tareas default: todas las pendientes.
// batch_size: raws por lote del pipeline de destilación (default 20).
// timeout_ms: 0..86400000 (CURATOR_MAX_TIMEOUT_MS); 0 = sin timeout.
//   Si se omite, vale config.curator.timeout_ms (default 30 min = 1800000).
```

Notas:
- `destilar` y `reconciliar` son una **unidad indivisible** (el lote se
  destila y se reconcilia en la misma corrida); pedir una u otra corre el
  pipeline de lotes. `estados`/`tracks`/`profile` son independientes.
- **El hub sigue respondiendo durante la corrida:** los dictámenes y los
  embeddings se resuelven ANTES de abrir la transacción del lote; la tx
  solo aplica escrituras. Con `timeout_ms` podés acotar la corrida sin
  bloquear `recall`/`capture` de los demás agentes.
- Los providers se exigen según las tareas pedidas: `estados` sola no
  necesita LLM ni Jev (P1-9). Falta la URL de un provider necesario →
  `curator_unavailable`.
- Corridas concurrentes se **serializan** (lock in-process, D2): una
  segunda llamada espera a la primera; el watermark evita reprocesar.
- **Timeout cooperativo**: al vencer `timeout_ms`, la corrida se ABORTA de
  verdad (no solo responde antes al cliente): el job queda `failed` con
  `{error:{code:"curator_timeout"}}` y el watermark solo avanza en
  transacciones commiteadas — reintentar es seguro (los lotes ya
  commiteados no se re-procesan; el lote en curso revierte completo).
  Detalle en `curator.md` §"Timeout cooperativo". El timer arranca tras
  adquirir el lock de corrida (la espera de otra corrida no cuenta).
  Nota: un `embed()` ya en curso termina aunque el timeout haya
  disparado (transformers.js no acepta abort).

**Output**
```json
{
  "job_id": "uuid",
  "resumen": {
    "raw_procesados": 12,
    "records_creados": 5,
    "records_actualizados": 2,
    "transiciones_estado": 3,
    "tracks_actualizados": 1,
    "profile_refrescado": true,
    "review_items_creados": 2
  }
}
```

`review_items_creados` cuenta los items que el dictamen de confianza
media/baja encoló para revisión humana (D13). `transiciones_estado`
cuenta solo transiciones **realmente aplicadas** (P1-5).

Errores: `curator_unavailable`, `validation`, `embedding_mismatch`
(D4: el índice no matchea el provider/config).

---

## Notas de implementación

1. **Transporte** (implementado en H8, `src/mcp/`): **Streamable HTTP**
   en `/mcp`, en el mismo proceso que la UI (D2), con el transporte
   Web-Standard del SDK oficial (`WebStandardStreamableHTTPServerTransport`).
   Modo stateful: cada `initialize` abre una sesión (`Mcp-Session-Id`);
   las sesiones inactivas se podan (`server.maxSessions`). Auth bearer:
   el token maestro (`config.server.token`) **o** cualquiera de los
   tokens MCP (`config.server.mcp_tokens`, re-leídos por request);
   esquema case-insensitive. **Sin auth el bind se fuerza a
   127.0.0.1** (`resolveUiBind`, compartido con la UI); con bind
   expuesto, `/mcp` exige credencial aunque no haya tokens.
   `run_curator` bloquea hasta terminar, con timeout configurable
   (`config.curator.timeout_ms`) y cancelación cooperativa
   (`/ui/config/curate/cancel`).
5. **`instructions` del servidor**: el `initialize` expone las reglas de
   uso de la memoria, **generadas desde el contrato** (`src/mcp/agent-rules.ts`:
   tools y enums reales de `tools.ts`/`types.ts`). Claude Code y Codex las
   inyectan al modelo; pi no, por eso existe el mismo generador como
   `amh memory-file` (archivo) y como guía en `/ui/estado`.
2. **Identidad**: el `actor` de cada conexión es el `clientInfo.name`
   que declara el cliente MCP (se lee tras el `initialize`); se usa para
   `creado_por`, `actor` en auditoría y `agent_id` en raw/feedback. Si el
   cliente no se identifica, `anonymous`.
3. **Embeddings**: todas las escrituras de texto vectorizan vía
   `EmbeddingProvider` (D4) antes de insertar; si la validación
   modelo/dim falla, todo write devuelve `embedding_mismatch`
   (fail loud, nunca escribir sin índice consistente).
4. **`search` en capa `raw`** es el fallback de Hex (D10): grafo
   primero, evidencia cruda para descubrir.