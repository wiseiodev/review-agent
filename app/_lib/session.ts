import { createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "admin_session";
export const STATE_COOKIE = "admin_oauth_state";
export const SESSION_MAX_AGE_S = 12 * 60 * 60;

// `next dev` signs in as this login without GitHub (app/auth/github/route.ts).
// A deployment never runs in development mode.
export const LOCAL_LOGIN = "local-dev";
export const isDevelopment = () => process.env.NODE_ENV === "development";

/** The cookie signing key, or null when the deployment has none. */
export function sessionSecret(): string | null {
  const secret = process.env.ADMIN_SESSION_SECRET?.trim();
  if (secret && secret.length >= 32) return secret;
  return isDevelopment() ? "local-development-only-session-secret" : null;
}

const mac = (payload: string, secret: string) =>
  createHmac("sha256", secret).update(payload).digest("base64url");

/** A session cookie value for a GitHub login, valid for 12 hours. */
export function signSession(
  login: string,
  secret: string,
  now = Date.now(),
): string {
  const payload = Buffer.from(
    JSON.stringify({ login, exp: now + SESSION_MAX_AGE_S * 1000 }),
  ).toString("base64url");
  return `${payload}.${mac(payload, secret)}`;
}

/** The signed-in login, or null for a missing, forged, or expired cookie. */
export function verifySession(
  value: string | undefined,
  secret: string | null,
  now = Date.now(),
): string | null {
  if (!value || !secret) return null;
  const [payload, signature, extra] = value.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(mac(payload, secret));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }
  try {
    const { login, exp } = JSON.parse(
      Buffer.from(payload, "base64url").toString(),
    ) as { login?: unknown; exp?: unknown };
    return typeof login === "string" && typeof exp === "number" && exp > now
      ? login
      : null;
  } catch {
    return null;
  }
}

export const sessionCookieOptions = {
  httpOnly: true,
  secure: !isDevelopment(),
  sameSite: "lax",
  path: "/",
  maxAge: SESSION_MAX_AGE_S,
} as const;
