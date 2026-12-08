# Review — Paso 5a (auditoría de dictámenes, P2‑8)

- **Rama**: `feat/curator-decisions-audit` @ `543b694` (4 commits sobre `main` @ `8483cbd`), árbol limpio.
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` **335/335**.
- **Migración**: aplicada sobre una copia del data dir real: `schema_migrations` = 001–005, `curator_decisions` = 0 filas, datos intactos (42 records / 9 raw / 27 jobs), 001–004 sin tocar.

---

## Veredicto: **APROBADO**, con 1 P2 (completitud de la auditoría) y 4 nits

El objetivo de P2‑8 se cumple: cada dictamen (incluido `skip`) deja fila, dentro de la tx, sin cambiar comportamiento. Los tests son genuinos y la migración es aditiva.

---

## Lo verificado

### Migración

```sql
CREATE TABLE curator_decisions (
  id uuid PK, job_id uuid NOT NULL,
  kind text CHECK (kind IN ('duplicate','contradiction','corroboration','type')),
  a text, b text, answer jsonb NOT NULL, confidence numeric,
  record_ids uuid[] NOT NULL DEFAULT '{}', raw_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
```

- `doctor` sobre `/tmp/amh-5a-qa/...`: "Aplicando migraciones pendientes: 005_curator_decisions.sql", tablas 17, migraciones al día.
- Índices `curator_decisions_job_idx` y `curator_decisions_kind_idx` presentes; PK.
- Sin FK a `jobs` (documentado); `job_id` indexado.

### Instrumentación

- `jobId` viaja `runCuratorInner → runBatchLoop → applyDistilled`.
- 4 call sites auditados **antes** del switch/acción, dentro de la tx (`cur` sobre el exec de la tx): `type` (a=texto, b=null), `duplicate`, `contradiction`, `corroboration` (a=record, b=evidence).
- El `skip` queda auditado (era el caso sin rastro).
- Cero cambios en `resumen.*`, transiciones ni decisiones.

### TDD invertido

Revirtiendo **solo** `src/curator/pipeline.ts` a `main` (migración/store presentes):

```
FAIL  skip de confianza alta queda auditado
FAIL  dictamen de tipo queda auditado
FAIL  contradicción queda auditada con su confianza
PASA  sin candidatos no se llama al provider → 0 filas   (esperado: no hay filas)
```

3/4 fallan por la razón correcta. El que pasa es un control negativo válido.

---

## Hallazgos

### A1 (P2) — La auditoría no dice **quién** dictaminó ni con qué umbrales

La fila guarda `answer` y `confidence`, pero no:

- **provider/model** (`deps.decision.id` existe: `typesafe:…` vs `http:…`); con dos implementaciones y modelo configurable, un `skip` no se puede atribuir.
- **thresholds** (`deps.thresholds.high/low`) vigentes al decidir: sin eso no se puede reconstruir si 0.70 fue `mid` o `high` (y cambia con la config).

Para el propósito de P2‑8 ("explicar descartes") es incompleto. Como **005 todavía no se aplicó al data dir real** (solo a la copia), es el momento de ampliarla sin migración extra:

```sql
provider    text,            -- deps.decision.id
thresholds  jsonb NOT NULL DEFAULT '{}'::jsonb   -- {high, low} al momento
```

y pasarlos desde `auditDecision` (`requireDecision(deps).id`, `deps.thresholds`). Si se prefiere no tocar 005, migración 006, pero antes de que el real la aplique.

### A2 (P3) — `record_ids` no incluye el record nuevo en `store`/`merge`/`update`

La auditoría se escribe antes de la acción con `[top.id]`; el record creado (o fusionado) queda solo en `raw_ids`. Para trazas completas, auditar después del insert (o agregar `new_record_id`). No bloqueante: el raw permite reconstruir.

### A3 (P3) — Faltan 2 tests de la matriz

- **Corroboración** (el 4.º kind) no tiene test.
- **Rollback**: no hay test de que un fallo/timeout posterior al dictamen deja **0** filas (la promesa "misma tx" no está cubierta).

### A4 (P3) — Crecimiento sin retención

Una fila por dictamen con `a`/`b` (texto completo). Con curador periódico la tabla crece sin límite. Documentar retención/purga (p. ej. > 90 días) o dejarlo anotado como deuda operativa.

### A5 (P3, nits)

- `005_curator_decisions.sql` sin newline final.
- `confidence: decision.confidence ?? null` es redundante (`confidence` es `number`).
- `origin` remoto ya existe (`github.com:riclara/...`); la rama no está pusheada (esperado).

---

## Recomendación

1. **Antes del merge**: A1 (ampliar 005 con `provider` + `thresholds`) — es barato y evita una 006.
2. A3: agregar test de corroboración + rollback (timeout) mientras el contexto está fresco.
3. A2/A4/A5: deuda menor / documentación.
4. Después del merge: reiniciar el hub para que aplique 005; verificar `doctor` y que un `skip` real deje fila. Tag `v0.1.2` junto con 5b/5c cuando estén.

## Commits revisados

```
be08f5d feat(db): migración 005 curator_decisions (auditoría de dictámenes, P2-8)
b8484cd feat(curator): registra cada dictamen (incluido skip) dentro de la tx
969ea16 test(curator): skip/type/contradiction auditados + schema h1
543b694 docs: curator_decisions en schema/curator/CHANGELOG y P2-8 cerrado
```
