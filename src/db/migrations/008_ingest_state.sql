-- 008_ingest_state.sql — ingesta de transcripts: idempotencia y reanudación.
--
-- `origin_event_id`: el id estable del turno en su formato de origen (pi:
-- message.id; Claude Code: uuid; Codex: payload.id; genérico: archivo+offset).
-- UNIQUE parcial: un re-intento del ingeridor (o un reset de offsets) no
-- duplica el raw. Se permite NULL para los raws que no vienen de un
-- transcript (`capture`/`remember`).
ALTER TABLE raw_entries ADD COLUMN IF NOT EXISTS origin_event_id text;

CREATE UNIQUE INDEX IF NOT EXISTS raw_origin_event_uniq
  ON raw_entries (origin_event_id)
  WHERE origin_event_id IS NOT NULL;

-- Estado por archivo fuente: hasta qué BYTE se procesó y cuántos turnos se
-- ingirieron. Es lo que permite reanudar sin releer 500 MB y lo que hace
-- barato el chequeo periódico (solo se lee lo nuevo).
CREATE TABLE IF NOT EXISTS ingest_state (
  -- "<adapter>:<ruta absoluta del .jsonl>"
  source_id      text PRIMARY KEY,
  offset_bytes   bigint NOT NULL DEFAULT 0,
  turns          bigint NOT NULL DEFAULT 0,
  redacted       bigint NOT NULL DEFAULT 0,
  -- Ventana temporal más AMPLIA ya procesada. Si después se pide una más
  -- amplia (o sin ventana), el offset se reinicia y se reprocesa: el
  -- UNIQUE de origin_event_id evita duplicar.
  window_since   timestamptz,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Consultas por adapter (el plan y el estado agregan por harness).
CREATE INDEX IF NOT EXISTS ingest_state_adapter_idx
  ON ingest_state (split_part(source_id, ':', 1));
