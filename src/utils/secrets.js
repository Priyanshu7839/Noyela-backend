import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// For long random secrets only. Passwords need the slow hash in accounts.js.
export const hashSecret = (secret) => createHash("sha256").update(secret).digest("hex");

export function bearerToken(request) {
  return /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(request.headers.authorization ?? "")?.[1] ?? null;
}

// Lets this process call its own routes. New at every start and never leaves it.
export const INTERNAL_HEADER = "x-noyela-internal";
export const INTERNAL_KEY = randomBytes(32).toString("hex");
export function isInternalCall(request) {
  const given = Buffer.from(String(request.headers[INTERNAL_HEADER] ?? ""));
  const expected = Buffer.from(INTERNAL_KEY);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// An <img> cannot send a login, so photo addresses carry a signature. It is the same all day, so the
// browser can keep the picture, and stops working after one to two days or when the server restarts.
const PHOTO_KEY = randomBytes(32);
const DAY_MS = 86_400_000;
const photoSignature = (scanId, userId, until) => createHmac("sha256", PHOTO_KEY).update(`${scanId}|${userId}|${until}`).digest("base64url");

export function photoUrl(scanId, userId) {
  const until = (Math.floor(Date.now() / DAY_MS) + 2) * DAY_MS;
  return `/api/scans/${scanId}/photo?userId=${encodeURIComponent(userId)}&until=${until}&signature=${photoSignature(scanId, userId, until)}`;
}

export function photoSigned(scanId, { userId, until, signature }) {
  if (typeof signature !== "string" || !(Number(until) > Date.now())) return false;
  const given = Buffer.from(signature);
  const expected = Buffer.from(photoSignature(scanId, userId, until));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Answers with a RequestError as it is, and hides anything unexpected.
export function sendError(res, error, logger, what) {
  if (error instanceof RequestError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
  logger.error(`${what} failed`, { error: error.message });
  return res.status(500).json({ success: false, code: "server_error", message: "Something went wrong. Please try again." });
}
