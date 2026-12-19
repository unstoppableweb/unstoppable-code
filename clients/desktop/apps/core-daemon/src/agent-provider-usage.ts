import type { RuntimeModule } from '@canopy/core-runtime';
import { createWorkerAgentProviderUsageModule } from '@canopy/core-runtime/node/agent/providers';

/**
 * The provider usage snapshot behind `provider-usage:load` (CAN-9909): read
 * only, in memory, published by Electron main's proven peer. Composes no
 * provider reader, credential store or account-proxy client.
 */
export function createDaemonAgentProviderUsage(): RuntimeModule {
  return createWorkerAgentProviderUsageModule();
}
