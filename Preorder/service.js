import { createHash, randomBytes } from "node:crypto";

import { logger } from "../src/utils/logger.js";

export const FINISH = "Brushed silver";
const MODELS = ["tabletop", "wall"];
const EMAIL = /^[a-z0-9_+%-][a-z0-9_.+%-]{0,63}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const EMAILS_PER_HOUR = 4;
const MAX_TRIES = 6;
const FIELDS = "ref, email, model, finish, created_at AS created, mail_status AS mail";

export const hash = (value) => createHash("sha256").update(value).digest("hex");

export class PreorderError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createPreorderService({ pool, mail }) {
  async function find(owner) {
    const { rows } = await pool.query(`SELECT ${FIELDS} FROM preorders WHERE owner_hash = $1`, [owner]);
    return rows[0] ?? null;
  }

  async function checkLimit(email) {
    const hour = Math.floor(Date.now() / 3_600_000);
    await pool.query("DELETE FROM preorder_limits WHERE expires_at < NOW()");
    const { rows } = await pool.query(
      `INSERT INTO preorder_limits (bucket, hits, expires_at) VALUES ($1, 1, NOW() + INTERVAL '1 hour')
       ON CONFLICT (bucket) DO UPDATE SET hits = preorder_limits.hits + 1 RETURNING hits`,
      [hash(`${hour}:${email}`)],
    );
    if (rows[0].hits > EMAILS_PER_HOUR) throw new PreorderError(429, "Too many requests. Try again in an hour.");
  }

  // Claims the row first, so two requests can never send the same confirmation at once.
  async function deliver(ref) {
    if (!mail.ready()) return;
    const { rows } = await pool.query(
      `UPDATE preorders SET mail_status = 'sending', mail_tries = mail_tries + 1, mail_attempted_at = NOW()
       WHERE ref = $1 AND mail_status <> 'accepted' AND mail_tries < $2
         AND (mail_attempted_at IS NULL OR mail_attempted_at < NOW() - INTERVAL '1 minute')
       RETURNING ref, email, model, finish, mail_tries`,
      [ref, MAX_TRIES],
    );
    const order = rows[0];
    if (!order) return;
    let id = null;
    try {
      id = await mail.send(order);
    } catch (error) {
      logger.error("Pre-order confirmation failed", { ref, code: error.code, error: error.message });
    }
    await pool.query(
      "UPDATE preorders SET mail_status = $2, mail_id = $3 WHERE ref = $1 AND mail_tries = $4 AND mail_status = 'sending'",
      [ref, id ? "accepted" : "failed", id, order.mail_tries],
    );
  }

  return {
    find,
    deliver,

    async create(owner, data) {
      const email = typeof data?.email === "string" ? data.email.trim().toLowerCase() : "";
      if (data?.consent !== true || !MODELS.includes(data?.model) || data?.finish !== FINISH) {
        throw new PreorderError(400, "Check your mirror and finish.");
      }
      if (email.length > 254 || email.includes("..") || !EMAIL.test(email)) {
        throw new PreorderError(400, "Enter a valid email address.");
      }
      const existing = await find(owner);
      if (existing) return existing;
      await checkLimit(email);
      const ref = `NM-${randomBytes(8).toString("hex").toUpperCase()}`;
      const { rows } = await pool.query(
        `INSERT INTO preorders (owner_hash, ref, email, model, finish) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (owner_hash) DO NOTHING RETURNING ${FIELDS}`,
        [owner, ref, email, data.model, data.finish],
      );
      return rows[0] ?? find(owner); // a double click reached the database first
    },

    async cancel(owner, ref) {
      await pool.query("DELETE FROM preorders WHERE owner_hash = $1 AND ref = $2", [owner, ref]);
    },

    // Sends whatever is waiting: orders saved before email was set up, and earlier failures.
    async sendWaiting() {
      if (!mail.ready()) return;
      const { rows } = await pool.query(
        `SELECT ref FROM preorders WHERE mail_status <> 'accepted' AND mail_tries < $1
           AND (mail_attempted_at IS NULL OR mail_attempted_at < NOW() - INTERVAL '15 minutes')
         ORDER BY created_at LIMIT 20`,
        [MAX_TRIES],
      );
      for (const { ref } of rows) await deliver(ref);
    },
  };
}
