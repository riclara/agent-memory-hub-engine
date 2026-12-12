# Changelog

## v0.5.2 (dic 2026)

### Fixes

- **`curador LLM: timeout HTTP` en la corrida de profile (2ª incidencia)**:
  `refreshProfile` era el único paso del curador sin acotar — su payload
  crecía con la memoria (profile actual + todos los tracks + 50 records
  ≈ 40–50 KB) y el timeout HTTP caía exacto (medido: 180 s justos después
  del checkpoint de tracks, job `c6dd962c`). La evidencia del profile se
  recorta ahora por `config.curator.batch_chars` (menos el largo del
  `profile_actual`, piso 4000): tracks primero, records después, cortando
  en el primer ítem que no entra (ambas listas van `updated_at DESC`, así
  que se descarta lo más viejo). Se loguea cuando recorta.
  Nuevo helper `recortarPorPresupuesto` + tests de unidad e integración.

## v0.5.1 (dic 2026)

### Fixes

- **`/ui/estado` con los tokens MCP desactualizados**: el dashboard fijaba
  `hasToken` al arrancar, así que un token creado/eliminado desde
  `/ui/config → Acceso` después no aparecía en los snippets de conexión ni
  en el hint del paso 3 hasta reiniciar el hub (aunque `/mcp` ya lo
  aceptara, porque su auth relee la config por request). `hasToken` ahora
  es un thunk que se resuelve en cada request.

## v0.5.0 (dic 2026)

### Mejora integral de la curación de raws

Cierra los 9 frentes de `docs/investigacion-curacion-raw.md` (2.1–2.9):
estados bi-temporales, verificación de fidelidad, medición de extracción,
retrieve consciente de validez, refuerzo/olvido suave y links asociativos.
Migraciones nuevas: `015`–`019` (todas backward-compatible; backfill validado
en copia de producción).

### Curación de raws — links asociativos record→record (2.8)

- Migración `019`: `relation_kind` agrega `related` (link asociativo neutro).
- Al guardar un record **sin señal fuerte** se enlaza al vecino más similar
  como `related` (no afirma verdad ni cambia estado; un link por record).
  La *memory evolution* de A-Mem (reescribir viejos) no se implementa por el
  caveat de versionado/auditoría.
- Tests: `test/curator-related.test.ts`.

### Curación de raws — refuerzo al recordar + olvido suave (2.7) y cierre de 2.9

- **2.7 refuerzo/olvido**: migración `018` (`access_count`, `last_accessed_at`).
  Cada retrieve refuerza lo devuelto (best-effort). Decaimiento **opt-in**
  (`config.search.recency_weight`, 0..1, default **0 = off**): de-prioriza en
  el orden lo viejo/nunca accedido, **nunca borra** (caveat G-Memory: la curva
  sola pierde información en memoria operativa). Tests: `test/forgetting.test.ts`.
- **2.9 sleep-time**: cerrado por diseño — el curador ya es el *sleeper agent*
  (offline + serve). No se pre-computa queries (riesgo de hornear
  alucinaciones; 2.2 ya verifica fidelidad). Sin cambios de código.

### Curación de raws — arnés neutral en granularidad + veredicto 2.5

El arnés 2.4 tenía sesgo de granularidad (gold resumido + cobertura binaria):
no servía para decidir atomicidad vs resumen. Se agregó un arnés **neutral**:

- `extraerProposicionesFinas` + `juzgarCoberturaParcial` + `medirExtraccionFina`
  (gold de proposiciones finas + cobertura parcial 0..1 por proposición).
  5 tests en `test/curator-eval-fina.test.ts` (incluye neutralidad
  resumen vs atómicos).
- Re-medición agrupado vs atómico con el mismo gold fino (6 muestras):
  **integrity 0,872 → 0,824**, accuracy 0,97 → 1,00, records 25 → 51. El
  prompt atómico **no mejora el recall** ni con el sesgo eliminado → **no se
  adopta** (el de producción sigue agrupado).
- Hallazgo: la palanca del recall es la **selección** de qué se considera
  memorable, no la granularidad. Próximo intento: segundo pase sobre lo no
  cubierto o presupuesto adaptativo.
- Herramienta: `scripts/eval-granularidad.mts`; crudo en
  `docs/qa/bench-granularidad-2026-12.json`.

### Curación de raws — bi-temporalidad: `superseded` ≠ `debunked` (gap 2.3)

`debunked` hacía doble trabajo: «falso» y «reemplazado por uno más nuevo».
Se agrega el estado **`superseded`** (verdadero-antes, conservado como
historial) y se separa de `debunked` (refutado).

- Migración `015_record_state_superseded.sql` (enum) +
  `016_backfill_superseded.sql` (los `debunked` con relación `supersedes`
  entrante pasan a `superseded` y se registra el cambio). Validado en copia
  de prod: 15 migrados, 39 `debunked` legítimos, 0 huérfanos.
- Curador (supersede) y resolución humana «keep» → `superseded`.
- Retrieve default excluye `debunked` y `superseded` (solo vigentes); ambos
  consultables con `estados` explícito. UI: badge `⤳ superseded`.
- Matriz de transiciones: se puede entrar a `superseded` desde cualquier
  estado vigente y reactivar desde él; `debunked → superseded` no.
- **Fase 2 — event-time**: migración `017` (`t_valid`/`t_invalid`; t_valid =
  fecha del raw más reciente; t_invalid = `t_valid` del reemplazo). El
  retrieve acepta `asOf` para consultar el estado válido en un instante
  (incluye `superseded` de entonces). Validado en copia de prod: 15
  superseded con intervalo correcto, 0 inconsistencias.
- Tests: `test/retrieve-validity.test.ts` (+4) y supersede/autoskip
  actualizados. Suite hermética 729/729.

### Curación de raws — verificación de fidelidad (2.2) + retrieve consciente (2.6)

- **2.2 fidelidad record↔raw**: `CuratorLLMProvider.verificarFidelidad?`
  (opcional, retrocompatible) + implementación en `OpenAICompatibleLLM` (una
  llamada por lote). Integración en `runLotes`/`prepareDistilled`: lo no-fiel
  entra como `learning` y va a revisión `low_confidence` (no se descarta).
  `config.curator.fidelity_check` (ausente = on). Tests:
  `test/curator-fidelity.test.ts`. Validado con el modelo real: fiel/infiel
  correcto (conf 0,97–0,98) y 0 falsos positivos en corrida real.
- **2.6 retrieve consciente de validez**: `searchRecords` de-prioriza
  `disputed` (×0,5 en el orden, `DISPUTED_RANK_PENALTY`) sin excluirlo; el
  score devuelto sigue siendo el RRF puro. Tests:
  `test/retrieve-validity.test.ts`.

### Curación de raws — línea de base de la extracción (gap 2.4)

Antes de tocar prompts/granularidad se midió la calidad de la etapa 4a
(`distill`) con el `raw` como gold, separando recall (integrity) de
fidelidad (accuracy) — marco de HaluMem (`arXiv:2511.03506`).

- `src/curator/eval.ts`: `extraerHechos`, `juzgarExtraccion`,
  `medirExtraccion`, `agregarMetricas` (juez en una sola llamada;
  valida largos; hermético vía `JsonAsker`). 8 tests en
  `test/curator-eval.test.ts`. `OpenAICompatibleLLM.askJson` público.
- **Línea base** (9 raws de producción, 8 válidos, `pico-agent` real):
  **integrity 0,87** (133/153 hechos) y **accuracy 0,94** (36/38 records);
  el recall cae con la longitud (0,74 en un raw de 6 000 chars). Alineado
  con la literatura (~14,5 % de pérdida).
- Documento: `docs/medicion-extraccion.md`; crudo en
  `docs/qa/bench-extraccion-2026-12.json`. Es la guarda de regresión para
  el próximo cambio de granularidad (2.5): recall ≥ 0,87, fidelidad ≥ 0,94.
- **Intento 2.5 (prompt atómico): revertido.** Re-medido con gold fijo: no
  mejoró el recall (0,889→0,870) y duplicó records (31→63), aunque subió la
  fidelidad (0,929→0,971). El arnés tiene sesgo de granularidad (gold
  resumido + cobertura binaria), así que el resultado no es concluyente
  contra la atomicidad; se revirtió el prompt y se documentó en
  `docs/medicion-extraccion.md`. Crudo:
  `docs/qa/bench-extraccion-2026-12-intento-atomicidad.json`.

### Curación de raws — gate de auto-skip consciente de conflicto (gap 2.1)

El auto-skip por similitud (duplicado de confianza media con similitud ≥
`dedupe.auto_skip_similarity`) descartaba la candidata sin mirar los
dictámenes de `contradiction`/`supersede` del MISMO par — que, con
`decideTriplet`, ya venían en la única llamada y estaban cacheados. Si un
par era a la vez casi-idéntico y una actualización («la playlist era X» →
«ahora es Y»), la actualización se perdía en silencio.

- `makeJudge` expone `peek(kind)` (dictamen cacheado, sin disparar el
  prefetch) y memoiza el camino secuencial (sin `decideTriplet`) para no
  pagar dos veces un dictamen que la cascada pide en dos puntos.
- En la rama `resDup === "mid"`, el auto-skip ahora consulta
  `contradiction` y `supersede`; si alguno es `high` + `yes`, **no salta** y
  la cascada sigue hacia la rama que aplica la acción correcta (supersede →
  el viejo queda `debunked` con linaje `supersedes`). Sin conflicto alto,
  el skip se mantiene.
