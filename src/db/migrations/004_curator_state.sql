-- 004: estado del curador (watermark + metadata de corridas).
-- El watermark permite reintentar un job curate fallido sin
-- re-procesar raws ya consolidados (docs/curator.md, "Jobs y
-- operación").
CREATE TABLE IF NOT EXISTS curator_state (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Provenance: merge al fusionar records (etapa reconciliar, NapMem).
-- INSERT ... SELECT con ON CONFLICT ya lo soporta vía PK compuesta;
-- este índice acelera la consulta inversa (raw → records).
CREATE INDEX IF NOT EXISTS rec_source_raw_idx
  ON record_sources (raw_id);