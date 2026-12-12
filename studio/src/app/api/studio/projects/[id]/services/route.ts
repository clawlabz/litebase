import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { addServices } from "@/lib/add-services";
import { queryOne } from "@/lib/db";
import { publicProject } from "@/lib/project-view";
import { errorResponse, ProjectError, readServices } from "@/lib/projects";
import type { AddServicesRequest, ApiResponse, Project, PublicProject } from "@/lib/types";

// ---------------------------------------------------------------------------
// POST /api/studio/projects/[id]/services — add storage or a gateway
// ---------------------------------------------------------------------------

async function handlePOST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const services = readServices((await request.json()) as AddServicesRequest);
    const project = await queryOne<Project>("SELECT * FROM projects WHERE id = $1", [id]);
    if (!project) throw new ProjectError("Project not found", 404);
    const updated = await addServices(project, services);
    return NextResponse.json(
      { success: true, data: publicProject(updated) } satisfies ApiResponse<PublicProject>,
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to add services");
  }
}

export const POST = withAccess("admin", handlePOST);
