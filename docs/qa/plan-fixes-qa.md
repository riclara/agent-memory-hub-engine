# Plan de fix — hallazgos QA adversariales (dic 2026)

**Origen**: auditoría adversarial independiente sobre el estado de `main` (H9 + dedupe 0.5/0.45 + search floor 0.30).
**Objetivo**: cerrar los 2 P1 y los 12 P2 sin romper lo que sí se sostiene (FTS OR, RRF, hot-reload, CSRF/Origin, lock de data dir, UI sin JS).
**Regla**: cada fix entra con un test de regresión que **falle antes** del cambio y pase después. Nada de "arreglar y ver".
**Rama**: `fix/qa-adversarial-dic2026` (el working tree actual está 100 % sin commitear: ver Fase 0).

---

## Mapa de prioridades

| # | Hallazgo | Sev | Impacto | Fase |
|---|---|---|---|---|
| P1-1 | Draft viejo pisa la key nueva al guardar tras "Probar" | P1 | Rotación de credencial silenciosamente ignorada | 1 |
| P1-2 | SSRF + key guardada enviada a URL arbitraria | P1/P2 | Exfiltración de keys / escaneo interno | 1 |
| P2-1 | `tracks_actualizados` inflado (15 con 5 tracks) | P2 | Costo, métricas falsas | 2 |
| P2-2 | Fallback `candidate_threshold` = 0.85 | P2 | Dedupe del curador casi nunca dispara si falta config | 2 |
| P2-3 | Log cada 30 s con cron inválido | P2 | Ruido operativo | 2 |
| P2-4 | `/ui/config` sin `no-store` (CSRF cacheable) | P2 | Token viejo / cache | 2 |
| P2-5 | Draft perdido en página de error 400 | P2 | Re-tipear key, draft huérfano | 2 |
| P2-6 | Docs con números de calibración falsos y score 0.87 | P2 | Decisiones basadas en datos falsos | 3 |
| P2-7 | Comentario contradictorio en test | P2 | Confusión | 3 |
| P2-8 | `skip` del curador sin auditoría — **cerrado** (migración 005 `curator_decisions` + instrumentación en `79a1208`) | P2 | Imposible explicar descartes | 4 |
| P2-9 | Stopword-only → vector-only basura | P2 | Resultados sin sentido | 2 |
| P2-10 | FTS no pliega acentos — **cerrado** (migración 006 `tsv_fold` + `amh_unaccent`, queries plegadas en `377ab2b`) | P2 | Falsos negativos ("pagina"/"página") | 4 |
| P2-11 | Perfil/tracks ingieren `learning` no verificado — **cerrado** (gate narrativo `learning|backed|verified` + `state` en el prompt, `disputed` fuera; NO el gate literal `backed|verified` que dejaría el perfil sobre 1 record — ver `4706f35`) | P2 | Datos QA en el perfil real | 0/4 |
| C3/C5 | Piso hardcodeado, empates RRF, "score" sin origen — **cerrado** (empates RRF en P2-7; piso `config.search.min_similarity` + `origen` por hit + `max_vector_only` en `6993943`, v0.2.0) | diseño | Recall/precisión y contrato | 4 |

**Referencias de evidencia** (informe QA): mediciones con `paraphrase-multilingual-MiniLM-L12-v2` real, DB copiada offline, sandbox en `:8899` y fake providers locales.

---

## Fase 0 — Contención e higiene (≈30 min, antes de tocar código)

1. **Commit del trabajo existente** (si no, cualquier `git checkout` borra H9+dedupe+search):

   ```bash
   git checkout -b fix/qa-adversarial-dic2026
   git add -A && git commit -m "wip: H9 config UI + dedupe 0.5/0.45 + search floor (estado QA)"
   ```

2. **Limpiar la contaminación QA del perfil/tracks** (los 10 records QA ya están `debunked`; `listRecordsForCurator` los excluye):

   ```bash
   # con el hub vivo → MCP: run_curator {"tareas":["tracks","profile"]}
   # o con el hub detenido: amh curate --tareas tracks,profile
   ```

   Verificar en `/ui/profile` que desaparecieron "Toby", "puerto 4000" y "typecheck/9 rutas".

3. **Corregir el record que propaga la calibración falsa** (`ea3767e0…`: "paráfrasis 0.62–0.95 / distintos −0.0–0.30"): `update_record` con el texto medido real, o `set_state debunked` + `remember` del corregido. Es la fuente que el curador copió al profile.

4. **Duplicados heredados del agente anterior** (`8f4ef74a`/`987c7eca` idénticos; `75bc60f6`/`07864901`; `a9abe68b`/`5c6dc895`, `created_by=verify-dedupe`): merge o `debunked` del redundante para no ensuciar métricas de dedupe.

