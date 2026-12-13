import { randomBytes } from "node:crypto";
import { type NextRequest, NextResponse } from "next/server";
import { ADMIN_ORG } from "../../../agent/lib/config";
import {
  isDevelopment,
  LOCAL_LOGIN,
  SESSION_COOKIE,
  STATE_COOKIE,
  sessionCookieOptions,
  sessionSecret,
  signSession,
} from "../../_lib/session";

// Starts GitHub sign-in. read:org lets the callback read the person's
// membership of the admin's organization. `next dev` signs in as local-dev
// without GitHub.
export function GET(request: NextRequest) {
  const secret = sessionSecret();
  const home = new URL("/", request.url);
  if (isDevelopment() && secret) {
    const response = NextResponse.redirect(home);
    response.cookies.set(
      SESSION_COOKIE,
      signSession(LOCAL_LOGIN, secret),
      sessionCookieOptions,
    );
    return response;
  }
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID?.trim();
  if (
    !clientId ||
    !secret ||
    !ADMIN_ORG ||
    !process.env.GITHUB_OAUTH_CLIENT_SECRET
  ) {
    return NextResponse.redirect(
      new URL("/sign-in?error=not-configured", request.url),
    );
  }
  const state = randomBytes(32).toString("base64url");
  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set(
    "redirect_uri",
    new URL("/auth/callback", request.url).toString(),
  );
  authorize.searchParams.set("scope", "read:org");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("allow_signup", "false");
  const response = NextResponse.redirect(authorize);
  response.cookies.set(STATE_COOKIE, state, {
    ...sessionCookieOptions,
    path: "/auth",
    maxAge: 600,
  });
  return response;
}
