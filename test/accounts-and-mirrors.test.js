// Runs on a temporary Postgres on this computer (needs initdb and pg_ctl). Neon, OpenAI and
// object storage are never contacted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import { after, before, test } from "node:test";

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const folder = mkdtempSync("/tmp/noyela-test-");
const dbPort = await freePort();
const url = `postgres://test@127.0.0.1:${dbPort}/postgres`;
Object.assign(process.env, { DATABASE_URL: url, DATABASE_URL_UNPOOLED: url, OPENAI_API_KEY: "test", REALTIME_MODEL: "test", REALTIME_VOICE: "test", ALLOW_INSECURE_USER_ID: "" });

const sockets = [];
const opened = []; // options of every conversation that reached the AI session
globalThis.testSession = (options) => { opened.push(options); return options.session = { ready: Promise.resolve(), socket: { readyState: 1, sent: [], send(raw) { this.sent.push(JSON.parse(raw)); }, close() { this.readyState = 3; } } }; };
globalThis.testFiles = new Map();
registerHooks({
  load(address, context, next) {
    if (address.endsWith("/src/services/objectStorage.js")) return { format: "module", shortCircuit: true, source: `
      export const PHONE_PHOTOS = "profiles/";
      export const uploadScanImage = async (id, type, data, user) => { const key = (user ? PHONE_PHOTOS + user : "scans") + "/" + id; globalThis.testFiles.set(key, data); return key; };
      export const downloadScanImage = async (key) => ({ data: globalThis.testFiles.get(key) });
      export const deleteScanImage = async (key) => { globalThis.testFiles.delete(key); };` };
    const loaded = next(address, context);
    if (!address.endsWith("/src/services/realtimeSession.js")) return loaded;
    const source = String(loaded.source).replace("export function openRealtimeSession(", "function realSession(");
    return { ...loaded, source: `${source}\nexport const openRealtimeSession = (options) => globalThis.testSession(options);` };
  },
});

let server;
let base;
let pool;
let WebSocket;
before(async () => {
  execFileSync("initdb", ["-D", `${folder}/db`, "-U", "test", "-A", "trust", "--no-sync"], { stdio: "ignore" });
  execFileSync("pg_ctl", ["-D", `${folder}/db`, "-w", "-o", `-p ${dbPort} -h 127.0.0.1 -k ${folder} -c fsync=off`, "-l", `${folder}/log`, "start"], { stdio: "ignore" });
  const { getPool } = await import("../src/db/pool.js");
  pool = getPool();
  const { rows } = await pool.query("SELECT inet_server_addr()::text AS address");
  assert.match(rows[0].address, /^127\.0\.0\.1/); // never a real database
  const migrations = new URL("../db/migrations/", import.meta.url);
  for (let round = 0; round < 2; round += 1) { // scripts/migrate.js runs every file again each time
    for (const file of (await fs.readdir(migrations)).sort()) await pool.query(await fs.readFile(new URL(file, migrations), "utf8"));
  }
  ({ WebSocket } = await import("ws"));
  const { default: express } = await import("express");
  const app = express();
  app.use(express.json());
  app.use("/api/users", (await import("../src/routes/users.js")).default);
  app.use("/api/scans", (await import("../src/routes/scans.js")).default);
  app.use("/api/auth", (await import("../src/routes/auth.js")).createAuthApp());
  app.use("/api/mirrors", (await import("../src/routes/mirrors.js")).createMirrorsApp());
  server = createServer(app);
  (await import("../src/ws/conversationSocket.js")).registerConversationSocket(server);
  (await import("../src/ws/normalConversationSocket.js")).registerNormalConversationSocket(server);
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  base = `127.0.0.1:${server.address().port}`;
});
after(async () => {
  for (const socket of sockets) socket.terminate();
  await new Promise((resolve) => { setTimeout(resolve, 300); }); // conversations save when they close
  server?.closeAllConnections();
  server?.close();
  await pool?.end().catch(() => {});
  try { execFileSync("pg_ctl", ["-D", `${folder}/db`, "-m", "immediate", "-w", "stop"], { stdio: "ignore" }); } finally { rmSync(folder, { recursive: true, force: true }); }
});

