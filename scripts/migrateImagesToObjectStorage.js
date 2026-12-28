import "dotenv/config";
import pg from "pg";
import { Files } from "files-sdk";
import { neon } from "files-sdk/neon";

const client = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED });
const files = new Files({ adapter: neon({ bucket: "uploads" }), timeout: 90_000, retries: 0 });

function extensionFor(mimeType) {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/jpeg") return "jpg";
  throw new Error(`Unsupported stored image type: ${mimeType}`);
}

await client.connect();
try {
  const { rows } = await client.query(
    `SELECT scan_id, view, mime_type, image_data
     FROM scan_images WHERE object_key IS NULL AND image_data IS NOT NULL
     ORDER BY scan_id, view`,
  );
  for (const row of rows) {
    const key = `legacy/scans/${row.scan_id}/${row.view}.${extensionFor(row.mime_type)}`;
    await files.upload(key, row.image_data, { contentType: row.mime_type });
    const result = await client.query(
      `UPDATE scan_images SET object_key = $3, image_data = NULL
       WHERE scan_id = $1 AND view = $2 AND object_key IS NULL`,
      [row.scan_id, row.view, key],
    );
    if (result.rowCount !== 1) throw new Error(`Could not update the image reference for scan ${row.scan_id}.`);
    console.log(`Migrated scan image ${row.scan_id}/${row.view} to Neon Object Storage.`);
  }
  console.log(`Migrated ${rows.length} existing image(s).`);
} finally {
  await client.end();
}