5. Anotar las 3 raw entries QA que quedan (no hay tool de borrado): `dc362f6f…`, `3a762390…`, `c97a4578…`.

**DoD Fase 0**: `git status` limpio; profile sin datos QA; sin records `learning` de prueba.

---

## Fase 1 — P1 (≈1 día)

### 1.1 P1-1 — Draft correcto cuando el usuario tipea una key nueva

**Archivo**: `src/ui/server.ts` — `draftForForm` (L481) y `apiKeyForForm` (L491).

**Cambio**:

```ts
// draftForForm: si hay key tipeada, SIEMPRE crear draft nuevo (no reusar el viejo)
const draftForForm = (b: Record<string,string>): string | undefined => {
  const typed = (b.api_key ?? "").trim();
  const url = (b.url ?? "").trim();
  if (typed) return newDraft(url, typed);            // ← fix
  if (b.draft) { const k = draftApiKey(b.draft, url); return k ? b.draft : undefined; }
  return undefined;
};
```

Y en `draftApiKey(id, url)`: devolver la key **solo si** `d.url === url` (normalizado). Un draft deja de ser reutilizable contra otra URL.

**Test** (`test/h9-config-ui.test.ts`):

- `models` con K1 → draft D1; `test` con `draft=D1&api_key=K2` → el hidden `draft` debe ser **D2 ≠ D1**; guardar con D2 → `config.curator.api_key === "K2"`.
- `test` con `draft=D1` y `url` distinta → 400 de validación (no key).

**DoD**: la reproducción del sandbox ya no guarda `QA-OLD-KEY`.

---

### 1.2 P1-2 — La key guardada no viaja a URLs arbitrarias + guard SSRF

Tres capas, de menor a mayor riesgo:

**(a) Política key/URL en `SettingsService`** (`src/settings/service.ts`)

`probeCurator` (L349), `probeDecision` (L374), `lookupCuratorModels` (L398):

```ts
const typed = text(input.apiKey).trim();
const same = normalizeEndpoint(url) === normalizeEndpoint(cfg.url);
if (!typed && !same) {
  throw new ToolError("validation",
    "Para probar/ver modelos de otra URL ingresá la API key explícitamente.");
}
const apiKey = typed || (same ? cfg.api_key : "");
```

`normalizeEndpoint` = `chatCompletionsUrl`/`systemOneUrl` según provider (reusar helpers existentes) para que base vs `/v1` vs endpoint completo cuenten como el mismo destino.

**(b) Guard de destino en `src/settings/probe.ts`** (nuevo `assertProbeUrl`)

- Protocolo http/https (ya).
- `redirect: "manual"` en los `fetch` de `postJson` (L38) y `listModels` (L238): un 3xx es error, no se sigue a metadata.
- Resolver `dns.lookup(host, {all:true})` y **bloquear siempre**: `169.254.0.0/16`, `100.100.100.200`, `fd00:ec2::254`, `fe80::/10`.
- **Permitir por defecto**: loopback (`127/8`, `::1`, `localhost`) + los hosts ya guardados en `config.curator.url`/`config.decision.url`. Cualquier otro destino (RFC1918 incluido) exige estar en `config.server.probe_allowed_hosts` (nueva clave opcional, validada como `string[]`) — el operador la agrega si tiene un LLM en `10.x`.
- Limitar la lectura del body a ~8 KB (`res.body.getReader()` + `cancel()`), no `res.text()` completo: reduce exfiltración SSRF a cuentagotas.

**(c) Defensa en profundidad en la UI**: `apiKeyForForm(b, url)` pasa la key del draft solo si la URL coincide; si no, `undefined` → cae en (a) y da 400.

**Tests**:

- `test/h9-config-ui.test.ts`: servidor fake local; POST `/curator/test` con `url=http://127.0.0.1:PORT` sin key → **200 y `authorization` ausente** (antes: `Bearer <saved>`).
- `test/h9-config-ui.test.ts`: mismo URL guardada, sin key → **sí** manda Bearer (no romper el flujo normal).
- Nuevo `test/probe-ssrf.test.ts`: `assertProbeUrl("http://169.254.169.254/…")` rechaza; `http://localhost:4000` acepta; servidor que responde 302 a `169.254.169.254` → el probe devuelve error sin seguir.

**DoD**: el PoC del informe deja de exfiltrar; `npm test` verde; documentar la nueva clave en `docs/schema.md §2` y `docs/ui-spec.md`.

**Rollback**: cambios aditivos; si el guard resulta demasiado estricto, `probe_allowed_hosts` permite whitelistear sin tocar código.

---

## Fase 2 — P2 de código (≈1 día)

