import {
  validateWorkspaceTemplateStarterPrompts,
  type WorkspaceTemplateStarterPrompt,
} from '@canopy/protocol';

/**
 * Pure readers of a `GET /cloud/workspaces/:id/settings` body, shared by the
 * browser's readers and the server's first-screen reads.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The body's `workspace` record, or `null` for an unexpected shape. */
export function settingsWorkspaceOf(
  body: unknown,
): Record<string, unknown> | null {
  return isRecord(body) && isRecord(body.workspace) ? body.workspace : null;
}

/**
 * The project's own starter prompts: the stored set (`[]` is an explicit
 * opt-out), `null` when none is stored, or `undefined` for a stored value
 * that does not validate.
 */
export function storedStarterPromptsOf(
  workspace: Record<string, unknown>,
): readonly WorkspaceTemplateStarterPrompt[] | null | undefined {
  const stored = workspace.starterPrompts;
  if (stored === null || stored === undefined) return null;
  const parsed = validateWorkspaceTemplateStarterPrompts(stored);
  return parsed.ok ? parsed.starterPrompts : undefined;
}
