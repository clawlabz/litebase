import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { adoptedAuthSettings } from "@/lib/adopt";
import { saveAndApply } from "@/lib/auth-settings";
import { readAuthChanges, type AuthColumn } from "@/lib/auth-input";
import { query, queryOne } from "@/lib/db";
import { errorResponse, ProjectError } from "@/lib/projects";
import type {
  ApiResponse,
  AuthProviders,
  AuthSettings,
  Project,
  SmsHook,
  UpdateAuthSettingsRequest,
} from "@/lib/types";

type Context = { params: Promise<{ id: string }> };

type AuthRow = Omit<AuthSettings, "auth_providers" | "auth_sms_hook" | "read_only"> & {
  readonly auth_providers: AuthProviders | null;
  readonly auth_sms_hook: SmsHook | null;
};

// ---------------------------------------------------------------------------
// GET /api/studio/projects/[id]/auth/settings
// ---------------------------------------------------------------------------

async function handleGET(_request: Request, { params }: Context) {
  try {
    const { id } = await params;
    const project = await queryOne<Project>("SELECT * FROM projects WHERE id = $1", [id]);
    if (project?.management === "adopted") {
      return NextResponse.json(
        { success: true, data: await adoptedAuthSettings(project) } satisfies ApiResponse<AuthSettings>,
      );
    }
    const row = await queryOne<AuthRow>(
      `SELECT site_url, auth_providers, auth_sms_hook, auth_enable_signup, auth_autoconfirm,
        auth_jwt_expiry, auth_redirect_urls, smtp_host,
        COALESCE(smtp_port, 587) AS smtp_port, smtp_user, smtp_pass, smtp_from, smtp_from_name
      FROM projects WHERE id = $1`,
      [id],
    );
    if (!row) throw new ProjectError("Project not found", 404);

    // Secrets are write-only: the page only learns whether one is saved.
    const settings: AuthSettings = {
      ...row,
      read_only: false,
      auth_sms_hook: row.auth_sms_hook && {
        enabled: row.auth_sms_hook.enabled,
        url: row.auth_sms_hook.url,
        has_secret: row.auth_sms_hook.secret !== "",
      },
      smtp_pass: row.smtp_pass ? "••••••••" : null,
      auth_providers: Object.fromEntries(
        Object.entries(row.auth_providers ?? {}).map(([name, p]) => [
          name,
          { enabled: p.enabled, client_id: p.client_id, has_secret: p.secret !== "" },
        ]),
      ),
    };
    return NextResponse.json(
      { success: true, data: settings } satisfies ApiResponse<AuthSettings>,
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to get auth settings");
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/studio/projects/[id]/auth/settings
// ---------------------------------------------------------------------------

async function handlePATCH(request: Request, { params }: Context) {
  try {
    const { id } = await params;
    const body = (await request.json()) as UpdateAuthSettingsRequest;
    const saved = await queryOne<Record<AuthColumn, unknown>>(
      "SELECT * FROM projects WHERE id = $1",
      [id],
    );
    if (!saved) throw new ProjectError("Project not found", 404);

    // Checks every value before saving any of them.
    const changes = readAuthChanges(
      body,
      (saved.auth_providers ?? {}) as AuthProviders,
      (saved.auth_sms_hook ?? null) as SmsHook | null,
    );
    if (changes.size === 0) throw new ProjectError("No fields to update", 400);

    const columns = [...changes.keys()];
    const assignments = columns.map((column, i) => `${column} = $${i + 2}`).join(", ");
    const write = async (values: readonly unknown[]) => {
      await query(
        `UPDATE projects SET ${assignments}, updated_at = now() WHERE id = $1`,
        [id, ...values],
      );
    };
    const previous = columns.map((column) =>
      column === "auth_providers"
        ? JSON.stringify(saved[column] ?? {})
        : column === "auth_sms_hook" && saved[column] ? JSON.stringify(saved[column]) : saved[column],
    );

    const applied = await saveAndApply(
      id,
      () => write([...changes.values()]),
      () => write(previous),
    );
    return NextResponse.json(
      { success: true, data: { applied } } satisfies ApiResponse<{ applied: boolean }>,
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to update auth settings");
  }
}

export const GET = withAccess("admin", handleGET);

export const PATCH = withAccess("admin", handlePATCH);
