# Contrato del curador — Agent Memory Hub Engine

> Materializa D6, D9, D12. El curador no es un solo prompt: es un
> **pipeline por etapas** que alterna dos providers (D12):
> - `DecisionProvider` (Jev): decisiones tipadas + confianza calibrada.
> - `CuratorLLMProvider` (LLM local, OpenAI-compatible): solo generativo.
>
> Se dispara por schedule (`config.schedule`, con un cron APARTE para las
> tareas narrativas en `config.schedule.narrative`) o manualmente vía
> `run_curator` (D10). Cada corrida es un job en la tabla `jobs`
> (idempotente por watermark, reintentos seguros); el job registra en su
> payload qué `tareas` pidió.
>
> **H9**: los providers y el horario se configuran desde `/ui/config`.
> `config.curator.api_key` / `config.decision.api_key` (opcionales) se
> envían como `Authorization: Bearer` a los endpoints. El scheduler
> re-lee `config.schedule` en cada tick (30 s), así que activar,
> desactivar o cambiar el cron aplica **sin reiniciar** el hub.

## Pipeline de una corrida

```
Bucle por lote de raws (≤ batch_chars), hasta el watermark o el deadline:
  1. ingest        → leer raw_entries nuevos (hasta watermark)
  2. 4a extracción → CuratorLLM: raw → records candidatos SIN ver la memoria
  3. 4b grounding  → CuratorLLM: candidato vs contexto dirigido → store/skip/merge/update
  4. dictamen      → Jev: los no cortocircuitados, vs el record más similar
                    (dup/contradicción/corroboración/supersede) → estados + revisión
  5. aplicar       → FASE 1 preparar (sin tx) + FASE 2 tx corta (insert/link/estado/watermark)
Post-corrida (solo si hay records nuevos desde la última vez):
  6. estados       → promover backed/verified por corroboración
  7. tracks        → CuratorLLM: consolidación INCREMENTAL de los records
                    nuevos contra su vecindario dirigido (update/create/skip)
  8. profile       → CuratorLLM: revisa el profile desde los tracks + records
                    frescos (budget + validación)
```

Las etapas 7 y 8 solo corren si hay records nuevos desde la última
corrida de tracks/profile (triggers estilo NapMem, pero evaluados en
batch, no en vivo). La etapa 7 es **incremental**: procesa solo los records
posteriores al checkpoint (`last_tracks_at`), con el mismo patrón de contexto
dirigido que el 4b (dic 2026, v0.4.3): cada record se juzga contra sus tracks
más relevantes y el dictamen es una edición localizada, no una reescritura
monolítica. El profile (etapa 8) se revisa a partir de la **capa de tracks**
(no de los records crudos), acotado por presupuesto de largo.

---

## Etapa 2 — Candidatas (sin LLM, solo SQL + embeddings)

- **Posibles duplicados**: para cada raw nuevo, top-K records por
  coseno ≥ `dedupe.candidate_threshold` (default 0.85 — más laxo que
  el 0.92 de `remember`, que es para escribir; acá el juez es Jev).
- **Posibles contradicciones**: records nuevos/recientes contra los
  top-K por similitud (las contradicciones son semanticamente
  cercanas pero opuestas — el embedding las propone, Jev dictamina).
- **Corroboraciones**: records con `feedback.useful` pendiente de
  consolidar → candidatos a promoción.

## Etapa 3 — Dictamen (DecisionProvider / Jev)

`config.decision.provider = jev | typesafe | systemone` usa el **contrato
real de TypeSafe System One** (`POST /v1/systemone`):

```json
{
  "model": "jev-latest",
  "state": { "afirmacion_a": "...", "afirmacion_b": "..." },
  "questions": {
    "duplicate": { "type": "noul", "instructions": "¿Son duplicados?" },
    "action": {
      "type": "choice",
      "instructions": "¿Qué acción corresponde?",
      "criteria": { "skip": "...", "update": "...", "merge": "...", "store": "..." }
    }
  }
}
```

Respuesta: `{answers: {duplicate: {noul: 0.99}, action: {choice: "merge",
confidence: 0.9}}, model, usage}`. Mapeo a `Decision`: `noul` es la
probabilidad de “sí” → `yes = noul >= 0.5`, `confidence = noul`; la
pregunta `type` usa un `choice` con los 6 record types.

Cualquier **otro** `provider` usa el contrato legacy
`POST {question}` → `{yes, confidence, action?, type?}` (para
implementaciones propias; ver `HttpDecisionProvider`). `model` se ignora
en el legacy.

La URL de TypeSafe también se normaliza: base → `/v1/systemone`,
`.../v1` → `/v1/systemone`, endpoint completo se respeta. Lo mismo para
el LLM: base → `/v1/chat/completions`.

Por cada par candidato, una pregunta tipada. Salidas esperadas:

