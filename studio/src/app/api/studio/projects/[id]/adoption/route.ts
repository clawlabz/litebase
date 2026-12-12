import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { releaseProject } from "@/lib/adopt";
import { queryOne } from "@/lib/db";
import { errorResponse, ProjectError } from "@/lib/projects";
import type { ApiResponse, Project } from "@/lib/types";

// ---------------------------------------------------------------------------
// DELETE /api/studio/projects/[id]/adoption — stop watching an adopted project
// ---------------------------------------------------------------------------

async function handleDELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const project = await queryOne<Project>("SELECT * FROM projects WHERE id = $1", [id]);
    if (!project) throw new ProjectError("Project not found", 404);
    await releaseProject(project);
    return NextResponse.json({ success: true } satisfies ApiResponse);
  } catch (error: unknown) {
    return errorResponse(error, "Failed to release the project");
  }
}

export const DELETE = withAccess("admin", handleDELETE);
