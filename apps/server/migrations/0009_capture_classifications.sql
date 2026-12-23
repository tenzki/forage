-- A capture whose matching automation policy delegates skill selection to a dispatcher
-- model is recorded here in the capture's own transaction. A worker claims the job with a
-- lease, calls the model outside any outline lock, and admits the selected runs.
CREATE TABLE capture_classifications (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES owners(id),
  outline_id text NOT NULL REFERENCES outlines(id),
  note_id text NOT NULL,
  capture jsonb NOT NULL,
  policy_revision bigint NOT NULL,
  base_revision bigint NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 20),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_expires_at timestamptz,
  error_code text,
  error_detail text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (outline_id, note_id)
);

CREATE INDEX idx_capture_classifications_claim
  ON capture_classifications(available_at, created_at)
  WHERE status IN ('queued', 'running');