- Tests: 4 en `test/curator-dedupe-autoskip.test.ts` (supersede high,
  contradicción high, supersede mid como no-regresión, camino legacy con
  memo). TDD invertido: 3 fallan sin el fix. Suite hermética **708/708**.

**Medición real (Jev/TypeSafe, 8 pares):** el solapamiento
`duplicate:mid` + `supersede:high` no se reprodujo — Jev separa bien
identidad de hecho vs evolución temporal (`duplicate≈0,06` /
`supersede≈0,97` en un par temporal; `duplicate≈0,92` en un duplicado
verdadero). El gate es defensa en profundidad de costo cero.

## v0.4.3 (dic 2026)

### Consolidación incremental de tracks y profile (etapas 7/8 v2)

La corrida de narrativas cayó con `curador LLM: timeout HTTP` (exactamente
180 s): el monolito de tracks mandaba hasta 100 records + los 20 tracks en
UNA sola llamada (payloads medidos de 50–85 KB) y con un reasoning model la
llamada real superó el timeout. Mismo patrón que la destilación 4a/4b,
basado en NapMem (checkpoint incremental + ediciones localizadas),
Letta/MemGPT, AWS Bedrock AgentCore y Mem0:

- **Etapa 7 v2**: solo los records nuevos desde el checkpoint
  (`last_tracks_at` = el `updated_at` MÁS NUEVO del lote procesado, cap 60,
  cold start 100); contexto dirigido por record (top-2 tracks por embedding,
  piso `grounding_min_similarity`, tope 8); agrupación por vecindario;
  nuevo provider `groundTracks()` dictamina `update`/`create`/`skip` por
  record (ediciones localizadas). Guardas: `track_id` inventado degrada a
  skip; narrativa inválida conserva la versión previa; evidencia fusionada
  con la protección de ventana E2E.
- **Trozado de grupos** (`TRACKS_GRUPO_MAX` = 25): un grupo gigante
  (medido en la prueba sobre datos reales: cold start sin tracks —103
  records en el grupo de contexto vacío—) produce una sola llamada que
  supera el timeout HTTP. Chunks de ≤25 records (~10 KB) → llamadas de
  15-60 s.
- **Checkpoint honesto**: si un chunk falla de forma persistente, la etapa
  se detiene ahí (se loguea), el checkpoint retrocede a 1 ms debajo del
  chunk fallido y la corrida sigue (profile/jobs). El checkpoint NUNCA
  avanza sobre trabajo no hecho (la primera versión lo guardaba
  incondicionalmente y perdía para siempre la tanda de un grupo fallido —
  detectado en la prueba sobre copia de producción). El reintento es
  seguro: los updates fusionan evidencia y los tracks creados entran al
  contexto de la próxima tanda (no se duplican).
- **Disciplina de creación**: el prompt exige ≤2-3 tracks por lote (un
  track por tema, no uno por record) — medido: 14 tracks temáticos de 100
  records, sin redundancias.
- **Bug latente corregido**: `updateTrack` ahora **re-embedea** la narrativa
  (antes la búsqueda del track degradaba tras cada actualización).
- **Etapa 8 v2**: el profile se revisa desde la capa de tracks (no de los
  records crudos) + 50 records frescos, bajo `PROFILE_MAX_CHARS`; se
  refresca también si los tracks se movieron aunque no haya records nuevos.
  El prompt ahora impone el límite como DURO (medido: el modelo escribió
  8889/8000 chars y la validación descartó la versión; ahora escribe ~5.8k).
- **Fuera** `consolidateTracks` y `TrackProposal` (código muerto, sin flag).
- Validado contra `pico-agent` real: `groundTracks` 5/5 OK, 13–21 s por
  llamada (vs >180 s del monolito); corrida completa sobre copia de
  producción: 14 tracks (todos vectorizados) + evidencia + profile válido
  en ~7 min; segunda corrida = no-op (gates incrementales). 704 tests
  verdes.

## v0.4.2 (dic 2026)

### Prompts endurecidos: el modelo ya no se desborda destilando cada fragmento

El reintento de `chatJson` (0.4.1) absorbs los fallos puntuales, pero con
`pico-agent` (reasoning model) el fallo era **sistemático**: con lotes
grandes el modelo ocasionalmente destilaba CADA fragmento del lote en vez de
quedar con lo memorable — salidas de 8–10k tokens / 70–86 s — y el budget lo
cortaba a mitad del JSON → «JSON inválido» agotando los 3 intentos.

Verificado contra el modelo real (`pico-agent` vía LiteLLM):

- Prompts de `distill` (4a), `ground` (4b) y `consolidateTracks` endurecidos:
  la salida debe ser SOLO el JSON (sin razonamiento ni comentarios sobre el
  formato en el content) y `distill` exige POCOS records (3–8) agrupados,
  no un record por fragmento.
- Resultado medido (lote de 40 raws, ~20 KB): desborde bajó de **10 041 →
  1 236** tokens máx, tiempo máx de **86 s → 11 s**, `finish=length` 0/10.
  `distill()` end-to-end: 5/5 OK, ~6 s por lote.
- **`max_tokens` descartado como acotador**: cuenta reasoning+content juntos
  y trunca el JSON (medido: 8/8 `finish=length` con 2000).
- El `chatJson` de 0.4.1 queda como red de seguridad para fallos residuales.

## v0.4.1 (dic 2026)

### Resiliencia: el JSON inválido del LLM ya no tumba la corrida

En una corrida de destilar+reconciliar, «destilar: el LLM no devolvió JSON
válido» propagaba un ToolError que mataba la corrida entera. El modelo es
no-determinista: un segundo intento con el mismo prompt suele devolver JSON
válido (truncateo, prosa alrededor o cercas sucias son puntuales).

- Nuevo `chatJson()` en `OpenAICompatibleLLM`: `distill` (4a), `ground` (4b)
  y `consolidar tracks` pasan por él y reintenta SOLO el fallo de parseo, con
  el mismo tope (3 intentos) + backoff 500/1000 ms + abort que `postJson`.
  Los cortes de red / 5xx siguen manejándolos en `postJson` (sin cambios).
- Loguea un fragmento (120 chars) de la respuesta rechazada para poder
  diagnosticar — antes «JSON inválido» no decía nada del porqué.
- Reintentar es seguro: el lote no escribe hasta el commit y el watermark
  solo avanza en tx commiteadas.
- El provider de decisiones (TypeSafe/Jev) no tiene este hueco: es una API
  estructurada (`{answers:{…}}`) vía `postJson`, que ya reintenta red.

+4 tests (JSON inválido intermitente / persistente / en `ground` / cancelación
durante el backoff). Hermetico completo: 703 verdes.

## v0.4.0 (dic 2026)

### Reintentos de errores transitorios en las llamadas a providers

LiteLLM cierra de forma intermitente las conexiones keep-alive (medido: las
conexiones idle se cierran a los 5.01 s exactos; `UND_ERR_SOCKET` "other side
closed" tumaba corridas completas con un solo corte). `postJson` (compartido
por el LLM curador y el provider de decisiones HTTP) ahora reintenta:

- 3 intentos con backoff 500/1000 ms; el timeout HTTP es POR intento.
- Reintentables: `UND_ERR_SOCKET`, `UND_ERR_HEADERS_TIMEOUT`,
  `UND_ERR_BODY_TIMEOUT`, `ECONNRESET`, `EPIPE` y HTTP 502/503/504.
- Falla inmediata: 4xx/500, timeout HTTP y cancelación/timeout de la corrida
  (el abort propaga su `reason` sin lanzar intentos nuevos).
- Seguro por construcción: el lote no escribe hasta el commit y el watermark
  solo avanza en tx commiteadas → reintentar una llamada fallida no duplica
  nada.

### Destilación progresiva (grounding dirigido por candidato)

Análisis de cómo crecían los requests al modelo (dic 2026): el contexto de
memoria `existing` entraba al prompt del destilador sin cota — solo tope de
cantidad (25 records con texto completo, medido hasta 4.3K chars c/u) — y
dominaba el request (29–41 KB de contexto vs 24 KB de raws), creciendo con
la memoria. Los scores de los records recuperados apenas discriminaban
relevancia (RRF 0.03–0.05; control negativo 0.035–0.041). La curación no
puede sostenerse con contexto por lote: truncar pierde cobertura y un
presupuesto crece con la memoria.

La destilación ahora es progresiva (etapas 4a/4b):

- **4a. extracción** (`distill`): el lote se extrae SIN contexto de memoria
  (el prompt es solo el lote → chico y rápido).
- **4b. grounding** (`ground`): los candidatos se agrupan por provenance y
cada grupo se juzga contra SU vecindario dirigido (top-3 records por
candidato, texto completo, requisito vectorial) — acotado por N, no por el
tamaño de la memoria. Decisiones: store/skip/merge/update; un `target_id`
 fuera del contexto degrada a "store". Sin vecinos sobre el piso no hay
llamada (fast-path: store directo).
- `recuperarExistentes` (contexto por lote) se elimina.

Config nueva: **`curator.grounding_min_similarity`** (default 0.5, piso de
similitud vectorial del vecindario) y **`curator.grounding_chars`** (default
12000, red de seguridad de caracteres del contexto).

- Regresión: `buildFtsTsquery`/`buildFtsTsqueryEn` truncan tokens >200
  chars. Un token >2000 chars (hash, base64, código minificado en
  transcripts reales) hacía fallar `to_tsquery` ("word is too long") y
  tiraba la consulta COMPLETA de `searchRecords` → esos raws se curaban sin
  contexto de memoria (fuentes de duplicados).

