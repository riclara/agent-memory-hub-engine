# Ejecución de los fixes QA — plan paso a paso

**Documento de trabajo** para la sesión que ejecuta los fixes de `docs/qa/plan-fixes-qa.md`.
Acá está el detalle operativo: qué tocar, cómo reproducir, qué test escribir, qué comando correr y cuándo el paso está terminado.

---

## 0. Convenciones (leer antes de empezar)

| Regla | Detalle |
|---|---|
| Rama base | `fix/qa-adversarial-dic2026` (commit `014f078`, árbol limpio) |
| Un paso = una rama = un PR | `fix/h9-draft-key`, `fix/probe-ssrf`, `fix/p2-curator-ui`, `docs/calibracion`, `feat/...` |
| TDD obligatorio | Primero el test que **falla** reproduciendo el bug; después el fix; el test debe quedar verde |
| Prohibido | Tocar el data dir real (`~/.local/share/agent-memory-hub`), correr `amh curate`/`run_curator` contra la DB real, imprimir API keys en tests/logs, commitear `dist/` (gitignored) o archivos fuera del alcance |
| Data dirs de test | Siempre `mkdtemp(tmpdir(), "amh-...")` + `openStore` + `rm` en `afterEach` (patrón de `test/h6.test.ts` y `test/h9-config-ui.test.ts`) |
| Red en tests | `vi.stubGlobal("fetch", ...)` (patrón h9) o `http.createServer` en `127.0.0.1:0`. Nada de providers reales |
| Gates por paso | `npm run typecheck && npm run lint && npm run build && npm test` (+ `npm run test:hermetic` al cerrar un PR) |
| Baseline | `npm test` = **286/286**; `test:hermetic` = **267/267**. Cualquier número menor es regresión |
| Commits | `test(...)` aparte del `fix(...)` cuando el test sea grande; mensaje con el hallazgo y el ID (`P1-1`, `P2-3`, …) |
| Dogfood | Solo al final del PR: `npm run build` + reiniciar hub (`nohup node dist/cli.js start > /tmp/amh-hub.log 2>&1 &`) y `curl /ui` = 200 |

**Mapa archivo → paso** (para no pisarse):

```
src/ui/server.ts        → Paso 1 (draft/errores), Paso 3c (no-store)
src/settings/service.ts → Paso 2 (key/URL)
src/settings/probe.ts   → Paso 2 (SSRF)
src/curator/pipeline.ts → Paso 3a (tracks), Paso 5a (auditoría)
src/curator/schedule.ts → Paso 3b (log-once)
src/memory/service.ts   → Paso 3d (stopwords)
src/memory/repository.ts→ Paso 3d (tiebreak), Paso 5d (origen)
src/config.ts           → Paso 2 (probe_allowed_hosts), Paso 3 (defaults), Paso 4 (aviso)
docs/*                  → Paso 4
db/migrations           → Paso 5a/5b
```

---

## Paso 0 — Preparación (10 min)

```bash
cd <repo>
git switch fix/qa-adversarial-dic2026
git status --short            # debe estar vacío
tar --exclude=models -C ~/.local/share -cf ~/amh-backup-$(date +%F).tar agent-memory-hub
npm run typecheck && npm run lint
npm test 2>&1 | tail -5       # anotar: 286/286
npm run test:hermetic 2>&1 | tail -5   # anotar: 267/267
```

**Listo cuando**: árbol limpio, ambas suites verdes, backup creado, conteos anotados.

---

## Paso 1 — P1-1 + P2-5: draft de API key (PR `fix/h9-draft-key`)

### 1.1 Reproducir (tests primero)

Archivo: `test/h9-config-ui.test.ts` (usa `post()` y `csrfOf()`; `store.pg` para leer config).

**Test A — key nueva pisa la vieja (P1‑1)**

1. `post("/ui/config/curator/models", { url: "http://x", api_key: "K1" })` → extraer `draft` D1 del HTML (`/name="draft" value="([^"]+)"/`).
2. `post("/ui/config/curator/test", { url: "http://x", model: "m", draft: D1, api_key: "K2" })` → extraer `draft` D2.
3. `expect(D2).not.toBe(D1)`.
4. `post("/ui/config/curator", { url: "http://x", model: "m", draft: D2, timeout_ms: "0" })`.
5. Leer `config.curator` y `expect(cfg.api_key).toBe("K2")`.

