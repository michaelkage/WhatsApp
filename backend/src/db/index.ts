import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";
import { env } from "../config/env.js";

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 3,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000
});
pool.on("error", (error: Error) => console.error("PostgreSQL pool error:", error.message));
export const db = drizzle(pool, { schema });
export async function closeDatabase(): Promise<void> { await pool.end(); }
