import { NextResponse } from "next/server";
import { withAccess } from "@/lib/access";
import { queryProjectDb } from "@/lib/db";
import { isSafeIdentifier, safeIdentifier } from "@/lib/sql-utils";
import { getProjectDb } from "@/lib/project-db";
import { changeTables, ProjectError, requireManaged } from "@/lib/projects";
import type { ApiResponse } from "@/lib/types";

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// POST /api/studio/projects/[id]/tables/[tableName]/columns — add column
// ---------------------------------------------------------------------------

async function handlePOST(
  request: Request,
  { params }: { params: Promise<{ id: string; tableName: string }> },
) {
  try {
    const { id, tableName } = await params;

    if (!isSafeIdentifier(tableName)) {
      return NextResponse.json(
        { success: false, error: "Invalid table name" } satisfies ApiResponse,
        { status: 400 },
      );
    }

    const project = await getProjectDb(id);
    const body = (await request.json()) as {
      name: string;
      type: string;
      nullable: boolean;
      defaultValue: string | null;
    };

    if (!body.name || !isSafeIdentifier(body.name)) {
      return NextResponse.json(
        { success: false, error: "Invalid column name" } satisfies ApiResponse,
        { status: 400 },
      );
    }

    if (!body.type) {
      return NextResponse.json(
        { success: false, error: "Column type is required" } satisfies ApiResponse,
        { status: 400 },
      );
    }

    const parts = [
      `ALTER TABLE ${safeIdentifier(tableName)}`,
      `ADD COLUMN ${safeIdentifier(body.name)} ${body.type}`,
    ];

    if (!body.nullable) {
      parts.push("NOT NULL");
    }

    if (body.defaultValue) {
      parts.push(`DEFAULT ${body.defaultValue}`);
    }

    await changeTables(project, parts.join(" "));

    return NextResponse.json(
      { success: true } satisfies ApiResponse,
      { status: 201 },
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to add column";
    const status = error instanceof ProjectError ? error.status : message === "Project not found" ? 404 : 500;
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status },
    );
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/studio/projects/[id]/tables/[tableName]/columns — drop column
// ---------------------------------------------------------------------------

async function handleDELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; tableName: string }> },
) {
  try {
    const { id, tableName } = await params;

    if (!isSafeIdentifier(tableName)) {
      return NextResponse.json(
        { success: false, error: "Invalid table name" } satisfies ApiResponse,
        { status: 400 },
      );
    }

    const url = new URL(request.url);
    const columnName = url.searchParams.get("column");

    if (!columnName || !isSafeIdentifier(columnName)) {
      return NextResponse.json(
        { success: false, error: "Invalid column name" } satisfies ApiResponse,
        { status: 400 },
      );
    }

    const project = await getProjectDb(id);
    requireManaged(project);

    await queryProjectDb(
      project,
      `ALTER TABLE ${safeIdentifier(tableName)} DROP COLUMN ${safeIdentifier(columnName)}`,
    );

    return NextResponse.json(
      { success: true } satisfies ApiResponse,
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to drop column";
    const status = error instanceof ProjectError ? error.status : message === "Project not found" ? 404 : 500;
    return NextResponse.json(
      { success: false, error: message } satisfies ApiResponse,
      { status },
    );
  }
}

export const POST = withAccess("admin", handlePOST);

export const DELETE = withAccess("admin", handleDELETE);
