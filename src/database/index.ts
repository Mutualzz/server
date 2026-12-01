import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import JSONbig from "json-bigint";
import { Pool, types } from "pg";
import { logger } from "./Logger";
import * as schema from "./schemas";

const JSONBig = JSONbig({ useNativeBigInt: true });

const parseJsonColumn = (val: string) => {
  try {
    return JSONBig.parse(val);
  } catch {
    return JSON.parse(val);
  }
};

// BIGINT (int8) columns → BigInt
types.setTypeParser(20, (val: string) => BigInt(val));

// JSON (oid 114) → parse with JSONBig
types.setTypeParser(114, (val: string) => parseJsonColumn(val));

// JSONB (oid 3802) → parse with JSONBig
types.setTypeParser(3802, (val: string) => parseJsonColumn(val));

declare global {
  // for dev/hot-reload safety
  var __db__: { pool: Pool; db: NodePgDatabase<typeof schema> } | undefined;
}

export let db: NodePgDatabase<typeof schema>;
export let pool: Pool;

const isDev = process.env.NODE_ENV === "development";

const STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_POOL_SIZE = isDev ? 10 : 20;

const poolSize = () => {
  const configured = Number(process.env.DATABASE_POOL_SIZE);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_POOL_SIZE;
};

const makePool = () => {
  logger.debug(`creating new pool for ${isDev ? "development" : "production"}`);
  return new Pool({
    connectionString: process.env.DATABASE,
    max: poolSize(),
    statement_timeout: STATEMENT_TIMEOUT_MS,
    idleTimeoutMillis: isDev ? 0 : 30_000, // close idle clients after 30s
    connectionTimeoutMillis: 10_000, // fail fast if DB not reachable
    keepAlive: true,
  });
};

export const startDatabase = async () => {
  if (global.__db__) {
    db = global.__db__.db;
    pool = global.__db__.pool;
    logger.warn("already initialized");
    return;
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const p = makePool();

      await p.query("SELECT 1");
      pool = p;
      db = drizzle(pool, {
        // logger: process..env.NODE_ENV === "development",
        schema,
      });

      pool.on("error", (err) => {
        // Emitted if a client in the pool emits 'error'
        logger.error(`pool error: ${err.message}`);
      });

      global.__db__ = { pool, db };

      logger.info(`connected (attempt ${attempt})`);
      return;
    } catch (err) {
      lastErr = err;
      const delay = Math.min(2 ** attempt * 200, 5_000);
      logger.warn(
        `connect failed (attempt ${attempt}) — retrying in ${delay}ms`,
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  throw new Error(
    `Database connection failed after retries: ${(lastErr as Error)?.message}`,
  );
};

export type DatabaseTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

export const allowLongStatements = (tx: DatabaseTransaction) =>
  tx.execute(sql`set local statement_timeout = 0`);

export const closeDatabase = async () => {
  if (!pool) {
    logger.warn("not initialized");
    return;
  }
  if (pool.ending) return;
  await pool.end();
  logger.info("disconnected");
};

export * from "./schemas";
export * from "./Logger";
