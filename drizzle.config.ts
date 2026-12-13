import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";
import { withVerifyFull } from "./agent/lib/db/client";

// A Vercel build reads the deployment's environment. A local command reads the
// pulled .env.local, which never overrides a variable that is already set.
if (existsSync(".env.local")) process.loadEnvFile(".env.local");

const url = process.env.DATABASE_URL_UNPOOLED?.trim();
if (!url) throw new Error("DATABASE_URL_UNPOOLED is required.");

export default defineConfig({
  dialect: "postgresql",
  schema: "./agent/lib/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: withVerifyFull(url) },
});
