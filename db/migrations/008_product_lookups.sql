-- What the web says about products users mention, so each one is looked up only once.
CREATE TABLE IF NOT EXISTS product_lookups (
  key TEXT PRIMARY KEY,       -- market and the spoken name, lower case
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE user_products ADD COLUMN IF NOT EXISTS details JSONB;
