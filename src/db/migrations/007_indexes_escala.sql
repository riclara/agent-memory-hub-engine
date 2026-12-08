-- 007_indexes_escala.sql — índices de paginación del curador.
--
-- Medido con tools/bench-scale.mts (PGlite in-memory, migraciones reales):
--
-- 1) `listRawAfter` pagina por (created_at, id) desde el watermark. Sin
--    este índice CADA lote ordenaba la tabla entera: 3.09 ms/lote a 10k
--    filas, 31.24 ms/lote a 50k (O(N) por lote → O(N²) al drenar un
--    backlog). Con el índice: 0.45 ms a 50k (≈70×).
CREATE INDEX IF NOT EXISTS raw_created_id_idx ON raw_entries (created_at, id);

-- 2) `listRecordsForCurator` (etapas tracks/profile) pagina por
--    updated_at DESC. Sin índice leía y ordenaba TODOS los records en
--    cada corrida: 8.6 ms a 10k, 38.57 ms a 50k. Con el índice: 0.93 ms
--    (plano, porque LIMIT 100 corta el Index Scan Backward).
CREATE INDEX IF NOT EXISTS rec_updated_idx ON records (updated_at);

-- Estadísticas frescas para que el planner use los índices nuevos (con
-- tablas grandes y sin ANALYZE puede seguir eligiendo Seq Scan).
--
-- Nota operativa: CREATE INDEX (no CONCURRENTLY) corre dentro de la tx de
-- la migración. En un data dir grande el hub queda bloqueado mientras se
-- construye; hacerlo en ventana y con backup (mismo criterio que 006).
ANALYZE raw_entries;
ANALYZE records;
