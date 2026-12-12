// Checks a change to the sign-in settings. A bad value changes nothing.
import { cleanUrl, ProjectError } from "@/lib/projects";
import type {
  AuthProvider,
  AuthProviderName,
  AuthProviders,
  SmsHook,
  UpdateAuthSettingsRequest,
} from "@/lib/types";

export type AuthColumn =
  | "site_url"
  | "auth_providers"
  | "auth_sms_hook"
  | "auth_enable_signup"
  | "auth_autoconfirm"
  | "auth_jwt_expiry"
  | "auth_redirect_urls"
  | "smtp_host"
  | "smtp_port"
  | "smtp_user"
  | "smtp_pass"
  | "smtp_from"
  | "smtp_from_name";

const bad = (message: string) => new ProjectError(message, 400);

// Settings become environment variables, which hold one line each.
const singleLine = (value: unknown): value is string =>
  typeof value === "string" && !/[\r\n\0]/.test(value);

function readProviders(
  input: NonNullable<UpdateAuthSettingsRequest["auth_providers"]>,
  saved: AuthProviders,
): AuthProviders {
  const result: Partial<Record<AuthProviderName, AuthProvider>> = { ...saved };
  for (const [name, provider] of Object.entries(input)) {
    if (name !== "google" && name !== "apple") {
      throw bad(`Unknown sign-in provider: ${name}`);
    }
    if (typeof provider?.enabled !== "boolean" || !singleLine(provider.client_id)) {
      throw bad(`${name}: enabled and client_id are required`);
    }
    if (provider.secret !== undefined && !singleLine(provider.secret)) {
      throw bad(`${name}: the secret must be a single line`);
    }
    const clientId = provider.client_id.trim();
    const secret = provider.secret || saved[name]?.secret || "";
    if (provider.enabled && (!clientId || !secret)) {
      throw bad(`${name}: add the client ID and secret before turning it on`);
    }
    result[name] = { enabled: provider.enabled, client_id: clientId, secret };
  }
  return result;
}

/** GoTrue signs each request with this secret, so the receiver can check it. */
function readSmsHook(
  input: NonNullable<UpdateAuthSettingsRequest["auth_sms_hook"]>,
  saved: SmsHook | null,
): SmsHook {
  if (typeof input?.enabled !== "boolean" || !singleLine(input.url)) {
    throw bad("Text messages: enabled and url are required");
  }
  const url = cleanUrl(input.url, "The text message address") ?? "";
  if (url && !url.startsWith("https://")) throw bad("The text message address must use https");
  let secret = input.secret || saved?.secret || "";
  if (secret && !secret.startsWith("v1,")) secret = `v1,${secret}`;
  if (secret && !/^v1,whsec_[A-Za-z0-9+/]{32,}={0,2}$/.test(secret)) {
    throw bad("The text message secret must look like v1,whsec_ followed by base64 text");
  }
  if (input.enabled && (!url || !secret)) {
    throw bad("Add the address and secret before turning text messages on");
  }
  return { enabled: input.enabled, url, secret };
}

export function readAuthChanges(
  body: UpdateAuthSettingsRequest,
  savedProviders: AuthProviders,
  savedSmsHook: SmsHook | null = null,
): Map<AuthColumn, unknown> {
  const changes = new Map<AuthColumn, unknown>();

  for (const key of ["auth_enable_signup", "auth_autoconfirm"] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== "boolean") throw bad(`${key} must be true or false`);
    changes.set(key, body[key]);
  }

  if (body.auth_jwt_expiry !== undefined) {
    const seconds = body.auth_jwt_expiry;
    if (!Number.isInteger(seconds) || seconds < 60 || seconds > 604800) {
      throw bad("JWT expiry must be between 60 and 604800 seconds");
    }
    changes.set("auth_jwt_expiry", seconds);
  }

  if (body.auth_redirect_urls !== undefined) {
    const urls: unknown = body.auth_redirect_urls;
    // GoTrue separates entries with commas. App links such as myapp://callback are fine.
    const valid =
      Array.isArray(urls) &&
      urls.every((u) => typeof u === "string" && /^[a-z][a-z0-9+.-]*:\/\/[^\s,]+$/i.test(u));
    if (!valid) {
      throw bad("Each redirect URL must be a full address without spaces or commas");
    }
    changes.set("auth_redirect_urls", urls);
  }

  if (body.site_url !== undefined) {
    changes.set("site_url", cleanUrl(body.site_url, "Site URL"));
  }

  if (body.smtp_port !== undefined) {
    const port = body.smtp_port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw bad("SMTP port is not valid");
    }
    changes.set("smtp_port", port);
  }

  for (const key of ["smtp_host", "smtp_user", "smtp_pass", "smtp_from", "smtp_from_name"] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (!singleLine(value)) throw bad(`${key} must be a single line of text`);
    changes.set(key, value || null);
  }

  if (body.auth_providers !== undefined) {
    const providers = readProviders(body.auth_providers, savedProviders);
    changes.set("auth_providers", JSON.stringify(providers));
  }

  if (body.auth_sms_hook !== undefined) {
    changes.set("auth_sms_hook", JSON.stringify(readSmsHook(body.auth_sms_hook, savedSmsHook)));
  }

  return changes;
}
