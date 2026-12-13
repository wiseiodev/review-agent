import { type NextRequest, NextResponse } from "next/server";
import {
  SESSION_COOKIE,
  sessionSecret,
  verifySession,
} from "./app/_lib/session";

// Every admin page and server action needs a signed-in member of the
// admin's GitHub organization. The agent's /eve routes keep their own
// channel auth, and withEve routes them to the agent service.
export function proxy(request: NextRequest) {
  const value = request.cookies.get(SESSION_COOKIE)?.value;
  if (verifySession(value, sessionSecret())) return NextResponse.next();
  if (request.method === "GET" || request.method === "HEAD") {
    return NextResponse.redirect(new URL("/sign-in", request.url));
  }
  return new NextResponse("Sign in to continue.", { status: 401 });
}

export const config = {
  matcher: ["/((?!sign-in|auth/|eve/|_next/|favicon.ico).*)"],
};
