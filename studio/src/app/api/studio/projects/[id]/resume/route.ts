import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { queryOne } from "@/lib/db";
import { publicProject } from "@/lib/project-view";
import { errorResponse, resumeProject } from "@/lib/projects";
import type { ApiResponse, Project, PublicProject } from "@/lib/types";

// ---------------------------------------------------------------------------
// POST /api/studio/projects/[id]/resume
// ---------------------------------------------------------------------------

async function handlePOST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const project = await queryOne<Project>(
      "SELECT * FROM projects WHERE id = $1",
      [id],
    );

    if (!project) {
      return NextResponse.json(
        { success: false, error: "Project not found" } satisfies ApiResponse,
        { status: 404 },
      );
    }

    const updated = await resumeProject(project);

    return NextResponse.json(
      { success: true, data: publicProject(updated) } satisfies ApiResponse<PublicProject>,
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to resume project");
  }
}

export const POST = withAccess("admin", handlePOST);