Hoy (sin fix) el paso 2 devuelve **D1**, y el paso 4 persiste **K1** ⇒ el test falla.

**Test B — draft URL-bound (base para Paso 2)**

Draft D1 creado con `url=A`; `post("/ui/config/curator/test", { url: B, model: "m", draft: D1 })` sin `api_key` → respuesta 400 `ToolError` de validación (no debe llamar a fetch). Con el fix del Paso 1 solo, esto **puede** quedar fallando: es el contrato que completa el Paso 2. Marcarlo `it.todo` o dejarlo para el Paso 2 (no mezclar).

**Test C — draft sobrevive al error de validación (P2‑5)**

`post("/ui/config/curator", { draft: D1, url: "http://x", model: "m", timeout_ms: "-5" })` → 400 y el HTML debe contener `name="draft"` con el id de un draft válido (nuevo o el mismo).

### 1.2 Cambio de código

Archivo: `src/ui/server.ts`, bloque `if (opts.settings)` (L451‑500).

**a) `draftApiKey` con binding opcional de URL** (L468):

```ts
const sameUrl = (a: string, b: string): boolean =>
  a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");

const draftApiKey = (
  id: string | undefined,
  url?: string,                       // si viene, exige que el draft sea de esa URL
): string | undefined => {
  if (!id) return undefined;
  const d = drafts.get(id);
  if (!d) return undefined;
  if (Date.now() - d.createdAt > DRAFT_TTL_MS) { drafts.delete(id); return undefined; }
  if (url !== undefined && !sameUrl(d.url, url)) return undefined;
  d.createdAt = Date.now();
  return d.apiKey;
};
```

**b) `draftForForm` prioriza la key tipeada** (L481):

```ts
const draftForForm = (b: Record<string, string>): string | undefined => {
  const typed = (b.api_key ?? "").trim();
  if (typed) return newDraft((b.url ?? "").trim(), typed);   // key nueva → draft nuevo
  if (b.draft) { draftApiKey(b.draft, (b.url ?? "").trim()); return b.draft; }
  return undefined;
};
```

**c) `apiKeyForForm` con binding opcional** (L491):

```ts
const apiKeyForForm = (
  b: Record<string, string>,
  opts?: { bindUrl?: boolean },
): string | undefined => {
  const typed = (b.api_key ?? "").trim();
  if (typed) return typed;
  return draftApiKey(b.draft, opts?.bindUrl ? (b.url ?? "") : undefined);
};
```

Uso:
- `apiKeyForForm(b, { bindUrl: true })` en **probe/models** (se envía por HTTP): L656, L675, L744.
- `apiKeyForForm(b)` en **save** (solo se persiste): L538, L569.
  *Motivo*: en save no hay request externo; ligar la URL ahí rompería "vacío = conservar la key" cuando el usuario cambia de base a `/v1`.

**d) `renderWithError` propaga draft** (L496):

```ts
const renderWithError = async (
  c: Context, err: unknown, values: SettingsFormValues,
  opts2?: { draft?: string },
) => { ... settingsView(snapshot, { flash: {...}, values, draft: opts2?.draft, csrf: csrfToken }) ... };
```

Call sites (catch de los POST de guardado): `curator` y `decision` → `renderWithError(c, err, {...}, { draft: draftForForm(b) })`; `schedule` → sin draft.

### 1.3 Verificación

```bash
npx vitest run test/h9-config-ui.test.ts
npm run typecheck && npm run lint && npm test
```

**Criterio de aceptación**: Test A y C verdes; el flujo "ver modelos → guardar" existente sigue verde; la key nunca aparece en el HTML (`expect(html).not.toContain("K2")`).

**Commit**:

```
fix(ui): el draft prioriza la key tipeada y sobrevive al error (P1-1, P2-5)
```

**Riesgo**: bajo. Si el flujo `models → save` se rompe, el test E2E de h9 (L836) lo detecta.

---

## Paso 2 — P1-2: key/URL + guard SSRF (PR `fix/probe-ssrf`)