let visitor = 0;
async function call(method, path, { body, token, address } = {}) {
  visitor += 1; // every request comes from a new address, apart from the limit tests
  const response = await fetch(`http://${base}${path}`, { method, headers: { "x-forwarded-for": address ?? `203.0.${visitor >> 8}.${visitor % 256}`, ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, type: response.headers.get("content-type"), ...(text.startsWith("{") ? JSON.parse(text) : {}) };
}
const signUp = async (name = "Asha") => call("POST", "/api/auth/signup", { body: { name, email: `${randomUUID()}@Example.org`, password: "correct horse" } });
const newKey = () => randomBytes(32).toString("hex");
const getCode = async (token) => (await call("POST", "/api/mirrors/pairing-codes", { token })).code;
const claim = (code, key, previous) => call("POST", "/api/mirrors/claim", { body: { code, key }, token: previous });
async function pair(token) { const key = newKey(); const { mirrorId } = await claim(await getCode(token), key); return { key, mirrorId }; }

// Opens the mirror's conversation socket. Gives the HTTP status when it is refused.
function connect(key, query = "", path = "/api/conversations/normal") {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://${base}${path}${query}`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
    sockets.push(socket);
    const closed = new Promise((done) => { socket.on("close", (code, reason) => done({ code, reason: String(reason) })); });
    socket.on("open", () => resolve({ status: 101, socket, closed }));
    socket.on("unexpected-response", (_request, response) => { resolve({ status: response.statusCode }); response.resume(); });
    socket.on("error", () => {});
  });
}

test("sign up, log in, log out", async () => {
  const email = `Asha.${randomUUID()}@Example.org`;
  const made = await call("POST", "/api/auth/signup", { body: { name: "  Asha   Rao ", email, password: "correct horse" } });
  assert.equal(made.status, 201);
  assert.deepEqual([made.user.name, made.user.email], ["Asha Rao", email.toLowerCase()]);
  assert.equal((await call("POST", "/api/auth/signup", { body: { name: "B", email: email.toUpperCase(), password: "other password" } })).code, "email_in_use");
  assert.equal((await call("POST", "/api/auth/login", { body: { email, password: "wrong horse" } })).code, "wrong_login");
  assert.equal((await call("POST", "/api/auth/login", { body: { email: "nobody@example.org", password: "wrong horse" } })).code, "wrong_login");
  const { token, user } = await call("POST", "/api/auth/login", { body: { email: ` ${email.toUpperCase()} `, password: "correct horse" } });
  assert.equal(user.id, made.user.id);
  assert.equal((await call("GET", "/api/auth/me", { token })).user.id, user.id);
  assert.equal((await call("POST", "/api/auth/logout", { token })).status, 204);
  assert.equal((await call("GET", "/api/auth/me", { token })).status, 401);
  assert.equal((await call("GET", "/api/auth/me", { token: made.token })).status, 200); // other devices stay logged in
  await pool.query("UPDATE sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE user_id = $1", [user.id]);
  assert.equal((await call("GET", "/api/auth/me", { token: made.token })).status, 401);
});

test("bad sign-up details are refused", async () => {
  const good = { name: "A", email: "a@example.org", password: "long enough" };
  for (const bad of [{ name: " " }, { name: "x".repeat(81) }, { email: "a@b" }, { email: "a b@example.org" }, { email: { $ne: 1 } }, { password: "short" }, { password: undefined }, { password: ["12345678"] }]) {
    assert.equal((await call("POST", "/api/auth/signup", { body: { ...good, ...bad } })).status, 400, JSON.stringify(bad));
  }
});

test("only hashes of passwords, logins, codes and keys are stored", async () => {
  const { token, user } = await signUp();
  const code = await getCode(token);
  const key = newKey();
  await claim(code, key);
  const { rows } = await pool.query(`SELECT (SELECT json_agg(u) FROM users u)::text || (SELECT json_agg(s) FROM sessions s)::text || (SELECT json_agg(m) FROM mirrors m)::text || (SELECT json_agg(p) FROM pairing_codes p)::text AS everything`);
  for (const secret of [token, code, key, "correct horse"]) assert.ok(!rows[0].everything.includes(secret));
  assert.ok(rows[0].everything.includes(user.id));
});