| Pregunta | Salida | Acciones |
|---|---|---|
| ¿dup? | `{duplicate: bool, action: store\|skip\|update\|merge, confidence}` | skip → no crear; merge/update → `merged_into` + provenance unida |
| ¿contradiction? | `{contradicts: bool, confidence}` | alto → relación `contradicts` + ambos a `disputed` |
| ¿supersede? | `{supersedes: bool, confidence}` | alto → el nuevo entra y el existente a `superseded` + relación `supersedes` (opción 2, dic 2026; estado `superseded` desde gap 2.3) |
| ¿corroboration? | `{corroborates: bool, confidence}` | alto → suma corroboración (etapa 6) |
| ¿tipo? | `{type: record_type, confidence}` | para records destilados sin tipo claro |

**Contexto temporal (fix dogfood dic 2026):** el par viaja con las fechas
de cada lado (`aFecha`/`bFecha`, YYYY-MM-DD): la fecha del raw más reciente
que cita el destilado para el lado nuevo, y `records.created_at` para el
existente. Van como `*_fecha` en el `state` del request TypeSafe, y la
instrucción de contradicción incluye la regla de **evolución temporal**:
cuando las afirmaciones describen momentos distintos (una versión
reemplaza a otra, rollback → re-adopción, decisión revisada más tarde),
eso es evolución, NO contradicción → responde no. Sin esto, las
progresiones de un corpus que evoluciona («estado tras el rollback» vs
«versión nueva adoptada») se dictaminaban como contradicción y llenaban
la cola de revisión humana (banda media → `review_items`). Campos
opcionales: sin fechas, el state manda `null` (contrato backward-
compatible).

**Supersede (opción 2, dic 2026):** cuando la contradicción NO dispara
(confianza baja: el par es evolución temporal o señales distintas), se
pregunta si el record nuevo **reemplaza** al existente (versión posterior,
decisión tomada después, estado actualizado). Con confianza alta se aplica
la misma semántica que la resolución humana «keep» de una contradicción
(`review-actions`): el nuevo entra como record (`learning`) y el existente
pasa a `superseded` con relación `supersedes` — el estado viejo deja de
aparecer como vigente (excluido de `findSimilarRecords`/búsqueda) y el
linaje queda visible en `/ui/records/:id`. Nada se borra: el histórico
queda en `superseded` y el dictamen se audita en `curator_decisions`
(migración 013 amplía el CHECK constraint). Sin confianza alta, los dos
records conviven (comportamiento previo) y ningún supersede genera
trabajo humano.

**Auditoría (P2-8):** cada dictamen del DecisionProvider —incluido el
`skip` de confianza alta— queda en `curator_decisions` (migración 005):
la pregunta, la respuesta completa, la confianza y el contexto
(job/raw_ids/record_ids), insertado dentro de la misma transacción que
aplica la acción.

**Umbrales de confianza** (`config.decision.thresholds`):
- `confidence ≥ high` → acción autónoma (se aplica y se audita,
  actor=`curator:decision`). Incluye promoción de estado hasta
  `verified` (D13: el curador puede verificar solo con confianza alta).
- `low ≤ confidence < high` → **cola de revisión** (`review_items`,
  D13): se conserva la candidata con su evidencia y confianza; nunca
  se borra ni se aplica en silencio.
- `confidence < low` → se ignora el par **solo si** no hay otra señal
  relevante; si el par involucra contradicción posible, igual va a
  revisión (preferimos ruido revisable a perder una contradicción).

## Etapa 4 — Destilación progresiva (CuratorLLM): 4a extracción + 4b grounding

Dic 2026 (v0.4.0): la destilación pasó de una sola pasada —que veía TODA la
memoria vía `existing`, un contexto que crecía sin cota y dominaba el prompt
(se midieron grupos de 29–41 KB de `existing` vs 24 KB de raws)— a **dos
etapas con contexto dirigido por candidato**.

### 4a — Extracción (sin memoria)

El LLM recibe SOLO el lote de raws (no la memoria) y los convierte en records
candidatos tipados:

```json
{
  "records": [
    { "texto": "...", "tipo": "fact|event|instruction|preference|decision|link",
      "keywords": ["..."], "raw_ids": ["uuid", "..."] }
  ]
}
```

Reglas del prompt:
- Prohibido inventar: todo record debe citar `raw_ids` reales del lote.
- Preferir menos records mejores: lista vacía si nada es memorable.
- Texto en el idioma original del material (mixto es/en, D3).

La extracción **no ve la memoria**, así que no propone acciones: todo
candidato sale con `accion: "store"` y `target_id: null`. El matching contra
lo ya curado lo hace 4b.

### 4b — Grounding (contexto dirigido)

Los candidatos se agrupan por provenance (los del mismo raw comparten
vecindario) y cada grupo recibe un **contexto dirigido**: por candidato, sus
3 vecinos más relevantes (búsqueda híbrida con piso
`grounding_min_similarity` = 0.5), unión deduplicada con texto COMPLETO,
acotada por `grounding_chars` (12 000) y un tope de 12 records. El contexto
es **dirigido por ítem**: acotado por N (cantidad de records), no por el
tamaño de la memoria — ésa es la diferencia con el `existing` viejo. Sólo
entran hits con componente vectorial (`origen ≠ "fts"`; los sólo-FTS son
ruido léxico medido).

