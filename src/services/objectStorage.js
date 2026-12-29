import "dotenv/config";
import { Files } from "files-sdk";
import { neon } from "files-sdk/neon";

import { logger } from "../utils/logger.js";

const requiredEnv = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3", "AWS_REGION"];
const missing = requiredEnv.filter((name) => !process.env[name]);
if (missing.length) {
  throw new Error(`Neon Object Storage is not configured; missing ${missing.join(", ")}.`);
}

const files = new Files({ adapter: neon({ bucket: "uploads" }) });

function extensionForMimeType(mimeType) {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  throw new Error(`Unsupported scan image type: ${mimeType}`);
}

// Photos the user took with the phone. Their key tells them apart from mirror scans, which can show someone else.
export const PHONE_PHOTOS = "profiles/";

export async function uploadScanImage(scanId, mimeType, data, phoneUserId = null) {
  const folder = phoneUserId ? `${PHONE_PHOTOS}${phoneUserId}` : "scans";
  const key = `${folder}/${scanId}/front.${extensionForMimeType(mimeType)}`;
  await files.upload(key, data, { contentType: mimeType });
  return key;
}

export async function downloadScanImage(key) {
  const file = await files.download(key);
  return {
    mimeType: file.type,
    data: Buffer.from(await file.arrayBuffer()),
  };
}

export async function deleteScanImage(key) {
  try {
    await files.delete(key);
  } catch (error) {
    logger.error("Could not clean up uploaded scan image", { key, error: error.message });
  }
}
