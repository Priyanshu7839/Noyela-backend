import { randomBytes, randomUUID } from "node:crypto";

import { getPool } from "../db/pool.js";
import { logger } from "../utils/logger.js";
import { hashSecret, RequestError } from "../utils/secrets.js";
import { downloadScanImage, PHONE_PHOTOS } from "./objectStorage.js";

const CODE_MINUTES = 10;
const KEY_PATTERN = /^[0-9a-f]{64}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const connections = new Map(); // mirror id -> its open sockets
const revoked = new Set(); // revoked since this process started

export const isMirrorKey = (value) => KEY_PATTERN.test(value ?? "");

export async function createPairingCode(userId) {
  const code = randomBytes(16).toString("base64url");
  await getPool().query("DELETE FROM pairing_codes WHERE used_at IS NULL AND expires_at < NOW() - INTERVAL '1 day'");
  const { rows } = await getPool().query(
    "INSERT INTO pairing_codes (code_hash, user_id, expires_at) VALUES ($1, $2, NOW() + make_interval(mins => $3)) RETURNING expires_at",
    [hashSecret(code), userId, CODE_MINUTES]);
  return { code, expiresAt: rows[0].expires_at };
}

// Lets the app that shows a code see when a mirror has used it.
export async function readPairing(userId, code) {
  const { rows: [pairing] } = await getPool().query(
    `SELECT c.expires_at <= NOW() AS expired, m.id, m.name FROM pairing_codes c LEFT JOIN mirrors m ON m.id = c.mirror_id AND m.revoked_at IS NULL
     WHERE c.code_hash = $1 AND c.user_id = $2`, [hashSecret(String(code ?? "")), userId]);
  if (!pairing) throw new RequestError(404, "code_unknown", "This pairing code does not exist.");
  if (pairing.id) return { status: "connected", mirror: { id: pairing.id, name: pairing.name } };
  return { status: pairing.expired ? "expired" : "waiting" };
}

