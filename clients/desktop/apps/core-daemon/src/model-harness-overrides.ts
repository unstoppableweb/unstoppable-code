import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreModelHarnessOverridesModule,
  type ModelHarnessOverrideFileStore,
  type ModelHarnessOverridesDiskPlatform,
} from '@canopy/core-runtime/node/model-harnesses/overrides';

/*
 * CAN-9905: the daemon is the one writer of
 * `<data>/model-harness-overrides.json`, the harness a user picked for each
 * model (`core.model.harnessOverrides.{get,replace}`); the daemon's
 * assignment policy (model-harness-assignments.ts) writes through the same
 * store, and each write happens only while the file still has the hash read. The desktop CLI keeps its own direct writer,
 * which the hash check never overwrites unseen.
 */

const daemonPlatform: ModelHarnessOverridesDiskPlatform = { flushDirectory };

export function createDaemonModelHarnessOverrides(options: {
  readonly dataRoot: string;
  readonly platform?: ModelHarnessOverridesDiskPlatform;
  /** The store the assignments module shares (CAN-5092). */
  readonly store?: ModelHarnessOverrideFileStore;
}): RuntimeModule {
  return createCoreModelHarnessOverridesModule({
    dataRoot: options.dataRoot,
    platform: options.platform ?? daemonPlatform,
    ...(options.store && { store: options.store }),
  });
}
