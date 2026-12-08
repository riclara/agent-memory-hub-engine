# Review — Paso 5b (FTS sin acentos, P2‑10)

- **Rama**: `feat/fts-unaccent` @ `ac33045` (fast-forward a `main`; `origin/main` actualizado), árbol limpio.
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` **346/346**.
- **Migración**: verificada sobre copia del data dir real y sobre el real (aplicada al reiniciar el hub): `schema_migrations` 001–006, `tsv_fold` sin NULL (42 records / 9 raw), índices `rec_tsv_fold_idx`/`raw_tsv_fold_idx`, datos intactos.

---

## Veredicto: **APROBADO**. P2‑10 cerrado; B1/B2/B3 resueltos en `ead72e5`; B4/B5 sin acción.

El comportamiento pedido funciona end-to-end: `search("pagina")` en el hub real devuelve el record con "página" (FTS-only, score 0.01639); `amh_unaccent('página')='pagina'`; `PÁGINA` también; capa raw también; `csrf`/`405` y `que→[]` siguen igual.

## Lo verificado

### Migración y queries

- `006` aditiva: `CREATE EXTENSION unaccent` + `amh_unaccent` (wrapper IMMUTABLE; provolatile `i`) + `tsv_fold` generadas en `records` (texto+keywords) y `raw_entries` + GIN.
- `store.ts` registra `unaccent` en el único `PGlite.create` (CLI/tests/MCP heredan). `grep "new PGlite|PGlite.create" src test tools` → solo `store.ts`.
- `repository.ts`: `searchRecords` y `searchRaw` usan `tsv_fold @@ amh_unaccent($2)::tsquery` y `ts_rank(tsv_fold, …)`. `buildFtsTsquery` no cambió (sin divergencia JS/SQL).

### TDD invertido

Revirtiendo **solo** `src/memory/repository.ts` a `4445394` (pre-5b), con 006 presente:

```
FAIL  'pagina' encuentra 'página' y 'PÁGINA'
FAIL  'página' encuentra 'pagina'
FAIL  capa raw
FAIL  ñ→n
Tests  4 failed | 5 passed
```

Los 5 que pasan son SQL directo/regresiones (no dependen de la query del repo). Genuino.

### Real

- Copia del data dir real: `tsv_fold IS NULL` = 0/0; `SELECT … WHERE tsv_fold @@ amh_unaccent('pagina')::tsquery` → "Gotcha: una página /ui/config…".
- Hub (ad hoc, arriba al revisar): `initialize` MCP 200 (serverInfo 0.1.1), `search("pagina")` top-1 = ese record.

---

## Hallazgos

### B1 (P2, rollback) — “`tsv` queda para rollback” es incompleto: el binario viejo **no puede escribir**

Las columnas `tsv`/índices viejos permiten **leer** con un binario pre‑5b, pero un binario viejo **no registra `unaccent`** en `PGlite.create`, y cualquier `INSERT`/`UPDATE` en `records`/`raw_entries` evalúa la columna generada `tsv_fold` → falla. Simulado con un PGlite solo-`vector` (como el binario pre‑5b) sobre la copia real:

```
INSERT INTO raw_entries …  → could not access file "unaccent": No such file or directory
SELECT amh_unaccent(…)      → idem
```

O sea: el rollback de binario es **solo lectura**; para volver a escribir hay que restaurar el **backup pre‑006** o publicar un parche del binario viejo que registre `unaccent`.

**Fix (docs)**: en `docs/schema.md` (L195, L225), `CHANGELOG.md` (L16) y `docs/qa/ejecucion-fixes.md` (nota de 5b), cambiar “`tsv` queda para rollback” por:

> `tsv` y sus índices quedan para **lectura** con binarios pre‑5b y como red de seguridad hasta 007. Un binario pre‑5b **no puede escribir** en una DB con 006 (la columna generada `tsv_fold` requiere `unaccent`): el rollback completo es restaurar el backup previo a 006 o un parche que registre `unaccent`.

### B2 (P3, herramientas externas) — Abrir el data dir con PGlite “pelado” ya no alcanza

Cualquier script de mantenimiento/backup que use `new PGlite(dir)` sin `{ extensions: { unaccent } }` falla al escribir o al llamar `amh_unaccent` (mismo error de arriba). Los `SELECT` de columnas almacenadas funcionan. Conviene documentarlo en `docs/schema.md` (“el data dir 006 requiere registrar `vector` + `unaccent`”), sobre todo para futuros scripts/`doctor` externos.

### B3 (P3, upgrade) — `amh_unaccent` es IMMUTABLE pero depende del diccionario

Si una actualización de PGlite cambia `unaccent.rules`, los `tsv_fold` ya escritos quedan con el plegado viejo y las queries usan el nuevo → mismatch índice/query hasta recomputar. Documentar el procedimiento de reindexado (p. ej. `UPDATE records SET text = text` / `UPDATE raw_entries SET text = text`, que recomputa las generadas) tras un upgrade de la extensión.

### B4 (P3) — `ñ→n` aceptado

Verificado y documentado en migración/schema/contrato: “año” y “ano” colisionan. Decisión de producto consciente; un diccionario custom queda fuera de alcance. OK.

### B5 (nit) — `CREATE FUNCTION` sin `OR REPLACE`

Las migraciones corren una vez; no es un problema. Si alguien re-ejecuta 006 a mano, falla. `CREATE OR REPLACE FUNCTION` sería más tolerante.

---

## Recomendación original (pre-fix; ver Resolución al final)

1. **Antes del release**: corregir B1 (texto de rollback en los 3 docs) — es lo único que puede inducir a error operativo.
2. B2/B3: una línea en `docs/schema.md`.
3. B4/B5: sin acción (deuda aceptada/nit).
4. Tag `v0.1.2` cuando entre 5c; `007_drop_tsv_viejo` en la release siguiente.

## Commits revisados

```
6e5cbec feat(db): migración 006 tsv_fold con unaccent (P2-10)
377ab2b feat(search): FTS usa tsv_fold y pliega el tsquery con unaccent
8a35bd7 test(search): acentos plegados (pagina/página, ñ→n) + índices h1
ac33045 docs: tsv_fold/unaccent en schema/contrato/CHANGELOG y P2-10 cerrado
```

## Resolución (post-review)

- **B1/B2/B3: corregidos** en `ead72e5` — texto de rollback en
  `docs/schema.md` (nota 006 + inline en ambos bloques de tablas),
  `CHANGELOG.md` y `docs/qa/ejecucion-fixes.md` (nota 5b): "`tsv` queda
  para **lectura** con binarios pre‑5b; un binario viejo no puede
  escribir en una DB con 006; rollback completo = backup pre‑006 o
  parche que registre `unaccent`". Más dos bullets en `schema.md`:
  herramientas externas necesitan `{ extensions: { vector, unaccent } }`
  (B2) y el procedimiento de reindexado tras upgrade del diccionario
  `UPDATE … SET text = text` (B3).
- **B4/B5**: sin acción (deuda aceptada / nit), según recomendación.
- Solo docs: sin cambios de código ni migraciones (checksums 006
  intactos).
