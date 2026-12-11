# Plan de implementación — Agent Memory Hub Engine

> Control de avance por hitos. Cada hito referencia los docs que
> materializa; sus criterios de aceptación son testeables y derivan de
> esos docs (no se duplica el diseño acá). El estado se actualiza al
> cerrar cada hito.

Orden: cada hito es testeable por sí solo, sin esperar al siguiente.

---

## H1. Esqueleto: proyecto + PGlite + schema + config
**Docs**: `schema.md` (todo), `diseno.md` D1/D2/D4/D14.
**Entregable**: repo TS (Node >=22), dependencias (PGlite, pgvector,
SDK MCP, Hono, markdown-it, transformers.js), migración SQL que crea
enums + 12 tablas + índices, capa `config` (get/set/validate), CLI
`amh init`/`amh start` mínimo (arranca PGlite, corre migración y
`job validate`).
**Aceptación**:
- [x] `amh init` crea data dir + config por defecto y corre la migración sin errores
- [x] Las tablas y enums existen con los índices HNSW/tsvector/GIN del schema
- [x] `config` guarda y recupera claves jsonb; `validate` falla ruidoso si
      `embedding.model_id`/`dim` no matchean la data indexada
- [x] Test: abrir el data dir dos veces en procesos distintos falla o se
      detecta (dueño único, D2) — lockfile `hub.lock` + detección de pid
      vivo; probado también end-to-end con `amh start` + `amh doctor`.

## H2. Embeddings in-process
**Docs**: `diseno.md` D3/D4.
**Entregable**: `EmbeddingProvider` (interface) + implementación
transformers.js con `paraphrase-multilingual-MiniLM-L12-v2` (384d),
cache de modelo en data dir, vectorización batch.
**Aceptación**:
- [x] `embed(["texto es","english text"])` devuelve 2×384 floats
- [x] Latencia por texto < 300 ms en CPU (medición documentada) — test
      con warm: < 300 ms/texto; el primer embed del proceso incluye la
      carga del pipeline (~1–3 s)
- [x] El modelo se cachea: la segunda arranque no lo descarga — cache en
      `<cacheDir>/models`, probado con segunda instancia
- [x] Test: mismo input → mismo vector (determinismo)

## H3. Escrituras: `capture`, `remember`, `update_record`
**Docs**: `mcp-contract.md` §Escritura, `schema.md` §4-5, `diseno.md` D5.
**Entregable**: las tres herramientas sobre el store (aún sin servidor
MCP: funciones invocables + testes), con vectorización automática y
dedupe lite en `remember`.
**Aceptación**:
- [x] `remember` crea record `learning` con vector + tsv; keywords guardados
      (+ auditoría null→learning en `record_state_changes`)
- [x] Dedupe: record casi-duplicado (coseno ≥ 0.92) aparece en
      `duplicados_posibles` y el record se crea igual; sin keywords
      solapadas no se reporta
- [x] `capture` escribe raw (agente/sesión opcionales) sin promover nada
- [x] `update_record` re-vectoriza solo si cambia el texto (keywords no)
      y actualiza `updated_at`; no toca estado
- [x] Errores: `validation` y `not_found` con el código del contrato

## H4. Lecturas: `search` híbrido, `get`, `read`, `list_tracks`
**Docs**: `mcp-contract.md` §Lectura, `schema.md` §11 (RRF), `diseno.md` D5.
**Entregable**: búsqueda RRF (pgvector + ts_rank, k=60, candidatos 50),
`get` con provenance descendente, `read` track/profile, `list_tracks`.
**Aceptación**:
- [x] Query ES encuentra record EN y viceversa (mixto es/en, D3)
      — `test/h4-model.test.ts` (integración, modelo real).
- [x] `debunked` excluido por defecto; incluido con filtro explícito
- [x] Hit `disputed` trae la otra cara en `relaciones` (D9)
- [x] `get` incluye evidencia raw, relaciones, historial de estados y
      resumen de feedback
- [x] Capa `raw` del search funciona (fallback Hex)

**Notas de implementación**:
- RRF en SQL (k=60, 50 candidatos/rama) con `UNION ALL` + `SUM(1/(k+r))`
  sobre `row_number()` de cada rama (vec + FTS `plainto_tsquery`).
- Filtros de estado/tipo inlineados (valores validados contra los enums
  fijos del dominio); el binding de arrays de enum en PGlite no es
  confiable.
- `search` llama `assertEmbedding` (D4): query vectorizada con el
  modelo sellado en `index_meta`.
- Lecturas vía puerto: `MemoryRepository` ganó `searchRecords`,
  `searchRaw`, `getProvenance`, `getProvenanceBatch`, `getEvidence`,
  `getRelations`, `getStateHistory`, `getFeedbackSummary`,
  `listTracks`, `getTrack`, `getProfile`; orquestación en
  `MemoryService`.

**Review H4 — fixes aplicados**:
- **M1 (D10)**: `capa=all` es ahora *grafo primero*: records siempre
  primeros; raw solo rellena los slots que records no llenó (las ramas
  RRF por capa no están calibradas entre sí). Contrato actualizado.
- **M2**: `src/memory/presenters.ts` serializa `get`/`read`/
  `list_tracks` a la forma exacta del contrato (snake_case, fechas
  ISO). H8 debe usarlos siempre; test de forma en
  `test/presenters.test.ts`.
- **M3**: `searchRecords` valida enums internamente (defensa en
  profundidad: el puerto no confía en el servicio).
- **M4**: provenance de search en batch (`getProvenanceBatch`, una
  query con `= ANY($1::uuid[])`).
- **M5**: `get` corre entero en una transacción (snapshot
  consistente; queries secuenciales dentro de la tx).
- **M6**: `score` documentado como relativo (no probabilidad); nota
  `records_ts_rank` resuelta en `schema.md`; typo "canditados";
  tests nuevos: orden de `capa=all`, `get` vacío (ceros/vacíos), DB
  vacía, `list_tracks` vacío, limite 0/50/51, tipos+estados
  combinados, forma contractual de DTOs.
- Deuda reconocida (no bloqueante): dividir `MemoryRepository` /
  `MemoryService` en lecturas/escrituras antes de H5/H6; incluir
  `fuente`/`origin` en hits raw (H7); validación de schema de input
  en el adaptador MCP (H8); `getStateHistory` con timestamps empatados
  (UUID decide orden).

