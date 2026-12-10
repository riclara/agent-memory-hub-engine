-- 013 — dictamen `supersede` (dogfood dic 2026, opción 2): cuando la
-- contradicción NO dispara porque el par es evolución temporal, el curador
-- pregunta si el record nuevo REEMPLAZA al existente (versión posterior,
-- decisión tomada después, estado actualizado). Con confianza alta el target
-- se actualiza in situ (update: texto + embedding + provenance unida).
-- El dictamen se audita como los demás → extender el CHECK constraint.
ALTER TABLE curator_decisions DROP CONSTRAINT IF EXISTS curator_decisions_kind_check;
ALTER TABLE curator_decisions ADD CONSTRAINT curator_decisions_kind_check
  CHECK (kind IN ('duplicate','contradiction','corroboration','type','supersede'));
