import { getPool } from "../db/pool.js";
import { logFallback } from "../utils/fallbacks.js";
import { logger } from "../utils/logger.js";
import { isMedicine } from "./medicines.js";

const MEMORY_TIMEOUT_MS = 1_500;
const ASK_AGAIN_DAYS = 3;
const NOTHING_KNOWN = Object.freeze({ inUse: [], planned: [], suggestions: [] });

export const productKey = (item) => item.sku ?? item.name.toLowerCase().trim();

const UPSERT = `INSERT INTO user_products (user_id, key, name, category, sku, feedback, details) VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (user_id, key) DO UPDATE SET status = 'in_use', updated_at = NOW(),
    category = COALESCE(EXCLUDED.category, user_products.category), feedback = COALESCE(EXCLUDED.feedback, user_products.feedback),
    details = COALESCE(EXCLUDED.details, user_products.details)`;

export async function saveProductInUse(userId, item, client = getPool()) {
  // Starting something planned ends what it was meant to replace.
  const { rows } = await client.query("SELECT replaces_key FROM user_products WHERE user_id = $1 AND key = $2 AND status = 'planned'", [userId, productKey(item)]);
  if (rows[0]?.replaces_key && !item.stopped) await stopProduct(userId, rows[0].replaces_key, client);
  return client.query(UPSERT, [userId, productKey(item), item.name, item.category ?? null, item.sku ?? null, item.feedback ?? null, item.details ? JSON.stringify(item.details) : null]);
}

export function stopProduct(userId, key, client = getPool()) {
  return client.query("UPDATE user_products SET status = 'stopped', updated_at = NOW() WHERE user_id = $1 AND key = $2", [userId, key]);
}

// The user tapped "I've started using it" in the app.
export async function startProduct(userId, key) {
  const { rows } = await getPool().query("SELECT name, category, sku FROM user_products WHERE user_id = $1 AND key = $2", [userId, key]);
  if (rows.length === 0) return false;
  await saveProductInUse(userId, { ...rows[0], sku: rows[0].sku ?? undefined, name: rows[0].name });
  return true;
}