## H5. Estados y feedback: `set_state`, `feedback`, `review_queue`, `resolve_review`
**Docs**: `mcp-contract.md`, `schema.md` §7-8b, `diseno.md` D9/D13.
**Entregable**: transiciones con matriz + auditoría; feedback con efecto
automático (`contradicts` → relación + `disputed`); cola de revisión.
**Aceptación**:
- [x] Matriz del contrato aplicada: transición inválida →
      `invalid_transition` (`STATE_TRANSITIONS` en `types.ts`,
      consumida por `states.ts`).
- [x] Toda transición escribe `record_state_changes` (actor +
      justificación) — incluida la automática de `feedback` (actor=
      `feedback`, justificación=`nota` o `feedback:contradicts`).
- [x] Reactivar desde `debunked` exige justificación no vacía (la
      justificación es obligatoria en toda transición, lo cubre).
- [x] `feedback contradicts` crea relación + pasa a `disputed` al
      instante — decisión A: `contradice_id` opcional; con target →
      relación (idempotente, índice único) + `disputed` del fuente;
      sin target → `disputed` + `review_items` kind=contradiction
      (D13). Migración 003.
- [x] `review_queue` lista pendientes; `resolve_review` marca
      accepted/dismissed sin borrar. Alcance H5: solo marca; la
      ejecución de `payload.accion_sugerida` es de H6 (documentado
      en el contrato).

**Notas de implementación**:
- Módulos aislados para no engordar el servicio: `states.ts`,
  `feedback.ts`, `reviews.ts` + `guard.ts` compartido; `MemoryService`
  delega. Presenters H5: `presentSetState`, `presentFeedback`,
  `presentReviewQueue`, `presentResolveReview`, `presentUpdateRecord`
  (fecha ISO).
- Contrato de `review_items.payload` fijado: `resumen` obligatorio,
  `evidencia` y `accion_sugerida` opcionales (mcp-contract.md).
- `confidence` se serializa como número (PG lo devuelve string).
- Resolver un item ya resuelto → `validation` (no se sobrescribe una
  decisión humana).
- Migración 003: `feedback.target_record_id`,
  `review_items.resolution_note`, índice único
  `(from_id, to_id, kind)` en `record_relations`.
- Test de H1 ya no hardcodea la cantidad de migraciones.

**Fixes de la re-review H5** (commit posterior a `e8d6a03`):
- **P0-1**: `setState` y `reportFeedback` leen record/target y
  validan la matriz **dentro** de la transacción (PGlite serializa
  queries pero no el read-modify-write del servicio). Tests de
  concurrencia verifican cadena de auditoría consistente y una sola
  transición a `disputed` con feedback concurrente.
- **P0-2**: `resolve_review` atómico — `UPDATE ... WHERE
  status='pending' RETURNING`; la segunda resolución concurrente
  recibe `validation` tras discriminar inexistente vs ya resuelto.
  Test con `Promise.allSettled`.
- **P1-1**: `useful` + `contradice_id` → `validation` (antes se
  ignoraba en silencio).
- **P1-2**: helper compartido `isUuid` (`src/memory/uuid.ts`);
  ids malformados → `validation` en set_state, feedback
  (id+contradice_id), resolve_review y también get/read/update_record
  (consistencia global).
- **P2**: dedupe de review items `contradiction` pendientes por
  record (`hasPendingReviewItem`); `review_queue` con queries
  secuenciales; `payload.resumen` se fuerza string al serializar;
  asserts de schema 003 en H1 (columnas + `fb_target_idx` +
  `rel_pair_kind_uniq`); test de `presentUpdateRecord`; test de
  matriz completa (los pares inválidos son exactamente los
  self-pairs); orden `created_at DESC` y `limite=100` en
  review_queue.
- Pendiente no bloqueante: `rel_pair_kind_uniq` en 003 fallaría en
  un upgrade con relaciones duplicadas manuales (H4 no insertaba
  relaciones, improbable); si aparece datos importados, dedupe
  previo en una migración 004.

## H6. Curador: pipeline + jobs + schedule
**Docs**: `curator.md`, `diseno.md` D6/D12/D13, `schema.md` §3.
**Entregable**: pipeline de 8 etapas con `DecisionProvider` (Jev, detrás
de interface + mock para testes) y `CuratorLLMProvider` (OpenAI-compatible,
mock para testes); tabla `jobs` con watermark; schedule cron +
`run_curator`.
**Aceptación**:
- [x] Con mocks: corrida destila raw → records con provenance obligatoria
      (`record_sources` validada contra el lote; sin provenance real →
      `review_items`, nunca se inserta).
- [x] Dictámenes de confianza media crean `review_items` con evidencia
      y `accion_sugerida` (nada se pierde; baja ignora el par pero
      igual pregunta contradicción si hay candidata similar).
- [x] Confianza alta aplica acción y audita (actor=`curator:decision`
      en contradicciones con relación + ambos a `disputed`).
- [x] Reintentar un job `curate` fallido no re-procesa (watermark
      compuesto `(created_at, id)` en `curator_state`, migración 004;
      se avanza dentro de la misma tx que consolida el lote).
- [x] Provider caído → job `failed` con error, data consistente (el
      lote revierte completo; lo commiteado conserva su watermark).
- [x] Tracks ≤ 20 (budget duro `MAX_TRACKS`); profile con budget
      (`PROFILE_MAX_CHARS`) + restore si no valida
      (`profile_history.valid=false`, se conserva la versión anterior).

**Notas de implementación**:
- Módulo nuevo `src/curator/` (types/providers/pipeline/store/schedule/
  service) — no engorda `MemoryService`/`MemoryRepository`.
- `DecisionProvider` + `CuratorLLMProvider` detrás de interfaces
  (D12); implementaciones HTTP OpenAI-compatible + mocks en tests
  (`test/helpers/curator-mocks.ts`). Sin red en `test:hermetic`.
- Etapas 7–8 con trigger estilo NapMem evaluado en batch
  (`countRecordsSince` desde `last_tracks_at`/`last_profile_at`).
- `resolve_review` accepted ejecuta `payload.accion_sugerida` EN LA
  MISMA transacción (promotion/link/merge/retype); si la acción falla
  (p.ej. matriz D9), la resolución se revierte. Actor de auditoría:
  `review:<actor>`.
