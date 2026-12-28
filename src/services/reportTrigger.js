import { getPool } from "../db/pool.js";
import { config } from "../config/env.js";
import { logFallback } from "../utils/fallbacks.js";
import { logger } from "../utils/logger.js";
import { downloadScanImage } from "./objectStorage.js";
import pg from "pg";

const MAX_ATTEMPTS = 3;
function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function callAnalyze(scanId, port) {
  const { rows } = await getPool().query(
    `SELECT view, mime_type, object_key FROM scan_images
     WHERE scan_id = $1 AND view = 'front' LIMIT 1`,
    [scanId],
  );
  if (rows.length !== 1 || !rows[0].object_key) {
    throw new Error(`Scan ${scanId} does not have one front image in Neon Object Storage.`);
  }

  const form = new FormData();
  const image = rows[0];
  const stored = await downloadScanImage(image.object_key);
  const extension = image.mime_type === "image/png" ? "png" : "jpg";
  form.append("images", new Blob([stored.data], { type: image.mime_type }), `front.${extension}`);

  const response = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(config.analyzeTimeoutMs),
  });
  const responseText = await response.text();
  let body;
  try {
    body = JSON.parse(responseText);
  } catch {
    throw new Error(`/api/analyze returned HTTP ${response.status} with a non-JSON body.`);
  }

  if (![200, 422].includes(response.status) || !body?.data) {
    throw new Error(`/api/analyze returned HTTP ${response.status}.`);
  }
  return body;
}

export async function triggerReport(scanId, port, { manualRetry = false } = {}) {
  const pool = getPool();
  if (!config.databaseUrlUnpooled) {
    throw new Error("DATABASE_URL_UNPOOLED must be configured for report idempotency locks.");
  }
  const lockClient = new pg.Client({ connectionString: config.databaseUrlUnpooled });
  let hasLock = false;
  try {
    await lockClient.connect();
    await lockClient.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [scanId]);
    hasLock = true;
    const statusResult = await lockClient.query("SELECT status FROM scans WHERE id = $1", [scanId]);
    if (statusResult.rowCount !== 1) throw new Error(`Scan ${scanId} does not exist.`);
    if (statusResult.rows[0].status === "ready") return;
    if (statusResult.rows[0].status === "failed" && !manualRetry) return;

    await lockClient.query("UPDATE scans SET status = 'report_pending' WHERE id = $1", [scanId]);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 1) {
        const delay = config.reportRetryBaseMs * (2 ** (attempt - 2));
        logFallback("analyze request retry", {
          trigger: `Attempt ${attempt - 1} to POST this scan to /api/analyze failed.`,
          action: `Wait ${delay} ms, then retry; at most three total attempts are made.`,
          userHears: "The conversation has ended; the app reports that the written report is still being prepared.",
        });
        await wait(delay);
      }

      try {
        const reportResponse = await callAnalyze(scanId, port);
        await lockClient.query(
          `INSERT INTO scan_reports (scan_id, response)
           VALUES ($1, $2::jsonb)
           ON CONFLICT (scan_id) DO UPDATE SET response = EXCLUDED.response, created_at = NOW()`,
          [scanId, JSON.stringify(reportResponse)],
        );
        await lockClient.query("UPDATE scans SET status = 'ready' WHERE id = $1", [scanId]);
        logger.info("Scan report saved", { scanId });
        return;
      } catch (error) {
        logger.warn("Analyze request failed", { scanId, attempt, error: error.message });
      }
    }

    await lockClient.query("UPDATE scans SET status = 'failed' WHERE id = $1", [scanId]);
    logFallback("report generation exhausted retries", {
      trigger: "All three attempts to call /api/analyze failed.",
      action: "Set status to failed and retain transcripts for a manual retry.",
      userHears: "The app shows that the report could not be prepared and can be retried later.",
    });
  } finally {
    if (hasLock) await lockClient.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [scanId]);
    await lockClient.end();
  }
}
