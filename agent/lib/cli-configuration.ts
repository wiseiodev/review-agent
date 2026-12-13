import { createHash } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import { type Db, getDb } from "./db/client";
import { repoSettings, routeRules } from "./db/schema";
import type { Profile } from "./settings";

export interface CliConfiguration {
  gptRoute: (typeof repoSettings.$inferSelect)["gptRoute"];
  profile: Profile;
  rules: (typeof routeRules.$inferSelect)[];
}

/**
 * A caller that holds a transaction passes it, so the reads take no second
 * connection. They run in turn, because one connection runs one query.
 */
export async function cliConfiguration(
  repo: string,
  db: Pick<Db, "select"> = getDb(),
): Promise<CliConfiguration> {
  const [settings] = await db
    .select()
    .from(repoSettings)
    .where(eq(repoSettings.repo, repo));
  const rules = await db
    .select()
    .from(routeRules)
    .where(and(eq(routeRules.repo, repo), isNull(routeRules.retiredAt)))
    .orderBy(asc(routeRules.position));
  if (!settings) throw new Error("The repository is not enrolled.");
  const {
    sandboxVcpus,
    nodeVersion,
    packageManager,
    rustToolchain,
    installCommand,
    testCommand,
  } = settings;
  return {
    gptRoute: settings.gptRoute,
    profile: {
      sandboxVcpus,
      nodeVersion,
      packageManager,
      rustToolchain,
      installCommand,
      testCommand,
    },
    rules,
  };
}

export function configurationHash(value: CliConfiguration) {
  // JSONB does not retain object-key order. Rule array order remains
  // significant. A pinned profile from before a nullable column, such as
  // rustToolchain, has no key for it, so a null value counts as a missing key.
  const canonical = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(canonical)
      : item !== null && typeof item === "object"
        ? Object.fromEntries(
            Object.entries(item)
              .filter(([, part]) => part !== null)
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([key, part]) => [key, canonical(part)]),
          )
        : item;
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
