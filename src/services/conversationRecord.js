import { randomUUID } from "node:crypto";

import { getPool } from "../db/pool.js";
import { logFallback } from "../utils/fallbacks.js";
import { logger } from "../utils/logger.js";
import { productKey, saveProductInUse, saveRoutine, stopProduct } from "./userProducts.js";

const SAVE_AFTER_MS = 2_000;
const words = (text) => text.toLowerCase().normalize("NFKD").match(/[a-z0-9]+/g) ?? [];

// The model is offered a few products and may name only some of them.
export function wasMentioned(name, spokenTexts) {
  const start = words(name).filter((word) => word !== "the").slice(0, 5);
  return spokenTexts.some((text) => {
    const said = new Set(words(text));
    return start.filter((word) => said.has(word)).length / start.length >= 0.6;
  });
}

// One conversation as a row in `conversations`. Changes are kept in memory and
// written in the background, so talking never waits for the database.
export class ConversationRecord {
  constructor(userId, scanId = null) {
    this.id = randomUUID();
    this.userId = userId;
    this.images = new Map(); // scanId -> when the photo was taken
    if (scanId) this.images.set(scanId, new Date());
    this.startedAt = new Date();
    this.endedAt = null;
    this.messages = new Map(); // itemId -> { role, text, at }
    this.current = new Map();
    this.recommended = new Map();
    this.memory = null; // what was known about the user when the conversation started
    this.routines = [];
    this.language = null; // what the user speaks
    this.onDetails = null; // f(name, details), so she can use what was found out
    this.savedInUse = new Map(); // product key -> what was last saved for it
    this.timer = null;
    this.writing = Promise.resolve();
  }

  addMessage(itemId, role, text) {
    const clean = String(text ?? "").trim();
    if (!clean) return;
    this.messages.set(itemId ?? randomUUID(), { role, text: clean, at: new Date().toISOString() });
    this.changed();
  }

  addProducts({ using, recommended }) {
    const at = new Date().toISOString();
    for (const item of using) this.current.set(productKey(item), { ...item, at });
    for (const item of recommended) this.recommended.set(item.sku, { ...item, id: this.recommended.get(item.sku)?.id ?? randomUUID(), at });
    this.changed();
  }

  noteProduct(item, stopped) {
    const key = productKey(item);
    const before = this.current.get(key);
    this.current.set(key, { ...before, ...item, feedback: item.feedback ?? before?.feedback ?? null, stopped, at: new Date().toISOString() });
    this.changed();
  }

  // Adds what the web lookup found, which may arrive after the product was mentioned.
  addDetails(name, details) {
    this.onDetails?.(name, details);
    for (const [key, item] of this.current) if (item.name === name) this.current.set(key, { ...item, details });
    for (const [sku, item] of this.recommended) if (item.replaces?.name === name) this.recommended.set(sku, { ...item, replaces: { ...item.replaces, details } });
    this.changed();
  }

  addRoutine(routine) {
    this.routines.push({ ...routine, id: randomUUID(), saved: false });
    this.changed();
  }

  addImage(scanId, takenAt = new Date()) {
    this.images.set(scanId, takenAt);
    this.changed();
  }

  finish() {
    if (this.endedAt) return this.writing;
    this.endedAt = new Date();
    return this.save();
  }

  changed() {
    if (this.endedAt) return void this.save(); // a late transcript
    this.timer ??= setTimeout(() => this.save(), SAVE_AFTER_MS);
  }

  save() {
    clearTimeout(this.timer);
    this.timer = null;
    this.writing = this.writing.then(() => this.write()).catch((error) => {
      logFallback("conversation could not be saved", {
        trigger: "Writing the conversation row to Postgres failed.",
        action: this.endedAt ? "Log the error; the last successful save is kept." : "Keep talking and save everything again with the next change.",
        userHears: "No change; the conversation continues.",
      });
      logger.error("Conversation save failed", { conversationId: this.id, error: error.message });
    });
    return this.writing;
  }

  async write() {
    if (this.messages.size === 0) return;
    const spoken = [...this.messages.values()].filter((message) => message.role === "assistant").map((message) => message.text);
    const recommended = [...this.recommended.values()].map((item) => ({ ...item, mentioned: wasMentioned(item.name, spoken) }));
    await getPool().query(
      `INSERT INTO conversations (id, user_id, day, scan_id, messages, current_products, recommended_products, started_at, ended_at)
       VALUES ($1, $2, ($7::timestamptz AT TIME ZONE 'Asia/Kolkata')::date, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET scan_id = EXCLUDED.scan_id, messages = EXCLUDED.messages, current_products = EXCLUDED.current_products,
         recommended_products = EXCLUDED.recommended_products, ended_at = EXCLUDED.ended_at`,
      [this.id, this.userId, this.images.keys().next().value ?? null, JSON.stringify([...this.messages.values()]), JSON.stringify([...this.current.values()]),
        JSON.stringify(recommended), this.startedAt, this.endedAt],
    );
    for (const [scanId, takenAt] of this.images) {
      await getPool().query("INSERT INTO conversation_images (conversation_id, scan_id, taken_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [this.id, scanId, takenAt]);
    }
    for (const routine of this.routines) {
      if (!routine.saved) await saveRoutine(this.userId, this.id, routine);
      routine.saved = true;
    }
    for (const [key, item] of this.current) { // only when there is news, so a swap confirmed meanwhile is not undone
      const news = JSON.stringify([item.feedback, item.stopped, item.details]);
      if (this.savedInUse.get(key) === news) continue;
      await saveProductInUse(this.userId, item);
      if (item.stopped) await stopProduct(this.userId, key);
      this.savedInUse.set(key, news);
    }
  }
}
