import { getVercelOidcToken } from "@vercel/oidc";

// The values that name one deployment. docs/setup.md lists each setting, and
// scripts/check-settings.ts stops a deploy that misses a required one.
const setting = (name: string) => process.env[name]?.trim() || null;

/** The name that people see: the check, the admin, and the reports. */
export const PRODUCT_NAME = "Review Agent";

/**
 * The GitHub App's slug. A comment that names `@<slug>` starts a turn, and the
 * agent knows its own checks and threads by it.
 */
export const APP_SLUG = setting("GITHUB_APP_SLUG") ?? "review-agent";

/** The Vercel Connect connector of the GitHub App. */
export const GITHUB_CONNECTOR =
  setting("GITHUB_CONNECTOR") ?? `github/${APP_SLUG}`;

/** The Vercel Connect connector of Linear. Null reviews without Linear. */
export const LINEAR_CONNECTOR = setting("LINEAR_CONNECTOR");

/** The GitHub organization whose members can sign in to the admin. */
export const ADMIN_ORG = setting("ADMIN_GITHUB_ORG");

/** The admin's origin. Vercel sets the production domain on each deployment. */
export const ADMIN_URL = process.env.VERCEL_PROJECT_PRODUCTION_URL
  ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
  : "http://localhost:2002";

/**
 * The Vercel team and project that run this deployment, from the claims of its
 * own OIDC token. Null outside Vercel.
 */
export async function deployment() {
  try {
    const token = await getVercelOidcToken();
    const { owner, owner_id, project } = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString(),
    ) as Record<string, unknown>;
    return typeof owner === "string" &&
      typeof owner_id === "string" &&
      typeof project === "string"
      ? { team: owner, teamId: owner_id, project }
      : null;
  } catch {
    return null;
  }
}
