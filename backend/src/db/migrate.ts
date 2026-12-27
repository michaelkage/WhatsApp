import { readdir, readFile } from "node:fs/promises";
import { pool } from "./index.js";

const migrationsUrl = new URL("./migrations/", import.meta.url);
async function migrate(): Promise<void> {
  await pool.query(`CREATE TABLE IF NOT EXISTS "schema_migrations" (
    "name" text PRIMARY KEY NOT NULL,
    "applied_at" timestamptz DEFAULT now() NOT NULL
  )`);
  const files = (await readdir(migrationsUrl)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const client = await pool.connect();
    try {
      const existing = await client.query("SELECT name FROM schema_migrations WHERE name = $1", [file]);
      if (existing.rowCount) {
        console.info(`Migration already applied: ${file}`);
        continue;
      }
      const migration = await readFile(new URL(file, migrationsUrl), "utf8");
      await client.query("BEGIN");
      await client.query(migration);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.info(`Applied migration: ${file}`);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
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
