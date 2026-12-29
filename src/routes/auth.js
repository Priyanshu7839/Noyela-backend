import express from "express";
import rateLimit from "express-rate-limit";

import { logIn, logOut, signUp } from "../services/accounts.js";
import { requireUser } from "../services/requireUser.js";
import { logger } from "../utils/logger.js";
import { bearerToken, hashSecret, sendError } from "../utils/secrets.js";

const limited = { standardHeaders: true, legacyHeaders: false, message: { success: false, code: "too_many_requests", message: "Too many attempts. Please wait and try again." } };

// A small app of its own, so trusting the proxy here does not change the other routes.
export function createAuthApp() {
  const app = express();
  app.set("trust proxy", "loopback, linklocal, uniquelocal");
  app.disable("x-powered-by");
  app.use(express.json({ limit: "10kb" }));
  app.use((_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); });

  app.post("/signup", rateLimit({ ...limited, windowMs: 3_600_000, limit: 10 }), async (req, res) => {
    try { return res.status(201).json(await signUp(req.body)); } catch (error) { return sendError(res, error, logger, "Signup"); }
  });

  app.post("/login",
    rateLimit({ ...limited, windowMs: 900_000, limit: 30, skipSuccessfulRequests: true }),
    // Also per account, for someone guessing from many addresses.
    rateLimit({ ...limited, windowMs: 900_000, limit: 10, skipSuccessfulRequests: true, keyGenerator: (req) => hashSecret(String(req.body?.email ?? "").trim().toLowerCase()) }),
    async (req, res) => {
      try { return res.json(await logIn(req.body)); } catch (error) { return sendError(res, error, logger, "Login"); }
    });

  app.post("/logout", async (req, res) => {
    try {
      await requireUser(req);
      await logOut(bearerToken(req));
      return res.status(204).end();
    } catch (error) { return sendError(res, error, logger, "Logout"); }
  });

  app.get("/me", async (req, res) => {
    try { return res.json({ user: await requireUser(req) }); } catch (error) { return sendError(res, error, logger, "Account lookup"); }
  });
  return app;
}
