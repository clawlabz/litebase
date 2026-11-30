import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { queryOne } from "@/lib/db";
import { publicProject } from "@/lib/project-view";
import { stopProjectContainers } from "@/lib/docker";
import type { ApiResponse, Project, PublicProject } from "@/lib/types";

// ---------------------------------------------------------------------------
// POST /api/studio/projects/[id]/pause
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

    if (project.status !== "active") {
      return NextResponse.json(
        { success: false, error: "Only an active project can be paused" } satisfies ApiResponse,
        { status: 400 },
      );
    }

    // Stop containers
    // Throws unless both services are really stopped.
    await stopProjectContainers(project.name);

    // Update status
    const updated = await queryOne<Project>(
      "UPDATE projects SET status = 'paused', updated_at = now() WHERE id = $1 RETURNING *",
      [id],
    );

    return NextResponse.json(
      { success: true, data: updated ? publicProject(updated) : null } satisfies ApiResponse<PublicProject | null>,
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to pause project";
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status: 500 },
    );
  }
}

export const POST = withAccess("admin", handlePOST);
