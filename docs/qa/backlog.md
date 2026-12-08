# Backlog QA — diferido post‑5c

Regla vigente: **solo P0/P1/P2 bloquean**. Lo de acá no frena merges ni tags; se toma cuando se quiera.

## P2 — datos (antes de `v0.1.2`, recomendado)

- **Rebuild narrativo one‑time**: el gate 5c filtra el input, pero los artefactos derivados viejos conservan datos debunked/disputed.
  - Evidencia (copia post‑5c): `profile` v4 todavía con “Toby”; track “Datos personales” con Toby (`updated_at` 17:53); **4 filas de `track_evidence` apuntando a records `debunked`** (disputed = 0).
  - Procedimiento: backup → hub detenido → `DELETE FROM track_evidence; DELETE FROM topic_tracks; DELETE FROM profile;` (conservar `profile_history`) → arrancar → `run_curator {"tareas":["tracks","profile"]}` (1 corrida).
  - Alternativa: aceptar el residual y corregir la doc (“regenerar no alcanza; hace falta reset”).

## P3 — código/robustez

- **Podar evidencia global**: en `runTracks`, borrar `track_evidence` de **todos** los tracks cuyos records estén `disputed|debunked` (hoy solo se reemplaza la de tracks que el LLM actualiza):
  ```sql
  DELETE FROM track_evidence te USING records r
   WHERE r.id = te.record_id AND r.state IN ('disputed','debunked');
  ```
- **`profile_actual` arrastra contenido no respaldado**: considerar instrucción “descartá lo que no esté respaldado por los records del listado” o un reset explícito de profile.
- **`listRecordsForCurator(limit, [])`** genera `IN ()` → error de sintaxis; validar array no vacío.
- **Tracks no se borran** (archivo = fase 2): narrativas viejas de tracks no actualizados persisten aunque su evidencia se pode.
- **Duplicación** del texto de instrucción de estado en `consolidateTracks`/`refreshProfile`.

## P3 — release/infra

- `007_drop_tsv_viejo.sql` (drop de `tsv` + índices viejos) en la release siguiente a 5b.
- **R2**: TOCTOU DNS en `assertProbeUrl` (pinning con undici) — aceptado/documentado.
- **R3**: `readCapped` puede leer un chunk de más — aceptado/documentado.
- **F6**: flake no identificado (1 de ~6 corridas); si reaparece, `--reporter=verbose` + archivo aislado.
- **`ñ→n`**: si el producto no lo tolera, diccionario custom de `unaccent` (fuera de alcance actual).
- Limpieza de ramas mergeadas y push del `main` local (docs) cuando corresponda.

## Epic separado — 5d

- `config.search = { min_similarity, max_vector_only? }` (hoy `SEARCH_MIN_SIMILARITY` hardcodeado).
- `search` devuelve `origen: "vec" | "fts" | "ambas"` (cambio de contrato → docs/presenters/tests; probable `v0.2.0`).
- Alternativa de recall: marcar hits vector-only de baja similitud en vez de descartarlos.
- Requiere decisión de producto; no bloquea el cierre del plan QA.
