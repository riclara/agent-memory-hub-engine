-- 012_embedding_1024.sql — el modelo por defecto pasa a `bge-m3` (1024d).
--
-- Medido en el corpus real (docs/bench.md): `bge-m3` da +6,1 puntos de R@5 y
-- +10,4 de R@1 en español respecto de MiniLM 384d, y también gana en inglés.
 -- El precio es la ingesta: 4,35 s por raw largo contra 0,12 s.
--
-- **Este DDL sólo corre en instalaciones NUEVAS** (tablas vectoriales vacías).
-- Un hub que ya tiene vectores de 384d se queda como está: cambiarle la
-- dimensión destruiría todos sus embeddings sin avisar. Para adoptar el nuevo
-- modelo, el operador corre `amh reindex --model bge-m3` (que hace el mismo
-- DDL, re-embebe y sella el índice).
DO $$
DECLARE
  vacio boolean;
BEGIN
  SELECT (SELECT count(*) FROM raw_entries) = 0
     AND (SELECT count(*) FROM records) = 0
     AND (SELECT count(*) FROM topic_tracks) = 0
    INTO vacio;

  IF NOT vacio THEN
    RAISE NOTICE 'amh: hub con datos en 384d; se conserva. Para migrar a bge-m3: amh reindex --model bge-m3';
    RETURN;
  END IF;

  DROP INDEX IF EXISTS raw_vec_idx;
  DROP INDEX IF EXISTS rec_vec_idx;

  ALTER TABLE raw_entries ALTER COLUMN embedding DROP NOT NULL;
  ALTER TABLE records ALTER COLUMN embedding DROP NOT NULL;

  ALTER TABLE raw_entries ALTER COLUMN embedding TYPE vector(1024);
  ALTER TABLE records ALTER COLUMN embedding TYPE vector(1024);
  ALTER TABLE topic_tracks ALTER COLUMN embedding TYPE vector(1024);

  ALTER TABLE raw_entries ALTER COLUMN embedding SET NOT NULL;
  ALTER TABLE records ALTER COLUMN embedding SET NOT NULL;

  CREATE INDEX raw_vec_idx ON raw_entries USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);
  CREATE INDEX rec_vec_idx ON records USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);
END $$;
