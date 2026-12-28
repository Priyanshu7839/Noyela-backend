// Creates the pre-order tables and touches nothing else. Safe to run again.
import "dotenv/config";
import fs from "node:fs/promises";
import pg from "pg";

if (!process.env.DATABASE_URL_UNPOOLED) {
  throw new Error("Set DATABASE_URL_UNPOOLED in .env before running this migration.");
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED });
try {
  await client.connect();
  await client.query(await fs.readFile(new URL("./schema.sql", import.meta.url), "utf8"));
  console.log("Pre-order tables are ready.");
} finally {
  await client.end();
}
