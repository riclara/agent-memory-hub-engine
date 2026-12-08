# Verificación del cierre (tag v0.1.0 + smoke)

- **Tag**: `v0.1.0` (anotado) → commit `e71f71f` ("docs(qa): review de los faltantes — todo cerrado")
- **Rama**: `fix/qa-adversarial-dic2026` (HEAD = tag); `main` en `5c233b8`
- **Hub**: reiniciado `2026-12-07 21:18:30` (local) con `dist/cli.js` de `21:18:29`; UI y MCP responden 200.
- **Gates de referencia**: `lint` OK · `typecheck` OK · `build` OK · `npm test` 331/331.

---

## Claims del cierre, verificados

| Claim | Veredicto | Evidencia |
|---|---|---|
| Tag creado | **OK** | `v0.1.0` anotado, apunta a `e71f71f` |
| Smoke verde | **OK** | hub reiniciado con dist nueva; `GET /ui` 200; `initialize` MCP 200; log sin errores |
| Deuda de código abierta: solo R2/R3 | **OK (código)** | R2/R3 documentadas en CHANGELOG y comentarios; no hay otros hallazgos de código abiertos |
| Paso 4 y 5 pendientes | **OK** | no existe `tools/calibrate.ts` ni `docs/calibration-samples.jsonl`; migraciones solo 001–004; sin `curator_decisions`, `unaccent` ni `search.min_similarity` |
| "No se escribió nada al data dir real (solo lecturas)" | **MATIZADO** | ver §1 |
| "El plan QA está cerrado de punta a punta" | **NO exacto** | ver §2 y §3 |

---

## 1. Escrituras al data dir real

No hubo cambios de **datos de memoria** por el trabajo de fixes: records 42 (mismos estados: 28 learning, 1 verified, 1 disputed, 12 debunked), feedback 3, config sin `probe_allowed_hosts`, `schedule` disabled con `*/2 * * * *`. Eso es correcto.

Pero "nada" no es exacto:

- Cada `amh start` inserta un job `validate`. Después de las 18:00 UTC hay **6** (18:46, 21:16, 21:57, 01:50, 02:05, 02:18) — reinicios, incluido el smoke. Es comportamiento normal del producto, no contaminación de QA, pero es una escritura.
- De la sesión de QA (pre-fix, ya reportada): 10 records creados y marcados `debunked`, 3 `raw_entries` (sin tool de borrado), 2 filas de feedback, y **10 tracks nuevos** creados por la corrida del curador de las 17:53 UTC. Esto último lo reporté solo como "tracks actualizados"; **corrijo**: fueron 5 tracks actualizados + 10 nuevos (total 15).

## 2. Deuda de datos que sigue abierta

- `profile` v3 (17:53 UTC) todavía contiene datos de prueba QA: `Toby`, `puerto 4000` (confirmado con `ILIKE` sobre la copia del data dir).
- 3 de los 15 tracks mencionan contenido QA (`Datos personales del usuario`, `LiteLLM`, `dedupe`); el de datos personales arrastra "Toby".
- 3 `raw_entries` QA que no se pueden borrar por API.

**Remediación** (una corrida, sin recapturar): los 10 records QA ya están `debunked` y `listRecordsForCurator` los excluye, así que
`run_curator {"tareas":["tracks","profile"]}` (o `amh curate --tareas tracks,profile` con el hub detenido) regenera tracks y profile sin ellos. Consume una corrida de LLM; no la ejecuté.

## 3. Sobre "plan QA cerrado de punta a punta"

El tag anotado dice: *"Pasos 1-3 (P1-1, P1-2, P2-1..P2-11) …"*. Eso **sobreafirma**:

- **P2-6** (docs con números de calibración falsos) sigue abierto: `docs/mcp-contract.md` L82‑83, `docs/schema.md` L49 y el comentario de `src/config.ts` L55‑56 siguen diciendo "paráfrasis ≥ 0,62; distintos ≤ 0,30", que la auditoría desmintió (medido: 0,43–0,89 y hard‑negatives hasta 0,90). Es parte del Paso 4 (docs/calibración).
- **P2-8** (auditoría de dictámenes), **P2-10** (acentos FTS) y **P2-11** (gate narrativo) son Paso 5; no están hechos (confirmado: sin migraciones 005+, sin `curator_decisions`, sin `unaccent`).
- **C3/C5** (piso configurable, `origen` del hit) también Paso 5.

Es correcto decir "no bloquean el release", pero no "P2‑1..P2‑11 cerrados". Sugerencia: corregir el mensaje del tag (o dejarlo como release candidate) y listar explícitamente P2‑6/8/10/11 + C3/C5 como post‑release.

## 4. Proceso: `main` no tiene el release

`main` sigue en `5c233b8`; el tag apunta a `e71f71f` (rama `fix/qa-adversarial-dic2026`). Quien haga `git checkout main` obtiene el código **pre‑QA**. Si `main` es la rama de release, falta el merge/fast‑forward:

```bash
git switch main
git merge --ff-only fix/qa-adversarial-dic2026   # o git branch -f main e71f71f
```

(no lo hice: soy reviewer).

---

## Resumen

- **Release técnico**: OK (tag, dist nueva, hub smoke verde, gates verdes).
- **Corregir**: mensaje del tag (P2‑1..P2‑11 → lista real) y mover `main` al commit taggeado.
- **Pendiente de datos**: regenerar `profile`/`tracks` para sacar los datos QA (Toby/4000).
- **Post‑release real**: Paso 4 (calibración + docs P2‑6) y Paso 5 (P2‑8/P2‑10/P2‑11, C3/C5).