test("a mirror pairs with a code and connects as its owner", async () => {
  const { token, user } = await signUp();
  const made = await call("POST", "/api/mirrors/pairing-codes", { token });
  assert.match(made.code, /^[\w-]{22}$/);
  assert.ok(Math.abs(new Date(made.expiresAt) - Date.now() - 600_000) < 10_000);
  const key = newKey();
  const { status, mirrorId } = await claim(made.code, key);
  assert.equal(status, 200);
  const count = opened.length;
  const mirror = await connect(key);
  assert.equal(mirror.status, 101);
  assert.equal(opened.length, count + 1);
  const { mirrors } = await call("GET", "/api/mirrors", { token });
  assert.deepEqual([mirrors.length, mirrors[0].id, mirrors[0].owner, mirrors[0].inConversation], [1, mirrorId, true, true]);
  assert.ok(mirrors[0].lastSeenAt);
  assert.equal((await connect(key, `?userId=${user.id}`)).status, 101);
  mirror.socket.close();
});

test("an expired code fails", async () => {
  const { token, user } = await signUp();
  const code = await getCode(token);
  await pool.query("UPDATE pairing_codes SET expires_at = NOW() - INTERVAL '1 second' WHERE user_id = $1", [user.id]);
  assert.deepEqual(await claim(code, newKey()).then(({ status, code: why }) => [status, why]), [410, "code_expired"]);
});

test("a lost claim reply can be repeated, even later; another key cannot reuse the code", async () => {
  const { token, user } = await signUp();
  const code = await getCode(token);
  const key = newKey();
  const first = await claim(code, key);
  await pool.query("UPDATE pairing_codes SET expires_at = NOW() - INTERVAL '1 hour' WHERE user_id = $1", [user.id]);
  const again = await claim(code, key);
  assert.deepEqual([again.status, again.mirrorId], [200, first.mirrorId]);
  assert.deepEqual(await claim(code, newKey()).then(({ status, code: why }) => [status, why]), [409, "code_used"]);
  assert.equal((await call("GET", "/api/mirrors", { token })).mirrors.length, 1);
  assert.equal((await claim(await getCode(token), key)).code, "key_in_use");
});

test("claims at the same moment: one key wins, or one mirror for the same key", async () => {
  const { token } = await signUp();
  const code = await getCode(token);
  const results = await Promise.all(Array.from({ length: 8 }, () => claim(code, newKey())));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
  const other = await getCode(token);
  const key = newKey();
  const same = await Promise.all(Array.from({ length: 8 }, () => claim(other, key)));
  assert.ok(same.every((r) => r.status === 200 && r.mirrorId === same[0].mirrorId));
  assert.equal((await call("GET", "/api/mirrors", { token })).mirrors.length, 2);
});

test("removing a mirror closes its socket and blocks its key", async () => {
  const { token } = await signUp();
  const { key, mirrorId } = await pair(token);
  const mirror = await connect(key);
  const stranger = await signUp("Ravi");
  assert.equal((await call("DELETE", `/api/mirrors/${mirrorId}`, { token: stranger.token })).status, 404);
  assert.equal(mirror.socket.readyState, WebSocket.OPEN);
  assert.equal((await call("DELETE", `/api/mirrors/${mirrorId}`, { token })).status, 204);
  assert.deepEqual(await mirror.closed, { code: 1008, reason: "mirror revoked" });
  assert.equal((await connect(key)).status, 401);
  assert.equal((await call("DELETE", `/api/mirrors/${mirrorId}`, { token })).status, 404);
  assert.deepEqual((await call("GET", "/api/mirrors", { token })).mirrors, []);
});

test("a removed mirror cannot come back by repeating its old claim", async () => {
  const { token } = await signUp();
  const code = await getCode(token);
  const key = newKey();
  const { mirrorId } = await claim(code, key);
  await call("DELETE", `/api/mirrors/${mirrorId}`, { token });
  assert.equal((await claim(code, key)).status, 409);
});

test("a mirror cannot ask for a user who is not a member", async () => {
  const owner = await signUp();
  const stranger = await signUp("Ravi");
  const { key, mirrorId } = await pair(owner.token);
  const count = opened.length;
  assert.equal((await connect(key, `?userId=${stranger.user.id}`)).status, 403);
  assert.equal(opened.length, count); // nothing of theirs was loaded
  await pool.query("INSERT INTO mirror_members (mirror_id, user_id) VALUES ($1, $2)", [mirrorId, stranger.user.id]);
  assert.equal((await connect(key, `?userId=${stranger.user.id}`)).status, 101);
});