### 2.1 Reproducir

`test/h9-config-ui.test.ts` (fetch stubbeado) y nuevo `test/probe-ssrf.test.ts`.

**Test D — la key guardada no se manda a otra URL** (h9):

1. Guardar `curator.url = "http://llm.local"`, `api_key = "saved"` (via `setConfig`).
2. `post("/ui/config/curator/test", { url: "http://evil.local", model: "m" })` (sin key).
3. `expect(res.status).toBe(400)` y `expect(fetchMock).not.toHaveBeenCalled()`.
4. Mismo POST con `url = "http://llm.local"` y sin key → 200 y `fetchMock` recibió `authorization: "Bearer saved"`.

**Test E — guard de destino** (nuevo `test/probe-ssrf.test.ts`, import directo de `assertProbeUrl`):

- `assertProbeUrl("http://169.254.169.254/latest/meta-data")` → lanza.
- `assertProbeUrl("http://[::ffff:169.254.169.254]/")` → lanza (mapeada IPv4).
- `assertProbeUrl("http://100.100.100.200/")` → lanza.
- `assertProbeUrl("http://localhost:4000")` y `http://127.0.0.1:4000` → no lanza.
- `assertProbeUrl("http://10.0.0.5")` → lanza salvo que `probe_allowed_hosts` incluya `10.0.0.5`.
- `assertProbeUrl("ftp://x")` → lanza (protocolo).

**Test F — no sigue redirects** (h9 o probe-ssrf): `fetchMock` devuelve `302 Location: http://169.254.169.254/`; el probe debe devolver `ok:false` con HTTP 302 y **no** hacer un segundo fetch.

### 2.2 Cambio de código

**a) `src/settings/probe.ts` — nuevo guard exportado**

- `assertProbeUrl(raw: string, allowedHosts?: string[]): Promise<void>`
  - `new URL`; protocolo `http:`/`https:`.
  - host = `parsed.hostname` (sin corchetes).
  - Si es IP literal: validar rangos. Si es `localhost`/`*.localhost`: OK. Si es hostname: `dns.lookup(host, { all: true })` (de `node:dns/promises`) y validar cada IP.
  - **Bloquear siempre**: `169.254.0.0/16`, `fe80::/10`, `100.100.100.200`, `fd00:ec2::254`, y `::ffff:169.254.x.x`.
  - **Permitir siempre**: loopback (`127.0.0.0/8`, `::1`), hosts de `allowedHosts` (se comparan contra `parsed.host` sin puerto y contra la IP resuelta).
  - **Privados (`10/8`, `172.16/12`, `192.168/16`)**: solo si el host está en `allowedHosts`.
  - Sin dependencias nuevas: helpers `isIp`, `ipToBytes`, `inCidr` (IPv4) + casos puntuales IPv6.
- `readCapped(res, max = 8192): Promise<string>` con `res.body.getReader()` y `cancel()`; usarlo en `postJson` y `listModels` en lugar de `res.text()`.
- En ambos `fetch`: `redirect: "manual"`; si `status >= 300 && status < 400` → error `HTTP 3xx no seguido`.
- `postJson` y `listModels` reciben `allowedHosts?: string[]` y llaman `assertProbeUrl` antes del fetch.

**b) `src/config.ts` — nueva clave opcional**

- `validateServerValue` (L259): aceptar `probe_allowed_hosts?: unknown` como `string[]` no vacío (mismo patrón que `allowed_hosts`).
- `docs/schema.md §2` y `docs/ui-spec.md`: documentarla (solo CLI/DB, no editable desde la UI, coherente con D11).
- `src/cli.ts`: al construir `SettingsService` no hace falta nada; el `allowedHosts` del probe se arma en `SettingsService` desde `config.server.probe_allowed_hosts` + los hosts de `config.curator.url`/`config.decision.url` + loopback.

**c) `src/settings/service.ts` — política key/URL**

