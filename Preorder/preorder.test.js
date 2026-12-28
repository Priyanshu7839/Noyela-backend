// Runs against real Postgres in a temporary schema that is dropped afterwards.
// Real pre-orders are never read or changed, and no email leaves this test.
import "dotenv/config";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";

import { buildMessage } from "./mailer.js";
import { createPreorderApp } from "./routes.js";

const schema = `preorder_test_${randomBytes(6).toString("hex")}`;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL_UNPOOLED, options: `-c search_path=${schema}`, max: 5 });
const mail = { on: true, fail: false, sent: [], ready: () => mail.on, async send(order) { mail.sent.push(order); if (mail.fail) throw new Error("smtp down"); return "<id>"; } };
const order = { model: "wall", finish: "Brushed silver", consent: true, email: "Test+Order@Example.org" };
let server;
let url;

before(async () => {
  await pool.query(`CREATE SCHEMA ${schema}`);
  const { rows } = await pool.query("SELECT current_schema() AS name");
  assert.equal(rows[0].name, schema);
  await pool.query(await fs.readFile(new URL("./schema.sql", import.meta.url), "utf8"));
  server = createPreorderApp({ pool, mail, background: false }).listen(0, "127.0.0.1");
  await new Promise((resolve) => { server.once("listening", resolve); });
  url = `http://127.0.0.1:${server.address().port}/`;
});
beforeEach(async () => {
  await pool.query(`TRUNCATE ${schema}.preorders, ${schema}.preorder_limits`);
  Object.assign(mail, { on: true, fail: false, sent: [] });
});
after(async () => {
  server?.close();
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

let visitor = 0;
async function call(key, method = "GET", body) {
  visitor += 1; // each request comes from a new address, apart from the limit test
  const response = await fetch(url, { method, headers: { "content-type": "application/json", "x-preorder-key": key.repeat(64), "x-forwarded-for": `203.0.113.${visitor % 250}` }, body: body && JSON.stringify(body) });
  return { status: response.status, ...(await response.json()) };
}

test("saves the email and model, then emails the confirmation", async () => {
  const { status, record, enabled } = await call("a", "POST", order);
  assert.equal(status, 201);
  assert.equal(enabled, true);
  assert.match(record.ref, /^NM-[0-9A-F]{16}$/);
  assert.equal(record.mail, "accepted");
  const { rows } = await pool.query("SELECT email, model, finish, owner_hash FROM preorders");
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].email, rows[0].model, rows[0].finish], ["test+order@example.org", "wall", "Brushed silver"]);
  assert.notEqual(rows[0].owner_hash, "a".repeat(64));
  assert.equal(mail.sent.length, 1);
});

test("rejects bad input and a missing key", async () => {
  for (const bad of [{ model: "handheld" }, { model: undefined }, { consent: false }, { finish: "Gold" }, { email: "none" }, { email: "a@b.org,c@d.net" }, { email: "a@b.org\r\nBcc: c@d.net" }, { email: { $ne: 1 } }]) {
    assert.equal((await call("a", "POST", { ...order, ...bad })).status, 400);
  }
  assert.equal((await fetch(url)).status, 400);
  assert.equal((await pool.query("SELECT 1 FROM preorders")).rowCount, 0);
});

test("a double click saves one order and sends one email", async () => {
  const results = await Promise.all(Array.from({ length: 4 }, () => call("a", "POST", order)));
  assert.equal(new Set(results.map((result) => result.record.ref)).size, 1);
  assert.equal((await pool.query("SELECT 1 FROM preorders")).rowCount, 1);
  assert.equal(mail.sent.length, 1);
});

test("another browser cannot see or cancel the order", async () => {
  const { record } = await call("a", "POST", order);
  assert.equal((await call("b")).record, null);
  await call("b", "DELETE", { ref: record.ref });
  assert.equal((await call("a")).record.ref, record.ref);
  assert.equal((await call("a", "DELETE", { ref: record.ref })).record, null);
});

test("an email outage keeps the order, and a retry sends it", async () => {
  mail.fail = true;
  const { record } = await call("a", "POST", order);
  assert.equal(record.mail, "failed");
  mail.fail = false;
  await call("a", "POST", { retry: true, ref: record.ref });
  assert.equal(mail.sent.length, 1, "waits a minute between tries");
  await pool.query("UPDATE preorders SET mail_attempted_at = NOW() - INTERVAL '2 minutes'");
  assert.equal((await call("a", "POST", { retry: true, ref: record.ref })).record.mail, "accepted");
  await call("a", "POST", { retry: true, ref: record.ref });
  assert.equal(mail.sent.length, 2);
});

test("orders saved before email is set up are sent once it is", async () => {
  mail.on = false;
  const { record, enabled } = await call("a", "POST", order);
  assert.equal(enabled, false);
  assert.equal(record.mail, "queued");
  mail.on = true;
  const { createPreorderService } = await import("./service.js");
  await createPreorderService({ pool, mail }).sendWaiting();
  assert.equal((await call("a")).record.mail, "accepted");
});

test("one address cannot be flooded", async () => {
  const statuses = [];
  for (const key of ["a", "b", "c", "d", "e"]) statuses.push((await call(key, "POST", order)).status);
  assert.deepEqual(statuses, [201, 201, 201, 201, 429]);
});

test("the email shows the code and model, and never a price", () => {
  const message = buildMessage({ ref: "NM-0123456789ABCDEF", email: "a@b.org", model: "tabletop", finish: "Brushed silver" });
  for (const body of [message.text, message.html]) {
    assert.ok(body.includes("NM-0123456789ABCDEF") && body.includes("NáMor Tabletop") && body.includes("Pricing coming soon"));
    assert.doesNotMatch(body, /\$[0-9]/);
  }
});
