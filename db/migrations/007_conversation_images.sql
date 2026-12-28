-- One conversation runs from "Hey Noyela" until it closes and can hold several photos.
CREATE TABLE IF NOT EXISTS conversation_images (
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  scan_id UUID NOT NULL UNIQUE REFERENCES scans(id) ON DELETE CASCADE,
  taken_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (conversation_id, scan_id)
);
INSERT INTO conversation_images (conversation_id, scan_id, taken_at)
SELECT c.id, c.scan_id, s.created_at FROM conversations c JOIN scans s ON s.id = c.scan_id
ON CONFLICT DO NOTHING;

CREATE OR REPLACE VIEW conversation_days AS
SELECT c.user_id, c.day, jsonb_agg(jsonb_build_object(
  'conversationId', c.id, 'startedAt', c.started_at, 'endedAt', c.ended_at,
  'messages', c.messages, 'currentProducts', c.current_products, 'recommendedProducts', c.recommended_products,
  'images', (SELECT COALESCE(jsonb_agg(jsonb_build_object('scanId', ci.scan_id, 'takenAt', ci.taken_at, 'imageKey', i.object_key) ORDER BY ci.taken_at), '[]')
             FROM conversation_images ci LEFT JOIN scan_images i ON i.scan_id = ci.scan_id AND i.view = 'front' WHERE ci.conversation_id = c.id)
) ORDER BY c.started_at) AS conversations
FROM conversations c
GROUP BY c.user_id, c.day;
