"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { AddServicesRequest, ApiResponse, ProjectWithStats } from "@/lib/types";

/** Adds file storage or a public address to a running project. */
export function ServicesCard({ project, onChanged }: {
  readonly project: ProjectWithStats;
  readonly onChanged: () => void;
}) {
  const [publicUrl, setPublicUrl] = useState(project.public_url ?? "");
  const [storage, setStorage] = useState(project.storage_status !== null);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const hasStorage = project.storage_status !== null;
  const address = publicUrl.trim();
  const changed = (storage && !hasStorage) || (address !== "" && address !== project.public_url);

  async function save() {
    setSaving(true);
    setResult(null);
    const body: AddServicesRequest = { storage, gateway: true, ...(address ? { publicUrl: address } : {}) };
    try {
      const res = await fetch(`/api/studio/projects/${project.id}/services`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as ApiResponse;
      if (!json.success) throw new Error(json.error ?? "Failed to save");
      setResult({ ok: true, text: "Saved" });
      onChanged();
    } catch (error: unknown) {
      setResult({ ok: false, text: error instanceof Error ? error.message : "Network error" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="border-border/50">
      <CardHeader>
        <CardTitle className="text-base">Files and public address</CardTitle>
        <CardDescription>
          One address for sign-in, data and files, to use as the Supabase URL in your app. Addresses
          you already use keep working. Sign-in restarts briefly when you save.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={storage}
            disabled={hasStorage}
            onChange={(e) => setStorage(e.target.checked)}
          />
          File storage{hasStorage ? " is on" : ""}
        </label>
        <Input
          type="url"
          aria-label="Public address"
          placeholder="https://db.example.com (optional)"
          value={publicUrl}
          onChange={(e) => setPublicUrl(e.target.value)}
        />
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => void save()} disabled={saving || !changed}>
            {saving && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
            Save
          </Button>
          {result && (
            <span role="status" className={`text-xs ${result.ok ? "text-muted-foreground" : "text-destructive"}`}>
              {result.text}
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