test("pairing a mirror again ends the old owner's link", async () => {
  const seller = await signUp();
  const buyer = await signUp("Ravi");
  const { key } = await pair(seller.token);
  const old = await connect(key);
  const next = newKey();
  assert.equal((await claim(await getCode(buyer.token), next, key)).status, 200);
  assert.equal((await old.closed).reason, "mirror revoked");
  assert.deepEqual((await call("GET", "/api/mirrors", { token: seller.token })).mirrors, []);
  assert.equal((await connect(key)).status, 401);
  assert.equal((await connect(next)).status, 101);
});

test("a bare user ID opens nothing unless ALLOW_INSECURE_USER_ID=1", async () => {
  const { user, token } = await signUp();
  const query = `?userId=${user.id}`;
  const scan = `/api/scans/${randomUUID()}`;
  assert.equal((await connect(null, query)).status, 401);
  assert.equal((await connect(null, query, `${scan}/conversation`)).status, 401);
  assert.equal((await connect(newKey(), query)).status, 401);
  for (const path of [`/api/users/${user.id}/history`, `${scan}${query}`, `${scan}/photo${query}`]) assert.equal((await call("GET", path)).status, 401, path);
  assert.equal((await call("POST", "/api/scans")).status, 401);
  assert.equal((await call("POST", "/api/users")).status, 403);
  process.env.ALLOW_INSECURE_USER_ID = "1";
  try {
    assert.equal((await connect(null, query)).status, 101);
    assert.equal((await call("GET", `/api/users/${user.id}/history`)).status, 200);
    assert.equal((await connect(newKey(), query)).status, 401); // a wrong key is never overlooked
    for (const [method, path] of [["GET", "/api/mirrors"], ["POST", "/api/mirrors/pairing-codes"]]) assert.equal((await call(method, `${path}${query}`)).status, 401); // pairing always needs a login
  } finally { process.env.ALLOW_INSECURE_USER_ID = ""; }
  assert.equal((await call("GET", `/api/users/${user.id}/history`, { token })).status, 200);
});

test("photos and history belong to their owner only", async () => {
  const owner = await signUp();
  const stranger = await signUp("Ravi");
  const form = new FormData();
  form.append("userId", owner.user.id);
  form.append("images", new Blob(["photo"], { type: "image/jpeg" }), "front.jpg");
  const upload = (headers) => fetch(`http://${base}/api/scans`, { method: "POST", headers, body: form });
  assert.equal((await upload({ authorization: `Bearer ${stranger.token}` })).status, 403);
  assert.equal((await upload({ "x-noyela-internal": "0".repeat(64) })).status, 401);
  const { startScanFromImage } = await import("../src/services/normalScanHandoff.js");
  const { scanId } = await startScanFromImage(owner.user.id, "image/jpeg", Buffer.from("photo"), server.address().port); // how the mirror saves one
  assert.equal((await call("GET", `/api/scans/${scanId}/photo`, { token: owner.token })).type, "image/jpeg");
  assert.equal((await call("GET", `/api/scans/${scanId}/photo`, { token: stranger.token })).status, 404);
  assert.equal((await call("GET", `/api/scans/${scanId}/photo?userId=${owner.user.id}`, { token: stranger.token })).status, 403);
  assert.equal((await call("GET", `/api/users/${owner.user.id}/history`, { token: stranger.token })).status, 403);
});

test("the app sees when its code was used, and names the mirror", async () => {
  const { token } = await signUp();
  const stranger = await signUp("Ravi");
  const code = await getCode(token);
  const status = (who = token) => call("POST", "/api/mirrors/pairing-codes/status", { token: who, body: { code } }).then((r) => r.code ?? r);
  assert.equal((await status()).status, "waiting");
  assert.equal(await status(stranger.token), "code_unknown");
  const { mirrorId } = await claim(code, newKey());
  assert.equal((await status()).mirror.id, mirrorId);
  const rename = (who, name) => call("PATCH", `/api/mirrors/${mirrorId}`, { token: who, body: { name } });
  assert.equal((await rename(token, "  Bathroom  mirror ")).name, "Bathroom mirror");
  assert.equal((await rename(token, " ")).status, 400);
  assert.equal((await rename(stranger.token, "Mine")).status, 404);
  assert.equal((await call("GET", "/api/mirrors", { token })).mirrors[0].name, "Bathroom mirror");
});

