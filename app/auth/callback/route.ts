import { type NextRequest, NextResponse } from "next/server";
import { ADMIN_ORG } from "../../../agent/lib/config";
import {
  SESSION_COOKIE,
  STATE_COOKIE,
  sessionCookieOptions,
  sessionSecret,
  signSession,
} from "../../_lib/session";

const github = (path: string, token: string) =>
  fetch(`https://api.github.com${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
    signal: AbortSignal.timeout(10_000),
  });

/**
 * The person's GitHub login when they are an active member of the admin's
 * organization, else null. The admin keeps no GitHub token.
 */
async function memberLogin(token: string): Promise<string | null> {
  const user = await github("/user", token);
  if (!user.ok) throw new Error(`GitHub /user returned ${user.status}.`);
  const { login } = (await user.json()) as { login: string };
  const membership = await github(`/user/memberships/orgs/${ADMIN_ORG}`, token);
  if (!membership.ok) return null;
  const { state } = (await membership.json()) as { state: string };
  return state === "active" ? login : null;
}

async function accessToken(code: string, redirectUri: string) {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json" },
    body: new URLSearchParams({
      client_id: process.env.GITHUB_OAUTH_CLIENT_ID?.trim() ?? "",
      client_secret: process.env.GITHUB_OAUTH_CLIENT_SECRET?.trim() ?? "",
      code,
      redirect_uri: redirectUri,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await response.json()) as { access_token?: string };
  if (!body.access_token) throw new Error("GitHub returned no access token.");
  return body.access_token;
}

// Finishes GitHub sign-in. Only an active member of the admin's
// organization gets a session.
export async function GET(request: NextRequest) {
  const fail = (error: string) => {
    const response = NextResponse.redirect(
      new URL(`/sign-in?error=${error}`, request.url),
    );
    response.cookies.delete({ name: STATE_COOKIE, path: "/auth" });
    return response;
  };
  const secret = sessionSecret();
  if (!secret || !ADMIN_ORG) return fail("not-configured");
  const code = request.nextUrl.searchParams.get("code");
  const state = request.nextUrl.searchParams.get("state");
  if (!code || !state || state !== request.cookies.get(STATE_COOKIE)?.value) {
    return fail("expired");
  }
  let login: string | null;
  try {
    const token = await accessToken(
      code,
      new URL("/auth/callback", request.url).toString(),
    );
    login = await memberLogin(token);
  } catch (error) {
    console.warn("GitHub sign-in failed", { error });
    return fail("github");
  }
  if (!login) return fail("not-member");
  const response = NextResponse.redirect(new URL("/", request.url));
  response.cookies.delete({ name: STATE_COOKIE, path: "/auth" });
  response.cookies.set(
    SESSION_COOKIE,
    signSession(login, secret),
    sessionCookieOptions,
  );
  return response;
}
