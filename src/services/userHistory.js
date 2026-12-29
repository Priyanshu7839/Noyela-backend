import { getPool } from "../db/pool.js";
import { photoUrl } from "../utils/secrets.js";
import { isMedicine } from "./medicines.js";
import { PHONE_PHOTOS } from "./objectStorage.js";
import { readProducts, readRoutines } from "./userProducts.js";

const MAX_ENTRIES = 200;

// Everything the app shows about past mirror conversations, newest first. One entry is one conversation
// with all its photos. Scans from before the `conversations` table are rebuilt from their transcripts.
export async function readUserHistory(userId) {
  const [{ rows }, decided, products, routines] = await Promise.all([getPool().query(
    `WITH entries AS (
       SELECT c.id, c.day, c.started_at, c.ended_at, c.messages, c.current_products, c.recommended_products,
         ARRAY(SELECT ci.scan_id FROM conversation_images ci WHERE ci.conversation_id = c.id) AS scans
       FROM conversations c WHERE c.user_id = $1
       UNION ALL
       SELECT s.id, (s.created_at AT TIME ZONE 'Asia/Kolkata')::date, s.created_at, NULL,
         (SELECT COALESCE(jsonb_agg(jsonb_build_object('role', t.role, 'text', t.text, 'at', t.ts) ORDER BY t.id), '[]')
          FROM transcripts t WHERE t.scan_id = s.id), '[]', '[]', ARRAY[s.id]
       FROM scans s
       WHERE s.user_id = $1 AND s.status <> 'talking' AND NOT EXISTS (SELECT 1 FROM conversation_images ci WHERE ci.scan_id = s.id)
     )
     SELECT e.id, e.day::text AS day, e.started_at, e.ended_at, e.messages, e.current_products, e.recommended_products,
       (SELECT COALESCE(jsonb_agg(jsonb_build_object('scanId', s.id, 'phone', starts_with(i.object_key, $2), 'takenAt', s.created_at,
          'summary', r.response->'data'->'summary', 'results', r.response->'data'->'results') ORDER BY s.created_at), '[]')
        FROM scans s JOIN scan_images i ON i.scan_id = s.id AND i.view = 'front' AND i.object_key IS NOT NULL
        LEFT JOIN scan_reports r ON r.scan_id = s.id WHERE s.id = ANY(e.scans)) AS photos
     FROM entries e ORDER BY e.started_at DESC LIMIT ${MAX_ENTRIES}`,
    [userId, PHONE_PHOTOS],
  ), getPool().query("SELECT suggestion_id, decision, decided_at FROM suggestion_decisions WHERE user_id = $1", [userId]), readProducts(userId), readRoutines(userId)]);
  const decisions = new Map(decided.rows.map((row) => [row.suggestion_id, row]));
  const entries = rows.map((row) => ({
    id: row.id,
    day: row.day,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    photos: row.photos.map(({ scanId, phone, takenAt, summary, results }) => ({
      id: scanId,
      phone,
      takenAt,
      url: photoUrl(scanId, userId),
      report: Array.isArray(results) ? {
        summary,
        results: results.map(({ parameter, label, score, description }) => ({ parameter, label, score, description })),
      } : null,
    })),
    messages: row.messages.map(({ role, text, at }) => ({ role, text, at })),
    currentProducts: row.current_products.map(({ name, category, feedback }) => ({ name, category, feedback })),
    recommendedProducts: row.recommended_products.filter((item) => item.mentioned !== false)
      .map((item) => ({
        id: item.id, name: item.name, category: item.category, price: item.price, currency: item.currency, url: item.url, image: item.image,
        goodFor: item.for, concern: item.concern, reason: item.reason,
        replaces: !item.replaces || isMedicine(item.replaces) ? null : { name: item.replaces.name, category: item.replaces.category, feedback: item.replaces.feedback, image: item.replaces.image },
        status: decisions.get(item.id)?.decision ?? "pending", decidedAt: decisions.get(item.id)?.decided_at ?? null,
      })),
  }));
  return { entries, products, routines };
}
