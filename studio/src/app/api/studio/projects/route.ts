import { NextResponse } from "next/server";
import { currentRole, DEMO_PROJECT_NAME, withAccess } from "@/lib/access";
import { databaseUrl } from "@/lib/connection";
import { query } from "@/lib/db";
import { describeProject } from "@/lib/describe-project";
import { publicProject } from "@/lib/project-view";
import {
  cleanUrl,
  createProject,
  errorResponse,
  ProjectError,
  readServices,
  validateProjectName,
} from "@/lib/projects";
import type {
  ApiResponse,
  CreatedProject,
  CreateProjectRequest,
  Project,
  ProjectWithStats,
} from "@/lib/types";

// ---------------------------------------------------------------------------
// POST /api/studio/projects — create a project
// ---------------------------------------------------------------------------

async function handlePOST(request: Request) {
  try {
    const body = (await request.json()) as CreateProjectRequest;
    const nameError = validateProjectName(body.name);
    if (nameError) throw new ProjectError(nameError, 400);
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!displayName) throw new ProjectError("Display name is required", 400);

    const project = await createProject({
      name: body.name,
      displayName,
      gotrueUrl: cleanUrl(body.gotrueUrl, "Auth URL"),
      postgrestUrl: cleanUrl(body.postgrestUrl, "API URL"),
      siteUrl: cleanUrl(body.siteUrl, "Site URL"),
      services: readServices(body),
    });
    const created: CreatedProject = {
      ...publicProject(project),
      anon_key: project.anon_key,
      service_role_key: project.service_role_key,
      database_url: databaseUrl(project),
    };
    return NextResponse.json(
      { success: true, data: created } satisfies ApiResponse<CreatedProject>,
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error: unknown) {
    return errorResponse(error, "Failed to create project");
  }
}

// ---------------------------------------------------------------------------
// GET /api/studio/projects — list projects (the demo account sees only its own)
// ---------------------------------------------------------------------------

async function handleGET(request: Request) {
  const role = currentRole(request);
  try {
    const result = await query<Project>(
      role !== "admin"
        ? "SELECT * FROM projects WHERE name = $1 ORDER BY created_at DESC"
        : "SELECT * FROM projects ORDER BY created_at DESC",
      role !== "admin" ? [DEMO_PROJECT_NAME] : [],
    );

    const projects = await Promise.all(result.rows.map(describeProject));

    return NextResponse.json(
      { success: true, data: projects } satisfies ApiResponse<ProjectWithStats[]>,
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to list projects";
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status: 500 },
    );
  }
}

export const POST = withAccess("admin", handlePOST);

export const GET = withAccess("session", handleGET);
