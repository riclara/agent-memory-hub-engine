# Review — Paso 5c (gate narrativo, P2‑11)

- **Rama**: `feat/narrative-gate` @ `b92ca32` (fast-forward a `main`; `origin/main` actualizado), árbol limpio.
- **Gates**: `typecheck` OK · `lint` OK · `build` OK · `npm test` **352/352**.
- **Sin migraciones** (`git diff bda81d7..HEAD -- src/db/migrations` vacío).

---

## Veredicto: **APROBADO** (código). Sin bloqueantes de código.

El gate funciona: `listRecordsForCurator` usa `learning|backed|verified` (excluye `disputed` y `debunked`), el `state` viaja al LLM y los prompts marcan `learning` como tentativo. Tests genuinos.

Queda **1 residual P2 de datos** (artefactos derivados viejos) que conviene limpiar antes del tag, y 3 P3 al backlog.

## Lo verificado

### Código

- `CURATOR_NARRATIVE_STATES = ["learning","backed","verified"]`; `listRecordsForCurator(limit, estados = …)` valida contra `RECORD_STATES` e inlinea el `IN` (mismo criterio que `searchRecords`).
- `CuratorRecordInput { id, text, type, state }` en tipos/firmas/mocks; pipeline mapea `state`; prompts (`consolidateTracks`/`refreshProfile`) instruyen tentative/confirmed/conflicto. *(v0.4.3: `consolidateTracks` → `groundTracks`.)*
- Contadores, budgets y transiciones sin cambios.

### TDD invertido

Revirtiendo solo `src/curator/store.ts` a `bda81d7` (pre‑5c):

```
FAIL  store: excluye disputed/debunked
FAIL  store: estados explícitos ['backed','verified']
FAIL  profile: mock recibe state y disputed afuera
FAIL  tracks: idem
Tests  4 failed | 2 passed
```

Los 2 que pasan son los prompts reales (providers ya actualizados, independientes del store). Genuino.

### Aceptación del agente (copia `/tmp/amh-5c-copy`) — re-verificada

- `track_evidence` de `disputed`: **0** ✅ (no había evidencia disputed).
- Profile v4: contiene la marca ⚠️/tentativo ✅.
- Learning presente (28 records) ✅.

---

## Hallazgo P2 (datos, no código) — Los artefactos derivados viejos no se limpian solos

El gate solo filtra el **input** de las etapas 7–8. Lo ya derivado sigue ahí:

1. **Profile**: la copia post‑5c (`v4`, re-generada) **todavía contiene “Toby”** (dato QA debunked). El refresh recibe `profile_actual` y el LLM lo conserva marcado. En `profile_history`, v1/v2 no tenían Toby; v3/v4 sí.
2. **Tracks**: el track “Datos personales del usuario” sigue con la narrativa de Toby y `updated_at` 17:53 (no se actualizó).
3. **`track_evidence`**: quedan **4 filas apuntando a records `debunked`** (Toby, los 2 del lock, typecheck). El agente midió `disputed` (0), pero `debunked` no se prunea para tracks que el LLM no actualiza.

O sea: la doc dice “se extingue regenerando/reseteando el profile”, pero **regenerar no lo extingue** (evidencia: v4 con Toby); hace falta **reset/rebuild** y podar evidencia.

**Acción recomendada (one‑time, antes del tag v0.1.2)**:
- Backup del data dir.
- Con el hub detenido: `DELETE FROM track_evidence; DELETE FROM topic_tracks; DELETE FROM profile;` (el `profile_history` se conserva).
- Arrancar y correr **una** corrida `tracks,profile` con 5c → rebuild limpio desde los 29 records (sin debunked/disputed).
- Alternativa si no se quiere rebuild: aceptar el residual y corregir la doc (“regenerar no alcanza; reset del profile”).

**Mejora futura (backlog)**: en `runTracks`, podar `track_evidence` de **todos** los tracks contra estados actuales (no solo los actualizados):
`DELETE FROM track_evidence te USING records r WHERE r.id = te.record_id AND r.state IN ('disputed','debunked');`

## P3 (backlog)

- `listRecordsForCurator(limit, [])` genera `IN ()` → error de sintaxis; guardar/validar array no vacío.
- `profile_actual` puede arrastrar contenido no respaldado; considerar instrucción explícita “descartá lo que no esté respaldado por los records del listado” (o un reset explícito).
- Tracks no se borran (fase 2): narrativas viejas de tracks no actualizados persisten aunque su evidencia se pode.
- Duplicación del texto de instrucción en `consolidateTracks`/`refreshProfile` (nit). *(v0.4.3: `consolidateTracks` → `groundTracks`.)*

## Recomendación

1. **Código 5c: mergeado/ok.** No hay cambios que pedir.
2. Antes de `v0.1.2`: ejecutar el **rebuild narrativo** (o documentar el residual y posponerlo).
3. `v0.1.2` (5b+5c) y `push` del `main` local; `007` en la release siguiente; 5d/R2/R3/F6 al backlog.

## Commits revisados

```
4706f35 feat(curator): la capa narrativa excluye disputed y marca learning como tentativo (P2-11)
be970aa test(curator): gate narrativo (learning/backed/verified sí, disputed/debunked no)
3b1ab30 docs: P2-11 en curator/CHANGELOG/plan + nit rollback raw_entries
b92ca32 docs(curator): limitación conocida — profile pre-5c conserva contenido disputed
```
