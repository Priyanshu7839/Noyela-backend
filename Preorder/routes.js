import express from "express";
import rateLimit from "express-rate-limit";

import { getPool } from "../src/db/pool.js";
import { logger } from "../src/utils/logger.js";
import { mailReady, sendConfirmation } from "./mailer.js";
import { createPreorderService, hash, PreorderError } from "./service.js";

const KEY_PATTERN = /^[a-f0-9]{64}$/;
const MAIL_WAIT_MS = 8_000;
const WAITING_EVERY_MS = 5 * 60_000;

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

export function createPreorderApp({ pool = getPool(), mail = { ready: mailReady, send: sendConfirmation }, background = true } = {}) {
  const service = createPreorderService({ pool, mail });
  // A small app of its own, so trusting a local proxy here does not change the other routes.
  const app = express();
  app.set("trust proxy", "loopback, linklocal, uniquelocal");
  app.disable("x-powered-by");
  app.use(express.json({ limit: "10kb" }));

  app.use((req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    const key = req.get("x-preorder-key") ?? "";
    if (!KEY_PATTERN.test(key)) return res.status(400).json({ error: "Please reopen the pre-order page." });
    req.owner = hash(key);
    return next();
  });

  const reply = async (req, res, status = 200) => res.status(status).json({ record: await service.find(req.owner), enabled: mail.ready() });
  // The order is already saved. Give email a moment, then answer; delivery carries on.
  const sendSoon = (ref) => Promise.race([
    service.deliver(ref).catch((error) => logger.error("Pre-order delivery failed", { ref, error: error.message })),
    wait(MAIL_WAIT_MS),
  ]);

  app.get("/", (req, res) => reply(req, res));

  app.post("/", rateLimit({
    windowMs: 3_600_000,
    limit: 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests. Try again in an hour." },
  }), async (req, res) => {
    if (req.body?.retry === true) {
      const saved = await service.find(req.owner);
      if (!saved || saved.ref !== req.body.ref) return res.status(409).json({ error: "Please refresh." });
      await sendSoon(saved.ref);
      return reply(req, res);
    }
    const order = await service.create(req.owner, req.body);
    if (order.mail === "queued") await sendSoon(order.ref);
    return reply(req, res, 201);
  });

  app.delete("/", async (req, res) => {
    if (typeof req.body?.ref !== "string") return res.status(400).json({ error: "Please refresh." });
    await service.cancel(req.owner, req.body.ref);
    return reply(req, res);
  });

  // Express needs all four arguments to treat this as an error handler.
  app.use((error, _req, res, _next) => {
    if (error instanceof PreorderError) return res.status(error.status).json({ error: error.message });
    if (error.type === "entity.parse.failed" || error.type === "entity.too.large") return res.status(400).json({ error: "Please try again." });
    logger.error("Pre-order request failed", { error: error.message });
    return res.status(503).json({ error: "Could not reach pre-orders. Please try again." });
  });

  if (background) {
    const sendWaiting = () => service.sendWaiting().catch((error) => logger.error("Waiting pre-order emails failed", { error: error.message }));
    setTimeout(sendWaiting, 5_000).unref();
    setInterval(sendWaiting, WAITING_EVERY_MS).unref();
  }
  return app;
}
