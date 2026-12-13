import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, sessionSecret, verifySession } from "./session";

/**
 * The signed-in GitHub login. proxy.ts already turns away a request without a
 * session, so this check guards each page and server action a second time and
 * names the actor for the audit record.
 */
export async function requireUser(): Promise<string> {
  const value = (await cookies()).get(SESSION_COOKIE)?.value;
  const login = verifySession(value, sessionSecret());
  if (!login) redirect("/sign-in");
  return login;
}