- Helper `sameEndpoint(a, b)` = `chatCompletionsUrl(a) === chatCompletionsUrl(b)` para curator; `systemOneUrl` para decision (reusar helpers de `src/curator/providers.ts`).
- `probeCurator` (L349), `probeDecision` (L374), `lookupCuratorModels` (L398):
  ```ts
  const same = sameEndpoint(url, cfg.url ?? "");
  const typed = text(input.apiKey);
  if (!typed && !same) throw new ToolError("validation",
    "Para probar/ver modelos de otra URL ingresá la API key explícitamente.");
  const apiKey = typed ? typed : (same ? cfg.api_key ?? "" : "");
  ```
- `lookupCuratorModels` además: `connection.apiKey` debe ser `""` en ese caso (nunca la guardada).
- Leer `server.probe_allowed_hosts` una vez por llamada y pasarlo a `probeCurator/listModels`.

### 2.3 Verificación

```bash
npx vitest run test/probe-ssrf.test.ts test/h9-config-ui.test.ts
npm run typecheck && npm run lint && npm test && npm run test:hermetic
```

**Criterio de aceptación**: Tests D/E/F verdes; `curl` manual contra el hub real (con listener en `127.0.0.1:4999`) devuelve 400 y el listener **no** recibe `Authorization`; la URL guardada sigue funcionando sin key.

**Commit**:

```
fix(settings): no enviar la key guardada a URLs ajenas + guard SSRF (P1-2)
```

**Riesgo**: un LLM legítimo en `10.x` deja de funcionar hasta agregar `server.probe_allowed_hosts`. Mensaje de error debe explicarlo.

---

## Paso 3 — P2 de código (PR `fix/p2-curator-ui`, 4 commits)

### 3a. Tracks: dedupe de propuestas (P2‑1)

> **Histórico (pre-v0.4.3)**: `consolidateTracks` y `TrackProposal` fueron eliminados en v0.4.3 (etapas 7/8 v2, consolidación incremental) y reemplazados por `groundTracks`. El dedupe de tracks hoy es por dictamen localizado (ver `docs/curator.md` § Tracks). El repro y el cambio de abajo describen el diseño anterior y se conservan como registro.

- **Repro** (`test/h6.test.ts`, ya tiene `MockCuratorLLM`): `consolidateTracks` devuelve 3 propuestas con el **mismo `id`** existente → hoy `resumen.tracks_actualizados === 3`; debe ser **1** y `track_evidence` debe quedar consistente con la última.
- **Cambio** (`src/curator/pipeline.ts` L802):
  ```ts
  const byId = new Map<string, TrackProposal>();
  for (const p of proposals) if (p.id !== null) byId.set(p.id, p); // gana la última
  const actualizaciones = [...byId.values()];
  ```
  Ignorar ids que no estén en `existentes` (hoy `continue` silencioso; mantener).
- **Aceptación**: `tracks_actualizados <= count(topic_tracks)`.

### 3b. Scheduler: log-once (P2‑3)

- **Repro** (`test/h6.test.ts`, describe de schedule): `onError` con 3 `tick()` y `getSchedule` inválido → hoy 3 llamadas; debe ser **1**.
- **Cambio** (`src/curator/schedule.ts` L205): `let lastLogged: string | null = null;` en `refresh`, loguear solo si `msg !== lastLogged`; reset a `null` cuando `apply` tiene éxito.
- **Aceptación**: 1 log por cambio de error; al volver a config válida y romperse de nuevo, loguea otra vez.

### 3c. UI: `no-store` + draft en errores (P2‑4, P2‑5 si no entró en Paso 1)

- **Repro**: `curl -I /ui/config` no trae `cache-control`; POST inválido pierde el hidden `draft`.
- **Cambio** (`src/ui/server.ts`): agregar `"Cache-Control": "no-store"` a `SECURITY_HEADERS` (L60). `renderWithError` ya modificado en Paso 1; si no, hacerlo acá.
- **Aceptación**: header presente en `/ui`, `/ui/records`, `/ui/config`; test en `test/h7.test.ts` o `h9`.

### 3d. Search: stopword-only y desempate (P2‑9, P2‑7)

- **Repro** (`test/h4-hermetic.test.ts`, `FakeEmbeddingProvider`):
  - `service.search({ query: "que" })` devuelve hits basura; debe devolver `[]`.
  - Dos records con el mismo score RRF: 10 llamadas deben devolver el mismo orden (hoy puede variar).
