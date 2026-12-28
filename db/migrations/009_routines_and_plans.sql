-- Accepting a suggestion means planning to try it; it is in use only once the user says so.
ALTER TABLE user_products DROP CONSTRAINT IF EXISTS user_products_status_check;
ALTER TABLE user_products ADD CONSTRAINT user_products_status_check CHECK (status IN ('in_use', 'planned', 'stopped'));
ALTER TABLE user_products ADD COLUMN IF NOT EXISTS replaces_key TEXT;     -- stops being used when this one starts
ALTER TABLE user_products ADD COLUMN IF NOT EXISTS asked_at TIMESTAMPTZ;  -- when Noyela last opened with it

CREATE TABLE IF NOT EXISTS user_routines (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  area TEXT NOT NULL CHECK (area IN ('Skin', 'Hair')),
  price_level TEXT NOT NULL,
  steps JSONB NOT NULL,
  total NUMERIC NOT NULL,     -- products still to buy
  currency TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS user_routines_user_idx ON user_routines (user_id, area, created_at DESC);
