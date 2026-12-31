import {
  validateWorkspaceTemplateStarterPrompts,
  type WorkspaceTemplateStarterPrompt,
} from '@canopy/protocol';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function settingsWorkspaceOf(
  body: unknown,
): Record<string, unknown> | null {
  return isRecord(body) && isRecord(body.workspace) ? body.workspace : null;
}

export function storedStarterPromptsOf(
  workspace: Record<string, unknown>,
): readonly WorkspaceTemplateStarterPrompt[] | null | undefined {
  const stored = workspace.starterPrompts;
  if (stored === null || stored === undefined) return null;
  const parsed = validateWorkspaceTemplateStarterPrompts(stored);
  return parsed.ok ? parsed.starterPrompts : undefined;
}