- **Cambio**:
  - `src/memory/service.ts` `search`: importar `buildFtsTsquery`; si el resultado es `""` → `return { hits: [] }` (comentario: consulta sin tokens de contenido).
  - `src/memory/repository.ts` L502/L543 (`ORDER BY f.score DESC`): pasar a `ORDER BY f.score DESC, rec.updated_at DESC, rec.id` (y `raw.created_at DESC, raw.id` en `searchRaw`).
- **Aceptación**: `search("que") === []`; `search("no")` sigue devolviendo; orden estable.

**Commits sugeridos**:

```
fix(curator): dedupe de propuestas de tracks (P2-1)
fix(schedule): loguear el error de cron una sola vez (P2-3)
fix(ui): Cache-Control no-store en la UI (P2-4)
fix(search): stopword-only devuelve vacío y desempate determinista (P2-9, P2-7)
```

---

## Paso 4 — Docs + calibración (PR `docs/calibracion`)

1. **`tools/calibrate.ts`** (nuevo):
   - `tsx tools/calibrate.ts --samples docs/calibration-samples.jsonl [--model <id>] [--cache <dir>]`.
   - Lee JSONL `{a,b,label:"same"|"diff"}`, vectoriza con `createEmbeddingProvider` (cache por defecto `~/.local/share/agent-memory-hub`, sin abrir la DB ⇒ no toma el lock).
   - Imprime: n por clase, min/mediana/máx, percentiles 10/50/90, matriz de confusión y recall/precisión para 0.40/0.45/0.50/0.55, y **umbral sugerido** (maximiza F1 con recall ≥ 0.9).
   - `package.json`: `"calibrate": "tsx tools/calibrate.ts"`.
   - `tsconfig.test.json`: agregar `"tools/**/*.ts"` al `include` para que `npm run typecheck` lo cubra.
2. **`docs/calibration-samples.jsonl`**: los 36 pares del informe (12 same, 12 cross-domain, 12 hard-negative) con `label`.
3. **Corregir docs** con los números medidos (ver `docs/qa/plan-fixes-qa.md` §3.1): `docs/mcp-contract.md` L82‑83, L220, L234‑236; `docs/schema.md` L49; comentario de `DEFAULT_CONFIG.dedupe` en `src/config.ts`; comentario de `test/h3.test.ts`.
4. **Aviso de recalibración**: en `validateConfig`, ampliar el mensaje de `index_meta` con "recalibrar `search.min_similarity` + `dedupe` (npm run calibrate)".

**Aceptación**: `npm run calibrate -- --samples docs/calibration-samples.jsonl` corre sin red (modelo cacheado) y reproduce los rangos de la tabla; `grep -rn "0,62\|0\.62" docs/` no muestra la afirmación vieja.

**Commit**: `docs(qa): calibración reproducible y números corregidos`

---

## Paso 5 — Fase 4 (PRs separados, opcionales)

> Requiere aprobación explícita antes de empezar. Cada sub-paso es una migración o un cambio de contrato.

### 5a. Auditoría de dictámenes (P2‑8)

- Migración `src/db/migrations/005_curator_decisions.sql`:
  `id uuid pk, job_id uuid, kind text, a text, b text, answer jsonb, confidence numeric, record_ids uuid[], raw_ids uuid[], created_at timestamptz default now()`.
- `src/curator/pipeline.ts`: helper `recordDecision(deps, jobId, question, decision, ctx)` llamado en cada `decision.decide(...)` (duplicate, contradiction, corroboration, type). El `skip` también deja fila.
- `docs/schema.md`: tabla nueva. Test: corrida con `skip` deja 1 fila con `answer.action='skip'`.
- **Cuidado**: la migración se checksumea; no editar 001‑004.

### 5b. Acentos en FTS (P2‑10)

- Migración `006_fts_unaccent.sql`: `CREATE EXTENSION unaccent;` + `amh_unaccent(text)` IMMUTABLE (forma de 2 args) + columna `tsv_fold` generada + índice GIN; conmutar `repository.ts` a `tsv_fold`; drop de `tsv` en 007.
- Test: `search("pagina")` encuentra un record con "página".
- **Cuidado**: rebuild de índice en un data dir grande; documentar ventana.

