-- What each user uses now or used before, learned from conversations and confirmed swaps.
CREATE TABLE IF NOT EXISTS user_products (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,          -- library sku, or the lower-case name when it is not in the library
  name TEXT NOT NULL,
  category TEXT,
  sku TEXT,
  feedback TEXT,              -- how the user says it works for them
  status TEXT NOT NULL DEFAULT 'in_use' CHECK (status IN ('in_use', 'stopped')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, key)
);

-- The user's answer in the app to one suggestion (an item of conversations.recommended_products).
CREATE TABLE IF NOT EXISTS suggestion_decisions (
  suggestion_id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK (decision IN ('swap', 'keep')),
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