### Grounding 4b: los casi-duplicados ya no se vuelven a guardar

El prompt de grounding cerraba con "si dudás, preferí store", que sesgaba al
modelo a `store` ante un vecino casi idéntico (≥0.9) y reproducía el duplicado
(residuo medido ~2% en corridas de destilación). La regla ahora es explícita:

- Mismo hecho (aunque cambie la redacción o sume un detalle menor) → `skip`/`merge`.
- Relacionado pero DISTINTO (otro dispositivo, versión o decisión) → `store`.

La guarda anti-fusión protege los hechos relacionados-no-fusionables (p.ej.
macOS vs Linux en 0.873, que no deben fusionarse).

## v0.3.0 (dic 2026)

### Raws pendientes visibles

El curador procesa los raws por watermark (`curator_state.key = 'watermark'`, par
`(created_at, id)`), pero no había forma de saber cuántos raws faltan por
procesar. Ahora:

- **`PgMemoryRepository.countPendingRaws()`** (y `MemoryStats.pendingRaws` en
  `getStats`): cuenta los raws posteriores al watermark con el mismo criterio
  de orden/desempate que `listRawAfter`. Sin watermark, todos están pendientes.
- **`/ui/estado`**: tarjeta «raws pendientes» junto a «raws».
- **`amh doctor`**: línea con la cantidad de raws pendientes.

### Horario narrativo del curador (cron aparte para tracks/profile)

Con backlog grande, el bucle de destilado consume la corrida entera y las
tareas narrativas (estados/tracks/profile) solo corren al final de cada
corrida: si el backlog tarda varias corridas en drenar, el profile queda
viejo más de lo útil. Las narrativas son baratas y ya están gateadas por
novedad (`last_tracks_at`/`last_profile_at` + `countRecordsSince`), así que
se pueden programar aparte.

- **`config.schedule.narrative`**: sub-objeto `{ cron, enabled }` (default
  `0 4 * * *`, desactivado) con su propio validador; las configs legacy sin
  la clave siguen siendo válidas. `updateSchedule` y el nuevo
  `updateNarrativeSchedule` se conservan entre sí (son dos forms
  independientes).
- **Segundo scheduler** en `amh start`: misma fuente dinámica (se re-lee
cada 30 s, sin reiniciar), corre `runCurator` con
  `tareas: [estados, tracks, profile]` (`NARRATIVE_TASKS` en
  `curator/types.ts`). `amh status` informa ambos horarios.
- **UI `/ui/config` → Horario**: form «Horario narrativo» con preview de
  próximas corridas y flash propio. El lanzador manual suma un selector de
  preset (todas / solo destilado / solo narrativas) que se propaga a
  `runCurator` vía `opts.curator.start(tareas)`.
- **Trazabilidad por job**: `runCurator` registra las tareas pedidas en
  `jobs.payload.tareas` (`markJobRunning`) y `markJobDone` ahora FUSIONA el
  resumen en el payload en vez de pisarlo; «Última corrida» muestra las
  tareas de la corrida (corridas anteriores no lo traen: se muestra vacío).
- **Tests**: `test/schedule-narrative.test.ts` (validación, conservación
  entre forms, preset del lanzador, render de tareas en la UI, fusión del
  payload) + ajuste del assert de shape en `h9-config-ui`.

### Indicadores de trabajo en background en la UI (ingesta + goteo) con auto-refresco

La ingesta de un historial grande tarda horas y la vectorización de la
evidencia también (con bge-m3, miles de raws son horas de goteo); ambas
corren en background, pero la UI era muda: el progreso solo se logueaba en
la consola del servicio.

- **Banner «Ingesta en curso»** en `/ui/estado` (arriba de todo): turnos
  leídos, raws nuevos, duplicados y errores, con cuánto lleva la pasada.
  Mientras hay una pasada activa, el bloque se refresca solo cada 5 s
  (htmx vendorizado, mismo patrón que «Última corrida» en `/ui/config`):
  al terminar, el polling se corta solo. Un fallo de la última pasada se
  muestra como nota roja.
- **El botón «Ingestar» ya no colga el request**: la ingesta real se lanza
  en SEGUNDO PLANO y la respuesta manda al dashboard con el banner.
  (El «solo contar» sigue siendo síncrono: no escribe ni embebe.) Una
  segunda pasada en paralelo se rechaza: el progreso es de proceso.
- **Banner del goteo de vectores** (mismo bloque): mientras hay una tanda
  en curso, «Vectorizando: X de Y vectores · quedan N pendientes».
  Entre tandas, si quedan filas sin vectorizar, «Indexación pendiente:
  quedan N» con el intervalo del goteo — y si el goteo está desactivado
  (`vectorize_interval_ms = 0`), lo dice explícitamente en vez de dejar un
  contador muerto. El polling se mantiene con pendientes > 0 para que el
  contador se mantenga vivo y atrape el arranque de la próxima tanda.
- Fuentes: `src/ingest/progress.ts` (lo publica `runBackfill`) y
  `src/memory/vector-progress.ts` (lo publica `vectorizePending`):
  singletons de proceso con begin/end por profundidad (pasadas/tandas
  solapadas no se pisan; un fallo queda como error visible y no deja el
  indicador colgado en «activo»). Cubren los caminos DENTRO del proceso del
  hub: arranque, dashboard y corridas del curador. `amh ingest`,
  `amh vectorize` y `amh reindex` desde CLI corren en proceso aparte (el
  hub está parado): su indicador es la consola, que ya loguea el progreso.

### Primera puesta en marcha: el modelo se elige ANTES de indexar, y los cambios de embeddings se aplican sin reiniciar

Tres arreglos del flujo de arranque en un hub nuevo:

- **Gate de primera vez**: `amh start` con el hub vacío (sin records, raws ni
  tracks) deja la ingesta automática **en pausa** y avisa cómo elegir el
  modelo y arrancar la ingesta (`/ui/estado`). Antes, el hub empezaba a
  ingerir y vectorizar con el modelo default en silencio, y cambiar de modelo
  después obligaba a un `amh reindex` que tiraba todo ese trabajo.
- **Modelo directo en hub pristine**: guardar un modelo distinto en
  `/ui/config` → Embeddings con el hub vacío lo aplica **al instante** (config
  + sello `index_meta` + DDL de dimensión si hace falta; sin filas el DDL es
  barato y seguro). Con datos, el cambio sigue quedando *pendiente* hasta
  `amh reindex` (D4: no mezclar vectores de dos modelos).
- **Provider dinámico** (`DynamicEmbeddingProvider`): el hub ya no captura
  una instancia única del provider al arrancar. Lo resuelve de
  `config.embedding` en cada uso (cacheado por snapshot), así que cambiar el
  proveedor local↔http, la URL o el modelo **no exige reiniciar** — antes el
  proceso seguía indexando con el provider viejo hasta el próximo reinicio.
  Los asserts D4 (`MemoryService`, `assertEmbeddingSealed`) sincronizan con
  `refresh()` antes de comparar.
- **Progreso visible de la ingesta**: `runBackfill` loguea por fuente y
  progreso intermedio (throttled ~10 s) en los cuatro caminos (arranque,
  botón de `/ui/estado`, `amh ingest`, corridas del curador). Una ingesta
  grande ya no parece colgada.

### `npm run dev` con `.env` local (data dir aislado de producción)

El script `dev` ahora es `tsx --env-file-if-exists=.env src/cli.ts`: si existe
un `.env` local (gitignoreado), sus variables (p. ej.
`AMH_DATA_DIR=.data`) se cargan solas. Así el desarrollo puede apuntar a un
data dir propio sin pisar la instancia de producción (default
`~/.local/share/agent-memory-hub`), y quien no tiene `.env` obtiene el
comportamiento de siempre. El template versionado es **`.env.example`**
(`cp .env.example .env`). Requiere Node ≥ 22.9 (`--env-file-if-exists`);
`engines` actualizado en consecuencia.

### Seguridad: clave del operador con sesiones, tokens MCP múltiples y bind LAN/Tailscale

Tres piezas de seguridad que aplican a **cualquier instalación** (no dependen
de un stack particular):

- **Clave del operador + sesiones** (`src/auth/index.ts`, `config.auth`):
  la primera vez que se abre la UI (sin clave asignada) todo `/ui` redirige a
  una pantalla de alta (`/ui/setup`) para asignar una clave (mín. 8 chars,
  hash **scrypt** con salt; nunca se guarda en claro). Después cada acceso
  crea una **sesión** (cookie HttpOnly `amh_session`, id opaco, TTL
  **deslizante** configurable 5 min..30 días, default 24 h). Al vencer —o al
  cerrar el navegador (cookie sin Max-Age) o al pulsar «Cerrar sesión»— la
  próxima request pide la clave de nuevo (`/ui/login`). Cambiar la clave
  invalida todas las sesiones. Las sesiones viven en memoria: reiniciar el
  hub las cierra a todas. El token `server.token` sigue funcionando como
  credencial legacy (bearer/cookie/`?token=`).
- **Tokens de autenticación MCP** (`config.server.mcp_tokens`): nueva
  pestaña **Acceso** en `/ui/config` para generar tokens por agente
  (prefijo `amh_`, se muestran una vez al crearse) y revocarlos
  individualmente. `/mcp` acepta el token maestro **o** cualquiera de la
  lista; la lista se re-lee por request, así que alta/baja aplican sin
  reiniciar.
