import "dotenv/config";
import { getPool } from "../src/db/pool.js";
import { triggerReport } from "../src/services/reportTrigger.js";

const scanId = process.argv[2];
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(scanId ?? "")) {
  throw new Error("Usage: node scripts/retryReport.js <scanId>");
}

await triggerReport(scanId, 8002, { manualRetry: true });
const result = await getPool().query("SELECT status FROM scans WHERE id = $1", [scanId]);
console.log(`Scan ${scanId}: ${result.rows[0]?.status ?? "not found"}`);
await getPool().end();
