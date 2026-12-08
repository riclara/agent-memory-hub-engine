# Review — Follow-up Paso 4 (F1–F7)

- **Estado**: `main` @ `616e171` (merge `docs/calibracion`), tag `v0.1.1`, árbol limpio.
- **Hub**: `node dist/cli.js start`, pid `1538814`, **SID = pid** (setsid confirmado), log `/tmp/amh-hub-220603.log` sin errores.
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` **331/331**.

---

## Veredicto

| Ítem | Estado |
|---|---|
| F1 hub caído / smoke | **RESUELTO** |
| F2 `search.min_similarity` inexistente | **RESUELTO** |
| F3 umbral sugerido sobreajustado | **RESUELTO** (marcado EXPLORATORIO) |
| F4 comentario h3 | **RESUELTO** |
| F5 autoridad de números | **RESUELTO** (nota en CHANGELOG) |
| F6 flake | **NO REPRODUCIDO** (sigue como deuda de infra) |
| F7 nits | **RESUELTO** |

Queda **1 hallazgo nuevo P2** (versionado) y 3 nits.

---

## Verificación

### F1 — Hub y smoke

```
pid 1538814  SID 1538814  PPID 1538811  (setsid: sesión propia)
GET /ui                → 200
MCP initialize         → 200  serverInfo {name:"agent-memory-hub", version:"0.1.0"}
hub.lock mtime         → 22:06:03.589032142 antes y DESPUÉS de npm run calibrate (idéntico)
GET /ui tras calibrate → 200
```

El proceso ya no depende del shell de la sesión (SID propio). `install-service` queda a decisión del operador, correcto.

### F2 — Aviso de recalibración

Mensaje actual: "…y recalibrar el piso de search (`SEARCH_MIN_SIMILARITY`, hardcodeado) y dedupe (ver npm run calibrate)." Test de `review-fixes` verde y genuino (falla si se revierte el texto).

### F3 — Umbral sugerido

La salida ahora incluye `precision` y el aviso:

```
0.442  (F1=0.706  recall=1.000 ≥ 0.9  precision=0.545)
  ⚠ EXPLORATORIO (n=36 < 100): maximiza F1 in-sample … NO usar directo en producción
```

Correcto: el umbral sigue siendo in-sample, pero ya no se presenta como recomendación.

### F4/F5/F7

- Comentario de `test/h3.test.ts` ahora claro: "similitud pura: keywords distintas … TAMBIÉN se reportan".
- `CHANGELOG` declara a `docs/calibration-samples.jsonl` + `npm run calibrate` como fuente autoritativa y deja `plan-fixes-qa §3.1` como registro.
- `calibrate --help` OK; `--dim` valida; newline de `tsconfig.test.json` OK.

### F6 — Flake

No reproducible en las últimas corridas (3 verdes del autor + 1 mía; mi corrida anterior había dado 1 fallo/331). Sigue **sin identificar**: si reaparece, capturar con `--reporter=verbose` y correr el archivo aislado. Deuda de infra, no del cambio.

---

## Hallazgos nuevos

### N1 (P2, release) — La versión no coincide con el tag y está hardcodeada 3 veces

```
package.json      → 0.1.0
package-lock.json → 0.1.0
amh --version     → 0.1.0        (src/cli.ts L88, literal)
MCP serverInfo    → 0.1.0        (src/mcp/server.ts L63, literal)
tag git           → v0.1.1
```

Un consumidor MCP ve `version: 0.1.0` en un release `v0.1.1`. **Fix sugerido**: una sola fuente (leer `package.json` en `cli.ts`/`server.ts`, o inyectar la versión en build), bumpear a `0.1.1` (`npm version 0.1.1 --no-git-tag-version` actualiza package + lock) y recrear el tag (si no se publicó; no hay remoto configurado). Si ya se compartió, sacar `v0.1.2`.

### N2 (P3) — `v0.1.1` es lightweight y sin mensaje

`v0.1.0` es anotado; `v0.1.1` es un tag liviano que apunta al merge, sin notas. Por consistencia: `git tag -a v0.1.1 -m "..."`.

### N3 (P3) — Mensaje de error de `--dim`

`npm run calibrate -- --samples … --dim abc` imprime:
`--dim inválido: --samples docs/calibration-samples.jsonl --dim abc`
(concatenación de todo el argv). Debería decir solo `--dim abc`.

### N4 (P3) — CHANGELOG sin sección de versión

El archivo sigue organizado como "## QA dic2026 (`fix/qa-adversarial-dic2026`)" y no tiene `## v0.1.1`. Con tags de release, conviene una sección por versión.

---

## Recomendación

1. **Antes de publicar**: N1 (versionado único + bump + retag) y N2 (tag anotado). Reiniciar el hub después del bump para que MCP reporte la versión nueva y re-smoke.
2. N3/N4: mismo PR de nits.
3. F6: dejar anotado como deuda de infra; triage cuando reaparezca.

## Commits/estado revisado

```
616e171 Merge docs/calibracion: P2-6 docs corregidos + calibración reproducible (review F1-F7 resuelta)  [tag v0.1.1]
7e82d38 chore: nits de review F3-F7
ad65c88 chore(config): aviso de recalibración al cambiar el modelo (+F2/F5)
```
