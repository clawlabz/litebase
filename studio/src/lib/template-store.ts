// Saves a custom email template, or removes it, and makes GoTrue use the result.
import { saveAndApply } from "@/lib/auth-settings";
import { query, queryOne } from "@/lib/db";
import type { EmailTemplateType } from "@/lib/email-templates";

interface Content {
  readonly subject: string;
  readonly html: string;
}

async function write(
  projectId: string,
  type: EmailTemplateType,
  content: Content | null,
): Promise<void> {
  if (!content) {
    await query(
      "DELETE FROM email_templates WHERE project_id = $1 AND template_type = $2",
      [projectId, type],
    );
    return;
  }
  await query(
    `INSERT INTO email_templates (project_id, template_type, subject, html)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, template_type)
     DO UPDATE SET subject = EXCLUDED.subject, html = EXCLUDED.html, updated_at = now()`,
    [projectId, type, content.subject, content.html],
  );
}

/** Pass null to go back to the default template. */
export async function setTemplate(
  projectId: string,
  type: EmailTemplateType,
  content: Content | null,
): Promise<void> {
  const previous = await queryOne<Content>(
    "SELECT subject, html FROM email_templates WHERE project_id = $1 AND template_type = $2",
    [projectId, type],
  );
  await saveAndApply(
    projectId,
    () => write(projectId, type, content),
    () => write(projectId, type, previous),
  );
}
