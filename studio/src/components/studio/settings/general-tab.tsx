"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogClose,
} from "@/components/ui/dialog";
import { ServicesCard } from "@/components/studio/settings/services-card";
import { Loader2, Trash2, Unlink, Wifi, WifiOff } from "lucide-react";
import type { ProjectWithStats, ApiResponse } from "@/lib/types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GeneralTabProps {
  readonly project: ProjectWithStats;
  readonly onRefetch: () => void;
}

type ServiceStatus = "running" | "stopped" | "not_found";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function serviceStatusBadge(label: string, status: ServiceStatus) {
  const icon =
    status === "running" ? (
      <Wifi className="h-3 w-3 text-[#00ff88]" />
    ) : (
      <WifiOff className="h-3 w-3 text-zinc-500" />
    );

  const text =
    status === "running"
      ? "Running"
      : status === "stopped"
        ? "Stopped"
        : "Not Found";

  return (
    <div className="flex items-center justify-between py-2">
      <span className="text-sm">{label}</span>
      <Badge variant="secondary" className="gap-1.5 text-[10px]">
        {icon}
        {text}
      </Badge>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function GeneralTab({ project, onRefetch }: GeneralTabProps) {
  const router = useRouter();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // LiteBase only keeps a record of an adopted project, so only that can go.
  const adopted = project.management === "adopted";
  const action = adopted
    ? {
        label: "Stop managing",
        title: "Stop managing this project",
        text: "LiteBase forgets this project and stops backing it up. The project itself keeps running, with all its data and keys.",
        path: `/api/studio/projects/${project.id}/adoption`,
      }
    : {
        label: "Delete Project",
        title: "Delete this project",
        text: "This permanently deletes the project, its database, its files and its services. It cannot be undone.",
        path: `/api/studio/projects/${project.id}`,
      };

  const handleDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(action.path, { method: "DELETE" });
      const json = (await res.json()) as ApiResponse;
      if (!json.success) throw new Error(json.error ?? "The request failed");
      router.push("/");
    } catch (error: unknown) {
      setDeleteError(error instanceof Error ? error.message : "Network error");
    } finally {
      setDeleting(false);
    }
  };

  const canDelete = deleteConfirmation === project.name;

  return (
    <div className="space-y-6 mt-4">
      {/* Project Info */}
      <Card className="border-border/50">
        <CardHeader>
          <CardTitle className="text-base">Project Information</CardTitle>
          <CardDescription>Basic details about this project</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">
                Project Name
              </p>
              <p className="text-sm font-mono">{project.name}</p>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">
                Display Name
              </p>
              <p className="text-sm">{project.display_name}</p>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">
                Database Name
              </p>
              <p className="text-sm font-mono">{project.database_name}</p>
            </div>
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">
                {adopted ? "Adopted At" : "Created At"}
              </p>
              <p className="text-sm">
                {new Date(project.created_at).toLocaleDateString("en-US", {
                  year: "numeric",
                  month: "long",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Service Status */}
      <Card className="border-border/50">
        <CardHeader>
          <CardTitle className="text-base">Service Status</CardTitle>
          <CardDescription>
            Current status of project services
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-0 divide-y divide-border/50">
          {serviceStatusBadge("GoTrue (Authentication)", project.gotrue_status)}
          {serviceStatusBadge("PostgREST (API)", project.postgrest_status)}
          {project.storage_status && serviceStatusBadge("Storage (Files)", project.storage_status)}
          {project.gateway_status && serviceStatusBadge("Gateway (Public address)", project.gateway_status)}
        </CardContent>
      </Card>

      {adopted ? (
        <Card className="border-border/50">
          <CardHeader>
            <CardTitle className="text-base">Adopted project</CardTitle>
            <CardDescription>
              Its containers were created outside LiteBase and are still managed there. LiteBase shows
              and backs up its data, but cannot pause, delete or reconfigure it.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <ServicesCard project={project} onChanged={onRefetch} />
      )}

      {/* Danger Zone */}
      <Card className="border-destructive/30">
        <CardHeader>
          <CardTitle className="text-base text-destructive">
            {adopted ? "Stop managing" : "Danger Zone"}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center justify-between gap-4 rounded-lg border border-destructive/20 p-4">
            <div>
              <p className="text-sm font-medium">{action.title}</p>
              <p className="text-xs text-muted-foreground mt-0.5">{action.text}</p>
            </div>
            <Dialog open={deleteOpen} onOpenChange={(open) => {
              setDeleteOpen(open);
              if (!open) {
                setDeleteConfirmation("");
                setDeleteError(null);
              }
            }}>
              <DialogTrigger render={<Button variant="destructive" size="sm" />}>
                {adopted ? <Unlink className="mr-1 h-3.5 w-3.5" /> : <Trash2 className="mr-1 h-3.5 w-3.5" />}
                {action.label}
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>{action.title}</DialogTitle>
                  <DialogDescription>{action.text}</DialogDescription>
                </DialogHeader>
                <div className="space-y-2">
                  <p className="text-sm">
                    Type <strong className="font-mono">{project.name}</strong> to
                    confirm:
                  </p>
                  <Input
                    value={deleteConfirmation}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setDeleteConfirmation(e.target.value)
                    }
                    placeholder={project.name}
                    className="font-mono"
                  />
                  {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
                </div>
                <DialogFooter>
                  <DialogClose render={<Button variant="outline" />}>
                    Cancel
                  </DialogClose>
                  <Button
                    variant="destructive"
                    onClick={handleDelete}
                    disabled={!canDelete || deleting}
                  >
                    {deleting ? (
                      <>
                        <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                        Working...
                      </>
                    ) : (
                      action.label
                    )}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
