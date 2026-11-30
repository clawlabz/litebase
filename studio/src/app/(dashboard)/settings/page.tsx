import { Database, ExternalLink } from "lucide-react";

export default function SettingsPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">LiteBase Studio</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Open-source self-hosted database platform
        </p>
      </div>

      <div className="rounded-xl border border-border/60 bg-card/50 p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Database className="h-4 w-4 text-[#00ff88]" />
          <h2 className="text-sm font-semibold">About</h2>
        </div>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div className="text-muted-foreground">Version</div>
          <div className="font-mono">0.1.0</div>
          <div className="text-muted-foreground">Stack</div>
          <div>PostgreSQL 16 + GoTrue + PostgREST + PgBouncer</div>
          <div className="text-muted-foreground">Source</div>
          <div>
            <a
              href="https://github.com/clawlabz/litebase"
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1 text-[#00ff88] hover:underline"
            >
              github.com/clawlabz/litebase
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>
      </div>

      <p className="text-xs text-muted-foreground">
        To configure SMTP and other per-project settings, go to a project → Auth → Settings.
      </p>
    </div>
  );
}