- Schedule cron mínimo propio (5 campos, sin dependencia externa);
  `amh start` lo arranca si `config.schedule.enabled`; CLI nueva
  `amh curate --tareas ... --batch-size ...`.
- `updateRecordType` agregado al puerto (acción retype).

**Review externa H6 (commit `1c7c3c1`) — fixes aplicados** (verdict:
H6 no sólido todavía; 4 P0 + varios P1). Todos corregidos y con test de
regresión que reproduce el bug:
- **P0-1 lock de corrida**: mutex in-process en `runCurator` (D2 = un
  solo proceso; scheduler+CLI+MCP comparten el camino). Dos corridas
  concurrentes ya no procesan el mismo raw dos veces.
- **P0-2 D4**: `assertEmbeddingSealed` + `sealIndexMeta` (nuevo módulo
  `src/embeddings/assert.ts`) antes/escribiendo embeddings. El curador
  ya no bypassa `config.embedding`/`index_meta`; mismatch →
  `embedding_mismatch` fail-loud sin escribir nada.
- **P0-3 duplicado medio ejecutable**: el record destilado se inserta en
  `learning` y el review item lleva `record_ids=[nuevo, top]`; al
  aceptar, el `merge` sugerido se ejecuta (antes `record_ids` vacío →
  `validation` y el item quedaba pendiente para siempre).
- **P0-4 candidatos sin keywords**: nuevo `findSimilarRecords` (similitud
  pura, sin filtro `keywords &&`) para el curador; el filtro estricto se
  mantiene solo en el dedupe de `remember`.
- **P1-1** `accion`/`target_id` de la destilación se usan como hint
  validado (update/merge directo sobre el target).
- **P1-2** merge une provenance (`unionProvenance`: copia los
  `record_sources` del target al nuevo + los del lote).
- **P1-3** contradicción de confianza baja (`yes`) → `review_items`
  `low_confidence` (nunca se descarta en silencio).
- **P1-4** provenance estricta: un `raw_id` foráneo entre válidos rechaza
  el record completo (va a revisión).
- **P1-5** `transitionTo` devuelve booleano; `transiciones_estado` cuenta
  solo transiciones reales.
- **P1-6** corroboración (promueve a `verified` con confianza alta +
  relación `supports`) y dictamen de tipo (re-clasifica tipo inválido)
  implementados — ya no son código muerto.
- **P1-7** `replaceTrackEvidence` borra+reinserta (no acumula); `record_ids`
  del LLM se validan con `isUuid` antes de la query.
- **P1-9** providers lazy según `tareas` (`buildCuratorDeps` solo exige
  los providers que la corrida usa).
- **P1-10** `applyAccionSugerida` valida `isUuid` + existencia del target
  en link/merge (`validation`/`not_found`, no `internal`).
- **P1-11** `profile_history` guarda el contenido **intentado** (aunque
  sea inválido) para auditar qué propuso el LLM.
- **P2**: cron dom/dow con OR estándar + parser estricto (rechaza
  `1-2-3`); `HttpDecisionProvider` valida `yes` booleano; código muerto
  eliminado (`getJob`/`requeueJob`/`countUsefulFeedback`); provider de
  embeddings compartido en el scheduler; mensaje `amh start` actualizado;
  H1 asserta `curator_state` + `rec_source_raw_idx`.
- **Docs sincronizados**: `schema.md` §3b (`curator_state`, watermark
  compuesto, lock), `curator.md` (watermark fuera de `jobs.payload`,
  alcance real, merge/provenance, corroboración), `mcp-contract.md`
  (`batch_size`, `review_items_creados`, `tipo_destino`, errores).
- **Deuda anotada (no bloqueante)**: recuperación de jobs `running`
  colgados si el proceso muere a mitad de corrida (H8/ops).
- **Tests**: +18 de regresión (reproducen cada bug de la review). Suite
  123/123, hermetic 105/105, build idempotente con 004.

**Re-review H6 post-fixes (commit `a7193ca`) — veredicto: H6 sólido, se
puede avanzar a H7.** Cerró todos los P0 y la mayoría de P1. Residuales
atendidos en este commit (cada uno con test de regresión):
- **P1 hint merge + tipo inválido**: el hint `accion`/`target_id` se
  aplica DESPUÉS de resolver el tipo (`dValido`), así que un `tipo`
  inválido con `accion=merge` ya no intenta insertar un enum inexistente
  (`22P02` → job `failed` en loop). Ahora: dictamen de tipo → merge, o
  revisión (`type`); el job termina `done`.
- **P2-1** el `merge` de `resolve_review accepted` (duplicado medio) une
  la provenance del target al nuevo (igual que el merge del hint).
- **P2-2** los ítems de contradicción (media/baja) encolan con
  `record_ids=[nuevo, top]`, no con `[]`.
- **P2-3** cron: un campo que cubre todos sus valores (`*/1`) se trata
  como irrestricto `*`.
- **P2-5** `assertEmbeddingSealed` verifica también las dims reales de
  los datos contra el provider (defensivo).
- **P2-6** D4 solo se valida cuando la corrida escribe vectores
  (`destilar`/`reconciliar`/`tracks`); `estados`/`profile` no exigen URLs
  de embeddings.
- **P2-7** `src/index.ts` exporta el namespace `curator`.
- **Docs**: `curator.md` (D4 condicional + sección "Review post-fix").
- **Menores pospuestos (no bloquean)**: `updateTrack` sin re-embed (H4 no
  busca en tracks), `CORROBORATION_MIN` fijo, `kind` de ítems de
  provenance inválida; jobs `running` colgados + timeout `run_curator`
  → H8.
- **Tests**: +8 de regresión (incl. P2-6: `estados`/`profile` con el sello
  roto). Suite **131/131**, hermetic **113/113**, typecheck/lint/build
  verdes.

## H7. UI MD (solo lectura)
**Docs**: `ui-spec.md`, `diseno.md` D11/D13.
**Entregable**: Hono sirviendo `/ui` (9 rutas) en el proceso del hub;
markdown-it con `html:false`; badges de estado; sección de revisión en
el inicio; token bearer si `server.token`.
**Aceptación**:
- [x] Las 9 rutas responden 200 con datos de prueba
- [x] HTML escapado (no se renderiza HTML del contenido)
- [x] Badges de estado con los 5 colores del spec
- [x] Inicio muestra badge "Pendiente de revisión" con el conteo real
- [x] Con token configurado, `/ui` sin token redirige/pide auth
- [x] Funciona sin internet (CSS local, modelo cacheado)