// Links the mirror that holds `key` to the user who asked for `code`. `previousKey` is the key the
// mirror had before, if any: pairing it again ends that link, so a former owner loses access.
export async function claimMirror({ code, key } = {}, previousKey = null) {
  if (!CODE_PATTERN.test(code ?? "") || !isMirrorKey(key)) throw new RequestError(400, "invalid_request", "A pairing code and a 32-byte key in hex are required.");
  const codeHash = hashSecret(code);
  const keyHash = hashSecret(key);
  const client = await getPool().connect();
  let replaced = [];
  let mirror;
  try {
    await client.query("BEGIN");
    // The row stays locked until the end, so two claims of one code are handled one after the other.
    const { rows: [pairing] } = await client.query(
      "SELECT user_id, used_at, mirror_id, expires_at <= NOW() AS expired FROM pairing_codes WHERE code_hash = $1 FOR UPDATE", [codeHash]);
    if (!pairing) throw new RequestError(404, "code_unknown", "This pairing code does not exist.");
    if (pairing.used_at) {
      // The same mirror asking again: its first answer was lost.
      // Read after getting the lock: joined above, it would miss a mirror added while this waited.
      const { rows: [linked] } = await client.query("SELECT id, name FROM mirrors WHERE id = $1 AND key_hash = $2 AND revoked_at IS NULL", [pairing.mirror_id, keyHash]);
      if (!linked) throw new RequestError(409, "code_used", "This pairing code was already used.");
      mirror = { mirrorId: linked.id, name: linked.name };
    } else {
      if (pairing.expired) throw new RequestError(410, "code_expired", "This pairing code has expired.");
      const { rows: [{ count }] } = await client.query("SELECT COUNT(*)::int AS count FROM mirrors WHERE owner_user_id = $1 AND revoked_at IS NULL", [pairing.user_id]);
      mirror = { mirrorId: randomUUID(), name: count === 0 ? "My mirror" : `My mirror ${count + 1}` };
      const added = await client.query("INSERT INTO mirrors (id, owner_user_id, key_hash, name) VALUES ($1, $2, $3, $4) ON CONFLICT (key_hash) DO NOTHING", [mirror.mirrorId, pairing.user_id, keyHash, mirror.name]);
      if (added.rowCount === 0) throw new RequestError(409, "key_in_use", "This key already belongs to a mirror. Create a new one.");
      await client.query("INSERT INTO mirror_members (mirror_id, user_id) VALUES ($1, $2)", [mirror.mirrorId, pairing.user_id]);
      await client.query("UPDATE pairing_codes SET used_at = NOW(), mirror_id = $2 WHERE code_hash = $1", [codeHash, mirror.mirrorId]);
      if (isMirrorKey(previousKey)) {
        ({ rows: replaced } = await client.query("UPDATE mirrors SET revoked_at = NOW() WHERE key_hash = $1 AND revoked_at IS NULL RETURNING id", [hashSecret(previousKey)]));
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  for (const { id } of replaced) disconnectMirror(id);
  return mirror;
}

export async function listMirrors(userId) {
  const { rows } = await getPool().query(
    `SELECT m.id, m.name, m.owner_user_id = $1 AS owner, m.created_at, m.last_seen_at
     FROM mirror_members mm JOIN mirrors m ON m.id = mm.mirror_id
     WHERE mm.user_id = $1 AND m.revoked_at IS NULL ORDER BY m.created_at`, [userId]);
  return rows.map((row) => ({ id: row.id, name: row.name, owner: row.owner, pairedAt: row.created_at, lastSeenAt: row.last_seen_at, inConversation: connections.has(row.id) }));
}

export async function renameMirror(userId, mirrorId, name) {
  const clean = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
  if (!clean || clean.length > 40) throw new RequestError(400, "invalid_name", "Enter a name of up to 40 characters.");
  const { rowCount } = await getPool().query("UPDATE mirrors SET name = $3 WHERE id = $1 AND owner_user_id = $2 AND revoked_at IS NULL", [mirrorId, userId, clean]);
  return rowCount > 0 ? clean : null;
}

// Only the owner can do this. False when there is no such mirror.
export async function revokeMirror(userId, mirrorId) {
  const { rowCount } = await getPool().query("UPDATE mirrors SET revoked_at = NOW() WHERE id = $1 AND owner_user_id = $2 AND revoked_at IS NULL", [mirrorId, userId]);
  if (rowCount > 0) disconnectMirror(mirrorId);
  return rowCount > 0;
}

// Whose data a mirror may use: `wantedUserId` if that user is a member, otherwise the owner.
export async function findMirrorUser(key, wantedUserId = null) {
  if (!isMirrorKey(key)) return null;
  const { rows: [mirror] } = await getPool().query(
    `SELECT m.id, mm.user_id, u.name FROM mirrors m
     LEFT JOIN mirror_members mm ON mm.mirror_id = m.id AND mm.user_id = COALESCE($2::uuid, m.owner_user_id)
     LEFT JOIN users u ON u.id = mm.user_id
     WHERE m.key_hash = $1 AND m.revoked_at IS NULL`, [hashSecret(key), wantedUserId]);
  if (!mirror) return null;
  if (!mirror.user_id) throw new RequestError(403, "not_a_member", "This user does not use this mirror.");
  getPool().query("UPDATE mirrors SET last_seen_at = NOW() WHERE id = $1", [mirror.id])
    .catch((error) => logger.warn("Mirror last seen could not be saved", { error: error.message }));
  return { mirrorId: mirror.id, userId: mirror.user_id, name: mirror.name };
}

// The newest photo this user took with the phone. `knownId` is the one the mirror already has.
export async function readUserPhoto(userId, knownId = null) {
  const { rows: [photo] } = await getPool().query(
    `SELECT s.id, i.mime_type, i.object_key FROM scans s JOIN scan_images i ON i.scan_id = s.id AND i.view = 'front'
     WHERE s.user_id = $1 AND starts_with(i.object_key, $2) ORDER BY s.created_at DESC LIMIT 1`, [userId, PHONE_PHOTOS]);
  if (!photo) return null;
  if (photo.id === knownId) return { id: photo.id, unchanged: true };
  return { id: photo.id, mimeType: photo.mime_type, data: (await downloadScanImage(photo.object_key)).data };
}

const drop = (socket) => {
  socket.close(1008, "mirror revoked");
  setTimeout(() => socket.terminate(), 1_000).unref();
};

// Remembers an open socket so that revoking the mirror can close it. This covers one backend process.
export function trackMirror(mirrorId, socket) {
  if (revoked.has(mirrorId)) return drop(socket); // revoked while it was connecting
  if (!connections.has(mirrorId)) connections.set(mirrorId, new Set());
  connections.get(mirrorId).add(socket);
  socket.once("close", () => {
    connections.get(mirrorId)?.delete(socket);
    if (connections.get(mirrorId)?.size === 0) connections.delete(mirrorId);
  });
}

function disconnectMirror(mirrorId) {
  revoked.add(mirrorId);
  for (const socket of connections.get(mirrorId) ?? []) drop(socket);
}
