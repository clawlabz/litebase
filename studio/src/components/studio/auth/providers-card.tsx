"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { AuthProviderName, AuthSettings, UpdateAuthSettingsRequest } from "@/lib/types";

type Save = (body: UpdateAuthSettingsRequest) => Promise<void>;

/** Saves a change and keeps what happened, so a failure never looks like success. */
function useSave(save: Save) {
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  async function run(body: UpdateAuthSettingsRequest): Promise<boolean> {
    setSaving(true);
    setResult(null);
    try {
      await save(body);
      setResult({ ok: true, text: "Saved" });
      return true;
    } catch (error: unknown) {
      setResult({ ok: false, text: error instanceof Error ? error.message : "Failed to save" });
      return false;
    } finally {
      setSaving(false);
    }
  }
  return { saving, result, run } as const;
}

function SaveRow({ state, onSave }: { readonly state: ReturnType<typeof useSave>; readonly onSave: () => void }) {
  return (
    <div className="flex items-center gap-2">
      <Button size="sm" onClick={onSave} disabled={state.saving}>
        {state.saving && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
        Save
      </Button>
      {state.result && (
        <span
          role="status"
          className={`text-xs ${state.result.ok ? "text-muted-foreground" : "text-destructive"}`}
        >
          {state.result.text}
        </span>
      )}
    </div>
  );
}

const LABELS: Record<AuthProviderName, { readonly title: string; readonly secretHint: string }> = {
  google: { title: "Google", secretHint: "Client secret" },
  apple: { title: "Apple", secretHint: "Client secret (a signed token that expires within 6 months)" },
};

function Provider({ name, settings, save }: {
  readonly name: AuthProviderName;
  readonly settings: AuthSettings;
  readonly save: Save;
}) {
  const saved = settings.auth_providers[name];
  const [enabled, setEnabled] = useState(saved?.enabled ?? false);
  const [clientId, setClientId] = useState(saved?.client_id ?? "");
  const [secret, setSecret] = useState("");
  const state = useSave(save);
  const { title, secretHint } = LABELS[name];

  async function submit() {
    const provider = { enabled, client_id: clientId, ...(secret ? { secret } : {}) };
    if (await state.run({ auth_providers: { [name]: provider } })) setSecret("");
  }

  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">{title}</legend>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Allow sign-in with {title}
      </label>
      <Input
        aria-label={`${title} client ID`}
        placeholder="Client ID"
        value={clientId}
        onChange={(e) => setClientId(e.target.value)}
      />
      <Input
        type="password"
        autoComplete="new-password"
        aria-label={`${title} client secret`}
        placeholder={saved?.has_secret ? "Leave blank to keep the saved secret" : secretHint}
        value={secret}
        onChange={(e) => setSecret(e.target.value)}
      />
      <SaveRow state={state} onSave={() => void submit()} />
    </fieldset>
  );
}

function SmsHook({ settings, save }: { readonly settings: AuthSettings; readonly save: Save }) {
  const saved = settings.auth_sms_hook;
  const [enabled, setEnabled] = useState(saved?.enabled ?? false);
  const [url, setUrl] = useState(saved?.url ?? "");
  const [secret, setSecret] = useState("");
  const state = useSave(save);

  async function submit() {
    const hook = { enabled, url: url.trim(), ...(secret ? { secret } : {}) };
    if (await state.run({ auth_sms_hook: hook })) setSecret("");
  }

  return (
    <Card className="border-border/50">
      <CardHeader>
        <CardTitle className="text-base">Phone sign-in</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          For each code, sign-in sends a signed request to your own service (the Supabase &quot;Send
          SMS&quot; hook), which sends the text message.
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          Allow sign-in with a phone number
        </label>
        <Input
          type="url"
          aria-label="Text message address"
          placeholder="https://app.example.com/hooks/send-sms"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <Input
          type="password"
          autoComplete="new-password"
          aria-label="Text message secret"
          placeholder={saved?.has_secret ? "Leave blank to keep the saved secret" : "v1,whsec_..."}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
        <SaveRow state={state} onSave={() => void submit()} />
      </CardContent>
    </Card>
  );
}

export function ProvidersCard({ settings, save }: {
  readonly settings: AuthSettings;
  readonly save: Save;
}) {
  const [siteUrl, setSiteUrl] = useState(settings.site_url ?? "");
  const site = useSave(save);
  return (
    <>
      <Card className="border-border/50">
        <CardHeader>
          <CardTitle className="text-base">Site URL</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-muted-foreground">
            Your app&apos;s address. People return here after signing in, and emails link to it.
          </p>
          <Input
            type="url"
            aria-label="Site URL"
            placeholder="https://app.example.com"
            value={siteUrl}
            onChange={(e) => setSiteUrl(e.target.value)}
          />
          <SaveRow state={site} onSave={() => void site.run({ site_url: siteUrl.trim() || null })} />
        </CardContent>
      </Card>

      <Card className="border-border/50">
        <CardHeader>
          <CardTitle className="text-base">Google and Apple sign-in</CardTitle>
        </CardHeader>
        <CardContent className="space-y-6">
          <p className="text-xs text-muted-foreground">
            With Google or Apple, register this project&apos;s Auth URL followed by{" "}
            <code>/callback</code> as the redirect address. Saved secrets are never shown again.
          </p>
          <Provider name="google" settings={settings} save={save} />
          <Provider name="apple" settings={settings} save={save} />
        </CardContent>
      </Card>

      <SmsHook settings={settings} save={save} />
    </>
  );
}
