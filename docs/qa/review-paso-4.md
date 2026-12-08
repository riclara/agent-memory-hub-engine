# Review — Paso 4 (docs/calibración, P2‑6)

- **Rama**: `docs/calibracion` @ `3a2c696` (3 commits sobre `main` @ `14bf9ae`)
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` **331/331** (2 corridas verdes; ver F6)
- **Verificación**: `npm run calibrate` ejecutado contra la muestra commiteada + TDD invertido del aviso + grep de números viejos.

---

## Veredicto: **APROBADO**, con 2 correcciones y 5 nits

El objetivo de P2‑6 se cumple: los docs ya no afirman "0,62 / 0,30", citan números que la herramienta reproduce y el ejemplo de `score` es correcto. No se tocaron umbrales ni comportamiento.

| Ítem | Estado |
|---|---|
| Docs corregidos (dedupe/piso/score) | ✅ |
| `tools/calibrate.ts` sin DB, sin deps, sin dist | ✅ |
| Números de docs = muestra commiteada | ✅ |
| Aviso de recalibración | ✅ (con F2: nombra una clave inexistente) |
| Aviso de smoke/release | ❌ hub caído (F1) |

---

## Lo verificado

### Calibración reproducible

`npm run calibrate -- --samples docs/calibration-samples.jsonl` (sin red, sin DB; `hub.lock` con mtime previo 21:18:31 **no cambió**):

```
same          n=12  min=0.442  p10=0.474  mediana=0.686  p90=0.805  máx=0.877
cross-domain  n=12  min=-0.138 p10=-0.115 mediana=-0.022 p90=0.069  máx=0.114
hard-negative n=12  min=0.420  p10=0.430  mediana=0.730  p90=0.897  máx=0.945
umbral 0.50 → TP=8 FP=9 FN=4 TN=15  recall=0.667 precision=0.471 F1=0.552
```

Coincide con los docs: paráfrasis 0.44–0.88 (mediana 0.69), cross −0.14–0.11, hard 0.42–0.95, recall 8/12. Muestra: 36 pares, 12/12/12 por tag; los "same" son paráfrasis legítimas y los hard negatives son mismo dominio con valor distinto (puerto/cron/umbral). Buena calidad.

### Docs y tool

- `grep "0,62|0.62|0,30|0.30"` en `docs/mcp-contract.md`, `docs/schema.md`, `src/config.ts`, `CHANGELOG.md`: solo el CHANGELOG cita el texto viejo **como histórico** ("dejaron de decir…"), correcto.
- `score` de ejemplo → `0.0328`; piso documentado con margen 0,04 y el caso 0,331.
- `npm run build` no emite `dist/tools`; `tools/` entra en `tsconfig.test.json` (rootDir ".").
- La assertion nueva de `test/review-fixes.test.ts` es genuina: revirtiendo el mensaje de `validateConfig` a `main`, el test **falla**.
- `test/h3.test.ts` actualizado (pero ver F4).

---

## Hallazgos

### F1 (P2, operativo/release) — El hub está caído y el smoke quedó viejo

Estado real: **sin proceso, sin listener en :8787**, `hub.lock` con pid `1517149` **muerto** (mtime 21:18:31). El log termina en el arranque de 21:18:32, sin línea de cierre ni error. `cli.ts` sí maneja SIGINT/SIGTERM (`shutdown` → `store.close()`), así que el proceso fue **SIGKILL** (o lo reapeó el entorno), no un cierre limpio.

Consecuencias: el "smoke verde" del tag ya no es verificable; el lock queda sucio hasta el próximo arranque (se reclama solo, hay test). Recomendación:

1. Reinciar y re-smoke: `amh start` (reclama el lock huérfano) y verificar `/ui` + `/mcp`.
2. Para que sobreviva a la sesión, no alcanza `nohup` en este entorno: usar `setsid` o `amh install-service` (systemd user) — si no, el release queda "smoke verde" solo mientras dure la terminal.

### F2 (P2, docs/UX) — El aviso nombra `search.min_similarity`, que no existe todavía

`validateConfig` ahora dice "… y recalibrar search.min_similarity y dedupe (ver npm run calibrate)". Pero `search.min_similarity` es Paso 5d y **no existe**: el piso es la constante `SEARCH_MIN_SIMILARITY` hardcodeada. Un operador va a buscar una clave que no está.

Sugerencia: hasta 5d, "recalibrar el piso de search (`SEARCH_MIN_SIMILARITY`, hoy hardcodeado) y `dedupe`"; cuando entre 5d, cambiar a la clave.

### F3 (P3) — El "umbral sugerido" está sobreajustado

`0.442` es exactamente el mínimo de la clase `same`; con la muestra actual da `precision=0.500` (12 FP, casi todos los hard negatives, que arrancan en 0.420). Es un umbral que solo funciona in-sample y con n=36 no hay holdout. La herramienta ya aclara "medición, no decisión", pero conviene: no sugerir con n<100, o sugerir el punto medio entre clases y etiquetarlo "exploratorio".

### F4 (P3) — El comentario de `test/h3.test.ts` sigue confuso

Quedó: *"Keywords distintas con alta similitud TAMPOCO se reportan como duplicado: igual se reportan…"*. Se contradice. Mejor: *"Keywords distintas no impiden el aviso: se reportan igual (similitud pura)"*.

### F5 (P3) — `docs/qa/plan-fixes-qa.md` conserva los números viejos de la prescripción

L155 prescribe "0,43–0,89 / 6 de 12 < 0,62 / 0,32–0,90 / recall 11/12", mientras los docs ahora citan la muestra commiteada (0,44–0,88 / 8/12 / 0,42–0,95). Es historial, pero al ser una instrucción conviene una nota: "los números autoritativos son los de `docs/calibration-samples.jsonl`; esta tabla era la medición exploratoria original".

### F6 (P2, infra de tests) — Flake real en la suite

De 3 corridas completas: **1 falló 1/331** (no capturé el nombre) y 2 dieron 331/331. Coincide con lo reportado por el autor ("1 flake, 330/331"). No es del cambio (docs + un assert), pero la suite no es determinista bajo carga. Recomendación: correr con `--reporter=verbose` hasta capturar el nombre, y probar `--no-file-parallelism` para aislar si es contención de recursos/timeout.

### F7 (P3, nits)

- `tsconfig.test.json` quedó sin newline final (cosmético).
- `npm run calibrate -- --help` falla como "argumento desconocido"; agregar usage.
- `DEFAULT_DIM = 384` hardcodeado: si algún día se agrega otro modelo, la dim tiene que venir del provider.
- Si el modelo no está cacheado, el tool lo descarga al data dir real (no abre la DB, pero escribe `models/`); documentarlo.

---

## Recomendación

1. **Antes de anunciar el release**: F1 (reiniciar + re-smoke, arranque persistente) y F2 (texto del aviso).
2. F3–F7: mismo PR de nits o deuda menor; F6 conviene triagear porque afecta CI.
3. Mergear `docs/calibracion` a `main` y, si entra en el release, tag `v0.1.1` (v0.1.0 quedó en `14bf9ae`).

## Commits revisados

```
1858d51 docs(qa): corrige los números de calibración de dedupe y search (P2-6)
0ad0fbf feat(tools): calibrate reproducible desde JSONL (sin DB)
3a2c696 chore(config): aviso de recalibración al cambiar el modelo de embeddings
```
