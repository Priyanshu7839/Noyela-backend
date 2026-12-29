import { getPool } from "../db/pool.js";
import { logFallback } from "../utils/fallbacks.js";
import { bearerToken, RequestError } from "../utils/secrets.js";
import { findSession } from "./accounts.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let warned = false;

export const insecureUserIdAllowed = () => process.env.ALLOW_INSECURE_USER_ID === "1";

export function warnInsecureUserId() {
  if (warned) return; // once per start: the app asks every few seconds
  warned = true;
  logFallback("user ID accepted without a login", {
    trigger: "ALLOW_INSECURE_USER_ID=1 is set and a request had a user ID but no login or mirror key.",
    action: "Trust the user ID. Anyone who knows it can read that person's photos and conversations. NOT SAFE TO SELL: never set this on a public server.",
    userHears: "No change.",
  });
}

// The one place that decides who is calling. `claimedId` is the user ID in the request, if any:
// it must be the caller's own. Without a login it is trusted only while ALLOW_INSECURE_USER_ID=1.
export async function requireUser(req, claimedId = null) {
  const token = bearerToken(req);
  if (token) {
    const user = await findSession(token);
    if (!user) throw new RequestError(401, "login_required", "Please log in again.");
    if (claimedId && String(claimedId).toLowerCase() !== user.id) throw new RequestError(403, "not_yours", "This belongs to another account.");
    return user;
  }
  if (insecureUserIdAllowed() && UUID_PATTERN.test(claimedId ?? "")) {
    warnInsecureUserId();
    const { rows } = await getPool().query("SELECT id FROM users WHERE id = $1", [claimedId]);
    if (rows.length === 0) throw new RequestError(404, "user_not_found", "User not found.");
    return { id: rows[0].id };
  }
  throw new RequestError(401, "login_required", "Please log in.");
}
