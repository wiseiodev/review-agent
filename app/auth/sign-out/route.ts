import { type NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "../../_lib/session";

export function POST(request: NextRequest) {
  const response = NextResponse.redirect(new URL("/sign-in", request.url), 303);
  response.cookies.delete(SESSION_COOKIE);
  return response;
}
