import { randomUUID } from "node:crypto";
import express from "express";
import multer from "multer";

import { getPool } from "../db/pool.js";
import { deleteScanImage, downloadScanImage, uploadScanImage } from "../services/objectStorage.js";
import { insecureUserIdAllowed, requireUser } from "../services/requireUser.js";
import { logger } from "../utils/logger.js";
import { discardScan } from "../services/normalScanHandoff.js";
import { bearerToken, isInternalCall, photoSigned, RequestError, sendError } from "../utils/secrets.js";

const router = express.Router();
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
});

router.post("/", (req, res, next) => {
  // Refuse strangers before reading their upload. Who the user is gets checked below.
  if (!isInternalCall(req) && !bearerToken(req) && !insecureUserIdAllowed()) {
    return res.status(401).json({ success: false, code: "login_required", message: "Please log in." });
  }
  upload.array("images", 1)(req, res, (error) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      const message = error.code === "LIMIT_FILE_SIZE"
        ? "Each image must be 10 MiB or smaller."
        : "Exactly one front image is required in the images field.";
      return res.status(400).json({ success: false, message });
    }
    return next(error);
  });
}, async (req, res) => {
  const files = req.files ?? [];
  if (files.length !== 1) {
    return res.status(400).json({
      success: false,
      message: "Exactly one front-facing image is required.",
      received: files.length,
    });
  }

  const invalidFile = files.find((file) => !["image/jpeg", "image/png"].includes(file.mimetype));
  if (invalidFile) {
    return res.status(400).json({ success: false, message: "All uploads must be JPEG or PNG images." });
  }

  let { userId } = req.body ?? {};
  if (!isInternalCall(req)) {
    try { userId = (await requireUser(req, userId)).id; } catch (error) { return sendError(res, error, logger, "Login check"); }
  }
  if (!UUID_PATTERN.test(userId ?? "")) {
    return res.status(400).json({ success: false, message: "A valid userId is required." });
  }

  // A photo from the phone app is only stored; no conversation about it follows.
  const fromPhone = req.body?.source === "phone";
  const scanId = randomUUID();
  let client;
  let objectKey;
  try {
    const userResult = await getPool().query("SELECT 1 FROM users WHERE id = $1", [userId]);
    if (userResult.rowCount === 0) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    objectKey = await uploadScanImage(scanId, files[0].mimetype, files[0].buffer, fromPhone ? userId : null);
    client = await getPool().connect();
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO scans (id, user_id, status) VALUES ($1, $2, $3)",
      [scanId, userId, fromPhone ? "ready" : "talking"],
    );
    await client.query(
      `INSERT INTO scan_images (scan_id, view, mime_type, object_key)
       VALUES ($1, 'front', $2, $3)`,
      [scanId, files[0].mimetype, objectKey],
    );
    await client.query("COMMIT");

    if (fromPhone) return res.status(201).json({ scanId });
    return res.status(201).json({
      scanId,
      wsPath: `/api/scans/${scanId}/conversation?userId=${encodeURIComponent(userId)}`,
    });
  } catch (error) {
    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Scan transaction rollback failed:", rollbackError);
      }
    }
    if (objectKey) await deleteScanImage(objectKey);
    logger.error("Scan creation failed", { scanId, error: error.message });
    return res.status(500).json({ success: false, message: "Scan creation failed." });
  } finally {
    client?.release();
  }
});

router.get("/:scanId/photo", async (req, res) => {
  const { scanId } = req.params;
  if (!UUID_PATTERN.test(scanId)) return res.status(400).json({ success: false, message: "Invalid scanId." });
  let { userId } = req.query;
  if (!photoSigned(scanId, req.query)) {
    try { userId = (await requireUser(req, userId)).id; } catch (error) { return sendError(res, error, logger, "Login check"); }
  }
  try {
    const { rows } = await getPool().query(
      `SELECT i.object_key, i.mime_type FROM scans s JOIN scan_images i ON i.scan_id = s.id AND i.view = 'front'
       WHERE s.id = $1 AND s.user_id = $2 AND i.object_key IS NOT NULL`,
      [scanId, userId],
    );
    if (rows.length === 0) return res.status(404).json({ success: false, message: "Photo not found." });
    const { data } = await downloadScanImage(rows[0].object_key);
    res.set({ "Content-Type": rows[0].mime_type, "Cache-Control": "private, max-age=86400" });
    return res.status(200).send(data);
  } catch (error) {
    logger.error("Scan photo lookup failed", { scanId, error: error.message });
    return res.status(500).json({ success: false, message: "Photo lookup failed." });
  }
});

router.delete("/:scanId", async (req, res) => {
  const { scanId } = req.params;
  try {
    const { id } = await requireUser(req);
    const { rowCount } = UUID_PATTERN.test(scanId) ? await getPool().query("SELECT 1 FROM scans WHERE id = $1 AND user_id = $2", [scanId, id]) : { rowCount: 0 };
    if (rowCount === 0) throw new RequestError(404, "photo_not_found", "Photo not found.");
    await discardScan(scanId);
    return res.status(204).end();
  } catch (error) { return sendError(res, error, logger, "Photo removal"); }
});

router.get("/:scanId", async (req, res) => {
  const { scanId } = req.params;
  if (!UUID_PATTERN.test(scanId)) {
    return res.status(400).json({ success: false, message: "Invalid scanId." });
  }
  let userId;
  try { userId = (await requireUser(req, req.query.userId)).id; } catch (error) { return sendError(res, error, logger, "Login check"); }

  try {
    const result = await getPool().query(
      `SELECT s.id, s.status, s.created_at, r.response AS report
       FROM scans s LEFT JOIN scan_reports r ON r.scan_id = s.id
       WHERE s.id = $1 AND s.user_id = $2`,
      [scanId, userId],
    );
    if (result.rowCount === 0) return res.status(404).json({ success: false, message: "Scan not found." });
    const scan = result.rows[0];
    return res.status(200).json({
      scanId: scan.id,
      status: scan.status,
      createdAt: scan.created_at,
      report: scan.report,
    });
  } catch (error) {
    console.error("Scan status lookup failed:", error);
    return res.status(500).json({ success: false, message: "Scan status lookup failed." });
  }
});

export default router;
