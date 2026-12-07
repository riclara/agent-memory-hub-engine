# Prompt para la sesión de ejecución de fixes

> Uso: copiá **este archivo completo** como prompt inicial de una sesión nueva (o pegá el bloque del paso que corresponda). La sesión debe arrancar en el repo. Ejecutá **un paso por invocación**; no encadenes pasos sin revisión.

---

## Contexto

Repo: `/srv/agentes/workspace/personal/agent-memory-hub-engine` (TypeScript ESM, PGlite + pgvector, Hono; UI server-rendered en `/ui`, MCP Streamable HTTP en `/mcp`).

Estado:
- Rama base: `fix/qa-adversarial-dic2026` (último commit ≥ `014f078`), árbol limpio.
- Una auditoría adversarial encontró 2 P1 y 12 P2. El plan priorizado está en `docs/qa/plan-fixes-qa.md` y el detalle operativo en `docs/qa/ejecucion-fixes.md`. **Leé los dos antes de escribir código.**
- Baseline: `npm test` = 286/286; `npm run test:hermetic` = 267/267.

Entorno:
- Hub en vivo en `http://127.0.0.1:8787` (proceso `node dist/cli.js start`). **No matarlo ni reiniciarlo** salvo que el paso lo pida explícitamente.
- Data dir real: `~/.local/share/agent-memory-hub` (PGlite, un solo dueño). **No abrirlo, no escribir en él, no correr `amh curate` contra él.**
- API keys reales en la DB: **nunca** imprimirlas en logs, tests ni en tu respuesta; en tests usá keys ficticias (`K1`, `saved`, `sk-test`).
- `dist/` está gitignored: rebuildear no ensucia commits.

## Reglas duras

1. **TDD**: escribí primero el test que reproduce el bug y **mostrá que falla**; después el fix. Si el test pasa antes del fix, el test está mal.
2. **Un paso = una rama = un PR**, con el nombre indicado. No mezcles pasos.
3. **No toques** archivos fuera del alcance del paso (lista en `ejecucion-fixes.md`). Si creés que hace falta, parás y lo reportás.
4. **No toques** migraciones existentes (001‑004) ni el schema, salvo en el Paso 5.
5. **Tests herméticos**: data dirs con `mkdtemp`, `vi.stubGlobal("fetch", ...)` o servidores en `127.0.0.1:0`. Nada de providers reales ni de red.
6. **Gates**: no cierres el paso si `npm run typecheck`, `npm run lint` o `npm test` fallan. Al cerrar un PR corré también `npm run test:hermetic`.
7. **Commits** atómicos con conventional commits y el ID del hallazgo. No commitees `dist/`, backups ni archivos temporales.
8. Si algo no cuadra con el plan (código distinto, test que no reproduce, conflicto), **parás y reportás**; no improvisás un rediseño.

## Flujo por paso

Para el paso que te indiquen (`Paso 1` … `Paso 5x`):

1. `git switch fix/qa-adversarial-dic2026 && git pull --ff-only` (local, sin remoto) y `git switch -c <rama-del-paso>`.
2. Leé en `docs/qa/ejecucion-fixes.md` la sección del paso y el hallazgo correspondiente en `docs/qa/plan-fixes-qa.md`.
3. Escribí el/los test(s) de reproducción. Corré el archivo y **pegá la salida roja** en tu respuesta.
4. Implementá el cambio mínimo. Nada de refactors colaterales.
5. Corré el test nuevo + los archivos que toca el paso; después el gate completo.
6. Commit(s) con el mensaje sugerido. `git diff --stat` final.
7. Reportá con el formato de abajo y **esperá instrucciones** para el paso siguiente.

### Formato de reporte (obligatorio)

```
PASO: <n> — <título>
RAMA: <nombre>
ESTADO: OK | BLOQUEADO
TESTS NUEVOS: <archivo>::<nombre>  (rojo antes / verde después)
CAMBIOS: <git diff --stat>
GATES: typecheck=ok lint=ok test=<n>/<n> hermetic=<n>/<n>
COMMITS: <sha> <mensaje>
RIESGOS/NOTAS: <si aplica>
```

Si `ESTADO: BLOQUEADO`, incluí: qué esperabas, qué encontraste, el comando exacto y la salida relevante. No inventes un workaround silencioso.

## Prohibiciones específicas

- No ejecutes `amh curate`, `run_curator` ni el scheduler contra el data dir real.
- No cambies `config` real (ni `curator`, ni `decision`, ni `schedule`) salvo que el paso lo indique y con valores de prueba restaurados.
- No imprimas contenido de `config.decision.api_key` ni de `config.curator.api_key` (ni en `console.log`, ni en tests, ni en tu reporte).
- No borres ni modifiques records del data dir real.

---

## Paso 1 — P1-1 + P2-5: draft de API key

```
Ejecutá el Paso 1 de docs/qa/ejecucion-fixes.md (P1-1 + P2-5).

Rama: fix/h9-draft-key
Alcance: src/ui/server.ts (bloque `if (opts.settings)`: draftApiKey,
draftForForm, apiKeyForForm, renderWithError) y test/h9-config-ui.test.ts.
NO toques src/settings/* (eso es Paso 2) ni migraciones.

Tests primero (archivo test/h9-config-ui.test.ts, usá post()/csrfOf()/store.pg):
A) models(K1) → draft D1; test(draft=D1, api_key=K2) → hidden draft D2 ≠ D1;
   save(draft=D2) → config.curator.api_key === "K2".  (hoy falla: guarda K1)
C) save con draft y timeout_ms=-5 → 400 con hidden `draft` presente.
Criterio: la key tipeada nunca se re-renderiza en el HTML.

Cierre:
  npx vitest run test/h9-config-ui.test.ts
  npm run typecheck && npm run lint && npm test
  commit: fix(ui): el draft prioriza la key tipeada y sobrevive al error (P1-1, P2-5)
Reportá con el formato indicado.
```

