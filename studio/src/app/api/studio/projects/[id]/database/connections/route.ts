import { NextResponse } from "next/server";
import { currentRole, withAccess } from "@/lib/access";
import { databaseUrl } from "@/lib/connection";
import { projectPasswords } from "@/lib/projects";
import { queryOne } from "@/lib/db";
import type { ApiResponse, Project } from "@/lib/types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ConnectionInfo {
  /** One address for supabase-js. Empty without a gateway. */
  readonly public_url: string;
  readonly direct_url: string;
  readonly pooled_url: string;
  readonly api_url: string;
  readonly auth_url: string;
  readonly anon_key: string;
  readonly service_role_key: string;
  readonly jwt_secret: string;
}

// ---------------------------------------------------------------------------
// GET /api/studio/projects/[id]/database/connections
// ---------------------------------------------------------------------------

async function handleGET(
  request: Request,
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

    // The demo account sees the public addresses and no credentials at all.
    const isAdmin = currentRole(request) === "admin";
    const hidden = "••••••••••••";
    const directUrl = databaseUrl(project);

    const connections: ConnectionInfo = {
      public_url: project.public_url ?? (project.gateway_port ? `http://localhost:${project.gateway_port}` : ""),
      direct_url: isAdmin ? directUrl : hidden,
      // The connection pooler only knows the shared account.
      pooled_url: !isAdmin || !directUrl || projectPasswords(project)
        ? ""
        : directUrl.replace(/:\d+\/(?=[^/]*$)/, ":6432/"),
      api_url: project.postgrest_url ?? `http://localhost:${project.postgrest_port}`,
      auth_url: project.gotrue_url ?? `http://localhost:${project.gotrue_port}`,
      anon_key: isAdmin ? project.anon_key : hidden,
      service_role_key: isAdmin ? project.service_role_key : hidden,
      jwt_secret: isAdmin ? project.jwt_secret : hidden,
    };

    return NextResponse.json(
      { success: true, data: connections } satisfies ApiResponse<ConnectionInfo>,
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to get connection info";
    const status = message === "Project not found" ? 404 : 500;
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status },
    );
  }
}

export const GET = withAccess("demo", handleGET);
