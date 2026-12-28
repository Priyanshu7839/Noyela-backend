CREATE TABLE IF NOT EXISTS scans (
  id UUID PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('talking', 'report_pending', 'ready', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scan_images (
  scan_id UUID NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
  view TEXT NOT NULL CHECK (view IN ('front', 'left', 'right')),
  mime_type TEXT NOT NULL,
  image_data BYTEA NOT NULL,
  PRIMARY KEY (scan_id, view)
);
