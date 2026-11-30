// Every Studio API handler is wrapped by withAccess. The proxy only redirects
// browsers to the login page; it is not what protects the API.
import { NextResponse } from "next/server";
import { queryOne } from "@/lib/db";
import {
  readSession,
  safeEqual,
  SESSION_COOKIE,
  type StudioRole,
} from "@/lib/session";

export const DEMO_PROJECT_NAME = process.env.LITEBASE_DEMO_PROJECT ?? "demo-app";

const MIN_TOKEN_LENGTH = 32;
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function cookieValue(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

/** Scripts may use a bearer token; browsers use the session cookie. */
export function currentRole(request: Request): StudioRole | null {
  const header = request.headers.get("authorization");
  if (header !== null) {
    const token = process.env.LITEBASE_API_TOKEN ?? "";
    const given = /^Bearer (\S+)$/.exec(header)?.[1];
    return given && token.length >= MIN_TOKEN_LENGTH && safeEqual(given, token)
      ? "admin"
      : null;
  }
  return readSession(cookieValue(request, SESSION_COOKIE));
}

const refuse = (status: number, error: string) =>
  NextResponse.json({ success: false, error }, { status });

/**
 * - "admin": administrators only.
 * - "demo": administrators, or the demo account reading the demo project.
 * - "session": anyone signed in. The handler must filter what it returns.
 */
export type AccessLevel = "admin" | "demo" | "session";

export function withAccess<Args extends [] | [unknown]>(
  level: AccessLevel,
  handler: (request: Request, ...args: Args) => Promise<Response>,
): (request: Request, ...args: Args) => Promise<Response> {
  return async (request, ...args) => {
    const role = currentRole(request);
    if (!role) return refuse(401, "Sign in first");
    if (role !== "admin") {
      const reading = request.method === "GET" || request.method === "HEAD";
      if (level === "admin" || !reading) return refuse(403, "Read-only access");
      if (level === "demo") {
        const context = args[0] as { params: Promise<{ id: string }> };
        const { id } = await context.params;
        const demo = UUID_RE.test(id)
          ? await queryOne<{ id: string }>(
              "SELECT id FROM projects WHERE id = $1 AND name = $2",
              [id, DEMO_PROJECT_NAME],
            ).catch(() => null)
          : null;
        // The same answer for "missing" and "not yours".
        if (!demo) return refuse(404, "Project not found");
      }
    }
    return handler(request, ...args);
  };
}
