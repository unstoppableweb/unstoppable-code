import { z } from 'zod';

export const LEGACY_SECRET_SLOTS = [
  'github-pat',
  'linear-token',
  'user-environment-secrets',
  'mcp-oauth-tokens',
  'model-gateway',
  'local-model-gateway',
  'workflow-vault-keys',
  'copilot-account',
] as const;
export type LegacySecretSlot = (typeof LEGACY_SECRET_SLOTS)[number];

export const LEGACY_SECRET_LABELS = {
  'github-pat': 'GitHub token',
  'linear-token': 'Linear key',
  'user-environment-secrets': 'environment variables',
  'mcp-oauth-tokens': 'MCP sign-ins',
  'model-gateway': 'AI gateway keys',
  'local-model-gateway': 'device AI gateway',
  'workflow-vault-keys': 'workflow data keys',
  'copilot-account': 'Copilot sign-in',
} as const satisfies Readonly<Record<LegacySecretSlot, string>>;

export const LegacySecretReportSchema = z.strictObject({
  needsAppOnce: z.array(z.enum(LEGACY_SECRET_SLOTS)),
  unchecked: z.array(z.enum(LEGACY_SECRET_SLOTS)),
});
export type LegacySecretReport = z.output<typeof LegacySecretReportSchema>;

export function legacySecretName(slot: LegacySecretSlot): string {
  return `${LEGACY_SECRET_LABELS[slot]} (${slot})`;
}

export function legacySecretNeedsAppMessage(slot: LegacySecretSlot): string {
  return `This needs a secret an older version saved: ${legacySecretName(slot)}. Open the desktop app with this data folder once to move it, then try again.`;
}
