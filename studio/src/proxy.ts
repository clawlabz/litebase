import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { readSession, SESSION_COOKIE } from "@/lib/session";

// Only sends signed-out browsers to the login page. Each API handler checks
// access itself (see lib/access.ts), so API requests pass through here.
export function proxy(request: NextRequest) {
  if (readSession(request.cookies.get(SESSION_COOKIE)?.value)) {
    return NextResponse.next();
  }
  return NextResponse.redirect(new URL("/login", request.url));
}

export const config = {
  matcher: [
    "/((?!api/|login$|_next/static/|_next/image|favicon\\.ico$|[a-z-]+\\.svg$).*)",
  ],
};
