import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { queryOne, createProjectPool } from "@/lib/db";
import { getContainerStatus } from "@/lib/docker";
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

    // Container status
    const gotrueStatus = project.gotrue_container_id
      ? await getContainerStatus(project.gotrue_container_id)
      : ("not_found" as const);
    const postgrestStatus = project.postgrest_container_id
      ? await getContainerStatus(project.postgrest_container_id)
      : ("not_found" as const);

    // DB stats
    let tableCount = 0;
    let userCount = 0;
    let dbSize = "0 bytes";

    try {
      const pool = createProjectPool(project.database_name);
      try {
        const tables = await pool.query(
          "SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = 'public'",
        );
        tableCount = (tables.rows[0] as { cnt: number }).cnt;

        const users = await pool.query(
          "SELECT COUNT(*)::int AS cnt FROM auth.users",
        );
        userCount = (users.rows[0] as { cnt: number }).cnt;

        const size = await pool.query(
          "SELECT pg_size_pretty(pg_database_size(current_database())) AS size",
        );
        dbSize = (size.rows[0] as { size: string }).size;
      } finally {
        await pool.end();
      }
    } catch {
      // DB might not exist yet
    }

    const enriched: ProjectWithStats = {
      ...publicProject(project),
      table_count: tableCount,
      user_count: userCount,
      db_size: dbSize,
      gotrue_status: gotrueStatus,
      postgrest_status: postgrestStatus,
    };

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
