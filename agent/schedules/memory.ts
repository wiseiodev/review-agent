import { eq } from "drizzle-orm";
import { defineSchedule } from "eve/schedules";
import { expireCliUploads } from "../lib/cli-reviews";
import { getDb } from "../lib/db/client";
import { repoSettings } from "../lib/db/schema";
import { recordEscapes } from "../lib/escapes";
import { logLine } from "../lib/log";

// Two days, so a run that fails or runs late misses no merge. A pair that
// already has an escape is skipped.
const LOOKBACK_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Records the escapes of each enrolled repository whose reviews are on. A
 * repository that fails does not stop the others.
 */
export async function learn() {
  await expireCliUploads().catch(() =>
    logLine("warn", "cli.expiration_failed", {}),
  );
  const repos = await getDb()
    .select({ repo: repoSettings.repo })
    .from(repoSettings)
    .where(eq(repoSettings.enabled, true));
  const since = new Date(Date.now() - LOOKBACK_MS);
  for (const { repo } of repos) {
    try {
      await recordEscapes({ repo, since });
    } catch (error) {
      console.warn("Could not record escapes", { repository: repo, error });
      logLine("warn", "escapes.failed", { repository: repo });
    }
  }
}

// Daily at 06:00 UTC. It reads GitHub and the database on the server, and
// makes one model call for each new escape. It starts no session.
export default defineSchedule({
  cron: "0 6 * * *",
  run({ waitUntil }) {
    waitUntil(learn());
  },
});
