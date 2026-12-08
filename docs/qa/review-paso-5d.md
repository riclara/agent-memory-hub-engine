# Review — Paso 5d (search configurable + `origen`, v0.2.0)

- **Rama**: `feat/search-config-origen` @ `7aa3b1c` (mergeada a `main`, ff; `origin/main` actualizado), árbol limpio.
- **Release**: `6993943` (bump 0.2.0) + **tag anotado `v0.2.0`** (ver nota P3 sobre a qué commit apunta).
- **Versión**: package = lock = `amh --version` = MCP `serverInfo.version` = **0.2.0**.
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` **361/361**.
- **Sin migraciones** (001–006 intactas).

---

## Veredicto: **APROBADO**. Sin bloqueantes (P0/P1/P2).

El contrato aditivo funciona end-to-end y el default no cambia. Quedan 4 notas P3 al backlog.

## Lo verificado

### Config

- `CONFIG_KEYS` += `search`; `DEFAULT_SEARCH = { min_similarity: 0.3 }`; `validateSearchValue` (0<x≤1; `max_vector_only` entero ≥0 o ausente/null; **rechaza claves desconocidas**).
- `validateConfig` incluye `search`; el mensaje de recalibración ya apunta a `config.search.min_similarity`.
- CLI `config set` tiene la rama `validateSearchValue`; merge + validación antes de persistir.
- **Bug real encontrado y corregido por el agente**: `amh start` no llamaba `ensureDefaults`; sin la clave `search`, un data dir viejo no validaba. Ahora `ensureDefaults` (ON CONFLICT DO NOTHING) corre antes de validar. Real DB: `config.search = {min_similarity: 0.3}` (revertido tras la prueba).

### SQL y comportamiento

- `searchRecords`/`searchRaw`: `vec`/`kw` con banderas `en_vec`/`en_kw`, `fused` con `bool_or`, `rank` con `row_number() PARTITION BY (vector_only)`, filtro `max_vector_only` **solo si la clave existe** (sin clave: `true`, default histórico).
- `$4 = 1 − min_similarity` bindeado; `origen` se deriva en JS (`ambas`/`vec`/`fts`).
- Orden: `score DESC, updated_at DESC, id` (raw: `created_at`); determinismo preservado.
- **TDD invertido**: revirtiendo solo `repository.ts` a `01e1b36`, los 4 tests de 5d fallan (default/origen, min configurable, max records, max raw). Genuino.

### Verificación real

- Hub 0.2.0, `/ui` 200, MCP 200. `search("curador")` devuelve `origen` (`vec`/`fts`); `csrf` → `ambas` (según reporte).
- Prueba de config en el hub real: `min_similarity 0.9` dejó solo FTS (5→2 hits); revertido a 0.3 (5 hits). Sin recompilar: el servicio re-lee por request.
- `max_vector_only` 3 vec-only → `1` deja 1 + todos los fts/ambas; `0` ninguno; sin clave, 3. Records y raw.
- Default intacto: scores RRF exactos (2/61 y 1/62) en los tests.

## P3 (backlog)

1. **Tag `v0.2.0` apunta a `7aa3b1c`** (docs "cerrar C3/C5"), no a `6993943` (release). El tag incluye el release y la versión es correcta; si el proceso exige tag sobre el commit de release, moverlo (sin remoto no hay riesgo; ya está pusheado → si se mueve, `--force` del tag). El reporte decía `6993943`.
2. **`max_vector_only` es por capa**: en `capa:"all"` se aplica a `records` y a `raw` por separado → hasta `2×N` hits solo-vector. Documentar "por capa" o aplicar global si la semántica deseada es total.
3. **`ensureDefaults` en cada `arranque`** siembra **todas** las claves faltantes (no solo `search`): una clave borrada a mano vuelve al default en vez de fallar. Es el mismo comportamiento de `init`; conviene documentarlo (o sembrar solo `search` si se prefiere).
4. **UI**: `origen` no se muestra (contract-only); y la alternativa de recall (`baja_relevancia` en vez de ocultar vec-only) sigue en backlog.

## Cierre del plan QA

Con 5d se cierran **P1‑1/P1‑2, Pasos 1–4, 5a, 5b, 5c y 5d**. Deuda abierta en `docs/qa/backlog.md`: `007` (drop `tsv`), poda global de `track_evidence`, R2/R3, F6 (flake), `ñ→n` custom, las P3 de arriba y la alternativa de recall.

## Commits revisados

```
92cee95 docs(qa): main avanzó con docs post-release; tag sigue en 01e1b36
6993943 chore(release): v0.2.0 (5d: search configurable + origen)
7aa3b1c docs(qa): cerrar C3/C5 (5d) con SHA del release 6993943
```
