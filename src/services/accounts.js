import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

import { getPool } from "../db/pool.js";
import { logger } from "../utils/logger.js";
import { hashSecret, RequestError } from "../utils/secrets.js";

const SESSION_DAYS = 30;
const SESSION_PREFIX = "nys_"; // tells a login apart from a mirror key
const COST = { N: 32_768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const EMAIL = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;
const derive = promisify(scrypt);

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password.normalize("NFKC"), salt, 32, COST);
  return ["scrypt", COST.N, COST.r, COST.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

async function passwordMatches(password, stored) {
  const [, N, r, p, salt, key] = stored.split("$");
  const expected = Buffer.from(key, "base64url");
  const actual = await derive(password.normalize("NFKC"), Buffer.from(salt, "base64url"), expected.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: COST.maxmem });
  return timingSafeEqual(actual, expected);
}

export function readDetails({ name, email, password } = {}) {
  const details = {
    name: typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "",
    email: typeof email === "string" ? email.trim().toLowerCase() : "",
    password: typeof password === "string" ? password : "",
  };
  if (!details.name || details.name.length > 80) throw new RequestError(400, "invalid_name", "Enter your name, up to 80 characters.");
  if (details.email.length > 254 || !EMAIL.test(details.email)) throw new RequestError(400, "invalid_email", "Enter a valid email address.");
  if (details.password.length < 8 || details.password.length > 200) throw new RequestError(400, "invalid_password", "Use a password of 8 to 200 characters.");
  return details;
}

async function startSession(user) {
  const token = SESSION_PREFIX + randomBytes(32).toString("base64url");
  await getPool().query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + make_interval(days => $3))", [hashSecret(token), user.id, SESSION_DAYS]);
  return { token, user: { id: user.id, name: user.name, email: user.email } };
}

export async function signUp(input) {
  const { name, email, password } = readDetails(input);
  const user = { id: randomUUID(), name, email };
  const { rowCount } = await getPool().query(
    "INSERT INTO users (id, name, email, password_hash) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING",
    [user.id, name, email, await hashPassword(password)]);
  if (rowCount === 0) throw new RequestError(409, "email_in_use", "This email already has an account. Log in instead.");
  return startSession(user);
}

let decoy; // checked when the email is unknown, so the answer takes equally long
export async function logIn({ email, password } = {}) {
  const wrong = new RequestError(401, "wrong_login", "The email or password is wrong.");
  if (typeof email !== "string" || typeof password !== "string" || password.length > 200) throw wrong;
  const { rows } = await getPool().query("SELECT id, name, email, password_hash FROM users WHERE email = $1 AND password_hash IS NOT NULL", [email.trim().toLowerCase()]);
  decoy ??= hashPassword(randomBytes(16).toString("hex"));
  const matches = await passwordMatches(password, rows[0]?.password_hash ?? await decoy);
  if (!rows[0] || !matches) throw wrong;
  void getPool().query("DELETE FROM sessions WHERE expires_at < NOW()").catch((error) => logger.warn("Old sessions could not be removed", { error: error.message }));
  return startSession(rows[0]);
}

export async function logOut(token) {
  await getPool().query("DELETE FROM sessions WHERE token_hash = $1", [hashSecret(token)]);
}

// The logged-in user, or null. Using the app keeps the login alive.
export async function findSession(token) {
  if (!token?.startsWith(SESSION_PREFIX)) return null;
  const hash = hashSecret(token);
  const { rows } = await getPool().query(
    `SELECT u.id, u.name, u.email, s.expires_at < NOW() + make_interval(days => $2) AS extend
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > NOW()`, [hash, SESSION_DAYS - 1]);
  if (!rows[0]) return null;
  if (rows[0].extend) {
    getPool().query("UPDATE sessions SET expires_at = NOW() + make_interval(days => $2) WHERE token_hash = $1", [hash, SESSION_DAYS])
      .catch((error) => logger.warn("Session could not be extended", { error: error.message }));
  }
  return { id: rows[0].id, name: rows[0].name, email: rows[0].email };
}
