import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { getGlobalSmtpConfig, setGlobalConfig } from "@/lib/global-config";
import type { ApiResponse, SmtpConfig } from "@/lib/types";

// ---------------------------------------------------------------------------
// GET /api/studio/settings/email — read global SMTP config
// ---------------------------------------------------------------------------

async function handleGET() {
  try {
    const config = await getGlobalSmtpConfig();

    // Mask password
    const masked: SmtpConfig = {
      ...config,
      smtp_pass: config.smtp_pass
        ? config.smtp_pass.length <= 4
          ? "****"
          : "*".repeat(config.smtp_pass.length - 4) + config.smtp_pass.slice(-4)
        : null,
    };

    return NextResponse.json(
      { success: true, data: masked } satisfies ApiResponse<SmtpConfig>,
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to read email settings";
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status: 500 },
    );
  }
}

// ---------------------------------------------------------------------------
// PUT /api/studio/settings/email — save global SMTP config
// ---------------------------------------------------------------------------

async function handlePUT(request: Request) {

  try {
    const body = (await request.json()) as Partial<SmtpConfig>;

    const entries: Record<string, string | null> = {
      smtp_host: body.smtp_host ?? null,
      smtp_port: body.smtp_port != null ? String(body.smtp_port) : null,
      smtp_user: body.smtp_user ?? null,
      smtp_from: body.smtp_from ?? null,
      smtp_from_name: body.smtp_from_name ?? null,
    };

    // Only update password if explicitly provided (not a masked value)
    if (body.smtp_pass !== undefined && !body.smtp_pass?.startsWith("****")) {
      entries.smtp_pass = body.smtp_pass || null;
    }

    await setGlobalConfig(entries);

    return NextResponse.json({ success: true } satisfies ApiResponse);
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to save email settings";
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status: 500 },
    );
  }
}

export const GET = withAccess("admin", handleGET);

export const PUT = withAccess("admin", handlePUT);
