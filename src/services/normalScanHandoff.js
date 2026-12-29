import { getPool } from "../db/pool.js";
import { INTERNAL_HEADER, INTERNAL_KEY } from "../utils/secrets.js";
import { deleteScanImage } from "./objectStorage.js";

export async function startScanFromImage(userId, mimeType, imageData, port) {
  const form = new FormData();
  const extension = mimeType === "image/png" ? "png" : "jpg";
  form.append("userId", userId);
  form.append("images", new Blob([imageData], { type: mimeType }), `front.${extension}`);

  const response = await fetch(`http://127.0.0.1:${port}/api/scans`, {
    method: "POST",
    headers: { [INTERNAL_HEADER]: INTERNAL_KEY },
    body: form,
  });
  const body = await response.json();
  if (response.status !== 201 || !body.scanId || !body.wsPath) {
    throw new Error(`/api/scans returned HTTP ${response.status}.`);
  }
  return body;
}

// The user refused the scan while its photo was being saved: keep nothing of it.
export async function discardScan(scanId) {
  const { rows } = await getPool().query("SELECT object_key FROM scan_images WHERE scan_id = $1", [scanId]);
  for (const row of rows) if (row.object_key) await deleteScanImage(row.object_key);
  await getPool().query("DELETE FROM scans WHERE id = $1", [scanId]);
}
