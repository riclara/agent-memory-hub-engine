# Review — Paso 5a (auditoría de dictámenes, P2‑8)

- **Rama**: `feat/curator-decisions-audit` @ `243bf34` (rebaseada sobre `main` @ `8483cbd`); **merge final**: `main` @ `4445394` (= `origin/main`), rama pusheada.
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` **337/337**.
- **Migración**: aplicada sobre una copia del data dir real: `schema_migrations` = 001–005, `curator_decisions` = 0 filas, datos intactos (42 records / 9 raw / 27 jobs), 001–004 sin tocar.

---

## Veredicto: **APROBADO**. A1/A3/A2/A4/A5 resueltos (ver Addendum); queda **T1** (higiene de tests).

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
- `origin` remoto ya existe (`github.com:<usuario>/...`); la rama no está pusheada (esperado).

---

## Recomendación

1. **Antes del merge**: A1 (ampliar 005 con `provider` + `thresholds`) — es barato y evita una 006.
2. A3: agregar test de corroboración + rollback (timeout) mientras el contexto está fresco.
3. A2/A4/A5: deuda menor / documentación.
4. Después del merge: reiniciar el hub para que aplique 005; verificar `doctor` y que un `skip` real deje fila. Tag `v0.1.2` junto con 5b/5c cuando estén.

---

## Addendum — resolución post-review

**Estado: A1/A3/A2/A4/A5 y T1 resueltos. Merge en `4445394` (main == origin/main).**

### A1 — RESUELTO

- `005` ampliada in-place (nunca aplicada al data dir real): `provider text` y
  `thresholds jsonb NOT NULL DEFAULT '{}'`.
- `CuratorDecisionRow` + `insertDecision` bindean ambos; `auditDecision` recibe
  `decision.id` y `deps.thresholds`.
- Test del `skip` afirma `provider="mock-decision"` y `thresholds={high:0.9,low:0.5}`.
- Re-verificado por el revisor sobre copia fresca del data dir: `doctor` aplica 005,
  `information_schema` muestra las 12 columnas, 0 filas, datos intactos.

### A3 — RESUELTO

- Corroboración auditada (4.º kind, con `a`=record y `record_ids`).
- Rollback: embed del 2.º destilado falla dentro de la tx → 0 filas en
  `curator_decisions` + job `failed`.

### A2/A4/A5 — RESUELTO

- `docs/schema.md §3c` documenta que el record nuevo queda trazable por `raw_ids`
  (auditoría pre-acción, por diseño para cubrir `skip`) y la retención sin purga
  como deuda operativa.
- Newline final en 005; sin `?? null` redundante.

### T1 — RESUELTO (`bf607c6`)

Data dir por corrida + cache de modelos compartido por symlink; verificado con
**2 corridas verdes** (25,8 s y 18,9 s, sin re-descarga). El dir legacy
`<tmpdir>/amh-pack-install-data` quedó en disco sin uso (limpieza pendiente, P3).

#### Contexto del hallazgo (histórico)

`test/pack-install.test.ts` L35:

```ts
const PERSISTENT_DATA_DIR = path.join(os.tmpdir(), "amh-pack-install-data");
```

Se reutiliza entre corridas para cachear el modelo (~125 MB), pero también
persiste **PGlite y `schema_migrations`**. Cualquier cambio en una migración ya
aplicada (exactamente lo que pasó al ampliar 005 en A1) hace fallar
`npm test` con `MigrationChecksumError` hasta borrar el dir a mano — el
incidente reportado. Es determinista, no flake, y va a repetirse en cada
iteración de review que toque una migración (5b/006-007 incluidas).

**Fix sugerido**: data dir por corrida (`<tmp>/hub-data`) + cache de modelos
compartido, p. ej. symlink `<tmp>/hub-data/models` → `<tmp>/amh-pack-install-models`
(o `fs.cp` una vez). Alternativa: incluir un hash de `src/db/migrations` en el
nombre del dir. No borrar el cache de modelos (evita la descarga).

## Cierre — verificación final

- `main` = `origin/main` = `4445394`; `feat/curator-decisions-audit` pusheada.
- Data dir real: `schema_migrations` 001–005, `curator_decisions` existe con **0 filas**,
  `records` 42 y `raw_entries` 9 (sin cambios); `doctor`: 17 tablas, migraciones al día.
- Gates: `typecheck`/`lint`/`build` OK · `npm test` **337/337** · `pack-install` 2× verde.
- La verificación de “skip real deja fila” se hizo sobre copia (script ya borrado);
  los tests de `h6` cubren los 4 kinds y el rollback.

### Nota de entorno (no es hallazgo) — El hub es ad hoc, no un servicio

En este **entorno de prueba** el hub no se instala como servicio (decisión del
operador): se levanta con `setsid`/`nohup` para el smoke y muere al terminar la
sesión. Al revisar estaba caído: sin proceso, sin listener en :8787 y **sin
`hub.lock`** (cierre graceful, no crash); el data dir quedó libre y migrado.
Es esperado, no un defecto. Implicancias:

- El smoke (UI/MCP/`skip` real) debe hacerse **dentro de la misma sesión** en
  que se levanta el hub.
- Si un arranque deja un lock huérfano, el siguiente `amh start` lo reclama
  (test existente); no hay que borrarlo a mano.
- Para arranque repetible alcanza un script `dev-start` (setsid + log + curl de
  smoke); `amh install-service` **no aplica** en este entorno.

## Commits revisados (post-rebase)

```
7f2c726 feat(db): migración 005 curator_decisions (auditoría de dictámenes, P2-8)
79a1208 feat(curator): registra cada dictamen (incluido skip) dentro de la tx
63c2817 test(curator): skip/type/contradiction auditados + schema h1
2cace54 docs: curator_decisions en schema/curator/CHANGELOG y P2-8 cerrado
243bf34 docs(qa): review del paso 5a (auditoría de dictámenes)
```
