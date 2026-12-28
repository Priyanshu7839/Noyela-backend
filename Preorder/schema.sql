-- One free pre-order per browser. The browser keeps a private key; only its hash is stored.
CREATE TABLE IF NOT EXISTS preorders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_hash TEXT NOT NULL UNIQUE,
  ref TEXT NOT NULL UNIQUE,                 -- the confirmation code shown to the customer
  email TEXT NOT NULL,
  model TEXT NOT NULL CHECK (model IN ('tabletop', 'wall')),
  finish TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  mail_status TEXT NOT NULL DEFAULT 'queued' CHECK (mail_status IN ('queued', 'sending', 'accepted', 'failed')),
  mail_tries INTEGER NOT NULL DEFAULT 0,
  mail_attempted_at TIMESTAMPTZ,
  mail_id TEXT                              -- set once the mail server accepts the message
);
CREATE INDEX IF NOT EXISTS preorders_created_idx ON preorders (created_at DESC);
CREATE INDEX IF NOT EXISTS preorders_mail_idx ON preorders (mail_status, mail_attempted_at);

-- Hashed hourly counters, so nobody can use the form to flood an inbox.
CREATE TABLE IF NOT EXISTS preorder_limits (
  bucket TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