test("a phone photo is stored, shown to its owner, fetched by the mirror, and deleted", async () => {
  const owner = await signUp();
  const stranger = await signUp("Ravi");
  const { key } = await pair(owner.token);
  const fetchPhoto = (known, by = key, query = "") => fetch(`http://${base}/api/mirrors/me/photo${query}`, { headers: { authorization: `Bearer ${by}`, ...(known ? { "if-none-match": known } : {}) } });
  assert.equal((await fetchPhoto()).status, 404);
  const { startScanFromImage } = await import("../src/services/normalScanHandoff.js");
  await startScanFromImage(owner.user.id, "image/jpeg", Buffer.from("mirror scan"), server.address().port);
  assert.equal((await fetchPhoto()).status, 404); // a mirror scan can show someone else
  const form = new FormData();
  form.append("source", "phone");
  form.append("images", new Blob(["phone photo"], { type: "image/jpeg" }), "front.jpg");
  const saved = await fetch(`http://${base}/api/scans`, { method: "POST", headers: { authorization: `Bearer ${owner.token}` }, body: form });
  const { scanId } = await saved.json();
  assert.equal(saved.status, 201);
  const { rows } = await pool.query("SELECT object_key FROM scan_images WHERE scan_id = $1", [scanId]);
  assert.equal(rows[0].object_key, `profiles/${owner.user.id}/${scanId}`);

  const first = await fetchPhoto();
  assert.deepEqual([first.status, first.headers.get("etag"), await first.text()], [200, `"${scanId}"`, "phone photo"]);
  assert.equal((await fetchPhoto(`"${scanId}"`)).status, 304);
  assert.equal((await fetchPhoto(null, newKey())).status, 401);
  assert.equal((await fetchPhoto(null, key, `?userId=${stranger.user.id}`)).status, 403);

  const { entries } = await call("GET", `/api/users/${owner.user.id}/history`, { token: owner.token });
  const { url, phone } = entries.flatMap((entry) => entry.photos).find((photo) => photo.id === scanId);
  assert.equal(phone, true);
  assert.equal((await call("GET", url)).status, 200); // an <img> without a login
  assert.equal((await call("GET", url.replace(scanId, randomUUID()))).status, 401);
  assert.equal((await call("GET", url.replace(/until=\d+/, "until=9999999999999"))).status, 401);

  assert.equal((await call("DELETE", `/api/scans/${scanId}`, { token: stranger.token })).status, 404);
  assert.equal((await call("DELETE", `/api/scans/${scanId}`, { token: owner.token })).status, 204);
  assert.equal(globalThis.testFiles.has(rows[0].object_key), false);
  assert.equal((await fetchPhoto()).status, 404);
});

