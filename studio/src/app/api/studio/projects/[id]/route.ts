import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { queryOne } from "@/lib/db";
import { describeProject } from "@/lib/describe-project";
import { publicProject } from "@/lib/project-view";
import { deleteProject, errorResponse } from "@/lib/projects";
import type {
  ApiResponse,
  Project,
  ProjectWithStats,
  PublicProject,
  UpdateProjectRequest,
} from "@/lib/types";

// ---------------------------------------------------------------------------
// GET /api/studio/projects/[id]
// ---------------------------------------------------------------------------

async function handleGET(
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

    const enriched = await describeProject(project);

    return NextResponse.json(
      { success: true, data: enriched } satisfies ApiResponse<ProjectWithStats>,
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to get project";
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status: 500 },
    );
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/studio/projects/[id]
// ---------------------------------------------------------------------------

async function handlePATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = (await request.json()) as UpdateProjectRequest;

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

    const updates: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (body.display_name !== undefined) {
      updates.push(`display_name = $${paramIndex++}`);
      values.push(body.display_name.trim());
    }

    if (updates.length === 0) {
      return NextResponse.json(
        { success: false, error: "No fields to update" } satisfies ApiResponse,
        { status: 400 },
      );
    }

    updates.push(`updated_at = now()`);
    values.push(id);

    const updated = await queryOne<Project>(
      `UPDATE projects SET ${updates.join(", ")} WHERE id = $${paramIndex} RETURNING *`,
      values,
    );

    return NextResponse.json(
      { success: true, data: updated ? publicProject(updated) : null } satisfies ApiResponse<PublicProject | null>,
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to update project";
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status: 500 },
    );
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/studio/projects/[id]
// ---------------------------------------------------------------------------

async function handleDELETE(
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

    await deleteProject(project);

    return NextResponse.json(
      { success: true } satisfies ApiResponse,
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to delete project");
  }
}

export const GET = withAccess("demo", handleGET);

export const PATCH = withAccess("admin", handlePATCH);

export const DELETE = withAccess("admin", handleDELETE);
