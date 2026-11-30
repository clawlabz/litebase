import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { errorResponse } from "@/lib/projects";
import { setTemplate } from "@/lib/template-store";
import {
  DEFAULT_TEMPLATES,
  EMAIL_TEMPLATE_TYPES,
  type EmailTemplate,
  type EmailTemplateType,
} from "@/lib/email-templates";
import type { ApiResponse } from "@/lib/types";

// ---------------------------------------------------------------------------
// POST /api/studio/projects/[id]/auth/templates/[type]/reset
// Delete custom template, reverting to default
// ---------------------------------------------------------------------------

async function handlePOST(
  _request: Request,
  { params }: { params: Promise<{ id: string; type: string }> },
) {
  try {
    const { id, type } = await params;

    if (!EMAIL_TEMPLATE_TYPES.includes(type as EmailTemplateType)) {
      return NextResponse.json(
        {
          success: false,
          error: `Invalid template type: ${type}`,
        } satisfies ApiResponse,
        { status: 400 },
      );
    }

    const templateType = type as EmailTemplateType;
    await setTemplate(id, templateType, null);

    return NextResponse.json(
      {
        success: true,
        data: DEFAULT_TEMPLATES[templateType],
      } satisfies ApiResponse<EmailTemplate>,
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to reset template");
  }
}

export const POST = withAccess("admin", handlePOST);
