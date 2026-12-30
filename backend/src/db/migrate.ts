import { readdir, readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import { pool } from "./index.js";

const migrationsUrl = new URL("./migrations/", import.meta.url);
const MIGRATION_LOCK_KEY = "whatsapp-schema-migrations";

async function applyMigrations(client: PoolClient): Promise<void> {
  await client.query(`CREATE TABLE IF NOT EXISTS "schema_migrations" (
    "name" text PRIMARY KEY NOT NULL,
    "applied_at" timestamptz DEFAULT now() NOT NULL
  )`);

  const files = (await readdir(migrationsUrl))
    .filter((file) => file.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right, "en"));

  for (const file of files) {
    if (!/^[0-9]{4}_[a-z0-9][a-z0-9_-]*\.sql$/.test(file)) {
      throw new Error(`Invalid migration filename: ${file}`);
    }

    const existing = await client.query(
      "SELECT name FROM schema_migrations WHERE name = $1",
      [file]
    );
    if (existing.rowCount) {
      console.info(`Migration already applied: ${file}`);
      continue;
    }

    const migration = await readFile(new URL(file, migrationsUrl), "utf8");
    await client.query("BEGIN");
    try {
      await client.query(migration);
      await client.query(
        "INSERT INTO schema_migrations (name) VALUES ($1)",
        [file]
      );
      await client.query("COMMIT");
      console.info(`Applied migration: ${file}`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }
}

async function migrate(): Promise<void> {
  const client = await pool.connect();
  let lockAcquired = false;
  try {
    // A session-level lock prevents two service instances from applying the
    // same pending migration at the same time during a rolling restart.
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [MIGRATION_LOCK_KEY]);
    lockAcquired = true;
    await applyMigrations(client);
  } finally {
    if (lockAcquired) {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [MIGRATION_LOCK_KEY])
        .catch((error) => console.error("Could not release migration lock:", error));
    }
    client.release();
  }
}

try {
  await migrate();
  console.info("Database migrations complete.");
} catch (error) {
  console.error("Database migration failed:", error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
