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

/**
 * Composes `core.cloneJob.{list,background,cancel,dismiss,events}` for
 * core-daemon (CAN-9912; desktop IPC wiring follows #14696/#14443).
 */
export function createDaemonCloneJobsModule(
  options: DaemonCloneJobsOptions = {},
): RuntimeModule {
  return createCoreCloneJobModule(options);
}
