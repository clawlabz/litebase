import { query, queryOne } from "@/lib/db";
import type { SmtpConfig } from "@/lib/types";

export type { SmtpConfig };

const SMTP_KEYS = [
  "smtp_host",
  "smtp_port",
  "smtp_user",
  "smtp_pass",
  "smtp_from",
  "smtp_from_name",
] as const;

// ---------------------------------------------------------------------------
// Read all SMTP keys from global_config
// ---------------------------------------------------------------------------

export async function getGlobalSmtpConfig(): Promise<SmtpConfig> {
  const result = await query<{ key: string; value: string | null }>(
    `SELECT key, value FROM litebase.global_config WHERE key = ANY($1)`,
    [SMTP_KEYS as unknown as string[]],
  );

  const map = new Map(result.rows.map((r) => [r.key, r.value]));

  return {
    smtp_host: map.get("smtp_host") ?? null,
    smtp_port: map.has("smtp_port") ? Number(map.get("smtp_port")) : 587,
    smtp_user: map.get("smtp_user") ?? null,
    smtp_pass: map.get("smtp_pass") ?? null,
    smtp_from: map.get("smtp_from") ?? null,
    smtp_from_name: map.get("smtp_from_name") ?? null,
  };
}

// ---------------------------------------------------------------------------
// Write one or more SMTP keys to global_config (upsert)
// ---------------------------------------------------------------------------

export async function setGlobalConfig(entries: Record<string, string | null>): Promise<void> {
  for (const [key, value] of Object.entries(entries)) {
    if (value === null || value === "") {
      await queryOne(
        `DELETE FROM litebase.global_config WHERE key = $1`,
        [key],
      );
    } else {
      await queryOne(
        `INSERT INTO litebase.global_config (key, value, updated_at)
         VALUES ($1, $2, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, value],
      );
    }
  }
}
