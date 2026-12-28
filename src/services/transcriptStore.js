import { getPool } from "../db/pool.js";
import { logFallback } from "../utils/fallbacks.js";
import { logger } from "../utils/logger.js";

// append() and replace() only update memory and return at once: live audio shares
// the caller's event queue, so a database round trip there makes speech stutter.
// One background writer per scan saves the latest full text of each changed item.
const KEEP_AFTER_FLUSH_MS = 60_000; // late events must extend the full text, not overwrite it
const scans = new Map(); // scanId -> { items: Map(itemKey -> { role, text, saved }), writer }

function update(scanId, itemKey, role, change) {
  let scan = scans.get(scanId);
  if (!scan) scans.set(scanId, scan = { items: new Map(), writer: null });
  let item = scan.items.get(itemKey);
  if (!item) scan.items.set(itemKey, item = { role, text: "", saved: "" });
  item.text = change(item.text);
  startWriter(scanId, scan).catch((error) => {
    if (scan.reported === error) return;
    scan.reported = error;
    logFallback("transcript write failed during conversation", {
      trigger: "A background transcript write to the database failed.",
      action: "Keep talking, keep the text in memory, and retry on the next transcript change and when the conversation ends.",
      userHears: "No change; the conversation continues.",
    });
    logger.error("Transcript write failed", { scanId, error: error.message });
  });
}

function startWriter(scanId, scan) {
  scan.writer ??= writeChanges(scanId, scan).finally(() => { scan.writer = null; });
  return scan.writer;
}

async function writeChanges(scanId, scan) {
  for (;;) {
    const next = [...scan.items].find(([, item]) => item.text !== item.saved);
    if (!next) return;
    const [itemKey, item] = next;
    const text = item.text;
    await getPool().query(
      `INSERT INTO transcripts (scan_id, item_key, role, text)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (scan_id, item_key)
       DO UPDATE SET text = EXCLUDED.text, ts = NOW()`,
      [scanId, itemKey, item.role, text],
    );
    item.saved = text;
  }
}

export const transcriptStore = Object.freeze({
  append(scanId, itemKey, role, delta) {
    if (delta) update(scanId, itemKey, role, (text) => text + delta);
  },

  replace(scanId, itemKey, role, text) {
    if (text) update(scanId, itemKey, role, () => text);
  },

  // Resolves once everything is saved; rejects if the database still refuses it.
  async flush(scanId) {
    const scan = scans.get(scanId);
    if (!scan) return;
    await scan.writer?.catch(() => {}); // a failed write is retried below
    await startWriter(scanId, scan);
    setTimeout(() => {
      if (scans.get(scanId) === scan) scans.delete(scanId);
    }, KEEP_AFTER_FLUSH_MS).unref();
  },
});
