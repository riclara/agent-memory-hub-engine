-- 016_backfill_superseded.sql — Gap 2.3 (dic 2026)
--
-- Los records en `debunked` que fueron REEMPLAZADOS (tienen una relación
-- `supersedes` entrante) no son «falsos»: son «viejos». Pasan a `superseded` y
-- se registra el cambio en el historial para conservar la trazabilidad.
--
-- Idempotente: solo toca `debunked` con supersedes entrante, y solo inserta el
-- cambio de estado si ese record aún no tiene una transición a `superseded`.
UPDATE records r
SET state = 'superseded'
WHERE r.state = 'debunked'
  AND EXISTS (
    SELECT 1 FROM record_relations rr
    WHERE rr.to_id = r.id AND rr.kind = 'supersedes'
  );

INSERT INTO record_state_changes
  (id, record_id, from_state, to_state, actor, justification)
SELECT gen_random_uuid(), r.id, 'debunked', 'superseded', 'migration:016',
       'backfill 2.3: reemplazado por un record más nuevo (relación supersedes)'
FROM records r
WHERE r.state = 'superseded'
  AND EXISTS (
    SELECT 1 FROM record_relations rr
    WHERE rr.to_id = r.id AND rr.kind = 'supersedes'
  )
  AND NOT EXISTS (
    SELECT 1 FROM record_state_changes c
    WHERE c.record_id = r.id AND c.to_state = 'superseded'
  );