- **Bind LAN / Tailscale**: `resolveUiBind` acepta binds no-loopback cuando
  hay auth (token **o** clave asignada) — antes solo el token. El bind se
  edita desde `/ui/config?tab=acceso` (host/puerto; requiere reiniciar) y
  `amh start` imprime las URLs alcanzables de cada interfaz. Un bind
  expuesto exige credencial en `/mcp` aunque no haya tokens
  (`requireAuth`): la clave protege la UI, pero los clientes MCP no pueden
  usarla, así que un `/mcp` abierto en la red sin token sería un agujero.
  Con auth activa y bind no-loopback no hay chequeo implícito de
  `Host`/`Origin` (mismo criterio que el wildcard: enumerar los hosts LAN
  de los clientes es frágil; la auth protege).

Tests: `test/security-auth.test.ts` (24 casos: hash scrypt, TTL deslizante
con reloj inyectado, flujo HTTP completo alta→sesión→vencimiento→login→
logout con CSRF, tokens MCP en el handler, `requireAuth`, resolveUiBind y
bindAllowlists). Suite hermética **659/659**.

### reglas de uso de la memoria auto-generadas (MCP `instructions` + `amh memory-file` + guía en la UI)

La convención de uso que el agente necesita (buscar antes de afirmar, qué
`tipo` guardar, los estados, cómo dar feedback) se pegaba **a mano** en el
`AGENTS.md`/`CLAUDE.md` de cada proyecto y quedaba vieja cuando cambiaba el
contrato. Ahora un único generador (`src/mcp/agent-rules.ts`) arma el bloque
desde las tools y los enums reales (`src/mcp/tools.ts` + `src/memory/types.ts`)
y las tres superficies lo consumen, así nunca divergen:

- **A — `instructions` del server MCP** (`server.ts`): el `initialize` lleva el
  bloque. Claude Code y Codex lo inyectan al modelo al iniciar la sesión.
  **pi no** —solo muestra la primera línea en el system prompt (verificado
  contra su código: `mcp-servers.js` no inyecta las `instructions`)—, por eso
  B es el mecanismo confiable para pi.
- **B — `amh memory-file`** (`cli.ts`): escribe el bloque en `AGENTS.md`
  (`--harness ag`) o `CLAUDE.md` (`--harness claude`). Idempotente por
  marcadores `<!-- amh:memory:start/end -->`: reemplaza solo la región y no
  pisa el resto del archivo. `--check` sale 1 si quedó desactualizado (para
  CI). Es un generador puro código→archivo: no necesita el hub prendido.
- **C — guía en la UI** (`views.ts`, paso 3 de `/ui/estado`): tras los snippets
  de conexión, muestra las reglas (plegadas) + el comando `amh memory-file` +
  el matiz de pi.

Tests: `agent-rules` (cada tool/enum citado existe en el contrato, los enums
_curados_ matchean, `syncMemoryFile` es idempotente y conserva la prosa
alrededor), `h8` (el `initialize` expone las `instructions` y coinciden con el
generador) y `ui-estado` (el paso 3 incluye la guía + el comando). Suite
**652/653**: el único fallo fue `pack-install`, que pasa aislado (fluidez bajo
carga paralela, no regresión).

### `amh init --model <id>`: elegir el modelo de embeddings al instalar

`amh init` sembraba siempre el default (`bge-m3`, 1,4 GB) y lo bajaba en el
warmup, sin posibilidad de elegir otro. `--model <id>` siembra el modelo pedido
(validado contra el catálogo, con su dimensión) y lo cachea durante el init: una
instalación puede arrancar con un modelo liviano (p. ej.
`paraphrase-multilingual-MiniLM-L12-v2`, ~130 MB) sin bajar el default.

- **`--model <id>` (cli.ts)**: se siembra antes de validar/warmup y mergea sobre
  la config vigente (no la pisa: conserva `vectorize_batch`/`interval`). Un id
  fuera del catálogo falla claro listando los válidos. `amh reindex` ya tenía
  `--model` con la misma semántica (y baja el modelo al re-vectorizar).
- **Test `pack-install`**: siembra con `--model MiniLM` (~130 MB) en vez del
  default bge-m3 (1,4 GB). Verificaba que el binario instalado sirve HTTP pero
  pagaba la bajada de 1,4 GB, flaky en la primera corrida bajo carga paralela.
  Además chequea que la config quedó sembrada con MiniLM (sin eso, un bug de
  `--model` pasaba desapercibido).
- Test nuevo `test/cli-init-model.test.ts`: id fuera del catálogo → error claro.
  Suite: **641/641 verde**.

### la suite de tests vuelve a verde: h3/h4 alinean la config al provider real

`bb14217` cambió el default de embeddings a `bge-m3` (1024d) pero `test/h3` y
`test/h4-model` seguían usando el provider MiniLM (384d) sin alinear la config del
store. Como `ensureDefaults` siembra el default de producción (bge-m3),
`assertEmbedding` rechazaba con `embedding_mismatch` → 9 tests caídos.

- **Fix (test/h3, test/h4-model)**: tras `ensureDefaults`, un
  `setConfig("embedding", {model_id: REAL_MODEL_ID, dim: REAL_MODEL_DIM})` alinea la
  config con el provider real — el mismo patrón que el resto de los tests con su
  provider fake. No se tocó `src/`.
- El 10º fallo (`test/pack-install`) no era de código: es una prueba de integración
  pesada que la primera corre baja `bge-m3` (1,4 GB) y bajo carga paralela llegaba a
  caerse; con el modelo cacheado pasa (verificado aislado y dentro de la suite).
- Suite: **640/640 verdes** (antes 10 caídos).

### separar desarrollo y producción en la misma máquina (`AMH_DATA_DIR`)

Desarrollo (el hub que corre del repo) y producción (la app de npm) apuntaban a
los **mismos defaults** — data dir `~/.local/share/agent-memory-hub` + puerto
`8787` — así que coexistir en una máquina choca: `hub.lock` es de dueño único y
el puerto no bindea dos veces. La receta de producción (`docs/produccion.md`
§1.A) además hace `amh init` sobre ese default.

- **`AMH_DATA_DIR` (cli.ts)**: el default de `--data-dir` de *todos* los
  comandos ahora respeta `AMH_DATA_DIR`. El shell de desarrollo lo setea una vez
  y todo apunta a un data dir propio; `--data-dir` explícito sigue ganando.
- **Migración aplicada**: el data dir de desarrollo se movió a `…-hub-dev` +
  `server.port=8788`; el default queda libre para producción.
- **Docs**: `docs/produccion.md` §5 (esquema de separación, `AMH_DATA_DIR`,
  estado migrado y notas de cache/servidores/RAM) + puntero en el intro.
- Test: `test/cli-data-dir.test.ts` — la env var fija el dir y `--data-dir`
  gana. 2/2 verdes.

### el reindex usa el provider configurado (servidor HTTP), no siempre local

Activar un modelo de embeddings nuevo exige `amh reindex`, pero el reindex
ignoraba la config del servidor HTTP en dos de sus pasos:

- **Armado del provider (cli.ts)**: el comando `reindex` lo creaba sólo con
  `{model_id, dim}`, así `createEmbeddingProvider` caía al modelo **local**
  (transformers.js en CPU) aunque el hub tuviera `provider: "http"`. Ahora
  hereda la config completa (provider/url/api_key/…), como los demás comandos.
  Con un servidor de embeddings propio, re-vectorizar pasa de ~horas (local)
  a minutos (servidor).
- **Sellado (reindex.ts)**: el paso final reemplazaba toda `config.embedding`
  por `{model_id, dim}`, dejando al hub sin `provider`/`url`/`api_key` (al
  arrancar de nuevo, cargaría el modelo in-process). Ahora **mergea**:
  actualiza modelo+dimensión, limpia `embedding_next` y conserva el resto.
- Test: `test/reindex.test.ts` — el sello mergea (conserva provider/url/etc y
  limpia `embedding_next`). 7/7 verdes.

### detener una corrida del curador (cancelación cooperativa)

Antes la única forma de cortar una corrida era matar el proceso del hub (el job
quedaba `running` colgado hasta el próximo arranque). Ahora hay un stop limpio.

- **`cancelCuratorRun()`**: aborta el `AbortController` de la corrida en curso.
  La cancelación es cooperativa — el pipeline la chequea en el próximo
  checkpoint y el `signal` viaja a los providers, así que las llamadas
  LLM/Jev/embedding en vuelo se abortan (casi inmediato; el `embed()` local no
  es abortable a mitad, se chequea antes).
- **Estado terminal `cancelled`** (migración `014`, `ALTER TYPE job_status`):
  detener es una acción válida del usuario, no una falla → el job queda
  `cancelled` y **sin `error`** (distinto de `failed`). Lo commiteado conserva
  su watermark → reintentar es seguro.
- **UI**: botón «Detener corrida» en /ui/config → Horario (aparece solo con
  corrida en curso) + `POST /ui/config/curate/cancel` (CSRF). Casca con el
  bloque «Última corrida» en vivo: al detenerse, el polling se corta solo.
- **Fix de race en `withRunLock`**: `fn` se ejecuta ahora síncrono (antes vía
  `.then`), así el manejador de cancelación queda registrado en el mismo tick
  en que la corrida figura «en curso» (antes había una ventana donde
  `cancelCuratorRun` devolvía `false` con la corrida ya en vuelo).
- Alcance: la corrida del hub (UI/MCP/scheduler) se detiene in-process; la CLI
  `amh curate` (foreground) sigue deteniéndose con Ctrl-C.