El LLM decide por candidato (una decisión por índice):

```json
{ "decisiones": [ { "indice": 0, "accion": "store|skip|merge|update", "target_id": null } ] }
```

- Hecho NUEVO (no se parece a ninguno del contexto) → `store`, target `null`.
- Hecho CUBIERTO por un record del contexto → `skip` con su id.
- Hecho que EXTIENDE o CORRIGE a uno → `merge` (o `update` si lo reemplaza).
- **Endurecimiento (dic 2026):** si un candidato dice lo MISMO que un record
  del contexto (aunque cambie las palabras o sume un detalle menor) → `skip`
  o `merge`, NO re-guardar. Hechos relacionados pero DISTINTOS (otro
  dispositivo, versión o decisión) sí son nuevos → `store`.
- `target_id` siempre debe ser un id que figura en el contexto. El pipeline lo
  re-valida: un `target_id` que no esté ahí degrada a `store` (prohibido
  inventar ids).

**Fast-path:** sin vecinos sobre el piso no hay nada que juzgar → los
candidatos pasan tal cual (`store`) sin llamada al LLM.

### Reintentos ante errores de red transitorios

Las llamadas al LLM (`postJson`) reintentan ante errores transitorios —
`UND_ERR_SOCKET`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`,
`ECONNRESET`, `EPIPE` — y HTTP 502/503/504: hasta 3 intentos con backoff
exponencial (500 ms · 2^(n-1)), abortables (si la corrida se cancela durante
el backoff, no se relanza un intento nuevo). Cubre el `UND_ERR_SOCKET` que
producían las conexiones keep-alive que el proxy cerraba en idle: mitigado en
el cliente (reintentos) y en el servidor (LiteLLM `--keepalive_timeout` subido
de 5 s a 90 s).

Los records destilados entran como `learning` (D9). El hint de 4b
(`skip`/`merge`/`update` con target válido) cortocircuita la aplicación; el
resto pasa por el dictamen de la etapa 3 (Jev) contra el record más similar
antes de insertarse.

## Etapa 6 — Transiciones de estado (mixta)

- Contabiliza corroboraciones distintas (feedback + dictámenes Jev).
- Regla propuesta (configurable):
  - ≥2 corroboraciones distintas → `backed`.
  - Dictamen de corroboración con `confidence ≥ high` → `verified`
    (el curador puede promover solo; toda promoción queda auditada y
    es visible en la UI/`review_queue` como historial).
- Toda transición escribe `record_state_changes` con actor=`curator`
  y justificación derivada del dictamen.

## Etapas 7–8 — Tracks y profile (CuratorLLM)

- **Gate narrativo (P2-11)**: la capa narrativa usa
  `learning|backed|verified` (`CURATOR_NARRATIVE_STATES` en
  `CuratorStore.listRecordsForCurator`); **`disputed`, `superseded` y
  `debunked` quedan fuera** — un record en disputa o viejo no se afirma. `learning` sigue
  incluido (es el estado normal de alta) pero se manda al LLM con su
  `state` y el prompt lo instruye como **tentativo**: no presentarlo
  como hecho verificado; ante conflicto entre records, reflejar la
  duda sin elegir bando. Un gate estricto (`backed|verified`) queda
  para cuando haya datos promovidos (el parámetro `estados` de
  `CuratorStore.listRecordsForCurator` ya lo habilita; sin config nueva).
  **Limitación conocida**: un profile generado *antes* del gate puede
  conservar contenido derivado de `disputed` (se pasa como
  `profile_actual` al refresh y el LLM lo conserva, ahora marcado
  ⚠️); no se re-ingiere como evidencia (ni en records ni en
  `track_evidence`). Se extingue con un reset/rebuild del profile
  (regenerar solo no basta: el `profile_actual` viejo se pasa al
  refresh y el LLM conserva el contenido; evidencia: el rebuild de
  dic 2026 en el data dir real).

### Tracks — consolidación incremental (v0.4.3)

Dic 2026: la consolidación monolítica (hasta 100 records + los 20 tracks en
una sola llamada; payloads medidos de 50–85 KB) superaba el timeout HTTP de
180 s con un reasoning model (medido: 56–86 s típico, >180 s en la corrida
real de narrativas) y, además, reescribía toda la capa narrativa en cada
corruida. Ahora sigue el mismo patrón que la destilación 4a/4b, basado en
NapMem (checkpoint incremental + ediciones localizadas), Letta/MemGPT
(revisión de bloques acotada), AWS Bedrock AgentCore (plegar al recap
existente sin reescribir lo viejo) y Mem0 (dictamen ADD/UPDATE/NOOP):

- **Tanda**: solo los records **posteriores al checkpoint**
  (`last_tracks_at` = el `updated_at` MÁS NUEVO del lote procesado, no
  `now()`), cap **60** por corrida (`TRACKS_BATCH`). Sin checkpoint
  (cold start) entran los 100 más recientes. El cap se mide sobre
  `updated_at`: si cortó, la próxima corrida retoma exacto (expansión de
  empates en el borde, determinista). Los records creados DURANTE la
  corrida son más nuevos que el checkpoint → los toma la próxima.
- **Contexto dirigido por record**: cada record busca sus **2 tracks** más
  relevantes (`searchTracks`, top-K por embedding con piso
  `grounding_min_similarity` = 0.5), unión deduplicada con tope **8 tracks**
  y presupuesto de caracteres. Un track sin embedding nunca entra en un
  contexto (la búsqueda es solo-vector).
- **Agrupación por vecindario**: los records que comparten tracks se juzgan
  en una sola llamada (mismo vecindario = mismo tema); el resto agrupa por
  contexto vacío (solo `create`/`skip`).
- **Trozado** (`TRACKS_GRUPO_MAX` = 25): un grupo gigante (medido: cold
  start sin tracks —103 records en el grupo de contexto vacío—) produce una
  sola llamada que supera el timeout HTTP. Los grupos se trocean en chunks
  de ≤25 records (~10 KB de payload → llamadas de 15-60 s), procesados en
  orden ASC por record (el checkpoint es un timestamp único y necesita
  contigüidad).
- **Dictamen localizado** (`groundTracks`): por record, `update` (extiende la
  narrativa de un track del contexto), `create` (tema nuevo) o `skip`.
  El pipeline valida: `track_id` fuera del contexto degrada a `skip`
  (prohibido inventar ids, igual que 4b); narrativa inválida o sobre 4000
  caracteres conserva la versión previa.
- **Budget duro**: ≤20 topic tracks (`MAX_TRACKS`); los `create` excedentes
  se descartan (no se borran tracks; archivo = fase 2).
- **Evidencia**: la evidencia de un track actualizado queda con lo que el LLM
  **sí juzgó** (los records del grupo dictaminados como evidencia de ese
  update), fusionada con la evidencia previa de records **fuera de la tanda**
  (lo que el LLM no vio no se puede quitar). `updateTrack` **re-embedea** la
  narrativa actualizada (antes dejaba el embedding viejo: bug latente que la
  búsqueda dirigida habría degradado tras cada actualización).
- **Resiliencia**: un chunk que agota los reintentos de `chatJson` detiene
  la etapa: se loguea (`tracks: chunk N/M falló`), el checkpoint retrocede
  a 1 ms debajo del chunk fallido y la corrida sigue (profile/jobs). El
  checkpoint NUNCA avanza sobre trabajo no hecho; el reintento es seguro
  (los updates fusionan evidencia y los tracks creados entran al contexto
  de la próxima tanda → no se duplican).

### Profile — revisión desde la capa de tracks (v0.4.3)

El profile se revisa a partir de los **tracks existentes** (la capa media de
consolidación) + los 50 records más recientes, bajo presupuesto de largo
(`PROFILE_MAX_CHARS` = 8000). El prompt instruye **revisar, no regenerar**:
el contenido vigente se conserva y se integra lo nuevo, e impone el límite de
largo como DURO (medido: sin el límite duro el modelo escribió 8889/8000
chars y la versión se descartó; ahora escribe ~5.8k). Si la salida no
valida (longitud/formato), se descarta y queda la versión anterior
(`profile_history.valid=false`, D7/schema §10).

**Presupuesto de la evidencia (dic 2026, 2ª incidencia)**: la latencia del
LLM crece superlineal con el prompt y `refreshProfile` era el único paso del
curador **sin acotar** — su payload crecía con la memoria (profile actual +
TODOS los tracks + 50 records ≈ 40–50 KB) y el timeout HTTP caía exacto
(medido: `curador LLM: timeout HTTP` a los 180 s justos después del
checkpoint de tracks). La evidencia ahora se recorta por
`config.curator.batch_chars` (default 24000, menos el largo del
`profile_actual`, piso 4000): entran primero los **tracks** (el profile se
revisa a partir de la capa media) y después los records con lo que quede;
ambas listas están ordenadas `updated_at DESC`, así que lo que se descarta
es lo más viejo (el `profile_actual` conserva ese contexto de largo plazo).
Cuando se recorta se loguea cuántos tracks/records se descartaron.

**Trigger**: se refresca si hay records nuevos desde `last_profile_at` **o**
si los tracks se movieron después de la última pasada de profile (la capa
media cambió → el profile conviene revisarla).

## Jobs y operación

- `jobs.kind=curate`: el job registra la corrida (status/error);
  el **watermark vive en `curator_state`** (clave `watermark`, valor
  compuesto `{at, id}`), no en `jobs.payload` — es estado del pipeline
  compartido por corridas manuales y scheduler (schema §3b). Procesa solo
  raws posteriores al watermark; al terminar lo avanza **dentro de la
  misma transacción** que consolida el lote.
- `jobs.kind=reindex`: re-vectoriza todo (cambio de modelo de
  embeddings, D4). Bloquea escrituras durante su corrida.
- `jobs.kind=validate`: valida configuración (modelo/dim vs data, D4;
  URLs de providers) — corre al arrancar el hub.
- Reintentos: job `failed` se puede reintentar (`amh curate` o el
  scheduler); la idempotencia por watermark + dictámenes auditados evita
  doble procesamiento.
- Si un provider cae a mitad de corrida: la corrida queda `failed` con
  error; lo hecho hasta el watermark es consistente (raws no se
  pierden, se reintentan).
- **Pipeline en dos fases (deuda de escala):** cada lote corre en dos
  pasos separados a propósito, porque PGlite serializa TODAS las queries
  con un único mutex (una sola conexión por proceso):
  1. **Fase 1 — sin transacción:** `distill` + lecturas + dictámenes del
     `DecisionProvider` + embeddings. Acá vive todo el I/O de red (que
     puede tardar segundos por llamada).
  2. **Fase 2 — una tx corta:** solo escrituras (records, relaciones,
     provenance, auditoría, review items) + avance del watermark.

  Motivo medido: con los dictámenes dentro de la tx, un `SELECT 1`
  externo esperaba **906 ms** con una tx abierta 1 s — el hub entero
  quedaba congelado mientras el curador consultaba al LLM. Con la fase 1
  afuera, el hub responde durante toda la corrida. Trade-off asumido: las
  lecturas de la fase 1 quedan fuera de la tx, así que un agente puede
  escribir entre medio; la fase 2 lo re-valida (`transitionTo` re-lee el
  estado actual; un target de `update`/`merge` desaparecido degrada a un
  insert simple). La atomicidad por lote no cambia: si la fase 1 falla,
  la fase 2 no empieza y el watermark no avanza.
- **Lock de corrida (P0-1):** el hub es un solo proceso (D2); `runCurator`
  serializa corridas con un mutex in-process. Scheduler, CLI (`amh
  curate`) y MCP (`run_curator`) pasan por el mismo camino, así que dos
  corridas concurrentes no procesan el mismo raw dos veces.
- **Horario en caliente (H9):** `amh start` arranca el scheduler con una
  fuente dinámica (`getSchedule`); si `enabled` es false no corre nada y
  un cambio desde `/ui/config` se aplica en el próximo tick (≤30 s). Un
  cron inválido guardado por fuera de la UI desactiva el schedule y se
  loguea (nunca se corre con una expresión que no parsea).
- **Horario narrativo (`config.schedule.narrative`):** un SEGUNDO cron
  (fuente dinámica, mismo patrón) corre solo las tareas baratas
  (`NARRATIVE_TASKS`: estados/tracks/profile). Sirve para que el profile se
  refresque aunque el backlog de destilado tarde varias corridas en
  drenar: esas tareas están gateadas por novedad
  (`last_tracks_at`/`last_profile_at` + `countRecordsSince`; el profile se
  refresca también si los tracks se movieron), así que una corrida
  narrativa sin records nuevos no gasta LLM. El lanzador manual de la UI y
  `run_curator` aceptan elegir el conjunto de tareas.
- **Lote por tamaño, no por cantidad (medido en E2E):** la latencia del LLM
  crece superlineal con el prompt (2 raws/1 KB → 12 s; 5/3 KB → 20 s;
  10/6 KB → 30 s; **20/19 KB → 120 s**). El lote de destilado se corta por
  **presupuesto de caracteres** (`config.curator.batch_chars`, default 24 KB);
  `batch_size` queda como tope de cantidad. Cada sub-lote se destila y
  commitea por separado (el watermark avanza por sub-lote).
- **Timeout HTTP del provider** (`config.curator.http_timeout_ms`, default
  180 s): con los 60 s fijos, un `distill` de 20 raws reales fallaba siempre.
  Es distinto del timeout de la corrida (`timeout_ms`). El monolito de tracks
  (100 records + 20 tracks en una llamada) lo superaba con un reasoning
  model (medido: >180 s en la corrida real de dic 2026); la consolidación
  incremental lo resolvió por diseño (llamadas de 13–21 s medidas con el
  payload real), no subiendo el timeout.
- **Cuatro dictámenes, una llamada (`decideTriplet`)**: el curador pregunta
  duplicado → contradicción → supersede → corroboración sobre el mismo par.
  En un hub personal el corpus es homogéneo (medido: 380 de 440 records
  tenían un vecino con similitud ≥0,60), así que la cascada se paga
  **siempre**: ~3 llamadas al provider por record sin esto. System One
  acepta varias preguntas por request, así que
  `TypeSafeDecisionProvider.decideTriplet` pide los cuatro en una sola
  llamada y el pipeline los consume del cache (`makeJudge`). Los providers
  sin `decideTriplet` siguen usando la cascada secuencial sin cambios.
- **Reserva para las etapas narrativas (E2E dic2026):** con un backlog
  grande, el bucle de lotes consumía el timeout completo y `estados`/
  `tracks`/`profile` **no corrían nunca** (medido: 120 raws curados → 0
  tracks). Ahora, con timeouts ≥1 min, el bucle de lotes se corta al 80 %
  del presupuesto (tope de reserva: 2 min) y esas etapas corren siempre con
  lo que haya. No es un fallo: el watermark marca el avance y lo pendiente se
  procesa en la próxima corrida (se loguea una línea avisando). Con timeouts
  cortos (<1 min) no se reserva, para no dejar los lotes sin tiempo.
- **Timeout cooperativo (deuda H8 cerrada):** `config.curator.timeout_ms`
  (default de todas las corridas; **default 30 min**, `0` = sin timeout)
  y `run_curator.timeout_ms` / `amh curate --timeout-ms` (sobreescriben
  por corrida). El default era `0` y dejaba la corrida sin techo ante un
  provider lento; con el watermark commiteando por lote, un timeout es
  siempre reanudable (no se pierde progreso).
  Al vencer, un `AbortController` aborta la corrida de VERDAD (no solo
  responde antes al cliente): el signal se chequea en las fronteras de
  etapa y dentro de las tx, y se propaga a los providers (que lo
  combinan con su timeout HTTP). Consecuencias de consistencia:
  - Timeout **antes** de una tx: no se escribe nada; el watermark no avanza.
  - Timeout **dentro** de una tx: el throw revierte la transacción;
    watermark intacto → el lote se re-procesará en el reintento.
  - Timeout tras un lote **commiteado**: el watermark queda en ese lote;
    el reintento continúa desde ahí (sin duplicar ni perder raws).
  - El job queda `failed` con `run_curator excedió N ms` y el error
    vuelve al cliente como `{error:{code:"curator_timeout"}}`.
  Límites conocidos: el timer arranca tras adquirir el lock (la espera de
  otra corrida no cuenta); un `embed()` en curso termina aunque el
  timeout haya disparado (transformers.js no acepta abort).
- **D4 (P0-2):** toda corrida que escribe vectores (`destilar`,
  `reconciliar`, `tracks`) valida `config.embedding` + `index_meta` +
  provider + **dims reales de los datos** ANTES de escribir
  (`assertEmbeddingSealed`) y sella el índice en la misma tx que escribe
  el primer embedding. Un mismatch de modelo o de dimensión falla loud
  (`embedding_mismatch`) sin escribir nada. Las tareas que no escriben
  vectores (`estados`, `profile`) no exigen el sello (P2-6).
- **Operación pendiente (H8):** recuperar jobs `running` colgados si el
  proceso muere a mitad de corrida (hoy quedan `running` hasta reinicio).

## Alcance real de H6 (notas de la review)

- **`destilar` + `reconciliar` son una unidad indivisible:** el lote se
  destila y se reconcilia (dictamen + store/skip/update/merge) en la
  misma transacción. Pedir una u otra tarea corre el pipeline de lotes.
  `estados`, `tracks` y `profile` son independientes y filtrables.
- **Providers lazy (P1-9):** `buildCuratorDeps` solo exige/instancia el
  provider que la corrida usa. `estados` sola no necesita LLM ni Jev;
  `tracks`/`profile` solo el LLM.
- **Duplicado de confianza media (P0-3):** el record destilado se inserta
  como `learning` y el review item lleva `record_ids=[nuevo, top]` con
  `accion_sugerida=merge`. Al resolverse `accepted`, el merge se ejecuta
  (relación `merged_into` nuevo→top). Nada se pierde ni queda
  inresoluble.
- **Destilador consciente de la memoria (fix raíz dic 2026):** antes de
  destilar un lote, el pipeline recupera los `K` records existentes más
  relevantes por raw (búsqueda híbrida vector+FTS, `K=5`, unión deduplicada
  con tope 25) y se los pasa al destilador (`existing`). El destilador puede
  responder `accion: "skip"` + `target_id` cuando el hecho ya está cubierto
  por un record existente: no se inserta nada y el dictamen queda auditado
  (trazabilidad). Motivo: el destilador era **ciego a la memoria**, así que
  re-destilaba conocimiento ya almacenado sesión tras sesión — la causa
  raíz de los duplicados masivos en la cola. (Este fix histórico fue
  reemplazado por la destilación 4a/4b con contexto dirigido, ver Etapa 4.)
  Con esto se ataca el origen; el auto-skip de abajo queda como red de
  seguridad para los casi-idénticos que igual se colaran.
- **Auto-skip por similitud, consciente de conflicto (fix dic 2026):**
  antes de encolar un duplicado de confianza media, si la similitud
  vectorial con el candidato top es ≥ `dedupe.auto_skip_similarity`
  (default **0,85**) y Jev confirmó duplicado, **no se crea record ni se
  encola**: el existente ya lo captura (el dictamen de Jev queda auditado
  en `curator_decisions`). Motivo: en un corpus repetitivo (medido en
  dogfood: conocimiento operativo re-destilado por sesión — protocolos de
  Orca, preferencias, reglas, OpenSpec, informes) los duplicados de
  confianza media llenaban la cola de trabajo humano. Medición: 83 pares
  pendientes con similitud media 0,82 — el umbral 0,85 auto-salta ~42 %
  (casi idénticos + paráfrasis fuertes, lo que un humano saltearía sin
  dudar) y deja en revisión la zona <0,8 (más arriesgada: puede haber
  matices nuevos). Ajustable por config.
  - **Gate de conflicto (gap 2.1):** el auto-skip **no es ciego**. Antes
    de descartar, consulta los dictámenes de `contradiction` y `supersede`
    del mismo par (con `decideTriplet` ya vienen en la única llamada, así
    que leerlos cuesta cero; en el camino secuencial se memoizan para no
    pagar dos veces). Si alguno es `high` + `yes`, **no se auto-salta**: la
    cascada sigue a contradicción/supersede y aplica la acción correcta
    (p. ej. supersede → el viejo queda `superseded` con linaje `supersedes`).
    Solo se salta si es duplicado **y** no-contradicción **y**
    no-supersede de confianza alta. Medición con Jev real (dic 2026, 8
    pares): un par temporal da `duplicate≈0,06` + `supersede≈0,97` y un
    duplicado verdadero `duplicate≈0,92`; Jev casi nunca solapa
    `duplicate:mid` con `supersede:high`, así que el riesgo real es bajo —
    el gate queda como defensa en profundidad a costo cero.
- **Verificación de fidelidad record↔raw (gap 2.2, dic 2026):** la guarda
  de provenance valida que los `raw_ids` **existan** en el lote; no valida que
  el **contenido** del record se siga de ese raw. Ahora, si el provider
  implementa `verificarFidelidad` (opcional, retrocompatible) y
  `config.curator.fidelity_check` no es `false`, cada lote destilado pasa por
  UNA verificación (el material del lote + los records candidatos). Lo que el
  juez marca **no-fiel** entra como `learning` y va a revisión
  (`low_confidence`) con su proveniencia: no se descarta nada, pero no
  contamina la memoria como hecho limpio. Costo: 1 llamada por lote. El juez
  es estricto con el cambio de estado epistémico (propuesta→acuerdo,
  posible→confirmado) y tolerante con reformulaciones fieles.
- **Event-time / intervalos de validez (gap 2.3 fase 2):** cada record
  guarda `t_valid` (fecha del raw más reciente que lo respalda) y `t_invalid`
  (cuándo pasó a `superseded`; NULL = vigente). El retrieve acepta `asOf`
  para consultar «qué regía en tal instante» — incluye los `superseded` de
  entonces. Modelo de intervalos de validez de Zep.
- **Links asociativos record→record (gap 2.8):** cuando un record entra sin
  señal fuerte, se enlaza al vecino más similar con `related` (Zettelkasten de
  A-Mem). El link **no afirma verdad ni cambia estado**: solo conecta para
  navegación/contexto. No se implementa la «memory evolution» de A-Mem
  (reescribir viejos): exigiría versionado y riesgo de hornear; acá solo se
  agregan links reversibles. Un link por record (no se infla el grafo).
- **Refuerzo y olvido suave (gap 2.7):** cada retrieve refuerza lo devuelto
  (`access_count`/`last_accessed_at`). Opcionalmente, `config.search.
  recency_weight` (0..1, off por defecto) de-prioriza en el orden lo
  viejo/nunca accedido — nunca borra (AMH es memoria operativa y G-Memory
  advierte que la curva sola pierde información; se activa tras medir).
- **Retrieve consciente de validez (gap 2.6):** `searchRecords` de-prioriza
  `disputed` (×0,5 en el orden, `DISPUTED_RANK_PENALTY`) sin excluirlo — el
  record sigue visible (puede ser el único que hable del tema) pero no
  compite de igual a igual con lo vigente. El `score` devuelto sigue siendo
  el RRF puro. Excluir `disputed` del todo perdería evidencia; la de-prioridad
  es el compromiso.
- **Corroboración y tipo (P1-6):** ambas preguntas del DecisionProvider
  están implementadas (ya no son código muerto). Corroboración con
  confianza alta promueve al candidato a `verified` (auditado
  `curator:decision`) e **inserta** el record destilado como evidencia
  (relación `supports`, queda en `learning`). El dictamen de tipo
  re-clasifica un record destilado con tipo inválido (si la confianza es
  alta); si no, va a revisión (`type`).
- **Merge (P1-2):** `merge` crea el record nuevo con `merged_into`
  hacia el target y **une la provenance** (copia los `record_sources` del
  target al nuevo, más los raw_ids del lote). `update` en vez reemplaza
  el texto/keywords del target y le une la provenance.
- **Contradicción de baja confianza (P1-3):** con `yes=true` pero
  confianza baja, el record se conserva y va a revisión (`low_confidence`);
  nunca se descarta en silencio.
- **Provenance estricta (P1-4):** si algún `raw_id` destilado no
  pertenece al lote, el record completo se rechaza (va a revisión); no se
  filtran los inválidos y se sigue.

## Review post-fix (commit a7193ca)

La re-review de H6 cerró todos los P0 y la mayoría de P1. Quedaron estos
residuales, ahora atendidos:

- **P1 (hint merge + tipo inválido):** el hint `accion`/`target_id` de la
  destilación se aplica DESPUÉS de resolver/validar el tipo, así que un
  `tipo` inválido con `accion=merge` ya no intenta insertar un valor de
  enum inexistente (el bug `22P02` que dejaba el job `failed` en loop).
  El tipo se resuelve por dictamen (`dValido`); si no se resuelve, el
  record va a revisión y el job termina `done`.
- **P2-1 (merge de `resolve_review` une provenance):** el `merge` que se
  ejecuta al resolver un review item `accepted` (duplicado medio) ahora
  copia los `record_sources` del target al nuevo, igual que el merge del
  hint. Antes se perdía la provenance del target.
- **P2-2 (`record_ids` en contradicción):** los review items de
  contradicción (media y baja) encolan con `record_ids=[nuevo, top]`, no
  con `[]`. El humano ve ambos records en la bandeja.
- **P2-3 (cron `*/1`):** un campo que cubre todos sus valores (`*/1`,
  `0-31`, `0-6`) se trata como irrestricto (`*`), consistente con la
  semántica dom/dow.
- **P2-5 (dims en D4):** `assertEmbeddingSealed` verifica además las
  dims reales de `records`/`raw_entries` contra el provider (defensivo;
  la columna `vector(384)` ya lo acota en el schema actual).
- **P2-6 (D4 condicional):** solo se valida el sello cuando la corrida
  escribe vectores; `estados`/`profile` corren sin exigir URLs de
  embeddings.
- **P2-7 (export público):** `src/index.ts` exporta el namespace
  `curator`.

Menores aceptados/pospuestos (no bloquean): `CORROBORATION_MIN` fijo en 2,
el `kind` de los ítems de provenance inválida (`duplicate`, no hay un kind
perfecto en el enum actual). `updateTrack` **ya re-embedea** (cerrado con la
consolidación incremental v0.4.3: `searchTracks` busca sobre el embedding del
track, así que quedaría obsoleto tras cada actualización). La recuperación de
jobs `running` colgados y el timeout de `run_curator` **ya están cerrados**
(ver "Jobs y operación" y la sección "Timeout cooperativo").

## Mapeo con `run_curator` (D10)

`{ "tareas": ["destilar","reconciliar","tracks","profile","estados"] }`
filtra etapas del pipeline (default: todas las pendientes). El resumen
de salida cuenta trabajos por etapa.
## ¿Se duplica la curación con un cron muy corto?

No. Hay tres capas, y conviene saber cuál hace qué:

1. **Un disparo por minuto como máximo.** El scheduler revisa cada 30 s y
   guarda el último minuto disparado (`lastRunMinute`): un cron `* * * * *`
   dispara una vez por minuto, no dos por tick.
2. **Fail-fast si ya hay una corrida en vuelo.** El mutex de `runCurator`
   responde `curator_busy` al instante (antes **esperaba**: un agente que
   llamaba `run_curator` por MCP podía quedar colgado minutos hasta el timeout
   de su cliente). El mensaje dice desde cuándo corre.
3. **Watermark.** Cada corrida procesa solo los raws posteriores al watermark
   y lo avanza al aplicar. Aunque entren dos corridas seguidas, la segunda
   encuentra lo mismo ya procesado.

Consecuencia práctica de un cron demasiado corto: la curación **no se
duplica**, pero el hub pasa el día corriendo curador. Si una corrida tarda 20
minutos y el cron es cada 5, se ejecuta una corrida por vez y el resto de los
ticks se descartan.

### ¿Y si no hay nada nuevo?

Medido (mocks, sin red): una corrida sin material tarda **10 ms** y hace
**0 llamadas al LLM** — `distill`, `tracks` y `profile` están gateados por
"¿hay raws/records nuevos?". Lo único que cuesta es:

- la ingesta previa (`beforeRun`): recorre los `.jsonl` con cache por
  `(size, mtime)` — decenas de ms en caliente;
- la retención posterior (`afterRun`): una query;
- **una fila en `jobs`** por corrida. Con cron cada minuto son 1.440 por día,
  así que `amh start` poda dejando las últimas 500 (`pruneJobs`).

O sea: no gasta LLM, pero tampoco es gratis. Un cron cada minuto con un hub
personal no aporta nada: `0 3 * * *` (una vez por noche) es el punto razonable,
y `*/30 * * * *` si estás en un día de mucho trabajo.
