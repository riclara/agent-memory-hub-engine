-- 002_index_meta_y_origen.sql — review H1-H3 (A1, A2, A3)

-- A1/D4: identidad del índice de embeddings. Persiste el modelo con el
-- que se vectorizó la data; config + provider + data deben matchear.
CREATE TABLE index_meta (
  id         int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  model_id   text NOT NULL,
  dim        int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A3: separar tipo de captura ('capture'|'session'|'manual') del origen
-- libre (URL, sesión, archivo...).
ALTER TABLE raw_entries ADD COLUMN origin text;

-- A2: remember(fuente) debe persistirse; los records también llevan
-- su origen.
ALTER TABLE records ADD COLUMN source text;