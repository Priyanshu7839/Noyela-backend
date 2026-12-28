-- Product library, loaded by scripts/importProducts.js. Prices are in paise (IN) or cents (US).
CREATE TABLE IF NOT EXISTS products (
  sku TEXT PRIMARY KEY,
  market TEXT NOT NULL CHECK (market IN ('IN', 'US')),
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  price_minor INTEGER NOT NULL,
  high_minor INTEGER,
  product_url TEXT NOT NULL,
  image_url TEXT,
  local_photo TEXT,
  image_sha256 TEXT,
  observed_on DATE NOT NULL,
  review TEXT NOT NULL,
  concerns TEXT[] NOT NULL DEFAULT '{}', -- concerns the library links this product to
  recommendable BOOLEAN NOT NULL,        -- false: medicines, equipment, samples, multipacks
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS products_market_category_idx ON products (market, category) WHERE recommendable;

-- One row per conversation; day is the calendar day in India.
CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  scan_id UUID REFERENCES scans(id) ON DELETE SET NULL,
  messages JSONB NOT NULL DEFAULT '[]',
  current_products JSONB NOT NULL DEFAULT '[]',
  recommended_products JSONB NOT NULL DEFAULT '[]',
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS conversations_user_day_idx ON conversations (user_id, day DESC);

-- Everything one user said, used and was recommended on one day, with the photos.
CREATE OR REPLACE VIEW conversation_days AS
SELECT c.user_id, c.day, jsonb_agg(jsonb_build_object(
  'conversationId', c.id, 'startedAt', c.started_at, 'endedAt', c.ended_at,
  'messages', c.messages, 'currentProducts', c.current_products, 'recommendedProducts', c.recommended_products,
  'scanId', c.scan_id, 'imageKey', i.object_key
) ORDER BY c.started_at) AS conversations
FROM conversations c LEFT JOIN scan_images i ON i.scan_id = c.scan_id AND i.view = 'front'
GROUP BY c.user_id, c.day;
