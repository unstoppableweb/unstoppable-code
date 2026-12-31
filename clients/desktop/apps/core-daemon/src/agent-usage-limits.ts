import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createWorkerAgentUsageLimitsModule,
  type WorkerAgentUsageLimitsModuleOptions,
} from '@canopy/core-runtime/node/agent/providers';

export function createDaemonAgentUsageLimits(
  options: WorkerAgentUsageLimitsModuleOptions,
): RuntimeModule {
  return createWorkerAgentUsageLimitsModule(options);
}