**H7 — implementación** (bounded context `src/ui/`, 45 tests
herméticos vía `app.fetch` + smoke HTTP real con `@hono/node-server`):
- **Rutas** (`src/ui/server.ts`): las 9 de `ui-spec.md` bajo `/ui`
  (inicio, records, record/:id, raw/:id, tracks, tracks/:id, profile,
  search, review). Errores `ToolError` → página amigable con el status
  del contrato (404/400/500).
- **Render** (`src/ui/render.ts`, `src/ui/views.ts`, `src/ui/css.ts`):
  server-rendered sin framework; markdown-it `html:false` + `esc()` en
  todo valor dinámico; CSS único embebido (sin CDN, offline);
  badges de estado con los 5 colores del spec (D9) + tipo neutro.
- **Auth** (ui-spec §Auth): si `server.token`, exige header
  `Authorization: Bearer` (esquema case-insensitive), cookie HttpOnly
  `amh_token`, o `?token=` (que se recuerda en cookie al entrar); si no,
  401 con página de login. **Sin token → bind forzado a loopback**
  (`resolveUiBind` en `config.ts`: normaliza `token:""`→`null` y, si no
  hay token, fuerza `127.0.0.1` aunque `server.host` sea `0.0.0.0`; D2).
- **Datos**: todas las lecturas vía `MemoryService` (única vía de
  acceso). Nuevos métodos de solo lectura (sin vectorizar):
  `listRecords` (filtros tipo/estado/q/orden/limite; `debunked` excluido
  por defecto), `getRaw` (raw + records que lo citan),
  `getTracksForRecord` (backlink de track_evidence inverso) y
  `getRecentFeedback` (últimas notas), con sus queries en
  `MemoryRepository`. `TrackSummary` lleva `evidenciaCount` y
  `StateChangeItem` la `justificacion` (D9).
- **Servicio** (`src/cli.ts`): `amh start` monta la UI en
  `config.server` (host/port/token) con `@hono/node-server`, mismo
  proceso que el scheduler (D2). `src/index.ts` exporta `ui`.
- **Notas**: la resolución de revisión es solo lectura en v1 (fase 2);
  el search reutiliza la tool MCP `search` (RRF híbrido, D5) y muestra
  las caras `disputed` juntas (D9).

**Re-review H7 post-fix (commit `f8a394a`) — veredicto: H7 usable y
alineado a `ui-spec.md`.** Cada hallazgo con test de regresión
(`test/h7.test.ts`, +22):
- **P1-1 bind sin token**: `resolveUiBind` normaliza el token (`""`/espacios
  → `null`) y **fuerza bind loopback** sin token (aunque `server.host`
  sea `0.0.0.0`). `amh start` lo usa. Cierra también el acceptance de H8
  “sin token: bind solo 127.0.0.1”.
- **P1-2 `debunked` por defecto**: `listRecords` sin filtro de estado
  agrega `state <> 'debunked'` (ui-spec: solo con filtro explícito);
  afecta a `/ui/records` y al inicio. Con `?estado=debunked` explícito sí
  se muestra.
- **P2-1 historial**: `StateChangeItem.justificacion` (columna
  `justification`) seleccionada y renderizada en la tabla de historial.
- **P2-2 feedback**: `getRecentFeedback` (nuevo) + sección “Últimas
  notas” en el detalle del record (fecha, agente, veredicto, nota).
- **P2-3 tracks**: `TrackSummary.evidenciaCount` (subquery `count` sobre
  `track_evidence`) mostrado en `/ui/tracks`.
- **P2-4 search**: el form agrega checkboxes de `tipo` y `estado`; la
  ruta valida contra los enums antes de llamar al servicio (un
  `?estado=basura` se ignora, no 400). Ídem `estado` en `/ui/records`
  (UX tolerante).
- **P2-5 cookie malformada**: `parseCookie` envuelve `decodeURIComponent`
  en try/catch y descarta el par inválido (antes `amh_token=%` → 500).
- **P2-6 smoke HTTP real**: test de integración con `serve({port:0})`
  + request real + cierre (antes solo `app.fetch`).
- **Menores**: esquema `Bearer` case-insensitive; encabezados de
  endurecimiento (`X-Content-Type-Options`, `X-Frame-Options`,
  `Referrer-Policy`, CSP `default-src 'none'` + `img-src 'self' data:` →
  el contenido MD no genera requests remotos, offline estricto);
  contador de `/ui/review?estado=accepted` refleja el listado; muerto
  `buildQuery` eliminado; nota de `ILIKE` sin índice y cookie sin
  `Secure` documentadas en código.
- **Deuda estructural anotada (no bloqueante)**: `MemoryService` /
  `MemoryRepository` siguieron creciendo con métodos específicos de la
  UI; a futuro conviene un `UiReadService` / read-model separado (ver
  también la deuda de H4). El contrato MCP no cambió (los presenters
  mapean campos explícitos).
- **Deuda de snapshot (no bloqueante, impacto bajo)**: el detalle del
  record y las “últimas notas” de feedback se leen en queries separadas
  (no en una misma transacción), por lo que podrían venir de snapshots
  distintos si hay una escritura entremedio. Para una UI de solo lectura
  es aceptable; un `UiReadService` lo resolvería con una lectura
  combinada.

## H8. Transporte MCP HTTP + empaquetado
**Docs**: `mcp-contract.md` §Notas, `diseno.md` D2/D14.
**Entregable**: servidor MCP Streamable HTTP en `/mcp` (mismo proceso),
auth bearer, CLI completo (`init`/`start`/`install-service`/`doctor`),
unit systemd generado, README de instalación. **El bind del servidor MCP
reutiliza `resolveUiBind`** (no leer `config.server.host` crudo): sin
token fuerza loopback, evitando re-exponer el hub sin auth (residual #10
de la re-review de H7).
**Aceptación**:
- [x] Un cliente MCP se conecta por HTTP desde otro proceso/host con token
- [x] Sin token: bind solo 127.0.0.1
- [x] Las 12 herramientas del contrato disponibles vía MCP y funcionan
      end-to-end (capture → remember → search → get → feedback)
