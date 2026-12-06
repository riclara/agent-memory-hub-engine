-- 003_feedback_target_y_review.sql — H5 (decisión A de la re-review):
-- feedback puede apuntar contra otro record; review_items guarda la
-- nota de resolución; las relaciones no se duplican.

-- Feedback con objetivo opcional (veredicto contradicts + contradice_id).
ALTER TABLE feedback
  ADD COLUMN target_record_id uuid REFERENCES records(id);
CREATE INDEX fb_target_idx ON feedback (target_record_id)
  WHERE target_record_id IS NOT NULL;

-- resolve_review registra la nota del humano (el item nunca se borra).
ALTER TABLE review_items ADD COLUMN resolution_note text;

-- Defensa en profundidad contra relaciones duplicadas (el servicio
-- también chequea antes de insertar, dentro de la transacción).
CREATE UNIQUE INDEX rel_pair_kind_uniq ON record_relations (from_id, to_id, kind);