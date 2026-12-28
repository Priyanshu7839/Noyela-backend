import "dotenv/config";
import fs from "node:fs/promises";
import pg from "pg";

if (!process.env.DATABASE_URL_UNPOOLED) {
  throw new Error("Set DATABASE_URL_UNPOOLED in .env before running migrations.");
}

const { Client } = pg;
const client = new Client({ connectionString: process.env.DATABASE_URL_UNPOOLED });

try {
  await client.connect();
  const migrationDirectory = new URL("../db/migrations/", import.meta.url);
  const migrations = (await fs.readdir(migrationDirectory))
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of migrations) {
    const migration = await fs.readFile(new URL(file, migrationDirectory), "utf8");
    await client.query(migration);
    console.log(`Applied ${file}`);
  }
} finally {
  await client.end();
}
