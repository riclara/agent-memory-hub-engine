-- 018_record_access.sql — Gap 2.7 (olvido suave + refuerzo al recordar)
--
-- MemoryBank (`arXiv:2305.10250`): el acceso refuerza la memoria. Se registra
-- cuántas veces se recuperó un record y cuándo, para poder (a) reforzar y
-- (b) de-priorizar suavemente lo viejo/nunca accedido — SIEMPRE por orden, sin
-- borrar (AMH es memoria operativa; G-Memory advierte que la curva de
-- Ebbinghaus sola es insuficiente).
ALTER TABLE records ADD COLUMN access_count integer NOT NULL DEFAULT 0;
ALTER TABLE records ADD COLUMN last_accessed_at timestamptz;
CREATE INDEX rec_access_idx ON records (last_accessed_at);