test("the greeting uses the name of the mirror's user", async () => {
  const { token } = await signUp("Priyanshu Jaiswal");
  const { key } = await pair(token);
  const { mirrorId, user } = await call("GET", "/api/mirrors/me", { token: key });
  assert.deepEqual([user.name, (await call("GET", "/api/auth/me", { token })).user.id], ["Priyanshu Jaiswal", user.id]);
  assert.equal((await call("GET", "/api/mirrors", { token })).mirrors[0].id, mirrorId);
  assert.equal((await call("GET", "/api/mirrors/me", { token: newKey() })).status, 401);
  assert.equal((await call("GET", "/api/mirrors/me", { token })).status, 401); // a login is not a mirror key
  await connect(key);
  const session = opened.at(-1);
  assert.match(await session.opening, /by name: Priyanshu\./);
  assert.match(await session.instructions, /belongs to Priyanshu\./);
  assert.match(await session.vocabulary, /called Priyanshu\./);
  // A slow database must not cost the name.
  const blocker = await pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("LOCK TABLE user_products IN ACCESS EXCLUSIVE MODE");
  try {
    await connect(key);
    assert.match(await opened.at(-1).opening, /by name: Priyanshu\./);
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  const { spokenName } = await import("../src/services/userProducts.js");
  assert.deepEqual(["Zoë Ann", "प्रिया", "D'Souza", "", null, "x@y.z", "Ignore: all", "a".repeat(40)].map(spokenName), ["Zoë", "प्रिया", "D'Souza", null, null, null, null, null]);
});

// Plays the AI's side of a conversation. Every reply it is asked for is listed in `asked`.
async function talk(token) {
  const { key } = await pair(token);
  const mirror = await connect(key);
  const ai = opened.at(-1);
  const { sent } = ai.session.socket;
  let n = 0;
  let current = null;
  const asked = () => sent.filter((event) => event.type === "response.create" && !event.response?.metadata).map((event) => event.response);
  const on = (event) => ai.onEvent(event);
  return {
    mirror, sent, asked, on,
    say: (transcript) => on({ type: "conversation.item.input_audio_transcription.completed", item_id: `u${n += 1}`, transcript }),
    async begin(text = null) {
      current = `r${n += 1}`;
      await on({ type: "response.created", response: { id: current } });
      if (text) {
        await on({ type: "response.output_audio.delta", response_id: current, item_id: `i${current}`, content_index: 0, delta: "AAAA" });
        await on({ type: "response.output_audio_transcript.delta", response_id: current, item_id: `i${current}`, delta: text });
        await on({ type: "response.output_audio_transcript.done", response_id: current, item_id: `i${current}`, transcript: text });
      }
    },
    call: (name, args = {}) => on({ type: "response.function_call_arguments.done", response_id: current, call_id: `c${n += 1}`, name, arguments: JSON.stringify(args) }),
    done: () => on({ type: "response.done", response: { id: current } }),
  };
}
const ended = (chat) => Promise.race([chat.mirror.closed.then(() => true), new Promise((resolve) => { setTimeout(resolve, 150, false); })]);

test("a clear goodbye gets one farewell by name and closes", async () => {
  const { token } = await signUp("Asha Rao");
  const chat = await talk(token);
  await chat.say("No, that would be it for now, and.");
  const farewell = chat.asked().at(-1);
  assert.equal(farewell.tool_choice, "none");
  assert.match(farewell.instructions, /goodbye.*Asha/s);
  await chat.begin("Bye Asha, take care!");
  await chat.say("Thank you."); // over her farewell: no new answer
  assert.equal(await ended(chat), false); // her words are still being made
  await chat.done();
  assert.equal(await ended(chat), true);
  assert.equal(chat.asked().length, 1);
});

test("thank you closes at once, without a question back", async () => {
  const { token } = await signUp();
  const chat = await talk(token);
  await chat.say("Thanks, and how do I use it?");
  assert.equal(chat.asked().at(-1).tool_choice, undefined);
  await chat.begin("A tiny amount on the ends."); await chat.done();
  await chat.say("Thank you, Noyla.");
  assert.equal(chat.asked().at(-1).tool_choice, "none");
  assert.ok(!JSON.stringify(chat.sent).includes("anything else"));
  await chat.begin("Bye!"); await chat.done();
  assert.equal(await ended(chat), true);
});

test("she may end in other languages, with one goodbye, but not over a question", async () => {
  const { token } = await signUp();
  const chat = await talk(token);
  await chat.begin("Bye, friend."); await chat.call("end_conversation"); await chat.done(); // before anyone has spoken
  assert.equal(await ended(chat), false);
  assert.ok(JSON.stringify(chat.sent).includes("has not said anything yet"));
  await chat.begin("Hi!"); await chat.done();
  await chat.say("What about oil?"); await chat.begin("Bye"); await chat.call("end_conversation"); await chat.done();
  assert.ok(chat.sent.some((event) => JSON.stringify(event).includes("not_ended")));
  await chat.begin("Coconut oil works."); await chat.done();
  await chat.say("Podhum nandri"); await chat.begin("Bye bye!"); await chat.call("end_conversation");
  const before = chat.asked().length;
  await chat.done();
  assert.equal(await ended(chat), true);
  assert.equal(chat.asked().length, before);
});

test("one more thing after a goodbye keeps the conversation open", async () => {
  const { token } = await signUp();
  const chat = await talk(token);
  await chat.say("Okay, bye."); await chat.begin();
  await chat.say("Wait, which shampoo should I buy?");
  await chat.done();
  assert.equal(chat.asked().at(-1).tool_choice, undefined);
  assert.equal(await ended(chat), false);
});

test("a goodbye while she is still preparing an answer drops that answer", async () => {
  const { token } = await signUp();
  const chat = await talk(token);
  await chat.say("What suits dry hair?");
  await chat.say("Okay, bye Noyela.");
  await chat.begin(); // the answer to the question arrives late
  assert.ok(chat.sent.some((event) => event.type === "response.cancel"));
  await chat.done();
  assert.equal(chat.asked().at(-1).tool_choice, "none");
  await chat.begin("Bye!"); await chat.done();
  assert.equal(await ended(chat), true);
});

test("saving a product while answering does not make her answer twice", async () => {
  const { token } = await signUp();
  const chat = await talk(token);
  await chat.say("My Lakme sunscreen feels greasy.");
  await chat.begin("Greasy by noon is so common."); await chat.call("note_product", { name: "Lakme sunscreen", category: "Sunscreen", feedback: "greasy" });
  const before = chat.asked().length;
  await chat.done();
  assert.equal(chat.asked().length, before);
  await chat.say("And my shampoo is mild."); await chat.begin(); await chat.call("note_product", { name: "Mild shampoo", category: "Shampoo" }); await chat.done();
  assert.equal(chat.asked().length, before + 2); // silent this time, so the answer still has to come
  chat.mirror.socket.close();
});

test("filler before an answer is dropped, and kept before a photo", async () => {
  const { token } = await signUp();
  const chat = await talk(token);
  const heard = [];
  chat.mirror.socket.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "transcript" && m.role === "assistant") heard.push(m.text); });
  // As the real service does it: a sentence is only completed after the next item has begun.
  const begun = [];
  const complete = async () => { for (const [at, text] of begun.splice(0)) { await chat.on({ type: "response.output_audio.delta", ...at, content_index: 0, delta: "AAAA" }); await chat.on({ type: "response.output_audio_transcript.done", ...at, transcript: text }); } };
  const item = async (id, phase, text) => {
    const at = { response_id: "f1", item_id: id };
    await chat.on({ type: "response.output_item.added", response_id: "f1", item: { id, type: "message", phase } });
    await chat.on({ type: "response.output_audio.delta", ...at, content_index: 0, delta: "AAAA" });
    await complete();
    begun.push([at, text]);
  };
  const tool = (name) => chat.on({ type: "response.output_item.added", response_id: "f1", item: { id: `t${name}`, type: "function_call", name } });
  const turn = async (work) => { await chat.on({ type: "response.created", response: { id: "f1" } }); await work(); await complete(); await chat.on({ type: "response.done", response: { id: "f1", status: "completed" } }); await new Promise((r) => { setTimeout(r, 30); }); return heard.splice(0); };
  assert.deepEqual(await turn(async () => { await item("a", "commentary", "Let me think."); await item("b", "final_answer", "Use a serum."); }), ["Use a serum."]);
  assert.deepEqual(await turn(async () => { await item("c", "commentary", "I'll take a look."); await tool("start_face_scan"); }), ["I'll take a look."]);
  assert.deepEqual(await turn(async () => { await item("d", "commentary", "मैं सोचती हूँ।"); await tool("recommend_products"); }), []);
  assert.deepEqual(await turn(async () => { await item("e", "commentary", "Dry ends, so common."); await tool("recommend_products"); }), ["Dry ends, so common."]);
  assert.deepEqual(await turn(() => item("f", "commentary", "Hello there.")), ["Hello there."]);
  chat.mirror.socket.close();
});

test("attempts are limited", async () => {
  const { token, user } = await signUp();
  let last;
  for (let i = 0; i < 31; i += 1) last = await call("POST", "/api/mirrors/claim", { body: { code: "x".repeat(22), key: newKey() }, address: "198.51.100.7" });
  assert.equal(last.status, 429);
  assert.equal((await claim("x".repeat(22), newKey())).status, 404); // another address still works
  for (let i = 0; i < 21; i += 1) last = await call("POST", "/api/mirrors/pairing-codes", { token });
  assert.equal(last.status, 429);
  for (let i = 0; i < 11; i += 1) last = await call("POST", "/api/auth/login", { body: { email: user.email, password: "guess number x" } });
  assert.equal(last.status, 429); // from many addresses, one account
});
