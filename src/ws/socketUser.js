import { findSession } from "../services/accounts.js";
import { findMirrorUser, isMirrorKey } from "../services/mirrors.js";
import { insecureUserIdAllowed, warnInsecureUserId } from "../services/requireUser.js";
import { logger } from "../utils/logger.js";
import { bearerToken, RequestError } from "../utils/secrets.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REASONS = { 400: "400 Bad Request", 401: "401 Unauthorized", 403: "403 Forbidden", 503: "503 Service Unavailable" };

async function identify(request, userId) {
  if (userId !== null && !UUID_PATTERN.test(userId)) throw new RequestError(400, "invalid_user", "The userId is not valid.");
  if (request.headers.authorization !== undefined) {
    const token = bearerToken(request);
    if (isMirrorKey(token)) {
      const found = await findMirrorUser(token, userId);
      if (found) return found;
    } else {
      const user = await findSession(token);
      if (user && userId && userId.toLowerCase() !== user.id) throw new RequestError(403, "not_yours", "This belongs to another account.");
      if (user) return { userId: user.id, mirrorId: null, name: user.name };
    }
    throw new RequestError(401, "key_rejected", "This key or login is not valid any more.");
  }
  if (userId && insecureUserIdAllowed()) {
    warnInsecureUserId();
    return { userId, mirrorId: null, insecure: true };
  }
  throw new RequestError(401, "key_required", "A mirror key is required.");
}

// Finds out who is connecting before the WebSocket opens. Null when the request was refused.
export async function authorizeUpgrade(request, socket, userId, reject) {
  const ignore = () => {}; // the other side may hang up while we look
  socket.on("error", ignore);
  try {
    const found = await identify(request, userId);
    return socket.destroyed ? null : found;
  } catch (error) {
    if (!(error instanceof RequestError)) logger.error("Connection could not be checked", { error: error.message });
    if (!socket.destroyed) reject(socket, REASONS[error.status] ?? REASONS[503], error instanceof RequestError ? error.message : "Please try again.");
    return null;
  } finally {
    socket.off("error", ignore);
  }
}
