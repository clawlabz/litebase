import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { errorResponse } from "@/lib/projects";
import { setTemplate } from "@/lib/template-store";
import {
  EMAIL_TEMPLATE_TYPES,
  type EmailTemplate,
  type EmailTemplateType,
} from "@/lib/email-templates";
import type { ApiResponse } from "@/lib/types";

// ---------------------------------------------------------------------------
// PATCH /api/studio/projects/[id]/auth/templates/[type]
// Upsert a custom email template
// ---------------------------------------------------------------------------

async function handlePATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; type: string }> },
) {
  try {
    const { id, type } = await params;

    // Validate type
    if (!EMAIL_TEMPLATE_TYPES.includes(type as EmailTemplateType)) {
      return NextResponse.json(
        {
          success: false,
          error: `Invalid template type: ${type}. Must be one of: ${EMAIL_TEMPLATE_TYPES.join(", ")}`,
        } satisfies ApiResponse,
        { status: 400 },
      );
    }

    const body = (await request.json()) as {
      subject?: string;
      html?: string;
    };

    const { subject, html } = body;
    if (
      typeof subject !== "string" || typeof html !== "string" ||
      !subject || !html || /[\r\n\0]/.test(subject)
    ) {
      return NextResponse.json(
        {
          success: false,
          error: "Both html and a one-line subject are required",
        } satisfies ApiResponse,
        { status: 400 },
      );
    }

    const template: EmailTemplate = { type: type as EmailTemplateType, subject, html };
    await setTemplate(id, template.type, { subject, html });

    return NextResponse.json(
      { success: true, data: template } satisfies ApiResponse<EmailTemplate>,
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to save template");
  }
}

export const PATCH = withAccess("admin", handlePATCH);
