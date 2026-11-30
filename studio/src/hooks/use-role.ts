"use client";

import { useState, useEffect } from "react";
import type { StudioRole } from "@/lib/session";

export function useRole(): StudioRole {
  const [role, setRole] = useState<StudioRole>("viewer");

  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => r.json() as Promise<{ role: StudioRole }>)
      .then((d) => setRole(d.role))
      .catch(() => setRole("viewer"));
  }, []);

  return role;
}
