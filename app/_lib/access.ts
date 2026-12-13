import { asc } from "drizzle-orm";
import { cache } from "react";
import { getDb } from "../../agent/lib/db/client";
import { repoSettings } from "../../agent/lib/db/schema";
import { canWrite, notInstalled, repoPermission } from "../../agent/lib/github";
import { isDevelopment, LOCAL_LOGIN } from "./session";
import { requireUser } from "./user";

export type Access = "read" | "write";

/**
 * The person's access to a repository in the admin, from their role on GitHub,
 * or null. Read shows the repository's reviews. Write also shows and changes
 * its settings, rules, and lessons, and dismisses its findings. `next dev`
 * signs in as local-dev, which can change every repository.
 */
export async function accessTo(
  login: string,
  repo: string,
): Promise<Access | null> {
  if (isDevelopment() && login === LOCAL_LOGIN) return "write";
  const permission = await repoPermission(repo, login);
  if (canWrite(permission)) return "write";
  return permission === "read" ? "read" : null;
}

/**
 * The signed-in login and the enrolled repositories that it can see, in name
 * order, with the access to each. It runs once for each request. A repository
 * whose access GitHub did not give is left out. It is listed in `uninstalled`
 * when the GitHub App's installation does not list it, else in
 * `unchecked`. The pages never show either list's names, because the person
 * may not be able to read those repositories.
 */
export const repoAccess = cache(async () => {
  const login = await requireUser();
  const enrolled = await getDb()
    .select({ repo: repoSettings.repo })
    .from(repoSettings)
    .orderBy(asc(repoSettings.repo));
  const checked = await Promise.all(
    enrolled.map(({ repo }) =>
      accessTo(login, repo).catch((error: unknown) => {
        console.warn("Could not read the person's repository access", {
          repository: repo,
          error,
        });
        return notInstalled(error) ? ("uninstalled" as const) : undefined;
      }),
    ),
  );
  const repos = new Map<string, Access>();
  const unchecked: string[] = [];
  const uninstalled: string[] = [];
  for (const [i, { repo }] of enrolled.entries()) {
    const access = checked[i];
    if (access === undefined) unchecked.push(repo);
    else if (access === "uninstalled") uninstalled.push(repo);
    else if (access !== null) repos.set(repo, access);
  }
  return { login, repos, unchecked, uninstalled };
});

/** The repositories that the person can change. */
export const writable = (repos: ReadonlyMap<string, Access>) =>
  [...repos].filter(([, access]) => access === "write").map(([repo]) => repo);