- [x] `amh install-service` genera unit válido; `amh doctor` diagnostica
      config/modelo/providers/jobs
- [x] `npm pack` instala en ambiente limpio y `amh init && amh start` funciona

### H8 — implementación

- **Transporte**: `src/mcp/` (bounded context nuevo). `server.ts` usa el
  transporte **Web-Standard** del SDK oficial
  (`WebStandardStreamableHTTPServerTransport`), que conversa
  Request/Response y encaja directo con Hono / `@hono/node-server`. Modo
  **stateful**: cada `initialize` crea transport+server (las 12 tools se
  registran por sesión) y rota por `Mcp-Session-Id`; poda de sesiones
  inactivas (30 min). `tools.ts` registra las 12 tools con schemas zod
  (validación de tipo en el adaptador) y serializa **siempre por los
  presenters** de `memory/presenters` (contrato snake_case + ISO).
- **Bind reutiliza `resolveUiBind`** (residual #10 re-review H7): `amh
  start` resuelve UN bind (host/puerto/token) y lo comparte para `/ui` y
  `/mcp`; sin token fuerza loopback. El dispatch por pathname manda
  `/mcp` al handler MCP y el resto a la UI.
- **Auth**: bearer estático (`server.token`), esquema case-insensitive;
  sin token → libre (protegido por el bind loopback). Identidad por
  conexión: el `actor` es el `clientInfo.name` del cliente MCP
  (`creado_por`/auditoría); sin identificar → `anonymous`.
- **CLI**: `amh start` monta UI+MCP en el mismo proceso; nuevo
  `amh install-service` genera unit systemd de usuario (ExecStart con
  node + `dist/cli.js`); `amh doctor` ya no reviente en un data dir sin
  inicializar (reporta "corré `amh init`").
- **Deuda atendida**: recuperación de jobs `running` colgados al arrancar
  (`CuratorStore.recoverInterruptedJobs`, marca `failed` — el data dir
  tiene lock de un solo dueño, D2). Validación de input en el adaptador
  (zod). **Diferida**: timeout configurable de `run_curator` (requiere
  semántica de cancelación; se documenta como deuda).
- **Tests** (`test/h8.test.ts`, 11): cliente MCP **real** del SDK
  (`StreamableHTTPClientTransport`) sobre puerto efímero — lista las 12
  tools, flujo end-to-end capture→remember→search→get→feedback, set_state
  + feedback contradicts (con y sin `contradice_id`) + review_queue +
  resolve_review, update_record/list_tracks/read, run_curator (estados
  end-to-end + `curator_unavailable`), errores del contrato, auth bearer
  (401/conecta), identidad por conexión, bind loopback, 404 de sesión.

### H8 — review externa: fixes aplicados

Hallazgos de la review externa de H8. Estado: **cerrados**.

- **P1-1 DNS rebinding** (`/mcp` y `/ui`): nuevo `bindAllowlists(host,
  port)` en `config.ts` deriva allowlists de `Host` y `Origin` para el
  bind y las variantes loopback (**IPv6 entre corchetes en ambos**,
  como lo envía node http — ver re-review abajo). `/mcp` activa
  `enableDnsRebindingProtection` del transporte del SDK con esas
  allowlists; `/ui` agrega un middleware opt-in que rechaza
  `Host`/`Origin` ajenos con 403. Requests **sin** `Origin`
  (clientes no-browser) pasan; la protección anti-rebinding se apoya en
  `Host`. `amh start` deriva las allowlists del bind resuelto y las pasa
  a ambas superficies.
- **P1-2 contrato de errores**: `McpServer.registerTool` del SDK convierte
  un fallo de validación en `McpError(-32602)` con **su** texto, fuera del
  contrato `{ error: { code, message } }`. La primera reacción (schemas
  permisivos: `z.unknown()`) cerró el síntoma pero degradó
  `tools/list` — corregido en la review post-fix (siguiente sección):
  ahora el adaptador usa el `Server` de bajo nivel y valida él mismo.
- **P2 sesiones**: límite `maxSessions` (default 100) → `503 -32002
  "Too many MCP sessions"`; contador `inFlight` para no podar sesiones
  con requests en vuelo; `401` ahora emite `WWW-Authenticate: Bearer`;
  `DELETE /mcp` cierra la sesión y reusar el id da `404`.
- **P2 `install-service`**: generación de la unit extraída a
  `src/systemd.ts` (función pura, testeable sin filesystem):
  `systemdQuote` escapa `%`→`%%` y cita argumentos con espacios;
  `buildServiceUnit` arma el `ExecStart`. Según D14 el comando solo
  **genera** la unit (no la habilita).
- **Tests de regresión**: `test/h8-security.test.ts` (16) cubre
  allowlists, 403 Host/Origin en `/mcp` y `/ui`, `WWW-Authenticate`,
  límite de sesiones, `DELETE`, contrato P1-2, `recoverInterruptedJobs`,
  `doctor` sin init y `npm pack`; `test/install-service.test.ts` (6)
  cubre `systemdQuote`/`buildServiceUnit`.

### H8 — re-review externa: fixes aplicados

Segunda review sobre `9d1d35b`. Estado: **cerrados** (P1-1, P1-2 y los P2
accionables; el timeout de `run_curator` sigue siendo deuda diferida por
diseño — requiere semántica de cancelación).

- **P1-1 IPv6 y binds wildcard** (`bindAllowlists`): IPv6 va **entre
  corchetes tanto en `Host` como en `Origin`** (node http envía
  `Host: [::1]:puerto`; la versión anterior generaba `::1:puerto` y todo
  cliente IPv6 legítimo recibía 403). Bind wildcard (`0.0.0.0`/`::`/`*`)
  → listas vacías = **sin chequeo**: `resolveUiBind` garantiza que un
  wildcard solo existe con token (sin token fuerza loopback), así que la
  protección es la auth bearer — enumerar los Hosts LAN de los clientes
  (IP real, hostname, multi-homing, Docker) es frágil. Esto cierra el
  acceptance "cliente MCP desde otro host con token" y elimina el
  `":::8787"` basura que armaba `::`.
- **P1-2 tipos incorrectos → contrato**: `texto: 123`,
  `keywords: "no-array"`, `get {id: 123}`, `search {limite: "5"}` y
  `run_curator {batch_size: "1"}` devuelven `{ error: { code:
  "validation" } }`, nunca el `-32602` del SDK. En `run_curator` los
  inputs se validan **antes** de `buildCuratorDeps` (un tipo incorrecto
  debe dar `validation`, no `curator_unavailable`).
  > **Superado por la review post-fix**: la implementación de esta ronda
  > (schemas `z.unknown()` + helpers `str`/`strArr`/`int`) rompía el
  > `inputSchema` de `tools/list`; ver la sección siguiente, que es el
  > diseño vigente.
- **P2 race de `maxSessions`**: la reserva de slot es síncrona (counter
  `initializing` incrementado antes del primer await); dos `initialize`
  concurrentes ya no superan el límite. Test con `Promise.all`.
- **P2 poda de sesiones testeable**: `pickPrunableSessions` exportada
  como función pura (test unitario del caso `inFlight > 0` conserva la
  sesión) + test seams `sessionIdleMs`/`cleanupIntervalMs` en `McpDeps`
  para exercitar la poda real (idle 40 ms → reusar sesión da 404).
- **P2 `token: ""`**: `createMcpHandler` normaliza `""`/espacios →
  `null` (sin auth), igual que `resolveUiBind` y `createUiApp` —
  defensa en profundidad en la API pública.
- **P2 `systemd-analyze`**: test automatizado verifica la unit generada
  (con paths que llevan espacios y `%` a la vez) contra
  `systemd-analyze verify` real; solo exige que no se queje de nuestra
  unit (el exit code puede ser ≠ 0 por unidades del sistema ajenas).
  **Decisión D14 confirmada**: `install-service` solo **genera** la
  unit; el CLI imprime los comandos `systemctl` (sin side-effects en
  containers/CI).
- **P2 empaquetado end-to-end**: nuevo `test/pack-install.test.ts`
  (excluido de `test:hermetic` por requerir red): `npm pack` →
  `npm install` del tarball en proyecto limpio → `amh --version`,
  `amh doctor`, `amh init` y `amh start` (spawn real + `GET /ui`).
- **Tests**: `h8-security` 16 → **26**, `install-service` 6 → **7**,
  `pack-install` nuevo (1). Suite completa: **226 tests**.

### H8 — review post-fix: `inputSchema` tipado sin perder el contrato

Tercera review (sobre `be6417d`): los dos P1 anteriores estaban cerrados,
pero el fix de tipos había degradado el contrato machine-readable. Estado:
**cerrados** (P1 y los P2 accionables; el timeout de `run_curator` sigue
como deuda diferida explícita).

- **P1 `inputSchema` vacío → `tools/list` tipado**: con
  `z.unknown().optional()` cada campo se publicaba como `{}` (sin `type`,
  sin `enum`, sin `required`). Se evaluaron y descartaron dos variantes
  intermedias probadas empíricamente contra zod 4.6.7:
  `z.string().optional().catch(...)` conserva tipos/enums/`required` pero
  filtra el sentinel de `.catch()` como `"default"` al JSON Schema y no
  distingue "ausente" de "tipo incorrecto". **Solución vigente**: el
  adaptador ya no usa `McpServer.registerTool`; registra él mismo
  `tools/list` y `tools/call` sobre el `Server` de bajo nivel del SDK. El
  mismo schema zod tipado sirve para las dos cosas:
  `z.toJSONSchema(schema, { io: "input", target: "draft-7" })` para
  `tools/list` (types, enums y `required` reales, sin `$schema` ni
  `default`) y `schema.safeParse(args)` en `tools/call`, cuyo fallo se
  devuelve como `ToolError("validation")` con la ruta del campo
  (`texto: expected string, received number`) — el contrato
  `{ error: { code, message } }` intacto. Los helpers
  `str`/`strReq`/`strArr`/`int` desaparecen: la validación de tipos es
  declarativa en el schema.
- **P2 `maxSessions` configurable**: `config.server.maxSessions`
  (opcional, entero 1-1000; ausente = default 100) validado por
  `validateConfig` y pasado por `amh start` a `createMcpHandler`.
- **P2 límites del contrato en el dominio**: `SEARCH_MAX_LIMITE` (50) y
  `REVIEW_QUEUE_MAX_LIMITE` (100) viven en `memory/types.ts` y los usan
  tanto el JSON Schema (`min`/`max`) como la validación semántica de los
  servicios — un solo número, sin drift.
- **P2 cierre de recursos**: si `registerTools`/`server.connect`/
  `handleRequest` lanzan, el `finally` cierra transport y server; el
  hand-off a `sessions` los pone a `null` para no cerrar la sesión viva.
- **P2 `pack-install` sin falso positivo**: el test ya no usa 8787 (si
  estaba ocupado el CLI avisa y seguía, y el test pasaba sin HTTP). Ahora
  fija un puerto libre en `config.server` del data dir, **exige**
  `Hub HTTP en http://127.0.0.1:<puerto>` y verifica `GET /ui` + un
  `POST /mcp` sin sesión (4xx del transporte, no 404 de la UI).
- **P2 decisión wildcard fijada por test**: con bind wildcard + token
  válido un `Origin` ajeno se acepta por diseño (la auth bearer es la
  defensa) y sin token sigue dando 401.
- **P2 CI**: el workflow corre `npm run test:hermetic` (sin red ni
  descarga del modelo); `npm test` completo —con el modelo real y el test
  de empaquetado— queda para local, documentado en README.
- **P2 D14**: el texto de `diseno.md` decía "genera y habilita"; se
  ajustó a "genera" + comandos `systemctl` impresos (sin side-effects).
- **Deuda diferida (explícita)**: `run_curator` no tiene timeout
  configurable; `inFlight` evita la poda de una sesión ocupada, pero una
  corrida del curador que no termina bloquea esa tool call. Requiere
  semántica de cancelación (deuda anotada, no implementada en H8).
  **→ Cerrada después: ver "H8 — deuda del timeout: cerrada" abajo.**
- **Tests**: nuevo `tools/list` con schema real (types, enums de
  `tipo`/`estado`/`veredicto`/`capa`/`destino`/`resolucion`/`tareas`,
  `required`, cero `default`/sentinels), wildcard+token con `Origin`
  ajeno, `maxSessions` en `validateConfig`. Suite completa: **229 tests**
  (226 + 3 nuevos).

### H8 — 4ª review (aprobación): fixes finales

Review sobre `07da379`: **H8 aprobado**. Quedaron dos P2 menores, cerrados
aquí (más la deuda del timeout, aceptada):

- **`remember.tipo` obligatorio en el schema**: figuraba opcional en el
  `inputSchema` aunque el contrato y el servicio lo exigen — un cliente
  que confía en el schema podía omitirlo y fallar en runtime. El schema
  ahora lo declara obligatorio (`required: ["texto", "tipo"]`), el test
  de regresión fija el nuevo `required`, y `mcp-contract.md` lo anota. El
  servicio sigue revalidando el enum (defensa en profundidad).
- **`run_curator.batch_size` con tope**: sin `max`, el JSON Schema
  publicaba `9007199254740991` (ruido). `CURATOR_MAX_BATCH_SIZE = 1000`
  en `curator/types.ts` (re-exportada en el barrel); el schema publica
  `min(1).max(1000)` y el pipeline conserva su validación de entero >= 1.

### H8 — deuda del timeout: cerrada

La deuda diferida de H8 (timeout de `run_curator`) quedó implementada con
aborto **cooperativo** (no `Promise.race`, que dejaría la corrida viva):

- **Contrato**: nuevo código `curator_timeout` en `ToolError`; nuevo
  `config.curator.timeout_ms` (opcional, entero 0..`CURATOR_MAX_TIMEOUT_MS`
  = 24 h; 0 = sin timeout) validado por `validateConfig` y leído por
  `buildCuratorDeps`. `run_curator.timeout_ms` (MCP) y `amh curate
  --timeout-ms` (CLI) sobreescriben el default por corrida.
- **Aborto real**: `runCurator` arma un `AbortController` con timer
  (`reason = ToolError("curator_timeout")`) DESPUÉS de adquirir el lock;
  `throwIfAborted` se chequea en las fronteras de etapa y dentro de las
  tx (destilar/tracks/profile/estados + `transitionTo`). El signal se
  propaga a los providers (`ProviderCallOptions.signal`); `postJson` lo
  combina con el timeout HTTP (60 s) y distingue el origen
  (`curator_timeout` vs `curator_unavailable`).
- **Consistencia**: timeout antes de la tx → no se escribe nada; dentro
  de la tx → rollback, watermark intacto; tras un lote commiteado → el
  watermark queda en ese lote y el reintento continúa desde ahí. El job
  queda `failed` con `run_curator excedió N ms`. Límites conocidos
  documentados en `curator.md`: el timer no cuenta la espera del lock y
  un `embed()` en curso termina (transformers.js no acepta abort).
- **Tests**: h6 (+6: timeout antes de escribir, lote parcial + retry,
  rollback dentro de tx, default de `deps.timeoutMs`, `timeoutMs`
  inválido → validation sin job, timer limpio), h8 (+1: `timeout_ms` en
  `tools/list` con rango real; +1 end-to-end con provider HTTP colgado →
  `curator_timeout` en el contrato y job failed), h1 (+1: validación de
  `curator.timeout_ms`).
- **Docs**: `mcp-contract.md` (input `timeout_ms`, código de error,
  semántica de aborto/watermark), `curator.md` (§timeout cooperativo),
  `schema.md` (shape de `config.curator`), README (`amh curate
  --timeout-ms`).
- **Verificación**: suite completa **237/237**, hermética **218/218**,
  typecheck/lint/build limpios.

### H8 — review del cierre de la deuda: fixes finales

Review externa del commit del timeout. Veredicto: el cierre estaba bien
encaminado pero incompleto. Estado: **cerrados**.

- **P1 `runProfile` podía terminar `done` tras el timeout**: el
  early-return de `runProfile` ("sin records nuevos") saltea todos los
  chequeos internos, y `runCuratorInner` no chequeaba el signal entre
  `runProfile` y `markJobDone` → con la query lenta, la corrida tardaba
  más que el timeout y el job quedaba `done`. Fix: `throwIfAborted`
  final antes de `markJobDone`. Test de regresión con proxy de PGlite que
  retrasa `countRecordsSince` (verificado: falla sin el fix).
- **P2 tx de `runEstados`/`runProfile` podían commitear tras el abort**:
  faltaba `throwIfAborted` al final de sus tx (si el timeout disparaba
  durante la última transición/escritura, la tx commiteaba y después el
  job quedaba `failed` — dato consistente pero aplicado tras el timeout).
  Fix: chequeo final dentro de ambas tx (mismo patrón que `runTracks`/
  `runBatchLoop`, que ya lo tenían).
- **P2 CLI `--timeout-ms` inválido dejaba `hub.lock`**: el
  `process.exit(1)` vivía dentro del try/finally (el finally nunca
  corría) y la validación ocurría después de `openStore`/
  `buildCuratorDeps` (con providers mal configurados podía salir
  `curator_unavailable` en vez del error de validación). Fix: validar
  **antes** de `openStore` y usar `process.exitCode = 1; return` (nada
  que cerrar). Test nuevo `test/cli-curate.test.ts`: exit 1, mensaje y
  data dir sin `hub.lock` (no numérico, negativo, no entero, fuera de
  rango).
- **P2 tests con timers frágiles**: los timeouts de 30–80 ms contra
  PGlite real podían expirar antes de llegar al provider lento en CI de
  2 cores. Subidos a 200–400 ms (h6 y el end-to-end de h8-security);
  los proveedores siguen bloqueados hasta el abort.
- **Tests**: +1 h6 (P1 profile), +2 cli-curate (nuevo archivo).
  Suite completa: **240 tests**.

---

## Review H1–H3 — fixes aplicados antes de H4

Hallazgos de la review externa (A1–A6, M1–M11). Estado:

**P0 (cerrados)**:
- A1 identidad del índice: tabla `index_meta` (migración 002); config +
  provider + data deben matchear o `embedding_mismatch` fail-loud.
- A2/A3 `fuente` se persiste (`records.source`, `raw_entries.origin`);
  `source` queda como tipo de captura (`capture|session|manual`).
- A4 `remember` y `update_record` en transacción (record + auditoría +
  sello del índice atómicos; test de rollback con trigger).
- A5 lock atómico (`open(...,'wx')`, EPERM = vivo, release solo si el
  pid coincide, close garantiza liberación).
- A6 build copia migraciones a `dist/`, `prepublishOnly`, tarball
  verificado con `npm pack --dry-run`.

**P1 (cerrados)**:
- M1/M2 dedupe estricto: keywords vacías no reportan; solapamiento
  filtrado en SQL (`keywords && $2`).
- M3/M4 `update_record`: no-op real no toca `updated_at`; el assert de
  embeddings solo se exige al vectorizar.
- M5 identidad `anonymous` consistente (created_by + auditoría).
- M6 `validateConfig` endurecido (dims enteras, thresholds, server,
  schedule, dedupe); naming unificado `remember_threshold`/
  `candidate_threshold`.
- M7 `job validate` real: el CLI inserta la fila y marca done/failed.
- M8 `amh init` descarga/cachea el modelo; `start` precalienta.
- M9 migraciones a `dist/` + checksum sha256 (`MigrationChecksumError`).
- M10 `embed()` valida forma de salida; `env.cacheDir` sigue siendo
  global (aceptado, un provider por proceso).
- M11 tests herméticos con `FakeEmbeddingProvider` (sin red); tests
  incluidos en el typecheck (`tsconfig.test.json`).

**P2 (higiene cerrada)**:
- [x] `MemoryRepository` (puerto) + `PgMemoryRepository` (adaptador
      PGlite, depende solo de `SqlExecutor`) + `MemoryService`
      (reglas, identidad, transacciones, mapeo de errores DB →
      `internal`). El dominio (`types.ts`) no depende de infra:
      incluye `STATE_TRANSITIONS` como dato para H5.
- [x] README + LICENSE (MIT) + ESLint (`npm run lint`) + CI GitHub
      Actions (Node 22 y 24: lint, typecheck, test, build, `npm pack`).
- [x] `amh doctor` completo: data dir, tablas, índice de embeddings,
      config, migraciones pendientes, jobs failed/queued, modelo
      cacheado y estado de providers (curador/decision).
- [x] Medición de latencia documentada (criterio H2) — ver
      `bench.md`: cold ~3.6 s, warm ~1.8 ms/texto, modelo ~130 MB.
- [ ] Matriz de transiciones consumida por `set_state` (H5).

---

## Re-review H1–H3 — fixes aplicados (segunda pasada)

- **A1 residual (P0)**: datos vectorizados SIN `index_meta` (DB previa a
  la 002 o importados por SQL) ya no pasan: `validateConfig` y
  `assertEmbedding` fallan loud ("sin sello de índice"); DB vacía no
  falla (la primera escritura sella). Tests legacy agregados.
- **Build idempotente (P1)**: `build` hace `rm -rf dist` primero; sin
  anidación `migrations/migrations` ni `.js` huérfanos de la refactor
  (`records.js`, `writes.js`) en el tarball.
- **3a**: fence de más corregido en `mcp-contract.md` (`update_record`).
- **3b**: `doctor` abre con `migrate: false`, detecta pendientes ANTES
  de aplicarlas y luego aplica (data dir nuevo incluido).
- **3c**: `fileURLToPath` en vez de `URL.pathname` (rutas con espacios/UTF-8).
- **3d**: `runValidateJob` usa `crypto.randomUUID()` (convención del
  schema) y marca el job `failed` si `validateConfig` lanza.
- **3e**: `start` falla loud si el `model_id` del provider es
  desconocido (error de config); solo un fallo de descarga (red) es
  aviso no bloqueante.
- **3f**: `test/h2` y `test/h3` etiquetados como integración (modelo
  real); `npm run test:hermetic` corre solo los herméticos (fake).
- **3g**: `vitest.config.ts` con `testTimeout: 30 s`, `hookTimeout: 120 s`.
- **3h**: `index_meta` incluido en el test de schema de H1.

---

## H9. Configuración de modelos y schedule desde la UI
**Docs**: `ui-spec.md` §Configuración, `schema.md` §2, `curator.md`,
`diseno.md` D11 (excepción de escritura).
**Entregable**: `/ui/config` con formularios POST (sin JS) para los
modelos del curador (LLM OpenAI-compatible: url/model/api_key/timeout;
decision provider: provider/url/api_key/thresholds) y para el horario
(`cron` + `enabled`); validación por clave con los mismos validadores de
`validateConfig`; API key nunca re-renderizada; scheduler con fuente
dinámica que re-lee la config en cada tick (30 s) sin reiniciar.
**Aceptación**:
- [x] `/ui/config` renderiza la config actual y guarda LLM, decision
      provider y schedule con redirect 303 + flash
- [x] Errores de validación devuelven 400 con el detalle y no persisten
      (timeout fuera de rango, URL no http(s), umbrales invertidos,
      cron inválido)
- [x] `api_key` se envía como `Authorization: Bearer` (providers) y
      nunca se muestra; vacío conserva, `clear_api_key` borra
- [x] Activar/desactivar/cambiar el cron aplica en el próximo tick sin
      reiniciar (`startScheduler({ getSchedule })`)
- [x] CSRF: POST same-origin; `SameSite=Strict` + allowlist de `Origin`
- [x] Probar conexión de providers (request real, sin persistir) y
      normalización de URLs (base → `/v1/chat/completions`,
      `/v1/systemone`)
- [x] Adaptador real de TypeSafe System One para `provider=jev|typesafe`
      (`noul`/`choice`, `model` configurable) + legacy `{question}`
      para otros providers
- [x] Descubrimiento de modelos (`GET /v1/models`) con dropdown para el
      LLM, usando URL/key del formulario sin persistir (draft server-side
      para conservar la key al guardar); Jev mantiene `model` como texto
- [x] Tests herméticos (`test/h9-config-ui.test.ts`, 44)

---

## Estado

| Hito | Estado |
|---|---|
| H1 Esqueleto + schema | [x] |
| H2 Embeddings | [x] |
| H3 Escrituras | [x] |
| H4 Lecturas | [x] |
| H5 Estados/feedback | [x] |
| H6 Curador | [x] |
| H7 UI MD | [x] |
| H8 MCP HTTP + empaquetado | [x] |
| H9 Config de modelos + schedule en /ui/config | [x] |