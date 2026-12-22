import type { WorkerAgentProviderUsageProjection } from '@canopy/protocol/canopy-core';

/**
 * Proxy ownership is signalled by the presence of accounts, including an
 * empty inventory. Never switch an empty or cooling pool to native billing.
 */
export function readSubscriptionUsage(
  provider: 'claude' | 'codex',
  projection: WorkerAgentProviderUsageProjection,
): 'proxy' | 'subscription' | undefined {
  const entry = projection.providers.find((item) => item.provider === provider);
  if (!entry) return undefined;
  return entry.accounts === undefined ? 'subscription' : 'proxy';
}
