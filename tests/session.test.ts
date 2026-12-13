import { describe, expect, it } from "vitest";
import { signSession, verifySession } from "../app/_lib/session";

const secret = "s".repeat(32);
const now = Date.UTC(2026, 10, 3, 12);

describe("admin session cookie", () => {
  it("reads back the login it signed", () => {
    expect(verifySession(signSession("casey", secret, now), secret, now)).toBe(
      "casey",
    );
  });

  it("refuses an expired, forged, or unsigned cookie", () => {
    const cookie = signSession("casey", secret, now);
    expect(verifySession(cookie, secret, now + 12 * 60 * 60 * 1000)).toBeNull();
    expect(verifySession(cookie, "t".repeat(32), now)).toBeNull();
    const [, signature] = cookie.split(".");
    const forged = Buffer.from(
      JSON.stringify({ login: "someone-else", exp: now + 1000 }),
    ).toString("base64url");
    expect(verifySession(`${forged}.${signature}`, secret, now)).toBeNull();
    expect(verifySession(cookie.split(".")[0], secret, now)).toBeNull();
    expect(verifySession(`${cookie}.extra`, secret, now)).toBeNull();
  });

  it("refuses every cookie when the deployment has no secret", () => {
    expect(
      verifySession(signSession("casey", secret, now), null, now),
    ).toBeNull();
  });
});
