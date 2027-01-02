import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreCloneJobModule,
  type DaemonCloneJobRegistry,
  type DaemonCloneJobRegistryOptions,
} from '@canopy/core-runtime/node/clone-jobs/registry';

export interface DaemonCloneJobsOptions {
  readonly registry?: DaemonCloneJobRegistry;
  readonly registryOptions?: DaemonCloneJobRegistryOptions;
}

export function createDaemonCloneJobsModule(
  options: DaemonCloneJobsOptions = {},
): RuntimeModule {
  return createCoreCloneJobModule(options);
}
