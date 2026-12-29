import "dotenv/config";
import pg from "pg";

import { logger } from "../utils/logger.js";

const { Pool } = pg;
let pool;

const CHECK_EVERY_MS = 60_000;
const CHECK_TIMEOUT_MS = 5_000;
const QUERY_TIMEOUT_MS = 20_000;
const READY_CONNECTIONS = 6; // what the start of a conversation uses at once, with the key check and the photo

// After a network change, connections can look open but never answer. Asking each one
// something finds those: a query that times out makes the pool drop its connection.
async function checkConnections(current) {
  for (let round = 0; round < 5; round += 1) {
    const count = Math.max(READY_CONNECTIONS, current.idleCount);
    const results = await Promise.allSettled(Array.from({ length: count }, () => current.query({ text: "SELECT 1", query_timeout: CHECK_TIMEOUT_MS })));
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed === 0) return;
    logger.warn("Replacing dead database connections", { failed });
  }
}

export function getPool() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL must be set to connect to Neon Postgres.");
  }
  if (!pool) {
    // Opening a connection takes seconds from far away, so keep idle ones open.
    pool = new Pool({ connectionString: process.env.DATABASE_URL, idleTimeoutMillis: 0, keepAlive: true, connectionTimeoutMillis: 15_000, query_timeout: QUERY_TIMEOUT_MS });
    // The server may drop an idle connection; without a listener that would crash the process.
    pool.on("error", (error) => logger.warn("Idle database connection dropped", { error: error.message }));
    let checking = false;
    setInterval(() => {
      if (checking || pool.ending) return;
      checking = true;
      checkConnections(pool).finally(() => { checking = false; });
    }, CHECK_EVERY_MS).unref();
  }
  return pool;
}
