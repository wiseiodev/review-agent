import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import { getLocalDevCapability } from "eve/local-dev";
import { LOCAL_LOGIN } from "../../app/_lib/session";
import {
  cliServiceAccess,
  cliServiceLogin,
  cliServiceProject,
} from "./cli-service-auth";
import { getDb } from "./db/client";
import { cliLogins, cliTokens } from "./db/schema";
import { canWrite, installedRepo, repoPermission } from "./github";

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
// A terminal credential expires 30 days after its last use, so a person who
// uses AIR signs in once. Each call still checks repository access on GitHub.
const tokenExpiry = () => new Date(Date.now() + 30 * 24 * 60 * 60_000);
export async function beginCliLogin() {
  const db = getDb();
  await db.delete(cliLogins).where(lt(cliLogins.expiresAt, new Date()));
  await db.delete(cliTokens).where(lt(cliTokens.expiresAt, new Date()));
  const id = randomUUID();
  const secret = randomBytes(32).toString("base64url");
  await db.insert(cliLogins).values({
    id,
    secretHash: hash(secret),
    expiresAt: new Date(Date.now() + 600_000),
  });
  return { id, secret };
}

export async function completeCliLogin(id: string, secret: string) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(cliLogins)
      .where(
        and(
          eq(cliLogins.id, id),
          eq(cliLogins.secretHash, hash(secret)),
          gt(cliLogins.expiresAt, new Date()),
        ),
      )
      .for("update");
    if (!row) return { status: "expired" as const };
    if (!row.login) return { status: "pending" as const };
    await tx.delete(cliLogins).where(eq(cliLogins.id, id));
    const token = randomBytes(32).toString("base64url");
    await tx.insert(cliTokens).values({
      hash: hash(token),
      login: row.login,
      expiresAt: tokenExpiry(),
    });
    return { status: "approved" as const, token, login: row.login };
  });
}

export async function cliLogin(request: Request) {
  const token = request.headers
    .get("authorization")
    ?.match(/^Bearer ([A-Za-z0-9._-]+)$/)?.[1];
  if (!token || token.length > 8192) return null;
  if (token.includes(".")) return cliServiceLogin(token);
  if (token.length !== 43) return null;
  const [row] = await getDb()
    .update(cliTokens)
    .set({ expiresAt: tokenExpiry() })
    .where(
      and(eq(cliTokens.hash, hash(token)), gt(cliTokens.expiresAt, new Date())),
    )
    .returning({ login: cliTokens.login });
  return row?.login ?? null;
}

export async function revokeCliToken(request: Request) {
  const token =
    request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  await getDb()
    .delete(cliTokens)
    .where(eq(cliTokens.hash, hash(token)));
}

export async function cliAccess(repo: string, login: string, write = false) {
  if (!(await installedRepo(repo))) return false;
  const project = cliServiceProject(login);
  if (project) return cliServiceAccess(repo, project);
  if (getLocalDevCapability() && login === LOCAL_LOGIN) return true;
  const permission = await repoPermission(repo, login);
  return write
    ? canWrite(permission)
    : canWrite(permission) || permission === "read";
}