- Tests: `test/curator-cancel.test.ts` (corrida en curso → `cancelled`, sin
  error, lock liberado) + 4 de UI (botón, CSRF, redirect). Suite 618 verdes.

### «Última corrida» del curador en vivo (polling + banner)

La corrida del curador corre en segundo plano, pero la UI no se enteraba:
había que recargar `/ui/config` a mano para ver el `running → done/failed`,
y mientras corría la fecha quedaba vacía.

- **Fecha según el estado**: terminado → `finished_at`, en curso →
  `started_at`, programada → `scheduled_at`. Antes era
  `finished_at ?? scheduled_at`, así que una corrida en curso (sin
  `finished_at` ni `scheduled_at`) no mostraba fecha.
- **Banner destacado** «Corrida del curador en curso» mientras
  `status = running` (el chip de estado, solito, se pasaba por alto).
- **Polling de 5 s**: el bloque se suscribe a `GET /ui/config/last-job`
  (hx-get/hx-trigger/hx-target) y se re-renderiza solo; al terminar la
  corrida el bloque viene sin el atributo de polling y el refresco se
  corta solo. Sin corrida en curso, el bloque es estático.
- Nuevo endpoint `GET /ui/config/last-job` (parcial, auth, solo lectura).
- Tests: `test/ui-curate-button.test.ts` (+3: banner+polling con corrida
  en curso, sin polling sin corrida, y el endpoint re-renderiza el bloque).

### destilador consciente de la memoria (fix de causa raíz)

Tercera parte del fix de duplicados (dogfood dic 2026): el auto-skip y el
supersede atacan los duplicados YA destilados, pero la causa raíz era más
profunda — el destilador era **ciego a la memoria**. A diferencia de
`consolidateTracks` (que sí recibe los tracks existentes para contrastar),
`distill` solo recibía el lote de raws, así que re-destilaba conocimiento
ya almacenado sesión tras sesión (protocolos de Orca, preferencias, reglas,
OpenSpec, informes): el duplicado nacía ANTES de la cola.

- **Recuperación híbrida antes de destilar**: el pipeline recupera los
  `K=5` records existentes más relevantes por raw (búsqueda vector+FTS,
  unión deduplicada con tope 25) y se los pasa al destilador como
  `existing`. La rama FTS pesa en raws multi-tema (vocabulario de dominio).
- **`skip` explícito con `target_id`**: el destilador puede marcar un hecho
  como CUBIERTO por un record existente (`accion: "skip"` + `target_id`).
  El pipeline no inserta nada y audita el dictamen (trazabilidad). El
  mapeo del provider ya no coacciona todo lo que no sea `update`/`merge`
  a `store` — ahora respeta `skip`.
- **Defensivo**: `target_id` inexistente o no-UUID cae al flujo normal
  (dictamen por similitud), no rompe la corrida. La recuperación es
  best-effort: un raw cuya búsqueda falle no tumba el lote.
- Tests: `test/curator-distill-aware.test.ts` (3 casos: el destilador
  recibe `existing`, skip con target válido → auditado sin insertar, skip
  con target inexistente → flujo normal). Doc: `docs/curator.md`.

### auto-skip de duplicados por similitud vectorial

En un corpus repetitivo (dogfood dic 2026: conocimiento operativo
re-destilado sesión tras sesión — protocolos de Orca, preferencias, reglas,
OpenSpec, informes) los duplicados de confianza media llenaban la cola de
revisión humana (~3/min). La causa raíz medida:
83 pares pendientes con similitud vectorial media 0,82 (max 0,985) — son
prácticamente el mismo texto re-destilado.

- **Auto-skip por similitud**: un duplicado de confianza media con
  similitud vectorial ≥ `dedupe.auto_skip_similarity` (default **0,85**)
  y confirmado por Jev **no crea record ni se encola** — el existente ya lo
  captura. El dictamen de Jev queda auditado en `curator_decisions`.
  Medido: el umbral 0,85 auto-salta ~42 % de los duplicados reales (casi
  idénticos + paráfrasis fuertes) y deja en revisión la zona <0,8.
- **Guard `dup.yes`**: si Jev dice que NO es duplicado (aunque la
  similitud sea alta), no se auto-salta — se respeta el juicio y va a
  revisión (preferimos ruido revisable a perder un record).
- **Configurable**: `dedupe.auto_skip_similarity` (0 < x ≤ 1). Default
  0,85; subir a 0,9 para ser más conservador o bajar para agresivar.
- Tests: `test/curator-dedupe-autoskip.test.ts` (3 casos: auto-skip,
  umbral no alcanzado → comportamiento previo, guard `dup.yes`). Doc:
  `docs/curator.md` (duplicado de confianza media).

### supersede: el record nuevo reemplaza al viejo (opción 2)

Segunda parte del fix de contradicciones temporales (dogfood dic 2026):
tras quitar las falsas contradicciones de la cola de revisión, los pares de
evolución temporal dejaban los DOS estados conviviendo (el viejo seguía
apareciendo como vigente en búsqueda). Se automatiza la decisión que antes
tomaba un humano al resolver una contradicción («keep»).

- **Cuarto dictamen `supersede`**: cuando la contradicción no dispara
  (confianza baja), se pregunta si el record nuevo **reemplaza** al
  existente (estado posterior del mismo tema). Va dentro del MISMO llamado
  (`decideTriplet` ahora pide cuatro dictámenes en una llamada; los
  providers sin triplete siguen en cascada secuencial).
- **Confianza alta → misma semántica que «keep»** (`review-actions`): el
  nuevo entra como record (`learning`) y el existente pasa a `debunked`
  con relación `supersedes`. El estado viejo deja de aparecer como vigente
  (excluido de `findSimilarRecords`/búsqueda) y el linaje queda visible en
  `/ui/records/:id`. Nada se borra; el dictamen se audita en
  `curator_decisions` (migración `013` amplía el CHECK constraint).
- **Sin confianza alta → conviven** (comportamiento previo: el nuevo entra
  como `learning` y el viejo queda como estaba). Ningún supersede genera
  trabajo humano: o se aplica solo con confianza alta, o no pasa nada.
- Tests: `test/curator-supersede.test.ts` (5 casos: camino secuencial,
  triplete, confianza media sin efecto, forma del request, fechas).
  Ajustados los mocks de `h6`/`curator-temporal-context` al cuarto
  dictamen. Doc: `docs/curator.md` (tabla de dictámenes + supersede).

### fix: contradicciones falsas por progresión temporal

Dogfood dic 2026: la corrida sobre el corpus real llenaba la cola de
revisión con «contradicciones» que eran evoluciones temporales («estado
tras el rollback» vs «versión nueva adoptada», conf 0.50–0.89 → banda
media → `review_items`). El curador compara el destilado contra su
vecino más similar SIN contexto de tiempo y la pregunta era «¿no pueden
ser verdaderas al mismo tiempo?».

- **Contexto temporal en los dictámenes**: el par (nueva, existente) viaja
  con las fechas de cada lado — el raw más reciente que cita el destilado
  (`raw_entries.created_at`) para el lado nuevo y `records.created_at`
  para el existente (`DuplicateCandidate.createdAt`, campo nuevo de
  `findSimilarRecords`). Campos opcionales `aFecha`/`bFecha` en
  `DecisionQuestion` (caminos secuencial y `decideTriplet`) → `*_fecha`
  en el `state` del request TypeSafe.
- **Regla de evolución en la instrucción de contradicción**: momentos
  distintos (versión que reemplaza, rollback → re-adopción, decisión
  revisada) = EVOLUCIÓN temporal, no contradicción → responde no y el
  record cae a corroboración/sin señal (queda `learning`, sin trabajo
  humano). Instrucciones compartidas entre `buildRequest` y
  `decideTriplet` para que no diverjan.
- Backward-compatible: sin fechas, el state manda `null`.
- Tests: `test/curator-temporal-context.test.ts` (5 casos: wiring
  secuencial, triplete, forma del request, compatibilidad sin fechas).
  Doc: `docs/curator.md` (sección de dictámenes).

### refactor de la UI (D15)

### Nuevo

- **Fase 2 — htmx (actualización parcial sin recargar):** htmx 2.0.4
  vendorizado en `src/ui/static/htmx.js` (MIT, servido same-origin en
  `/ui/static/htmx.js`; sin CDN, offline-safe). Con el header
  `HX-Request` el servidor responde solo el fragmento actualizable:
  - **Cola de revisión**: aceptar/descartar/resolver contradicciones
    reemplaza solo `#review-main` (el resto de la página no parpadea).
  - **Filtros** de `/ui/records` y `/ui/search`: cambian un select/checkbox
    y la lista se actualiza en vivo (`hx-push-url` mantiene la URL
    compartible).
  - **Degradación elegante**: sin JS/htmx, todos los forms POST/GET
    clásicos siguen operando igual; el home no carga htmx.
  - Tests nuevos: `test/ui-htmx.test.ts` (9 casos).

- **Sistema de diseño atómico** (`docs/atomic-design.md`): tokens, átomos,
  moléculas, organismos y templates extraídos del prototipo «Pantallas
  HTML». Decisión D15 en `docs/diseno.md`.
- **`src/ui/components.tsx`**: componentes del sistema (Hono JSX, ya en
  dependencias) que devuelven HTML escapado: `topbar`, `pageHead`,
  `section`, `panel`, `field`, `checksGroup`, `tag`/`estadoTag`,
  `chip`/`tipoChip`, `btn`, `note`, `flash`, `help`, `fold`, `facts`,
  `stats`, `kvList`, `empty`, `codeBlock`, `form`/`formRow`,
  `tableStack`, `td`.
