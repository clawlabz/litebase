import { NextResponse } from "next/server";
import { currentRole, withAccess } from "@/lib/access";

export const GET = withAccess("session", async (request: Request) =>
  NextResponse.json({ role: currentRole(request) }),
);
