import type { WorkerAgentProviderUsageProjection } from '@canopy/protocol/canopy-core';

export function readConnectedUsage(
  provider: 'copilot' | 'opencode',
  projection: WorkerAgentProviderUsageProjection,
): 'copilotQuota' | 'openCodeAccounts' | undefined {
  if (provider === 'opencode') return 'openCodeAccounts';
  const entry = projection.providers.find((item) => item.provider === provider);
  return entry?.accounts === undefined ? 'copilotQuota' : undefined;
}
