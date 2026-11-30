import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createLoginLimiter } from "@/lib/login-limit";
import {
  encodeSession,
  safeEqual,
  SESSION_COOKIE,
  SESSION_MAX_AGE,
  type StudioRole,
} from "@/lib/session";

// The demo account is off unless LITEBASE_DEMO_PASSWORD is set.
const DEMO_USERNAME = process.env.LITEBASE_DEMO_USERNAME ?? "demo";

const limiter = createLoginLimiter();

export async function POST(request: Request) {
  const body = (await request.json().catch(() => null)) as {
    username?: unknown;
    password?: unknown;
  } | null;
  const username = typeof body?.username === "string" ? body.username : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!password) {
    return NextResponse.json({ error: "Password is required" }, { status: 401 });
  }

  const studioPassword = process.env.STUDIO_PASSWORD;
  if (!studioPassword) {
    return NextResponse.json(
      { error: "Studio is not configured" },
      { status: 503 },
    );
  }

  // The last address is the one added by our own reverse proxy; earlier ones
  // can be made up by the client.
  const client =
    request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || "unknown";
  if (!limiter.allow(client)) {
    return NextResponse.json(
      { error: "Too many attempts. Try again in 15 minutes." },
      { status: 429, headers: { "Retry-After": "900" } },
    );
  }

  const demoPassword = process.env.LITEBASE_DEMO_PASSWORD;
  let role: StudioRole | null = null;
  // The administrator is checked first, so a shared password cannot lock them out.
  if (safeEqual(password, studioPassword)) role = "admin";
  else if (demoPassword && username === DEMO_USERNAME && safeEqual(password, demoPassword)) {
    role = "viewer";
  }
  if (!role) {
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }
  limiter.succeeded(client);

  (await cookies()).set(SESSION_COOKIE, encodeSession(role), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: SESSION_MAX_AGE,
    path: "/",
  });
  return NextResponse.json({ success: true, role });
}
