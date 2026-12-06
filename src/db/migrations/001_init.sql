-- 001_init.sql — Agent Memory Hub, schema inicial (docs/schema.md)

CREATE EXTENSION IF NOT EXISTS vector;

-- Enums
CREATE TYPE record_type AS ENUM
  ('fact', 'event', 'instruction', 'preference', 'decision', 'link');

CREATE TYPE record_state AS ENUM
  ('learning', 'backed', 'verified', 'disputed', 'debunked');

CREATE TYPE job_kind AS ENUM ('curate', 'reindex', 'validate');
CREATE TYPE job_status AS ENUM ('queued', 'running', 'done', 'failed');

CREATE TYPE feedback_verdict AS ENUM ('useful', 'contradicts');

CREATE TYPE relation_kind AS ENUM
  ('supports', 'contradicts', 'supersedes', 'merged_into');

CREATE TYPE review_kind AS ENUM
  ('promotion', 'contradiction', 'duplicate', 'low_confidence', 'type');
CREATE TYPE review_status AS ENUM ('pending', 'accepted', 'dismissed');

-- (schema_migrations la crea/gestiona el runner de migraciones)

-- Wrapper immutable: array_to_string es stable (collation), pero acá
-- solo concatena con un separador fijo, así que es seguro declararla
-- immutable para usarla en columnas generadas.
CREATE FUNCTION amh_join_keywords(keywords text[]) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
  $$ SELECT array_to_string(keywords, ' ') $$;

-- §2 config
CREATE TABLE config (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- §3 jobs
CREATE TABLE jobs (
  id           uuid PRIMARY KEY,
  kind         job_kind NOT NULL,
  status       job_status NOT NULL DEFAULT 'queued',
  payload      jsonb NOT NULL DEFAULT '{}',
  attempts     int NOT NULL DEFAULT 0,
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  error        text
);
CREATE INDEX jobs_pending_idx ON jobs (scheduled_at)
  WHERE status = 'queued';

-- §4 raw_entries
CREATE TABLE raw_entries (
  id         uuid PRIMARY KEY,
  agent_id   text,
  session_id text,
  source     text,
  text       text NOT NULL,
  embedding  vector(384) NOT NULL,
  tsv        tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, text)) STORED,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX raw_vec_idx ON raw_entries USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX raw_tsv_idx ON raw_entries USING gin (tsv);

-- §5 records
CREATE TABLE records (
  id         uuid PRIMARY KEY,
  type       record_type NOT NULL,
  state      record_state NOT NULL DEFAULT 'learning',
  text       text NOT NULL,
  keywords   text[] NOT NULL DEFAULT '{}',
  embedding  vector(384) NOT NULL,
  tsv        tsvector GENERATED ALWAYS AS (
               to_tsvector('simple'::regconfig, text || ' ' || amh_join_keywords(keywords))
             ) STORED,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rec_vec_idx ON records USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX rec_tsv_idx ON records USING gin (tsv);
CREATE INDEX rec_state_idx ON records (state) WHERE state <> 'debunked';

-- §6 provenance
CREATE TABLE record_sources (
  record_id  uuid NOT NULL REFERENCES records(id),
  raw_id     uuid NOT NULL REFERENCES raw_entries(id),
  PRIMARY KEY (record_id, raw_id)
);

CREATE TABLE record_relations (
  id         uuid PRIMARY KEY,
  from_id    uuid NOT NULL REFERENCES records(id),
  to_id      uuid NOT NULL REFERENCES records(id),
  kind       relation_kind NOT NULL,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rel_to_idx ON record_relations (to_id, kind);
CREATE INDEX rel_from_idx ON record_relations (from_id, kind);

-- §7 historial de estados
CREATE TABLE record_state_changes (
  id            uuid PRIMARY KEY,
  record_id     uuid NOT NULL REFERENCES records(id),
  from_state    record_state,
  to_state      record_state NOT NULL,
  actor         text NOT NULL,
  justification text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rsc_record_idx ON record_state_changes (record_id, created_at);

-- §8 feedback
CREATE TABLE feedback (
  id         uuid PRIMARY KEY,
  record_id  uuid NOT NULL REFERENCES records(id),
  verdict    feedback_verdict NOT NULL,
  note       text,
  agent_id   text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fb_record_idx ON feedback (record_id, created_at);

-- §8b review_items
CREATE TABLE review_items (
  id          uuid PRIMARY KEY,
  kind        review_kind NOT NULL,
  status      review_status NOT NULL DEFAULT 'pending',
  record_ids  uuid[] NOT NULL,
  payload     jsonb NOT NULL,
  confidence  numeric,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text
);
CREATE INDEX review_pending_idx ON review_items (created_at)
  WHERE status = 'pending';

-- §9 topic_tracks
CREATE TABLE topic_tracks (
  id         uuid PRIMARY KEY,
  title      text NOT NULL,
  summary    text NOT NULL,
  narrative  text NOT NULL,
  embedding  vector(384),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE track_evidence (
  track_id  uuid NOT NULL REFERENCES topic_tracks(id),
  record_id uuid NOT NULL REFERENCES records(id),
  PRIMARY KEY (track_id, record_id)
);

-- §10 profile
CREATE TABLE profile (
  id         int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  content    text NOT NULL,
  version    int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE profile_history (
  id         uuid PRIMARY KEY,
  profile_id int NOT NULL REFERENCES profile(id),
  content    text NOT NULL,
  version    int NOT NULL,
  valid      boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);