import type { RuntimeModule } from '@canopy/core-runtime';
import { createWorkerAgentProviderUsageModule } from '@canopy/core-runtime/node/agent/providers';

/**
 * One worker instance owns provider usage snapshots, source selection and
 * in-flight refreshes. Only the proven peer can service a credential read.
 */
export function createDaemonAgentProviderUsage(): RuntimeModule {
  return createWorkerAgentProviderUsageModule();
}