---

## Paso 2 — P1-2: key/URL + guard SSRF

```
Ejecutá el Paso 2 de docs/qa/ejecucion-fixes.md (P1-2), solo si el Paso 1
ya está mergeado en la rama base.

Rama: fix/probe-ssrf
Alcance: src/settings/probe.ts (assertProbeUrl, readCapped, redirect manual),
src/settings/service.ts (política key/URL en probeCurator, probeDecision,
lookupCuratorModels), src/config.ts (validateServerValue:
server.probe_allowed_hosts), docs/schema.md y docs/ui-spec.md.
Tests: test/h9-config-ui.test.ts (fetch stubbeado) + nuevo test/probe-ssrf.test.ts.

Contratos a cubrir:
- URL distinta a la guardada y sin key → 400, fetch NO llamado.
- URL guardada y sin key → 200, Authorization: Bearer <saved>.
- assertProbeUrl: rechaza 169.254.169.254, 100.100.100.200, fe80::, ::ffff:169.254.x.x;
  acepta localhost/127.0.0.1; 10.x solo si está en probe_allowed_hosts.
- 302 con Location a metadata → ok:false, sin segundo fetch.
- readCapped: un body de 1 MB no se lee entero (cap 8 KB).

Cierre:
  npx vitest run test/probe-ssrf.test.ts test/h9-config-ui.test.ts
  npm run typecheck && npm run lint && npm test && npm run test:hermetic
  commit: fix(settings): no enviar la key guardada a URLs ajenas + guard SSRF (P1-2)
Reportá con el formato indicado.
```

---

## Paso 3 — P2 de código (4 commits)

```
Ejecutá el Paso 3 de docs/qa/ejecucion-fixes.md en un solo PR
(fix/p2-curator-ui), con commits separados por sub-paso.
Leé 3a, 3b, 3c y 3d antes de empezar.

3a (P2-1) src/curator/pipeline.ts: dedupe de proposals por id.
   Test en test/h6.test.ts: 3 propuestas mismo id → tracks_actualizados === 1.
3b (P2-3) src/curator/schedule.ts: log-once; reset al volver a válido.
   Test: 3 ticks inválidos → onError 1 vez.
3c (P2-4) src/ui/server.ts: Cache-Control no-store en SECURITY_HEADERS.
   Test: header presente en /ui y /ui/config.
   (P2-5 ya entró en Paso 1; si no, hacerlo acá.)
3d (P2-9, P2-7) src/memory/service.ts (stopword-only → hits: []) y
   src/memory/repository.ts (ORDER BY score DESC, updated_at DESC, id).
   Tests en test/h4-hermetic.test.ts con FakeEmbeddingProvider.

Cierre:
  npm run typecheck && npm run lint && npm test && npm run test:hermetic
  commits: los 4 sugeridos en ejecucion-fixes.md §Paso 3
Reportá con el formato indicado, un bloque por sub-paso.
```

---

## Paso 4 — Docs + calibración

```
Ejecutá el Paso 4 de docs/qa/ejecucion-fixes.md (docs/calibracion).

Rama: docs/calibracion
Alcance: tools/calibrate.ts (nuevo), docs/calibration-samples.jsonl (nuevo),
tsconfig.test.json (include tools), package.json (script calibrate),
docs/mcp-contract.md (L82-83, L220, L234-236), docs/schema.md (L49),
src/config.ts (comentario dedupe + aviso de recalibración en validateConfig),
test/h3.test.ts (comentario).

Reglas:
- calibrate NO abre la DB (solo usa el cache de modelos): debe poder correr
  con el hub vivo.
- Sin dependencias nuevas.
- Los números de los docs deben salir de `npm run calibrate -- --samples docs/calibration-samples.jsonl`.

Cierre:
  npm run calibrate -- --samples docs/calibration-samples.jsonl
  npm run typecheck && npm run lint && npm test
  commit: docs(qa): calibración reproducible y números corregidos
Reportá con el formato indicado y pegá la salida de calibrate.
```

---

## Paso 5 — Fase 4 (solo con aprobación explícita)

Cada sub-paso es un PR y una migración nueva. No empezar sin confirmación del operador:

- `5a` auditoría de dictámenes → `feat/curator-decisions-audit` (migración 005).
- `5b` acentos FTS → `feat/fts-unaccent` (migraciones 006/007).
- `5c` gate narrativo → `feat/narrative-gate`.
- `5d` search configurable + `origen` → `feat/search-origen` (cambio de contrato).

Prompt para 5a (ejemplo):

```
Ejecutá 5a de docs/qa/ejecucion-fixes.md.
Rama: feat/curator-decisions-audit
Alcance: src/db/migrations/005_curator_decisions.sql (nueva), src/curator/pipeline.ts,
docs/schema.md, test/h6.test.ts.
No edites migraciones existentes. Migración idempotente y con checksum nuevo.
Test: corrida con dictamen skip deja fila en curator_decisions con action='skip'.
Cierre: typecheck+lint+test+hermetic; commit feat(curator): auditoría de dictámenes (P2-8).
```

---

## Al terminar todos los pasos

Corré la re-auditoría de cierre de `docs/qa/ejecucion-fixes.md §Paso 6` y devolvé la tabla:

| Claim | Antes | Después | Evidencia |
|---|---|---|---|
| ... | ... | ... | comando/salida |

Criterio final: suites verdes, `npm run calibrate` reproducible, P1-1/P1-2 verificados con test y manualmente, y `docs/qa/plan-fixes-qa.md` actualizado marcando los hallazgos cerrados con su commit.
