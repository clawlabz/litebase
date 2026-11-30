import { queryOne } from "@/lib/db";
import { EMAIL_TEMPLATE_TYPES, type EmailTemplateType } from "@/lib/email-templates";

// Public on purpose: GoTrue downloads templates without signing in. A template
// is only layout and placeholders such as {{ .Token }}, never a real code.
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string; type: string }> },
) {
  const { id, type } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !EMAIL_TEMPLATE_TYPES.includes(type as EmailTemplateType)) {
    return new Response("Not found", { status: 404 });
  }
  const template = await queryOne<{ html: string }>(
    "SELECT html FROM email_templates WHERE project_id = $1 AND template_type = $2",
    [id, type],
  ).catch(() => null);
  if (!template) return new Response("Not found", { status: 404 });
  return new Response(template.html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // Anyone who opens this address sees it without scripts or our cookies.
      "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src https:",
    },
  });
}
