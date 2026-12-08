-- 006_unaccent_fts.sql — P2-10 (QA dic2026): FTS sin acentos.
-- Se agrega tsv_fold (texto+keywords pasados por unaccent) y se indexa.
-- Las columnas tsv viejas quedan para rollback; el DROP va en 007.
--
-- La extensión viene registrada desde PGlite.create (store.ts); el
-- CREATE EXTENSION es idempotente por si la DB ya la tenía.
CREATE EXTENSION IF NOT EXISTS unaccent;

-- Wrapper IMMUTABLE: la forma de 2 args (regdictionary, text) del
-- unaccent nativo es STABLE (el contenido del diccionario podría
-- cambiar), y una columna GENERATED requiere una función IMMUTABLE.
-- Declarar el wrapper IMMUTABLE es el workaround estándar: el
-- diccionario 'unaccent' es de solo lectura en la práctica.
--
-- Nota ñ→n: las reglas default de unaccent pliegan 'ñ' a 'n'
-- (verificado en unaccent.rules), así que "año" y "ano" colisionan.
-- Aceptado para este PR; un diccionario custom queda fuera de alcance.
CREATE FUNCTION amh_unaccent(text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT unaccent('unaccent'::regdictionary, $1) $$;

-- ALTER TABLE ... ADD COLUMN ... GENERATED ... STORED reescribe la
-- tabla entera. Con el data dir de dogfood (42 records / 9 raw) es
-- trivial; en un data dir grande hacerlo en ventana (hub detenido) y
-- con backup.
ALTER TABLE records ADD COLUMN tsv_fold tsvector GENERATED ALWAYS AS (
  to_tsvector('simple'::regconfig,
              amh_unaccent(text || ' ' || amh_join_keywords(keywords)))
) STORED;

ALTER TABLE raw_entries ADD COLUMN tsv_fold tsvector GENERATED ALWAYS AS (
  to_tsvector('simple'::regconfig, amh_unaccent(text))
) STORED;

CREATE INDEX rec_tsv_fold_idx ON records USING gin (tsv_fold);
CREATE INDEX raw_tsv_fold_idx ON raw_entries USING gin (tsv_fold);
