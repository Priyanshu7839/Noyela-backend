import express from "express";
import rateLimit from "express-rate-limit";

import { claimMirror, createPairingCode, findMirrorUser, listMirrors, readPairing, readUserPhoto, renameMirror, revokeMirror } from "../services/mirrors.js";
import { requireUser } from "../services/requireUser.js";
import { logger } from "../utils/logger.js";
import { bearerToken, RequestError, sendError } from "../utils/secrets.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const limited = { standardHeaders: true, legacyHeaders: false, message: { success: false, code: "too_many_requests", message: "Too many attempts. Please wait and try again." } };

export function createMirrorsApp() {
  const app = express();
  app.set("trust proxy", "loopback, linklocal, uniquelocal");
  app.disable("x-powered-by");
  app.use(express.json({ limit: "10kb" }));
  app.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });

  // The mirror itself calls this. The code proves which user it belongs to.
  app.post("/claim", rateLimit({ ...limited, windowMs: 600_000, limit: 30 }), async (req, res) => {
    try { return res.json(await claimMirror(req.body, bearerToken(req))); } catch (error) { return sendError(res, error, logger, "Mirror claim"); }
  });

  // The mirror fetches its user's phone photo with its own key.
  app.get("/me/photo", rateLimit({ ...limited, windowMs: 600_000, limit: 60 }), async (req, res) => {
    try {
      const { userId } = req.query;
      if (userId !== undefined && !UUID_PATTERN.test(userId)) throw new RequestError(400, "invalid_user", "The userId is not valid.");
      const found = await findMirrorUser(bearerToken(req), userId);
      if (!found) throw new RequestError(401, "key_rejected", "This mirror is not paired any more.");
      const photo = await readUserPhoto(found.userId, /^"([0-9a-f-]{36})"$/.exec(req.get("if-none-match") ?? "")?.[1]);
      if (!photo) throw new RequestError(404, "no_photo", "This user has no photo yet.");
      res.set("ETag", `"${photo.id}"`);
      if (photo.unchanged) return res.status(304).end();
      return res.set("Content-Type", photo.mimeType).send(photo.data);
    } catch (error) { return sendError(res, error, logger, "Mirror photo"); }
  });

  // Tells the mirror whose it is, from its key alone.
  app.get("/me", rateLimit({ ...limited, windowMs: 600_000, limit: 60 }), async (req, res) => {
    try {
      const found = await findMirrorUser(bearerToken(req));
      if (!found) throw new RequestError(401, "key_rejected", "This mirror is not paired any more.");
      return res.json({ mirrorId: found.mirrorId, user: { id: found.userId, name: found.name } });
    } catch (error) { return sendError(res, error, logger, "Mirror lookup"); }
  });

  // Everything below needs a login; a bare user ID is never enough to pair or remove a mirror.
  const login = async (req, res, next) => {
    try { req.user = await requireUser(req); return next(); } catch (error) { return sendError(res, error, logger, "Login check"); }
  };

  app.post("/pairing-codes", login, rateLimit({ ...limited, windowMs: 3_600_000, limit: 20, keyGenerator: (req) => req.user.id }), async (req, res) => {
    try { return res.status(201).json(await createPairingCode(req.user.id)); } catch (error) { return sendError(res, error, logger, "Pairing code"); }
  });

  app.post("/pairing-codes/status", login, async (req, res) => {
    try { return res.json(await readPairing(req.user.id, req.body?.code)); } catch (error) { return sendError(res, error, logger, "Pairing status"); }
  });

  app.patch("/:id", login, async (req, res) => {
    try {
      const name = UUID_PATTERN.test(req.params.id) ? await renameMirror(req.user.id, req.params.id, req.body?.name) : null;
      if (!name) throw new RequestError(404, "mirror_not_found", "Mirror not found.");
      return res.json({ id: req.params.id, name });
    } catch (error) { return sendError(res, error, logger, "Mirror rename"); }
  });

  app.get("/", login, async (req, res) => {
    try { return res.json({ mirrors: await listMirrors(req.user.id) }); } catch (error) { return sendError(res, error, logger, "Mirror list"); }
  });

  app.delete("/:id", login, async (req, res) => {
    try {
      if (!UUID_PATTERN.test(req.params.id) || !await revokeMirror(req.user.id, req.params.id)) throw new RequestError(404, "mirror_not_found", "Mirror not found.");
      return res.status(204).end();
    } catch (error) { return sendError(res, error, logger, "Mirror removal"); }
  });
  return app;
}
