import type { WorkerAgentProviderUsageProjection } from '@canopy/protocol/canopy-core';

export function readSubscriptionUsage(
  provider: 'claude' | 'codex',
  projection: WorkerAgentProviderUsageProjection,
): 'proxy' | 'subscription' | undefined {
  const entry = projection.providers.find((item) => item.provider === provider);
  if (!entry) return undefined;
  return entry.accounts === undefined ? 'subscription' : 'proxy';
}