| # | Archivo | Cambio | Test |
|---|---|---|---|
| 2.1 | `src/curator/pipeline.ts` L802 | Deduplicar `proposals` por `id` (Map, gana la última) **antes** de `actualizaciones`; ignorar ids inexistentes. Invariante: `tracks_actualizados ≤ tracks existentes`. | Fake LLM devuelve 3 propuestas para el mismo id → `tracks_actualizados === 1`. |
| 2.2 | `src/curator/service.ts` L117 | `candidateThreshold: dedupe?.candidate_threshold ?? DEFAULT_CONFIG.dedupe.candidate_threshold` (exportar `DEFAULT_DEDUPE`). | Config sin clave `dedupe` → `deps.candidateThreshold === 0.45`. |
| 2.3 | `src/curator/schedule.ts` L205 | Log-once: guardar `lastErrorMessage`; loguear solo si cambió; reset al volver a válido. | 3 ticks con cron inválido → `onError` 1 vez. |
| 2.4 | `src/ui/server.ts` L60/L193 | `Cache-Control: no-store` en todas las respuestas `/ui*` (HTML server-rendered, no hay assets). | `curl -I /ui/config` incluye `cache-control: no-store`. |
| 2.5 | `src/ui/server.ts` L496 | `renderWithError` propaga `draft: draftForForm(b)` y `values` completos. | POST con `timeout_ms=-5` + draft → 400 con hidden `draft` presente. |
| 2.6 | `src/memory/service.ts` `search` | Si `buildFtsTsquery(query) === ""` (solo stopwords) → devolver `{hits: []}` con comentario; evita el vector-only basura de "que". | `search("que")` → `[]`; `search("no")` sigue devolviendo. |
| 2.7 | `src/memory/repository.ts` L502/L543 | Desempate determinista: `ORDER BY f.score DESC, rec.updated_at DESC, rec.id`. | Misma query 10× → mismo orden con empates (caso `jev-latest`). |

**Nota 2.7**: no arregla la relevancia (el record correcto puede seguir 2.º), pero elimina el orden arbitrario y hace reproducible el ranking. Para relevancia, ver Fase 4.

---

## Fase 3 — Docs, calibración reproducible y comentarios (≈½ día)

### 3.1 Corregir números falsos

- `docs/mcp-contract.md` L82-83: reemplazar "paráfrasis ≥ 0,62; distintos ≤ 0,30" por los medidos:

  > Paráfrasis mismo hecho 0,43–0,89 (6/12 < 0,62); distintos cross-domain ≤ 0,23; distintos **mismo dominio** 0,32–0,90. El umbral 0.5 es un **aviso advisory** (recall 11/12), no un clasificador.

- `docs/mcp-contract.md` L220: ejemplo de `score` → `0.0328` (máx RRF 2/61).
- `docs/mcp-contract.md` L234-236: piso 0.30 → "OOD medido 0,05–0,26; **margen 0,04**; relevantes 0,24–0,65; el piso puede ocultar respuestas correctas".
- `docs/schema.md` L49 idem.
- `src/config.ts` comentario de `DEFAULT_CONFIG.dedupe` idem.

### 3.2 Herramienta de calibración

Nuevo `tools/calibrate.ts` + script `npm run calibrate -- samples.jsonl`:

- input: pares etiquetados `{a,b,label:"same"|"diff"}`;
- output: percentiles, histograma, recall/precisión para 0.40/0.45/0.50/0.55 y **umbral sugerido**;
- usa `createEmbeddingProvider` real y el `model_id` de config.

Adjuntar los 36 pares del QA como `docs/calibration-samples.jsonl` para que el número sea reproducible.

### 3.3 Comentario de test

`test/h3.test.ts`: corregir "TAMPOCO se reporta" → "se reporta por similitud pura".

### 3.4 Advertencia de recalibración al cambiar modelo

`src/config.ts` `validateConfig`: extender el error de `index_meta` con:

> "… Reindexación explícita requerida (D4) **y recalibrar `search.min_similarity` + `dedupe`** (ver `npm run calibrate`)."

Opcional: guardar `dedupe.calibrated_for_model` y avisar si difiere de `embedding.model_id`.

**DoD Fase 3**: `npm run calibrate` reproduce la tabla del informe; docs sin afirmaciones no reproducibles.

---

## Fase 4 — Deuda estructural (2–3 días, opcional/priorizable)

1. **Auditoría de dictámenes** (P2-8): migración `005_curator_decisions.sql`:
   `(id, job_id, kind, a, b, answer jsonb, confidence, record_ids uuid[], raw_ids uuid[], created_at)`.
   Escribir en cada `decision.decide()` del pipeline (incluido `skip`). Test: corrida con `skip` deja fila.