- **CSS rediseñado** (`src/ui/css.ts`): tokens claro/oscuro
  (`prefers-color-scheme`), escala tipográfica y de espaciado, tablas que
  se apilan en fichas en móvil (`data-label`), topbar sticky, layout
  «contenido | acciones» de 2 columnas, notas de 3 niveles, zona de
  peligro y páginas auth. Sigue siendo un solo CSS embebido offline-safe.

### Cambiado

- **Todas las vistas** (`src/ui/views.ts`) recompuestas con los
  componentes: badges de estado → `tag` (forma+glifo+color+texto),
  banners → `note`, conteos → `section__count`/`stats`, acciones de la
  cola de revisión como paneles con botones `btn`, formularios de
  configuración con `field`/`check`/`fold`. Mismas rutas, mismos
  nombres de campo POST y mismos textos de validación (466 tests en
  verde). La API pública de `src/ui/index.ts` exporta `estadoTag` /
  `tipoChip` en vez de `estadoBadge` / `tipoBadge`.

## v0.2.1 (dic 2026) — escala del curador

### Corregido

- **El curador ya no congela el hub.** PGlite serializa todas las queries
  con un único mutex (una conexión por proceso), y el pipeline metía 1–3
  llamadas al `DecisionProvider` + embeddings **dentro** de la transacción
  del lote: un `SELECT 1` externo esperaba 906 ms con una tx abierta 1 s.
  El pipeline se partió en dos fases: fase 1 sin tx (destilado, lecturas,
  dictámenes, embeddings) y fase 2 (tx corta, solo escrituras + watermark).
  La atomicidad por lote se conserva; si la fase 1 falla, no se escribe
  nada. Tests nuevos en `h6.test.ts` («escala»).
- **`config.curator.timeout_ms` default 1800000 (30 min)** en vez de `0`
  (sin techo). Un provider lento ya no deja corridas eternas; como el
  watermark commitea por lote, el timeout es reanudable. `0` sigue
  válido para desactivarlo explícitamente.
- **Etapa `estados` 767× más barata:** `listPromotableRecords` era un
  `count(DISTINCT …)` correlacionado por fila (1.265 s a 50k records);
  ahora agrega `feedback` y hace JOIN por PK (1.65 ms, constante).
- **Embeddings de tracks** fuera de la transacción (mismo motivo).

### Nuevo

- **El paquete se publica como `agent-memory-hub-engine`.** El nombre
  `agent-memory-hub` en npm pertenece a otro proyecto (`lizhiwu`,
  `zhiwuli0228/agent-memory-hub`, latest 1.0.5), así que publicar ahí era
  imposible (E403) y `npm i -g agent-memory-hub` instalaba otro producto.
  El nombre nuevo coincide con el repo y estaba libre (404 verificado).
  **No cambia nada de lo que usás**: el binario sigue siendo `amh` (sale del
  campo `bin`), y el data dir (`~/.local/share/agent-memory-hub`) y el unit
  (`agent-memory-hub.service`) conservan el nombre viejo para no romper
  instalaciones existentes. `src/version.ts` acepta los dos nombres.
- **Ingesta de transcripts, con escritura**: `amh ingest --backfill` y el
  botón «Ingestar» de `/ui/estado` cargan los turnos nuevos de los
  `.jsonl` que los agentes ya escriben (sin hooks). Redacción de secretos
  antes de guardar y de embeber; idempotente por `origin_event_id` (UNIQUE)
  y reanudable por offset (`ingest_state`, migración 008); una transacción
  por turno con el embedding afuera. Admite `--dry-run`, `--limit` y ventana
  temporal; pedir una ventana más amplia reprocesa sin duplicar.
- **Acción `update` en la cola de revisión**: en un duplicado con dos
  records, además de aceptar el `merge` sugerido podés elegir **«Quedarme con
  el texto nuevo»**: el texto/keywords del record nuevo pisan al existente, se
  re-vectoriza, se une la proveniencia y el nuevo queda `merged_into`
  (`POST /ui/review/:id/action`). `REVIEW_ACTION_TYPES` es ahora la fuente
  única de los tipos de acción: el ejecutor valida contra esa lista y la UI
  explica cada uno con un mapa exhaustivo (agregar un tipo sin implementarlo
  no compila).
- **Editar un record y cambiar su estado desde `/ui/records/:id`**: texto,
  tipo y keywords (re-vectoriza si cambia el texto) y selector de estado con
  las transiciones válidas de la matriz D9 + justificación obligatoria — lo
  que permite **reactivar un `debunked`** con auditoría (`POST
  /ui/records/:id/edit` y `/state`, CSRF).
- **`Origin: null` ya no bloquea la UI**: un webview, un iframe `sandbox` o
  `file://` mandan un origen opaco que no se puede validar; se trata como
  "sin Origin" (el Host se sigue validando y toda escritura exige CSRF), así
  que entrar por ahí ya no devuelve «Origin no permitido (null)». Un Origin
  real ajeno sigue rechazándose.
- **Contradicciones: la decisión de fondo, desde la UI**. El curador no
  sugiere acción para una contradicción (no elige bando), así que aceptar el
  item no cambiaba nada. Ahora, en el item con dos caras:
  `✓ esta es la correcta` (elegido → `backed`, el otro → `debunked` + relación
  `supersedes`), `✗ retirar` (solo ese → `debunked`) y `Ambas son válidas`
  (ambas → `disputed`). Una transacción con el cierre del item, auditoría
  `review:ui` y rollback si D9 la rechaza (`POST /ui/review/:id/contradiction`).
- **La cola de revisión se resuelve desde la UI**: `POST /ui/review/:id/resolve`
  (CSRF) con Aceptar/Descartar. `accepted` ejecuta la acción sugerida en la
  misma transacción (y se revierte si la matriz D9 la rechaza); `dismissed`
  solo archiva. Cada item explica en castellano qué haría aceptarlo y muestra
  el texto del candidato, así una contradicción es decidible sin abrir nada
  más. `review_queue` suma `accion_sugerida` y `candidato_texto` (aditivo).
  Se elimina el cartel «Solo lectura en v1».
- **Paso 5 del dashboard arreglado**: «Captura automática de transcripts»
  mostraba *no disponible aún* salvo que el usuario hubiera escaneado
  (`?scan=1`), porque su estado se derivaba de `plan.writable`. Ahora depende
  de si el hub tiene la ingesta cableada y del estado real (`ingest_state`):
  `pendiente` → `listo` cuando hay raws ingeridos, con `raws ingeridos` y
  `última pasada`. El banner de «siguiente paso» también lo incluye.
- **Nuevo default de embeddings: `bge-m3` (1024d)**. La migración 012 ajusta
  el esquema a `vector(1024)` **solo en instalaciones nuevas** (tablas
  vectoriales vacías): un hub con datos en 384d se conserva y adopta el modelo
  con `amh reindex --model bge-m3`. Coste asumido: la primera ingesta de 3.700
  raws pasa de ~8 min a ~4,5 h.
- **Medición de la migración a bge-m3** (sobre una copia del corpus real):
  4,35 s por raw de 6.000 caracteres, **1,8 GB de RSS pico**, ~4,5 h para
  3.714 raws (contra ~8 min de MiniLM). El costo de bge-m3 es la **ingesta**,
  no la búsqueda. `reindex` distingue ahora filas *pendientes* de *archivadas*
  (antes las llamaba a todas "archivadas").
- **`amh reindex`**: cambio de modelo de embeddings con migración de dimensión
  (DDL + re-embebido reanudable + sellado del índice al final). Incluye
  `--dry-run`, `--limit` para cortar en tandas y log de RSS.
- **Ventanas en vez de truncado**: un texto más largo que el tope del modelo se
  parte en hasta 4 ventanas contiguas y se promedia el vector. Medido en el hub
  real: los raws tienen p50 3.709 caracteres (75% supera 1.500) y truncarlos
  descartaba ~60% de la evidencia; los records (p50 76) no se ven afectados.
- **Qwen3-Embedding 0.6B medido y descartado**: en español rinde peor que
  `bge-m3` (88,7% vs 91,3% de R@5) y cuesta el doble por consulta (492 ms) y
  1,9× más embebido; en inglés gana por 0,6 puntos (dentro del ruido). Cierra
  por medición la nota de `diseno.md` D3 ("1-3 s por embed": son 1,2 s).
  Se implementó el soporte de *last-token pooling* y las instrucciones de
  consulta en el provider.
- **Comparación de modelos de embeddings** (`--embed-model` en ambos
  benchmarks). Medido: `bge-m3` (1024d) gana en español (+6,1 R@5, +10,4 R@1)
  y en inglés (+0,4 R@5, +3,9 R@1), pero exige migración a `vector(1024)`,
  embebe 8,5× más lento y duplica la latencia de búsqueda. `e5-small` (384d) es
  un empate (mejor español, peor inglés). **No se cambió el default.**
- **Benchmark en español + reranker multilingüe.** Se agregó
  `tools/bench-recall-es.mts`, que arma el dataset del corpus real (turno del
  usuario → records derivados) sin commitear datos personales. Hallazgo: el
  reranker **inglés perjudica al español** (R@5 85,2% → 83,5%), mientras que
  `bge-reranker-base` (multilingüe) lo mejora (→ 93,0%, a ~2-5 s). La sección
  Búsqueda de `/ui/config` ahora ofrece los dos modelos con su número medido y
  el idioma al que corresponde cada uno.