export function saveRoutine(userId, conversationId, routine) {
  return getPool().query(
    `INSERT INTO user_routines (id, user_id, conversation_id, area, price_level, steps, total, currency) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
    [routine.id, userId, conversationId, routine.area, routine.price_level, JSON.stringify(routine.steps), routine.total, routine.currency]);
}

// The newest routine for skin and for hair.
export async function readRoutines(userId) {
  const { rows } = await getPool().query(
    "SELECT DISTINCT ON (area) id, area, price_level, steps, total::float AS total, currency, created_at FROM user_routines WHERE user_id = $1 ORDER BY area, created_at DESC", [userId]);
  return rows;
}

export async function readProducts(userId) {
  const { rows } = await getPool().query(
    `SELECT u.key, u.status, u.asked_at, u.name, u.category, u.sku, u.feedback, u.details, u.created_at AS since, p.image_url AS image
     FROM user_products u LEFT JOIN products p USING (sku)
     WHERE u.user_id = $1 AND u.status <> 'stopped' ORDER BY u.updated_at DESC LIMIT 30`, [userId]);
  return rows;
}

// What Noyela should remember. Never delays or breaks the start of a conversation.
// The first name to say aloud. People type anything into a name field, so only a plain name reaches the model.
export function spokenName(name) {
  const first = String(name ?? "").trim().split(/\s+/)[0];
  return /^\p{L}[\p{L}\p{M}'’-]{0,29}$/u.test(first) ? first : null;
}

// `name` comes from the login or mirror key, which is checked before the conversation opens, so it is never late.
export async function readProductMemory(userId, name = null) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => {
    logFallback("user memory too late", {
      trigger: `The products and suggestions of this user were not read within ${MEMORY_TIMEOUT_MS} ms.`,
      action: "Start the conversation without them. The name is still known.",
      userHears: "Noyela greets them by name but does not mention their products.",
    });
    resolve(NOTHING_KNOWN);
  }, MEMORY_TIMEOUT_MS); });
  const read = Promise.all([
    readProducts(userId),
    getPool().query(
      `SELECT r.item->>'name' AS name, r.item->>'sku' AS sku, r.item->>'concern' AS concern, c.day::text AS day, d.decision
       FROM (SELECT * FROM conversations WHERE user_id = $1 ORDER BY started_at DESC LIMIT 5) c
       CROSS JOIN LATERAL jsonb_array_elements(c.recommended_products) AS r(item)
       LEFT JOIN suggestion_decisions d ON d.suggestion_id = (r.item->>'id')::uuid
       WHERE (r.item->>'mentioned')::boolean ORDER BY c.started_at DESC LIMIT 6`, [userId]),
  ]).then(([all, { rows }]) => ({ inUse: all.filter((p) => p.status === "in_use"), planned: all.filter((p) => p.status === "planned"), suggestions: rows })).catch((error) => {
    logger.error("Product memory could not be read", { error: error.message });
    return NOTHING_KNOWN;
  });
  const known = await Promise.race([read, late]).finally(() => clearTimeout(timer));
  return { ...known, name: spokenName(name) };
}

export function describeMemory({ name = null, inUse, planned = [], suggestions }) {
  const who = name ? `\n\nWHO YOU ARE TALKING TO\n- This mirror belongs to ${name}. Use the name in your greeting and then only now and then. If the person says they are someone else, believe them and stop using it.` : "";
  if (inUse.length === 0 && planned.length === 0 && suggestions.length === 0) return who;
  const answer = { swap: "they plan to try it", keep: "they declined it" };
  return `${who}

WHAT YOU REMEMBER ABOUT THIS USER
${inUse.map((p) => `- Uses ${p.name}${p.category ? ` (${p.category})` : ""}${p.details?.made_for?.length ? `, made for ${p.details.made_for.slice(0, 3).join(", ")}` : ""}${p.feedback ? `. They said: ${p.feedback}` : ""}`).join("\n") || "- No products known yet"}
${planned.map((p) => `- Plans to try ${p.name} but has not said they started`).join("\n")}
${suggestions.map((s) => `- On ${s.day} you suggested ${s.name}${s.concern ? ` for ${s.concern}` : ""}: ${answer[s.decision] ?? "no answer yet"}`).join("\n")}
- Do not ask again what they use for something listed here, and do not suggest something they declined. For any concern not covered here, still ask what they use before recommending. Never read this list out.
- Other people also use this mirror. If the person says something that does not fit, believe them and drop this.`;
}

// Product names help the transcription spell what the user says.
export function productWords({ name = null, inUse, planned = [] }) {
  const names = [...inUse, ...planned].slice(0, 12).map((p) => p.name.split(" | ")[0].slice(0, 60));
  return [name && `The user is called ${name}.`, names.length && `Their products: ${names.join(", ")}.`].filter(Boolean).join(" ");
}

// Said to the model right before its greeting, because it ignores this inside the long prompt.
const partOfDay = () => { const hour = Number(new Date().toLocaleString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hour12: false })); return hour < 5 ? "the middle of the night" : hour < 12 ? "morning" : hour < 17 ? "afternoon" : hour < 21 ? "evening" : "late evening"; };

// A different way in each time, so that regular users do not hear the same welcome.
const WELCOMES = [
  "Say that it is good to see them, and wish them something pleasant for this part of the day.",
  "Welcome them in, and ask how their day is treating them.",
  "Let them hear that you are pleased they came by, and ask how they are.",
  "Greet them like a good friend opening the door, and ask what kind of day it has been so far.",
];

export function openingNote({ name = null, inUse, planned = [] }, userId) {
  const manner = `${name ? ` Greet them by name: ${name}.` : ""} It is ${partOfDay()} where they are. This welcome is the warmest moment of the conversation: sound genuinely glad, with a smile in your voice, relaxed and kind. Warmth comes first and wit can wait. Never mention that you have met or talked before, an earlier conversation, or what you remember. Do not say "tell me what's on your mind", "we'll start there" or "how can I help", and do not list what you can do.`;
  if (inUse.length === 0 && planned.length === 0) return `The user has just called you for the first time and has not said anything yet. In two short sentences welcome them warmly, say "I'm Noyela" and that it is lovely to meet them, and ask how they are today.${manner}`;
  const due = [...planned, ...inUse].find((p) => !p.asked_at || Date.now() - new Date(p.asked_at) > ASK_AGAIN_DAYS * 86_400_000);
  if (!due) return `The user has just come to the mirror and has not said anything yet. Welcome them in two short, fresh sentences. ${WELCOMES[Math.floor(Math.random() * WELCOMES.length)]} Do not ask about a product this time.${manner}`;
  getPool().query("UPDATE user_products SET asked_at = NOW() WHERE user_id = $1 AND key = $2", [userId, due.key])
    .catch((error) => logger.warn("Could not note the greeting", { error: error.message }));
  const ask = due.status === "planned" ? `ask, out of friendly interest, if they have started ${due.name} yet` : `ask, out of friendly interest, how ${due.name} is treating them`;
  return `The user has just come to the mirror and has not said anything yet. First welcome them in one warm sentence and let them hear it is good to see them. Then, in a second short sentence, ${ask}. Use a short spoken name for it, just brand and type.${manner}`;
}

// Records the answer once. A repeated or later answer returns the first one.
export async function decideSuggestion(userId, suggestionId, decision) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `WITH items AS (
         SELECT c.id, r.item FROM conversations c CROSS JOIN LATERAL jsonb_array_elements(c.recommended_products) AS r(item) WHERE c.user_id = $1
       ) SELECT id, item, item->>'id' = $2 AS asked FROM items
       WHERE item->>'sku' = (SELECT item->>'sku' FROM items WHERE item->>'id' = $2) AND item->>'id' IS NOT NULL
       ORDER BY asked DESC`, [userId, suggestionId]);
    if (rows.length === 0) { await client.query("ROLLBACK"); return null; }
    const saved = await client.query(
      `INSERT INTO suggestion_decisions (suggestion_id, user_id, conversation_id, decision) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING RETURNING decision`, [suggestionId, userId, rows[0].id, decision]);
    if (saved.rowCount === 0) {
      const first = await client.query("SELECT decision FROM suggestion_decisions WHERE suggestion_id = $1", [suggestionId]);
      await client.query("COMMIT");
      return first.rows[0].decision;
    }
    for (const other of rows.slice(1)) { // the same product suggested in other conversations
      await client.query("INSERT INTO suggestion_decisions (suggestion_id, user_id, conversation_id, decision) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [other.item.id, userId, other.id, decision]);
    }
    if (decision === "swap") {
      const { item } = rows[0];
      const replaces = item.replaces && !isMedicine(item.replaces) ? productKey(item.replaces) : null;
      await client.query(
        `INSERT INTO user_products (user_id, key, name, category, sku, status, replaces_key) VALUES ($1, $2, $3, $4, $5, 'planned', $6)
         ON CONFLICT (user_id, key) DO UPDATE SET status = CASE WHEN user_products.status = 'in_use' THEN 'in_use' ELSE 'planned' END, replaces_key = EXCLUDED.replaces_key, updated_at = NOW()`,
        [userId, productKey(item), item.name, item.category, item.sku, replaces]);
    }
    await client.query("COMMIT");
    return decision;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