**Estado**: cerrado en `feat/fts-unaccent` (migración `006_unaccent_fts.sql`, commits `6e5cbec`/`377ab2b`/`8a35bd7`). Notas de implementación: la extensión `unaccent` se registra en `PGlite.create` (`store.ts`); `ADD COLUMN ... GENERATED ... STORED` reescribe la tabla (ventana + backup en data dirs grandes); `ñ→n` con el diccionario default (colisión año/ano documentada); `tsv`/`rec_tsv_idx`/`raw_tsv_idx` quedan hasta 007 para **lectura** con binarios pre‑5b y como red de seguridad — un binario pre‑5b **no puede escribir** en una DB con 006 (`tsv_fold` generada requiere `unaccent`, no registrada por el binario viejo; review 5b B1): el rollback completo es restaurar el backup previo a 006 o parchear el binario. Herramientas externas deben abrir el dir con `{ extensions: { vector, unaccent } }` (B2); tras un upgrade del diccionario `unaccent` recomputar las generadas (`UPDATE ... SET text = text`, B3).

### 5c. Gate narrativo (P2‑11)

- `CuratorStore.listRecordsForCurator(limit, { includeLearning = false })` → `WHERE state IN ('backed','verified')` por defecto para profile/tracks.
- Test: un record `learning` no aparece en el profile propuesto (MockCuratorLLM recibe la lista y se asserta).

### 5d. Search configurable + origen (C3/C5)

- `config.search = { min_similarity: 0.3, max_vector_only?: number }` + validación.
- `repository.searchRecords` recibe el mínimo por parámetro; `search` devuelve `origen` (`vec`/`fts`/`ambas`).
- Contrato: `docs/mcp-contract.md`, `presenters.ts`, tests de forma. **Cambio de contrato** ⇒ coordinarlo.

---

## Paso 6 — Re-auditoría de cierre

Con los Pasos 1‑4 mergeados en la rama base:

```bash
# suites
npm run typecheck && npm run lint && npm run build && npm test && npm run test:hermetic

# P1-1 (manual, sobre el hub real o sandbox)
#   /ui/config → Ver modelos (K1) → tipear K2 → Probar → Guardar → la key persistida es K2

# P1-2 (manual)
#   listener en 127.0.0.1:4999 + POST /ui/config/curator/test con esa URL sin key → 400 y sin Authorization
#   misma URL guardada sin key → 200 y con Authorization

# calibración
npm run calibrate -- --samples docs/calibration-samples.jsonl

# regresión funcional rápida (MCP)
#   search("csrf") trae el record correcto; search("receta de milanesas") → [] o hit marcado, según Paso 5d
#   schedule: cron * * * * * → 1 corrida en ≤90 s; deshabilitar → 0 corridas
```

**Tabla de cierre** (pegar en el PR):

| Claim | Antes | Después | Evidencia |
|---|---|---|---|
| C2 números | falsos | `npm run calibrate` | salida del comando |
| C3 piso | margen 0,04 / oculta relevantes | documentado + config (5d) | query reproducida |
| P1-1 | guarda key vieja | guarda key nueva | test h9 |
| P1-2 | manda key guardada | 400 sin key | test h9 + manual |

---

## Definición de Done global

- [ ] Pasos 1‑4 en la rama base, cada uno con su PR y commits atómicos.
- [ ] Suites verdes y **sin** tests `skip`/`todo` nuevos sin justificar.
- [ ] `docs/qa/plan-fixes-qa.md` actualizado (marcar P1/P2 cerrados con commit).
- [ ] `npm run calibrate` reproducible y docs alineados.
- [ ] Sin secretos en `git diff` (`grep -Ei "sk-[a-z0-9]{8,}|apikey_"` vacío).
- [ ] Hub reiniciado con la `dist` nueva y `/ui` + `/mcp` respondiendo.

## Rollback

- Cada paso es una rama independiente: `git revert <sha>` o descartar la rama.
- Si una migración (Paso 5) falla: restaurar el backup `~/amh-backup-*.tar` con el hub detenido y borrar el `hub.lock`.
- Si el guard SSRF bloquea el LLM real: agregar el host a `server.probe_allowed_hosts` (DB) y reiniciar; no requiere revertir código.
