-- 010_fts_english.sql — segunda rama de texto con stemming (inglés).
--
-- Por qué: medido en LoCoMo (docs/bench.md), la rama de texto usa `simple`,
-- que no hace stemming: "moved" no matchea "move". En inglés eso deja afuera
-- coincidencias reales.
--
-- Por qué un ÍNDICE DE EXPRESIÓN y no una columna generada: una columna con
-- su tsvector duplicaría el almacenamiento de texto indexado de TODO el hub
-- (y reescribe la tabla al crearse). El índice GIN encuentra las filas y el
-- tsvector se recalcula solo para ellas (≤ RRF_CANDIDATES = 50).
--
-- Por qué SIN `amh_unaccent`: al crear un índice sobre una expresión, Postgres
-- inlinea las funciones SQL para verificar inmutabilidad, y el cuerpo de
-- `amh_unaccent` resuelve `'unaccent'::regdictionary` en ese contexto y falla
-- ("text search dictionary unaccent does not exist", reproducido). El stemmer
-- inglés no necesita plegado de acentos (el inglés casi no los usa) y la rama
-- `simple` con unaccent sigue cubriendo español.
--
-- `simple` NO se reemplaza: el hub es bilingüe y el stemmer inglés degrada
-- palabras españolas. Las dos ramas conviven y se fusionan con RRF.
CREATE INDEX IF NOT EXISTS rec_tsv_en_idx ON records USING gin (
  to_tsvector(
    'english'::regconfig,
    coalesce(text, '') || ' ' || amh_join_keywords(keywords)
  )
);

CREATE INDEX IF NOT EXISTS raw_tsv_en_idx ON raw_entries USING gin (
  to_tsvector('english'::regconfig, coalesce(text, ''))
);

ANALYZE records;
ANALYZE raw_entries;
