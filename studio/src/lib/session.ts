import crypto from "node:crypto";

export type StudioRole = "admin" | "viewer";

export const SESSION_COOKIE = "litebase_session";
export const SESSION_MAX_AGE = 60 * 60 * 12; // 12 hours, in seconds

interface SessionPayload {
  readonly role: StudioRole;
  readonly exp: number; // Unix seconds
}

// Cookie format: base64url(payload) + "." + hex(HMAC-SHA256). Without a
// password nothing can be signed or verified: access fails closed.
function sign(body: string): string | null {
  const secret = process.env.STUDIO_PASSWORD;
  if (!secret) return null;
  return crypto
    .createHmac("sha256", `litebase-session-v2:${secret}`)
    .update(body)
    .digest("hex");
}

/** Compares without leaking length or content through timing. */
export function safeEqual(a: string, b: string): boolean {
  const digest = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
}

export function encodeSession(
  role: StudioRole,
  now = Math.floor(Date.now() / 1000),
): string {
  const payload: SessionPayload = { role, exp: now + SESSION_MAX_AGE };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = sign(body);
  if (!signature) throw new Error("STUDIO_PASSWORD is not configured");
  return `${body}.${signature}`;
}

/** The role in a valid, unexpired session, or null. Never a default role. */
export function readSession(
  raw: string | undefined,
  now = Math.floor(Date.now() / 1000),
): StudioRole | null {
  if (!raw) return null;
  const [body, signature, extra] = raw.split(".");
  if (!body || !signature || extra !== undefined) return null;
  const expected = sign(body);
  if (!expected || !safeEqual(expected, signature)) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(body, "base64url").toString("utf8"),
    ) as Partial<SessionPayload>;
    if (typeof payload.exp !== "number" || payload.exp <= now) return null;
    return payload.role === "admin" || payload.role === "viewer"
      ? payload.role
      : null;
  } catch {
    return null;
  }
}