- **Multi-representación: medida y descartada por ahora.** Se implementó una
  cuarta rama vectorial con vistas de keywords y se midió en LoCoMo: **R@5
  58,5% → 53,2%**, MRR −20% (dilución del ranking). Revertida entera; el
  experimento queda documentado en `docs/bench.md` con su resultado crudo.
- **Segunda rama de texto con stemming inglés** (migración 010, índice GIN de
  expresión + tercera lista en la fusión RRF): **R@5 50,1% → 58,5%** y MRR
  0,353 → 0,425, sin LLM ni modelos nuevos, con 45 → 98 ms. No reemplaza a
  `simple` (el hub es bilingüe; el español con acentos sigue igual, con test).
  Se suman stopwords inglesas al filtro de consulta.
- **Reranker (cross-encoder) opcional en `search`**: `config.search.rerank`
  (activable desde `/ui/config` o `amh config set search`). Medido sobre
  LoCoMo: **R@5 50,1% → 64,3%**, R@1 26,6% → 47,1%, MRR 0,353 → 0,539, con
  latencia 45 → 532 ms p50. Es *fail-open*: si el modelo no carga, `search`
  devuelve el orden de RRF. Los hits exponen `rerank_score` cuando se aplicó.
  El benchmark encontró un bug en el primer intento: se reordenaban los mismos
  `limite` hits que ya venían, así que no cambiaba nada; ahora se piden
  `max(limite, candidates)` al repositorio y se corta después.
- **Benchmark de recuperación reproducible** (`npm run bench:recall`) sobre
  LoCoMo con R@5/R@1/MRR, latencia y desglose por categoría, más tests
  herméticos del propio arnés. Resultados en `docs/bench.md`.
- **Cierre de las 5 brechas de producción** (`docs/produccion.md` §4):
  `install-service --system` (con `--user-name`/`--group`/`--memory-max`/
  `--health-port`), `Restart=always` en la unit generada, `GET /health`
  (barato, sin token, 503 si la base no responde), `amh doctor --no-migrate`
  (diagnóstico read-only) y `amh backup`/`amh restore` (snapshot consistente
  vía PGlite `dumpDataDir`/`loadDataDir`, con manifiesto sha256; probado en el
  data dir real: 154 MB / 10 s backup, 4 s restore).
- **Scan incremental con cache por archivo** (3.869 ms → 57 ms en un corpus
  de 1.607 transcripts, 68×).
- **La ventana narrativa es determinista y no erosiona evidencia** (2 bugs
  del E2E): tracks/profile ordenan por `(updated_at DESC, id DESC)` porque la
  ingesta inserta lotes con el mismo timestamp (43 grupos empatados medidos);
  y actualizar un track ya no borra los links a records que el LLM no vio
  (antes, con 440 records, 344 quedaban fuera del prompt y perdían su
  evidencia en cada corrida).
- **`config.ingest.enabled` ya no apaga la retención** (bug del E2E): gatea
  solo la captura; el archivado depende de `retention_days`. Antes, apagar la
  captura dejaba la retención muda en silencio.
- **Los tres dictámenes sobre un par van en UNA llamada**
  (`DecisionProvider.decideTriplet`, implementado en el provider TypeSafe):
  medido, 2,6 llamadas por record porque en un hub personal todo se parece a
  todo. Mismo juicio, ~3× menos llamadas. Los providers sin el método siguen
  con la cascada secuencial.
- **El curador reserva tiempo para tracks/profile**: con un backlog grande el
  bucle de lotes se comía el timeout entero y las etapas narrativas no corrían
  nunca (E2E: 120 raws → 0 tracks). Ahora el bucle se corta al 80 % del
  presupuesto (reserva con tope de 2 min, solo con timeouts ≥1 min), las
  etapas corren siempre y lo pendiente queda para la próxima corrida
  (`batchReserveMs`, log avisando).
- **Ingesta en las tres vías del curador**: `buildCuratorDeps(..., { dataDir })`
  instala los ganchos `beforeRun` (ingesta) y `afterRun` (retención) en las
  deps, así el ciclo también corre cuando el curador se dispara por MCP
  (`run_curator`) o por CLI (`amh curate`), no solo por cron. Best-effort: un
  gancho que falla se loguea y la curación continúa.
- **`config.ingest` editable desde `/ui/config`**: nueva sección «Ingesta y
  retención» (activar captura, ventana, retención, tope por turno, directorio
  del archivo y directorios extra). Valida antes de persistir (400 sin
  escribir) y muestra el estado guardado.
- **Automatización + política**: `config.ingest` (enabled, window_days,
  retention_days, archive_dir, dirs, cap_chars) persiste la política y la
  usan el dashboard, el CLI y la automatización. El hub ingiere al arrancar y
  **antes de cada corrida programada del curador**, y archiva lo vencido en la
  misma pasada. `amh doctor` reporta estado de ingesta (fuentes, raws
  ingeridos, última pasada) y de retención (archivados, archivos, MB).
- **Retención como tiering (nada se borra)**: `amh raw archive --older-than
  <días>` mueve el texto de los raws viejos a
  `<dataDir>/archive/raw-AAAA-MM.jsonl.gz` (append-only, export completo de
  la fila) y lo vacía en la base. La fila, la provenance y el embedding
  quedan; `amh raw restore <id>` o el botón «Recuperar texto» de
  `/ui/raw/:id` lo reponen, verificando `sha256` (un archivo manipulado NO
  restaura). El directorio del archivo es configurable (otro disco/NAS) y
  `--dry-run` cuenta sin escribir. fsync antes de truncar: si falla el
  archivo, la base no se toca.
- **Adapter de Codex CLI** (`~/.codex/sessions`), junto a pi, Claude Code y
  el fallback genérico: un harness nuevo es una opción desde el primer
  arranque.
- **Migración 007**: índices `raw_entries(created_at, id)` (93× en
  `listRawAfter` a 50k filas) y `records(updated_at)` (49× en
  `listRecordsForCurator`) + `ANALYZE`. Sin ellos el drenaje de un backlog
  era O(B·N), o sea cuadrático.
- **`tools/bench-scale.mts`** (`npm run bench:scale [filas]`) y
  **`tools/bench-lock.mts`** (`npm run bench:lock`): regresión de escala
  medible sin data dir real. Números y método en `docs/bench.md`.

### Documentado (no es bug)

- El provider de embeddings **trunca en silencio a ~512 tokens**
  (coseno 1.0000 entre 1.8k y 17.8k tokens): lo que pase de ~2–3 KB no
  influye en la búsqueda vectorial, aunque el texto del record se conserva.
- `countRecordsSince` sigue siendo Seq Scan (el `OR` no usa índice):
  ~16 ms a 50k, dos veces por corrida. Candidato a `EXISTS` más adelante.

## v0.2.0 (dic 2026)

### Nuevo (contrato aditivo)

- **5d — `search` devuelve `origen` por hit** (C5): cada hit trae
  `origen: "vec" | "fts" | "ambas"` según la rama de la que salió en
  la fusión RRF (`vec` = solo similitud vectorial; `fts` = solo match
  de texto; `ambas` = las dos). Aditivo: `score` sigue siendo RRF
  relativo y no cambia la forma del resto del hit. Aplica a las capas
  `records`, `raw` y `all`.

- **`config.search.min_similarity`** (C3): el piso de relevancia de la
  rama vectorial de `search` (antes la constante hardcodeada
  `SEARCH_MIN_SIMILARITY = 0.3`) pasa a config, validada
  (`0 < x ≤ 1`). Se cambia sin recompilar con
  `amh config set search '{"min_similarity":0.28}'`; el servicio lo
  re-lee por request. Default `0.3` → **mismo comportamiento con la
  config default** (mismos ids/scores, verificado con tests de
  scores RRF exactos).

- **`config.search.max_vector_only`** (opcional, C5): limita cuántos
  hits **solo-vector** entran al resultado (entero ≥ 0; 0 = ninguno;
  ausente = sin límite, comportamiento histórico). Tras ordenar por
  score se conservan los N mejores solo-vector y todos los
  `fts`/`ambas`. Aplica a records y raw.

- `ensureDefaults` siembra la clave `search` al arrancar: las DBs
  existentes la reciben sin migración (001–006 intactas). La UI de
  configuración no expone `search` (solo CLI/DB, como `server`).

## v0.1.2 (dic 2026)

### Nuevo

- **Rebuild narrativo del data dir real** (solo datos, sin código):
  se regeneraron `topic_tracks`, `track_evidence` y `profile` con el
  curador post-5c, extinguiendo del perfil vigente la entidad
  debunked "Toby" y las 10 filas de evidencia apuntando a records
  `disputed|debunked`. `profile_history` conserva las versiones
  anteriores (auditoría); el profile vigente quedó en `version = 1`.

- **P2-11: gate narrativo en el curador** (sin migración): la capa
  narrativa (etapas 7–8, `topic_tracks` + `profile`) recibe solo
  records `learning|backed|verified` (`CURATOR_NARRATIVE_STATES` en
  `CuratorStore.listRecordsForCurator`, parametrizable para un futuro
  gate estricto sin cambiar la firma). **`disputed` queda fuera** (un
  record en disputa no se afirma) y `debunked` también (como antes).
  No se aplicó el gate literal `backed|verified`: con los datos de
  dogfood dejaría el perfil construido sobre 1 solo record. En su
  lugar, el input del LLM ahora lleva el `state` de cada record y el
  prompt instruye: `learning` es **tentativo** (no afirmar como
  verificado; ante conflicto, reflejar la duda sin elegir bando);
  `backed`/`verified` son confirmados. Sin config nueva (`profile.min_state`
  queda para una release futura con datos promovidos). Contratos
  `CuratorLLMProvider`/`CuratorRecordInput` actualizados (types,
  providers, mocks); contadores, budgets y transiciones sin cambios.

