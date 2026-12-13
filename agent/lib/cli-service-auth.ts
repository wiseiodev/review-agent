import { sql } from "drizzle-orm";
import { verifyOidc } from "eve/channels/auth";
import { deployment } from "./config";
import { getDb } from "./db/client";
import { repoSettings } from "./db/schema";

export function cliServiceProject(actor: string) {
  return /^vercel:(prj_[A-Za-z0-9]+):production$/.exec(actor)?.[1] ?? null;
}

/**
 * The identity of a Vercel project's production workload, or null. Only a
 * project of the Vercel team that runs this deployment can sign in, and only
 * when an enrolled repository lists it.
 */
export async function cliServiceLogin(token: string) {
  let issuer: string;
  try {
    issuer = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString(),
    ).iss;
  } catch {
    return null;
  }
  const home = await deployment();
  if (!home) return null;
  const issuers = [
    `https://oidc.vercel.com/${home.team}`,
    "https://oidc.vercel.com",
  ];
  if (!issuers.includes(issuer)) return null;
  const rows = await getDb()
    .select({ projects: repoSettings.cliServiceProjects })
    .from(repoSettings);
  const projects = [...new Set(rows.flatMap((row) => row.projects))];
  if (!projects.length) return null;
  const verified = await verifyOidc(token, {
    issuer,
    audiences: [`https://vercel.com/${home.team}`],
    clockSkewSeconds: 0,
    claims: {
      owner_id: [home.teamId],
      project_id: projects,
      environment: ["production"],
    },
  });
  if (!verified.ok) return null;
  if (
    "external_sub" in verified.sessionAuth.attributes ||
    "user_id" in verified.sessionAuth.attributes
  )
    return null;
  const project = verified.sessionAuth.attributes.project_id;
  return typeof project === "string" && projects.includes(project)
    ? `vercel:${project}:production`
    : null;
}

export async function cliServiceAccess(repo: string, project: string) {
  const [row] = await getDb()
    .select({ projects: repoSettings.cliServiceProjects })
    .from(repoSettings)
    .where(sql`lower(${repoSettings.repo}) = lower(${repo})`);
  return row?.projects.includes(project) ?? false;
}
