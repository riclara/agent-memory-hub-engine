-- 014 — estado terminal `cancelled` para jobs (mecanismo de detener corrida).
-- Detener una corrida es una acción válida del usuario, no un error, así que
-- merece un estado propio (distinto de `failed`, que sigue siendo para fallas).
--
-- PG 12+: `ALTER TYPE ... ADD VALUE` puede correr dentro de la transacción de
-- la migración; el valor nuevo queda usable recién después del COMMIT. Acá solo
-- se AGREGA el valor (no se usa en esta misma migración), así que es seguro
-- bajo el runner transaccional de `migrate()`. `IF NOT EXISTS` la hace
-- idempotente por si alguien la aplica a mano.
ALTER TYPE job_status ADD VALUE IF NOT EXISTS 'cancelled';