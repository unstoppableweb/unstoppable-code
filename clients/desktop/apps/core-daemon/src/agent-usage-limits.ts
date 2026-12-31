import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createWorkerAgentUsageLimitsModule,
  type WorkerAgentUsageLimitsModuleOptions,
} from '@canopy/core-runtime/node/agent/providers';

/**
 * The passive usage-limits snapshot behind `provider-usage:limits-get`
 * (CAN-9909): read only, in memory, published by Electron main's proven peer.
 * Composes no provider reader, credential store, or account-proxy client.
 */
export function createDaemonAgentUsageLimits(
  options: WorkerAgentUsageLimitsModuleOptions,
): RuntimeModule {
  return createWorkerAgentUsageLimitsModule(options);
}
