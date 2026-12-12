-- 017_record_event_time.sql — Gap 2.3 fase 2 (event-time / bi-temporalidad)
--
-- `t_valid`/`t_invalid` son el EVENT-TIME: cuándo el hecho empezó y dejó de ser
-- verdadero (independiente de cuándo se escribió, `created_at`/`updated_at`).
-- Modelo de intervalos de validez de Zep (`arXiv:2501.13956`).
--
--  - t_valid: fecha del raw más reciente que cita el record (el curador la
--    setea; default now() para inserciones sin esa información).
--  - t_invalid: se setea al pasar a `superseded` (cuándo dejó de ser vigente).
--    `NULL` = vigente.
--
-- Backfill de históricos: t_valid = created_at (la única señal disponible).

ALTER TABLE records ADD COLUMN t_valid timestamptz;
ALTER TABLE records ADD COLUMN t_invalid timestamptz;

UPDATE records SET t_valid = created_at WHERE t_valid IS NULL;

ALTER TABLE records ALTER COLUMN t_valid SET DEFAULT now();
ALTER TABLE records ALTER COLUMN t_valid SET NOT NULL;

-- Los ya `superseded` (backfill 016) cierran su intervalo cuando EMPEZÓ A
-- REGIR el reemplazo: el `t_valid` del record nuevo (relación supersedes). Si
-- no se conoce, cae al momento del cambio de estado (aproximación).
UPDATE records r
SET t_invalid = COALESCE(
  (
    SELECT n.t_valid
    FROM record_relations rr
    JOIN records n ON n.id = rr.from_id
    WHERE rr.to_id = r.id AND rr.kind = 'supersedes'
    ORDER BY n.t_valid DESC
    LIMIT 1
  ),
  (
    SELECT c.created_at
    FROM record_state_changes c
    WHERE c.record_id = r.id AND c.to_state = 'superseded'
    ORDER BY c.created_at DESC
    LIMIT 1
  )
)
WHERE r.state = 'superseded' AND r.t_invalid IS NULL;

-- Consultas "vigentes a un instante": t_valid <= asOf AND (t_invalid IS NULL OR t_invalid > asOf)
CREATE INDEX rec_event_time_idx ON records (t_valid, t_invalid);