- **P2-10: FTS sin acentos** (migración `006_unaccent_fts.sql`):
  nuevas columnas generadas `tsv_fold` en `records` y `raw_entries`
  (texto + keywords pasados por `amh_unaccent`, wrapper IMMUTABLE de
  la extensión `unaccent` de PGlite) con índices GIN, y la rama FTS
  del search ahora consulta `tsv_fold` y pliega el tsquery con el
  mismo diccionario (`amh_unaccent($2)::tsquery`). `search("pagina")`
  encuentra "página" y viceversa. Con las reglas default `ñ→n`:
  "año" y "ano" colisionan (documentado). El `buildFtsTsquery` no
  cambia (sin divergencia JS/Postgres); piso de similitud y RRF
  intactos. Las columnas `tsv` y sus índices siguen para **lectura**
  con binarios pre‑5b; el `DROP` va en la migración 007 (release
  siguiente). Un binario pre‑5b **no puede escribir** en una DB con
  006 (la columna generada `tsv_fold` requiere `unaccent`): el
  rollback completo es restaurar el backup previo a 006 o parchear el
  binario viejo para que registre `unaccent`. La extensión se registra
  en `PGlite.create` (`openStore`).

- **P2-8: auditoría de dictámenes del curador** (migración
  `005_curator_decisions.sql`): cada llamada al DecisionProvider deja
  una fila en `curator_decisions` con la pregunta, la respuesta
  completa, la confianza, el provider que dictaminó y los umbrales
  vigentes al decidir. Incluye el `skip` de confianza alta, que antes
  descartaba un record sin dejar rastro. Cero cambio de comportamiento: mismas decisiones,
  mismos resúmenes; el insert corre dentro de la misma transacción que
  aplica la acción. El data dir real se migra en el próximo `amh start`
  (o `amh doctor`).

## v0.1.1 (dic 2026)

### Docs/calibración (P2-6)

- Corregidos los números de calibración de dedupe y search en
  `docs/mcp-contract.md`, `docs/schema.md` y `src/config.ts` (ya no dicen
  "paráfrasis ≥ 0.62; distintos ≤ 0.30"): ahora citan los rangos que
  reproduce la muestra commiteada `docs/calibration-samples.jsonl`
  (paráfrasis 0.44–0.88; cross-domain −0.14–0.11; hard negatives
  0.42–0.95; recall 8/12 con umbral 0.5). El ejemplo de `score` de
  search pasa de 0.87 (imposible con RRF k=60) a 0.0328 (máx 2/61) y el
  piso de relevancia documenta su margen real (~0.04).
- **Nuevo `npm run calibrate -- --samples docs/calibration-samples.jsonl`**
  (`tools/calibrate.ts`): calibración reproducible — vectoriza con el
  modelo real sin abrir la DB (corre con el hub vivo), imprime
  distribución por clase/tag, matriz de confusión, recall/precisión por
  umbral y un umbral sugerido marcado EXPLORATORIO con muestras chicas.
  No cambia ningún umbral.
- El error de `validateConfig` cuando el `index_meta` no matchea la config
  ahora también recuerda recalibrar el piso de search
  (`SEARCH_MIN_SIMILARITY`, hardcodeado) y `dedupe` (`npm run calibrate`).

### Nuevo

- **Fuente única de versión** (`src/version.ts`, leída de `package.json`):
  `amh --version` y el `serverInfo` de MCP ya no llevan literales; el
  test de empaquetado compara contra `package.json`.

## QA dic2026 (`fix/qa-adversarial-dic2026`)

Auditoría adversarial de QA (ver `docs/qa/`). Resumen de cambios con impacto
en operadores.

### Nuevo

- **`amh config set <key> <json>`**: setea una sección de config fusionando
  el JSON sobre la actual y valida antes de persistir (si la config
  resultante es inválida, se revierte y sale con error). Ejemplo:
  `amh config set server '{"probe_allowed_hosts":["10.0.0.5"]}'`.
  **Requiere detener el hub antes** (el data dir queda lockeado mientras
  `amh start` está corriendo; el comando lo detecta y avisa). El merge no
  borra campos: para limpiar `probe_allowed_hosts` seteá `[]` (válido).
  Reiniciá el hub después para que el cambio surta efecto.

### Cambios de comportamiento (ATENCIÓN al actualizar)

- **LLMs privados ahora exigen `server.probe_allowed_hosts`** (B1, review
  P1-2): antes, las URLs guardadas de curator/decision se auto-allowlistaban
  para probe; ahora **solo** `server.probe_allowed_hosts` habilita rangos
  privados (10/8, 172.16/12, 192.168/16, fc00::/7, fec0::/10). Si tu LLM
  vive en una red privada, agregá su host a `config.server.probe_allowed_hosts`
  con `amh config set server '{"probe_allowed_hosts":["<host>"]}'` (D2; la
  UI no expone `server`; ver `docs/schema.md §2`). Los rangos SIEMPRE
  bloqueados (metadata 169.254/16 y 100.100.100.200, CGNAT 100.64/10,
  link-local fe80::/10, metadata AWS fd00:ec2::254) siguen bloqueados y
  **no** pueden allowlistearse: la validación (al arrancar `amh start` o al
  usar `amh config set`) los rechaza.
- **Probes sin redirects ni bodies grandes** (B2): `probeDecision` y
  `probeCurator` rechazan 3xx (`redirect: "manual"`) y limitan la lectura del
  body (`readCapped`, 8 KB) — un LLM malicioso o comprometido no puede
  redirigir el probe ni inflar la respuesta.
- **`search` sin tokens de contenido devuelve `[]`** (P2-9): queries vacías,
  de whitespace o solo de stopwords/puntuación no llaman al embedder ni
  escanean el índice (ver `docs/mcp-contract.md`).

### Fixes principales

- **P1-1/P2-5**: los drafts de API key en `/ui/config` sobreviven a errores
  de "Ver modelos" (camino `!ok` y catch de validación, R5).
- **P1-2**: política de key/URL (la key guardada solo viaja a la URL
  guardada) + guard SSRF en probes (bloqueos por rango, allowlist, DNS
  resuelto y validado por IP).
- **P2-1**: dedupe de propuestas de tracks por id en el pipeline del curador.
- **P2-2**: `DEFAULT_DEDUPE.candidate_threshold` alineado a 0.45 (antes el
  fallback del service usaba 0.85).
- **P2-3**: el scheduler loguea una sola vez por mensaje el error de
  configuración del cron (se resetea cuando la config vuelve a ser válida).
- **P2-4**: `Cache-Control: no-store` en las respuestas de `/ui`.
- **P2-7**: desempate determinista de RRF (`score DESC, updated_at DESC, id`).
- **R4**: la allowlist de probe matchea IPv4-mapeada por su forma dotted
  (`[::ffff:10.0.0.5]` con `["10.0.0.5"]`).
- **R7/N1**: `probe_allowed_hosts` rechaza en config los rangos SIEMPRE
  bloqueados (también en formas IPv6 expandidas e IPv4-mapeadas).

### Docs/calibración

- **P2-6 corregido**: los números de calibración de dedupe y search en
  `docs/mcp-contract.md`, `docs/schema.md` y el comentario de
  `DEFAULT_CONFIG.dedupe` (`src/config.ts`) dejaron de decir
  "paráfrasis ≥ 0.62; distintos ≤ 0.30" (no reproducible) y ahora
  documentan los rangos medidos sobre `docs/calibration-samples.jsonl`
  (paráfrasis 0.44–0.88; cross-domain −0.14–0.11; hard negatives
  0.42–0.95; recall 8/12 con umbral 0.5). El ejemplo de `score` de search
  pasa de 0.87 (imposible con RRF k=60) a 0.0328 (máximo teórico 2/61).
  La vía reproducible es `npm run calibrate -- --samples
  docs/calibration-samples.jsonl` (vectoriza con el modelo real sin abrir
  la DB; no cambia ningún umbral). Nota de autoridad: los números de
  `docs/qa/plan-fixes-qa.md §3.1` (0.43–0.89 / recall 11/12) son la
  medición original del informe QA y quedan como registro de auditoría;
  la muestra commiteada `docs/calibration-samples.jsonl` es la fuente
  autoritativa de los números de los docs.
- **Aviso de recalibración**: el error de `validateConfig` cuando el
  `index_meta` no matchea la config ahora también recuerda recalibrar el
  piso de search (`SEARCH_MIN_SIMILARITY`, hardcodeado) y `dedupe`
  (`npm run calibrate`).

### Deuda aceptada (documentada)

- **R2 (P3)**: ventana TOCTOU de DNS entre `assertProbeUrl` y el `fetch` del
  probe — un DNS controlado por el atacante podría resolver a una IP pública
  en la validación y a metadata en el fetch. El guard valida el destino final
  y la key guardada solo viaja a la URL guardada; el pinning completo de IP
  (custom lookup en el agente de undici) queda como mejora futura. Ver
  comentario en `src/settings/probe.ts`.
- **R3 (P3)**: `readCapped` puede leer hasta un chunk de más del cap (la
  memoria queda acotada por el tamaño del último chunk y el slice final
  devuelve a lo sumo `max` caracteres). Ver comentario en
  `src/http/read-capped.ts`.
