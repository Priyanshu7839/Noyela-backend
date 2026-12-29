import { randomUUID } from "node:crypto";
import express from "express";

import { getPool } from "../db/pool.js";
import { readUserHistory } from "../services/userHistory.js";
import { decideSuggestion, startProduct } from "../services/userProducts.js";
import { insecureUserIdAllowed, requireUser } from "../services/requireUser.js";
import { logger } from "../utils/logger.js";
import { sendError } from "../utils/secrets.js";

const router = express.Router();
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Accounts are made with /api/auth/signup. This older way has no login and is for local testing.
router.post("/", async (_req, res) => {
  if (!insecureUserIdAllowed()) return res.status(403).json({ success: false, code: "signup_required", message: "Create an account with /api/auth/signup." });
  const userId = randomUUID();
  try {
    await getPool().query("INSERT INTO users (id) VALUES ($1)", [userId]);
    return res.status(201).json({ userId });
  } catch (error) {
    logger.error("User creation failed", { error: error.message });
    return res.status(500).json({ success: false, message: "User creation failed." });
  }
});

// Everything below belongs to one user, who must be the one calling.
router.use("/:userId", async (req, res, next) => {
  if (!UUID_PATTERN.test(req.params.userId)) return res.status(400).json({ success: false, message: "Invalid userId." });
  try { await requireUser(req, req.params.userId); return next(); } catch (error) { return sendError(res, error, logger, "Login check"); }
});

router.get("/:userId/history", async (req, res) => {
  const { userId } = req.params;
  if (!UUID_PATTERN.test(userId)) return res.status(400).json({ success: false, message: "Invalid userId." });
  try {
    res.set("Cache-Control", "private, no-store");
    return res.status(200).json(await readUserHistory(userId));
  } catch (error) {
    logger.error("User history lookup failed", { error: error.message });
    return res.status(500).json({ success: false, message: "History lookup failed." });
  }
});

router.post("/:userId/suggestions/:suggestionId", async (req, res) => {
  const { userId, suggestionId } = req.params;
  const { decision } = req.body ?? {};
  if (!UUID_PATTERN.test(userId) || !UUID_PATTERN.test(suggestionId) || !["swap", "keep"].includes(decision)) {
    return res.status(400).json({ success: false, message: "decision must be swap or keep." });
  }
  try {
    const saved = await decideSuggestion(userId, suggestionId, decision);
    if (!saved) return res.status(404).json({ success: false, message: "Suggestion not found." });
    return res.status(200).json({ decision: saved });
  } catch (error) {
    logger.error("Suggestion decision failed", { error: error.message });
    return res.status(500).json({ success: false, message: "The answer could not be saved." });
  }
});

router.post("/:userId/products/started", async (req, res) => {
  const { userId } = req.params;
  const { key } = req.body ?? {};
  if (!UUID_PATTERN.test(userId) || typeof key !== "string" || !key || key.length > 300) {
    return res.status(400).json({ success: false, message: "A product key is required." });
  }
  try {
    if (!await startProduct(userId, key)) return res.status(404).json({ success: false, message: "Product not found." });
    return res.status(200).json({ status: "in_use" });
  } catch (error) {
    logger.error("Product start failed", { error: error.message });
    return res.status(500).json({ success: false, message: "The change could not be saved." });
  }
});

export default router;
