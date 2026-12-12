// Environment variables for a project's GoTrue and PostgREST containers.
import { projectRoles, type DbPasswords } from "@/lib/provision";
import type { AuthProviders, SmsHook, SmtpConfig } from "@/lib/types";

export interface ServiceConfig {
  readonly id: string;
  readonly name: string;
  readonly dbName: string;
  /** Null for older projects, which still use the shared account. */
  readonly passwords: (DbPasswords & { readonly storage: string | null }) | null;
  readonly jwtSecret: string;
  readonly anonKey: string;
  readonly serviceRoleKey: string;
  readonly gotruePort: number;
  readonly postgrestPort: number;
  readonly gotrueUrl: string;
  /** Null without a gateway. */
  readonly gatewayPort: number | null;
  readonly publicUrl: string | null;
  readonly siteUrl: string | null;
  readonly enableSignup: boolean;
  readonly autoconfirm: boolean;
  readonly jwtExpiry: number;
  readonly redirectUrls: readonly string[];
  readonly providers: AuthProviders;
  readonly smsHook: SmsHook | null;
  readonly smtp: SmtpConfig | null;
  /** Subjects of the templates edited in Studio, by GoTrue template name. */
  readonly templateSubjects: Readonly<Record<string, string>>;
}

export type Env = Readonly<Record<string, string>>;

