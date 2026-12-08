-- 005_curator_decisions.sql — P2-8 (QA dic2026): auditoría de dictámenes
-- del curador (incluye skip). Cada llamada a DecisionProvider deja una
-- fila con la pregunta, la respuesta y el contexto (job/raw/records).
-- Sin FK a jobs (evitar acoplar el borrado de jobs); job_id indexado.
CREATE TABLE curator_decisions (
  id          uuid PRIMARY KEY,
  job_id      uuid NOT NULL,
  kind        text NOT NULL
              CHECK (kind IN ('duplicate','contradiction','corroboration','type')),
  a           text,
  b           text,
  answer      jsonb NOT NULL,
  confidence  numeric,
  provider    text,
  thresholds  jsonb NOT NULL DEFAULT '{}'::jsonb,
  record_ids  uuid[] NOT NULL DEFAULT '{}',
  raw_ids     uuid[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX curator_decisions_job_idx  ON curator_decisions (job_id, created_at);
CREATE INDEX curator_decisions_kind_idx ON curator_decisions (kind, created_at);
