import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema";

let pool: Pool | undefined;
let database: ReturnType<typeof createDatabase> | undefined;

// Neon's Vercel integration sets sslmode=require. pg 8 treats prefer, require,
// and verify-ca as verify-full and logs a SECURITY WARNING. pg 9 gives them
// weaker libpq meanings, so name verify-full to keep the certificate check.
// The replace never throws, so pg parses a malformed URL and keeps the password
// out of its error. A thrown URL TypeError holds the whole URL.
export function withVerifyFull(databaseUrl: string): string {
  return databaseUrl.replace(
    /([?&]sslmode=)(?:prefer|require|verify-ca)(?=[&#]|$)/,
    "$1verify-full",
  );
}

export function getDatabaseUrl(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const databaseUrl = environment.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  return withVerifyFull(databaseUrl);
}

function createDatabase() {
  pool ??= new Pool({ connectionString: getDatabaseUrl() });
  return drizzle({ client: pool, schema });
}

export function getDb() {
  database ??= createDatabase();
  return database;
}

export type Db = ReturnType<typeof getDb>;
export type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
