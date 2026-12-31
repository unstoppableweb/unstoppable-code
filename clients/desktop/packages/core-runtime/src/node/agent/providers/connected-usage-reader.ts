import type { WorkerAgentProviderUsageProjection } from '@canopy/protocol/canopy-core';

/** OpenCode discovers accounts separately. Copilot is rollout gated and
 * its login is an account label, never a proxy inventory. */
export function readConnectedUsage(
  provider: 'copilot' | 'opencode',
  projection: WorkerAgentProviderUsageProjection,
): 'copilotQuota' | 'openCodeAccounts' | undefined {
  if (provider === 'opencode') return 'openCodeAccounts';
  const entry = projection.providers.find((item) => item.provider === provider);
  return entry?.accounts === undefined ? 'copilotQuota' : undefined;
}