function dbUrl(config: ServiceConfig, service: "auth" | "rest" | "storage"): string {
  const user = config.passwords
    ? projectRoles(config.name)[service]
    : (process.env.PG_USER ?? "postgres");
  const password = config.passwords
    ? config.passwords[service]
    : (process.env.PG_PASSWORD ?? "postgres");
  if (!password) throw new Error(`The project has no ${service} account`);
  // Containers may reach PostgreSQL at a different address than Studio does.
  const host = process.env.SERVICE_PG_HOST ?? process.env.PG_HOST ?? "localhost";
  const port = process.env.SERVICE_PG_PORT ?? process.env.PG_PORT ?? "5432";
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${config.dbName}`;
}

/** Settings managed in Studio. Saving settings must not touch anything else. */
export function gotrueSettingsEnv(config: ServiceConfig): Env {
  const env: Record<string, string> = {
    GOTRUE_JWT_EXP: String(config.jwtExpiry),
    GOTRUE_DISABLE_SIGNUP: String(!config.enableSignup),
    GOTRUE_MAILER_AUTOCONFIRM: String(config.autoconfirm),
  };
  if (config.gatewayPort !== null) {
    env.API_EXTERNAL_URL = config.gotrueUrl;
    // Set by the gateway. Without it, all visitors would share one rate limit.
    env.GOTRUE_RATE_LIMIT_HEADER = "X-Client-Address";
    env.GOTRUE_CORS_ALLOWED_HEADERS = "apikey,x-supabase-api-version";
    // GoTrue builds links in emails from the host only and drops /auth/v1.
    const verify = `${new URL(config.gotrueUrl).pathname.replace(/\/$/, "")}/verify`;
    for (const type of ["CONFIRMATION", "RECOVERY", "INVITE", "EMAIL_CHANGE"]) {
      env[`GOTRUE_MAILER_URLPATHS_${type}`] = verify;
    }
  }
  if (config.smsHook) {
    env.GOTRUE_EXTERNAL_PHONE_ENABLED = String(config.smsHook.enabled);
    env.GOTRUE_HOOK_SEND_SMS_ENABLED = String(config.smsHook.enabled);
    env.GOTRUE_HOOK_SEND_SMS_URI = config.smsHook.url;
    env.GOTRUE_HOOK_SEND_SMS_SECRETS = config.smsHook.secret;
  }
  if (config.siteUrl) env.GOTRUE_SITE_URL = config.siteUrl;
  if (config.redirectUrls.length > 0) {
    env.GOTRUE_URI_ALLOW_LIST = config.redirectUrls.join(",");
  }
  if (config.smtp?.smtp_host) {
    env.GOTRUE_SMTP_HOST = config.smtp.smtp_host;
    env.GOTRUE_SMTP_PORT = String(config.smtp.smtp_port ?? 587);
    env.GOTRUE_SMTP_USER = config.smtp.smtp_user ?? "";
    env.GOTRUE_SMTP_PASS = config.smtp.smtp_pass ?? "";
    if (config.smtp.smtp_from) env.GOTRUE_SMTP_ADMIN_EMAIL = config.smtp.smtp_from;
    if (config.smtp.smtp_from_name) env.GOTRUE_SMTP_SENDER_NAME = config.smtp.smtp_from_name;
  }
  for (const [name, provider] of Object.entries(config.providers)) {
    const prefix = `GOTRUE_EXTERNAL_${name.toUpperCase()}`;
    env[`${prefix}_ENABLED`] = String(provider.enabled);
    env[`${prefix}_CLIENT_ID`] = provider.client_id;
    env[`${prefix}_SECRET`] = provider.secret;
    env[`${prefix}_REDIRECT_URI`] = `${config.gotrueUrl.replace(/\/$/, "")}/callback`;
  }
  // GoTrue downloads templates when it sends an email.
  const studio = process.env.LITEBASE_TEMPLATE_BASE_URL?.replace(/\/$/, "");
  if (studio) {
    for (const [type, subject] of Object.entries(config.templateSubjects)) {
      env[`GOTRUE_MAILER_TEMPLATES_${type.toUpperCase()}`] =
        `${studio}/api/public/email-templates/${config.id}/${type}`;
      env[`GOTRUE_MAILER_SUBJECTS_${type.toUpperCase()}`] = subject;
    }
  }
  return env;
}

/** The mail server from Studio's own environment (SMTP_HOST and so on). */
function defaultSmtp(): SmtpConfig | null {
  const host = process.env.SMTP_HOST;
  if (!host) return null;
  return {
    smtp_host: host,
    smtp_port: Number(process.env.SMTP_PORT || 587),
    smtp_user: process.env.SMTP_USER || null,
    smtp_pass: process.env.SMTP_PASS || null,
    smtp_from: process.env.SMTP_FROM || null,
    smtp_from_name: process.env.SMTP_FROM_NAME || null,
  };
}

/** A new container's full environment. */
export function gotrueEnv(config: ServiceConfig): Env {
  // Only for new containers: when settings change, this could replace a mail
  // server that was set by hand.
  const smtp = config.smtp?.smtp_host ? config.smtp : defaultSmtp();
  return {
    GOTRUE_API_HOST: "0.0.0.0",
    PORT: "9999",
    API_EXTERNAL_URL: config.gotrueUrl,
    GOTRUE_DB_DRIVER: "postgres",
    GOTRUE_DB_DATABASE_URL: `${dbUrl(config, "auth")}?search_path=auth`,
    GOTRUE_JWT_SECRET: config.jwtSecret,
    GOTRUE_JWT_AUD: "authenticated",
    GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
    GOTRUE_JWT_ADMIN_ROLES: "service_role",
    GOTRUE_SITE_URL: process.env.GOTRUE_SITE_URL ?? "http://localhost:3000",
    GOTRUE_EXTERNAL_EMAIL_ENABLED: "true",
    GOTRUE_MAILER_SECURE_EMAIL_CHANGE_ENABLED: "true",
    GOTRUE_MAILER_OTP_LENGTH: "6",
    GOTRUE_MAILER_OTP_EXP: "600",
    ...gotrueSettingsEnv({ ...config, smtp }),
  };
}

export function postgrestEnv(config: ServiceConfig): Env {
  return {
    PGRST_DB_URI: dbUrl(config, "rest"),
    PGRST_JWT_SECRET: config.jwtSecret,
    PGRST_DB_ANON_ROLE: "anon",
    // New projects have no storage or graphql_public schema.
    PGRST_DB_SCHEMAS: config.passwords ? "public" : "public,storage,graphql_public",
    PGRST_DB_EXTRA_SEARCH_PATH: "public",
  };
}

export function storageEnv(config: ServiceConfig): Env {
  return {
    ANON_KEY: config.anonKey,
    SERVICE_KEY: config.serviceRoleKey,
    AUTH_JWT_SECRET: config.jwtSecret,
    DATABASE_URL: dbUrl(config, "storage"),
    // LiteBase creates the accounts. This one cannot.
    DB_INSTALL_ROLES: "false",
    FILE_SIZE_LIMIT: "52428800",
    STORAGE_BACKEND: "file",
    FILE_STORAGE_BACKEND_PATH: "/var/lib/storage",
    TENANT_ID: config.name,
    REGION: "local",
    GLOBAL_S3_BUCKET: config.name,
    ENABLE_IMAGE_TRANSFORMATION: "false",
  };
}

export const toEnvList = (env: Env): string[] =>
  Object.entries(env).map(([key, value]) => {
    if (/[\r\n\0]/.test(value)) throw new Error(`${key} must be a single line`);
    return `${key}=${value}`;
  });

/** Keeps everything already set, including settings added by hand. */
export function mergeEnvList(current: readonly string[], changes: Env): string[] {
  const kept = current.filter((line) => !((line.split("=", 1)[0] ?? "") in changes));
  return [...kept, ...toEnvList(changes)];
}
