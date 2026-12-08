-- 009_raw_archive.sql — retención como TIERING, no como borrado.
--
-- A los N días el `text` de un raw sale de la base (es el 99% del peso) y
-- queda en un archivo `.jsonl.gz` restaurable. La fila NO se borra: la
-- provenance (`record_sources`), el embedding y los metadatos siguen ahí.
-- `amh raw restore <id>` (o el botón en /ui/raw/:id) lo repone.
--
-- `text_sha256` es la integridad: se calcula al archivar y se verifica al
-- restaurar (detecta un archivo corrupto o manipulado).
ALTER TABLE raw_entries ADD COLUMN IF NOT EXISTS text_sha256 text;
ALTER TABLE raw_entries ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- Archivo del que se puede recuperar: `<basename>.jsonl.gz`.
ALTER TABLE raw_entries ADD COLUMN IF NOT EXISTS archive_ref text;

-- El archivador busca "texto presente y viejo": índice parcial barato.
CREATE INDEX IF NOT EXISTS raw_pending_archive_idx
  ON raw_entries (created_at)
  WHERE archived_at IS NULL AND text <> '';

-- Búsqueda de los archivados (para el estado del dashboard).
CREATE INDEX IF NOT EXISTS raw_archived_idx
  ON raw_entries (archived_at)
  WHERE archived_at IS NOT NULL;
