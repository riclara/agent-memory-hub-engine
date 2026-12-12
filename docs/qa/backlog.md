# Backlog QA — diferido post‑5c

Regla vigente: **solo P0/P1/P2 bloquean**. Lo de acá no frena merges ni tags; se toma cuando se quiera.

## P2 — datos (HECHO en v0.1.2)

- **Rebuild narrativo one-time**: ejecutado el 2026-12-08 (backup `~/amh-pre-rebuild-2026-12-08.tar`).
  Evidencia post-rebuild: `profile` v1 sin “Toby”; 11 tracks sin Toby; `track_evidence`
  con 0 filas `disputed|debunked` (antes 10: 1 disputed + 9 debunked); `records`/`raw` 42/9 intactos;
  `profile_history` conserva v1/v2/v3 (v3 con Toby, auditoría) + el v1 nuevo.
  La conservación de v3 con “Toby” es **intencional** (auditoría: el vigente no lo tiene).
- **P3 derivado**: tras resetear el profile, el nuevo empieza en `version = 1` y
  `profile_history` queda con **dos “version 1”** (viejo y nuevo). No rompe nada; si la
  UI/auditoría necesita monotonía, subir la versión del nuevo profile (max+1) o marcar el reset.

## P3 — código/robustez

- **Podar evidencia global**: en `runTracks`, borrar `track_evidence` de **todos** los tracks cuyos records estén `disputed|debunked` (hoy solo se reemplaza la de tracks que el LLM actualiza):
  ```sql
  DELETE FROM track_evidence te USING records r
   WHERE r.id = te.record_id AND r.state IN ('disputed','debunked');
  ```
- **`profile_actual` arrastra contenido no respaldado**: considerar instrucción “descartá lo que no esté respaldado por los records del listado” o un reset explícito de profile.
- **`listRecordsForCurator(limit, [])`** genera `IN ()` → error de sintaxis; validar array no vacío.
- **Tracks no se borran** (archivo = fase 2): narrativas viejas de tracks no actualizados persisten aunque su evidencia se pode.
- **Duplicación** del texto de instrucción de estado en los prompts del curador (antes `consolidateTracks`/`refreshProfile`; **v0.4.3**: `consolidateTracks` → `groundTracks`, consolidación incremental). Re-verificar contra `groundTracks`/`refreshProfile` — el rewrite de v0.4.3 pudo haberlo resuelto o movido.

## P3 — release/infra

- `007_drop_tsv_viejo.sql` (drop de `tsv` + índices viejos) en la release siguiente a 5b.
- **R2**: TOCTOU DNS en `assertProbeUrl` (pinning con undici) — aceptado/documentado.
- **R3**: `readCapped` puede leer un chunk de más — aceptado/documentado.
- **F6**: flake no identificado (1 de ~6 corridas); si reaparece, `--reporter=verbose` + archivo aislado.
- **`ñ→n`**: si el producto no lo tolera, diccionario custom de `unaccent` (fuera de alcance actual).
- Limpieza de ramas mergeadas y push del `main` local (docs) cuando corresponda.

## Epic separado — 5d — **CERRADO** (`6993943`, v0.2.0)

- `config.search = { min_similarity, max_vector_only? }` (hoy `SEARCH_MIN_SIMILARITY` hardcodeado). → **hecho**: `min_similarity` reemplaza la constante (default 0.3, sin cambio de comportamiento) y `max_vector_only` limita los hits solo-vector (records y raw).
- `search` devuelve `origen: "vec" | "fts" | "ambas"` (cambio de contrato → docs/presenters/tests; probable `v0.2.0`). → **hecho** (aditivo, en v0.2.0; la UI no lo muestra todavía — P3 al backlog).
- Alternativa de recall: marcar hits vector-only de baja similitud en vez de descartarlos. → **no incluido** (queda abierto, requiere decisión de producto).
- Requiere decisión de producto; no bloquea el cierre del plan QA.

## P3 — derivados de 5d (v0.2.0)

- **Tag `v0.2.0`**: apunta a `7aa3b1c` (docs "cerrar C3/C5"), no a `6993943` (release). El release está incluido y la versión es correcta; si el proceso exige tag sobre el commit de release, moverlo (ya pusheado → requiere `--force`).
- **`max_vector_only` por capa**: en `capa:"all"` se aplica a `records` y `raw` por separado (hasta `2×N`). Documentar "por capa" o aplicar global.
- **`ensureDefaults` en cada arranque**: siembra todas las claves faltantes, no solo `search`; una clave borrada vuelve al default. Documentar (o sembrar solo `search`).
- **UI no muestra `origen`** (contract-only); y la alternativa de recall `baja_relevancia` (marcar vec-only de baja similitud en vez de ocultarlos) sigue abierta.
