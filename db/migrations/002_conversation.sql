CREATE TABLE IF NOT EXISTS transcripts (
  id BIGSERIAL PRIMARY KEY,
  scan_id UUID NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
  item_key TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text TEXT NOT NULL,
  ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (scan_id, item_key)
);

CREATE INDEX IF NOT EXISTS transcripts_scan_id_id_idx ON transcripts (scan_id, id);

CREATE TABLE IF NOT EXISTS scan_reports (
  scan_id UUID PRIMARY KEY REFERENCES scans(id) ON DELETE CASCADE,
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
