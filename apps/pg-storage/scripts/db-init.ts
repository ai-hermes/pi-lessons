import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import {
  applyPgMigrations,
  createNodePgDriver,
  createPgSchema,
  loadPgMigrations,
} from "../src/index";

loadDotenv({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env") });

async function main() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("ERROR: DATABASE_URL is required (set it in apps/pg-storage/.env or environment).");
    process.exit(1);
  }

  const schemaName = process.env.PG_SCHEMA?.trim() || "public";
  const schema = createPgSchema({ schema: schemaName });
  const migrations = loadPgMigrations();

  const driver = await createNodePgDriver(databaseUrl);
  try {
    await applyPgMigrations(driver, schema);
    console.log(
      `Applied ${migrations.length} migration(s) to schema "${schema.schemaName}": ${migrations.map((m) => m.name).join(", ")}`,
    );
  } finally {
    await driver.close();
  }
}

await main();