2. **Acentos en FTS** (P2-10): PGlite incluye `unaccent.tar.gz`.
   - `CREATE EXTENSION unaccent;`
   - `CREATE FUNCTION amh_unaccent(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT unaccent('unaccent'::regdictionary,$1) $$;`
   - nueva columna generada `tsv_fold` + índice GIN, conmutar queries, drop de la vieja en migración siguiente (rebuild de índice en ventana de mantenimiento).
   - Test: `search("pagina")` encuentra "página".

3. **Gate de verificación en la capa narrativa** (P2-11): `listRecordsForCurator` con `WHERE state IN ('backed','verified')` para `profile/tracks` (o flag `includeLearning` explícito), así una captura `learning` no entra al perfil.

4. **Piso configurable + origen del hit** (C3/C5) — **cerrado en `6993943` (v0.2.0)**:
   - `config.search = { min_similarity: 0.3, max_vector_only?: number }` con validación (0,1].
   - `search` devuelve `origen: "vec" | "fts" | "ambas"` (contrato + presenters + docs). Permite al consumidor filtrar vecinos semánticos.
   - Opcional: `max_vector_only` para limitar cuántos hits solo-vector entran (ataja `aplicacion` → 6 junk).

5. **Recall del piso**: no bajar el umbral a ciegas. Alternativa medida: si el top-1 vector cae en 0.25–0.30, devolverlo con `origen:"vec"` y `baja_relevancia:true` en vez de descartarlo; test con el caso "cómo destila el curador las capturas" (0,235).

---

## Matriz de tests a agregar

| Archivo | Casos nuevos |
|---|---|
| `test/h9-config-ui.test.ts` | draft nuevo al tipear key; draft URL-bound; key guardada no se manda a URL ajena; `no-store`; draft sobrevive 400; hidden draft presente |
| `test/probe-ssrf.test.ts` (nuevo) | rechazo 169.254/100.100/fe80; loopback OK; redirect no seguido; body cap |
| `test/curator-tracks.test.ts` o `h6.test.ts` | propuestas duplicadas → 1 update; `tracks_actualizados ≤ count(tracks)` |
| `test/h6.test.ts` | `skip` deja fila de auditoría (fase 4) |
| `test/h4-hermetic.test.ts` | stopword-only → `[]`; desempate determinista; (fase 4) `origen` |
| `test/h1.test.ts` | `candidateThreshold` default 0.45 sin clave `dedupe`; validación `search.min_similarity` |
| `test/h6.test.ts` (schedule) | log-once con cron inválido |
| `test/calibration.test.ts` (opcional) | el script no explota con 1 par / labels inválidos |

**Comando de cierre por fase**:

```bash
npm run typecheck && npm run lint && npm run build && npm test && npm run test:hermetic
```

Criterio: 0 fallos y el conteo sube con los tests nuevos (hoy 286/286 y 267/267).

---

## Criterios de aceptación globales

1. **P1-1**: secuencia `models(K1) → test(K2 tipeada) → save` persiste **K2** (test automatizado en sandbox, no manual).
2. **P1-2**: ningún request a una URL distinta de la guardada lleva `Authorization` con la key guardada; `169.254.169.254` y redirects a metadata rechazados; `probe_allowed_hosts` documentado.
3. **Datos**: 0 records QA en `learning`; profile sin "Toby"/"puerto 4000"; raw entries listadas.
4. **Docs**: los 3 números (dedupe, piso, score) coinciden con `npm run calibrate` y con una corrida real de search.
5. **Sin regresiones**: FTS OR sigue encontrando las 5 queries naturales; `csrf`/`405` siguen entrando por FTS; hot-reload sigue disparando en ≤90 s; lock y CSRF/Origin intactos.

## Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| El guard SSRF rompe un LLM legítimo en `10.x` | `server.probe_allowed_hosts` + mensaje de error que indica cómo habilitarlo |
| Cambiar `draftForForm` rompe el flujo "ver modelos → guardar" | test E2E del flujo completo (ya existe uno en h9; ampliarlo) |
| Migración `unaccent`/tsv rebuild bloquea | hacerla en Fase 4, con backup del data dir y `amh doctor` post-migración |
| Bajar/subir umbrales degrada recall/precisión | no cambiar defaults en el mismo PR; medir con `npm run calibrate` y decidir con datos |
| `no-store` en todas las páginas afecta percepción de velocidad | es loopback y HTML liviano; aceptable |

## Orden sugerido de PRs (revisables por separado)

1. `fix/h9-draft-key` (P1-1 + P2-5)
2. `fix/probe-ssrf` (P1-2 + tests)
3. `fix/p2-curator-ui` (P2-1..4, 2.6, 2.7)
4. `docs/calibracion` (Fase 3 + `tools/calibrate.ts`)
5. `feat/curator-decisions-audit` + `feat/fts-unaccent` + `feat/search-origen` (Fase 4, en PRs separados)

Cada PR: descripción con el hallazgo, repro antes/después y el test que lo cubre.
