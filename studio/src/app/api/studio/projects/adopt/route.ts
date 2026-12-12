import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { adoptProject } from "@/lib/adopt";
import { errorResponse, ProjectError, validateProjectName } from "@/lib/projects";
import type { AdoptionReport, AdoptProjectRequest, ApiResponse } from "@/lib/types";

// ---------------------------------------------------------------------------
// POST /api/studio/projects/adopt — watch over a project that already runs
// ---------------------------------------------------------------------------

async function handlePOST(request: Request) {
  try {
    const body = (await request.json()) as AdoptProjectRequest;
    const nameError = validateProjectName(body.name);
    if (nameError) throw new ProjectError(nameError, 400);
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!displayName) throw new ProjectError("Display name is required", 400);

    const report = await adoptProject({ ...body, displayName });
    return NextResponse.json(
      { success: true, data: report } satisfies ApiResponse<AdoptionReport>,
      { status: body.dryRun ? 200 : 201 },
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to adopt the project");
  }
}

export const POST = withAccess("admin", handlePOST);
