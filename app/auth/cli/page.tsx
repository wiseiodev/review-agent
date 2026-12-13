import { and, eq, gt, isNull } from "drizzle-orm";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getDb } from "../../../agent/lib/db/client";
import { cliLogins } from "../../../agent/lib/db/schema";
import {
  SESSION_COOKIE,
  sessionSecret,
  verifySession,
} from "../../_lib/session";
import { requireUser } from "../../_lib/user";

export default async function CliLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ device?: string; approved?: string; ended?: string }>;
}) {
  const query = await searchParams;
  const parsed = z.string().uuid().safeParse(query.device);
  if (!parsed.success)
    return (
      <main className="sign-in">
        <h1>CLI sign-in expired</h1>
        <p>Run air login again to start a new request.</p>
      </main>
    );
  const device = parsed.data;
  const login = verifySession(
    (await cookies()).get(SESSION_COOKIE)?.value,
    sessionSecret(),
  );
  if (!login)
    return (
      <main className="sign-in">
        <h1>Sign in to AIR CLI</h1>
        <p>
          Sign in with GitHub, then return to this page to approve your
          terminal.
        </p>
        <a className="button" href="/auth/github">
          Sign in with GitHub
        </a>
      </main>
    );
  if (query.approved === "1")
    return (
      <main className="sign-in">
        <h1>CLI sign-in approved</h1>
        <p>Return to your terminal. You can close this page.</p>
      </main>
    );
  if (query.ended === "1")
    return (
      <main className="sign-in">
        <h1>CLI request ended</h1>
        <p>
          Check your terminal. If sign-in did not finish, run air login again.
        </p>
      </main>
    );
  const [request] = await getDb()
    .select()
    .from(cliLogins)
    .where(and(eq(cliLogins.id, device), gt(cliLogins.expiresAt, new Date())));
  if (!request)
    return (
      <main className="sign-in">
        <h1>CLI sign-in expired</h1>
        <p>Run air login again to start a new request.</p>
      </main>
    );
  async function approve() {
    "use server";
    const actor = await requireUser();
    const approved = await getDb()
      .update(cliLogins)
      .set({ login: actor })
      .where(
        and(
          eq(cliLogins.id, device),
          gt(cliLogins.expiresAt, new Date()),
          isNull(cliLogins.login),
        ),
      )
      .returning({ id: cliLogins.id });
    redirect(
      `/auth/cli?device=${device}&${approved.length ? "approved" : "ended"}=1`,
    );
  }
  return (
    <main className="sign-in">
      <h1>Approve AIR CLI sign-in</h1>
      <p>
        Your terminal will sign in as {login} until it goes unused for 30 days.
        Approve only if you started air login.
      </p>
      <p className="mono" style={{ overflowWrap: "anywhere" }}>
        Request {device}
      </p>
      <form action={approve}>
        <button className="button" type="submit">
          Approve CLI sign-in
        </button>
      </form>
    </main>
  );
}
