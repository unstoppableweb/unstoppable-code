import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreModelHarnessAssignmentsModule,
  ModelHarnessPolicyRefusal,
  type ModelHarnessPolicyPort,
} from '@canopy/core-runtime/node/model-harnesses/assignments';
import {
  createModelHarnessOverrideFileStore,
  MODEL_HARNESS_OVERRIDES_FILE_NAME,
  type ModelHarnessOverridesDiskPlatform,
} from '@canopy/core-runtime/node/model-harnesses/overrides';
import {
  applyModelHarnessOverrideMutation,
  buildModelHarnessAssignmentSnapshot,
  ModelHarnessPolicyError,
  normalizeModelHarnessOverrides,
} from '@canopy/execution-engine/model-harnesses';
import { createDaemonModelHarnessOverrides } from './model-harness-overrides';

/*
 * CAN-9905 (model catalog, CAN-5092): the daemon runs the model harness
 * assignment policy (`core.model.harnessAssignments.*`) over the overrides
 * file it writes and the catalog Electron main publishes
 * (`core.model.catalog.hostFacts.publish`). The policy is execution-engine's
 * pure `model-harnesses`, the one module the daemon host imports from
 * execution-engine here (an oxlintrc exception for this file only). The
 * overrides and assignments modules share one store, so their writes queue
 * together.
 */

const daemonPlatform: ModelHarnessOverridesDiskPlatform = { flushDirectory };

function asRefusal(error: unknown): unknown {
  return error instanceof ModelHarnessPolicyError
    ? new ModelHarnessPolicyRefusal(error.code, error.message)
    : error;
}

/** execution-engine's policy, its refusals carried with their own words. */
export const daemonModelHarnessPolicy: ModelHarnessPolicyPort = {
  normalize: (overrides, aliases) =>
    normalizeModelHarnessOverrides(overrides, aliases),
  build: (input) => buildModelHarnessAssignmentSnapshot(input),
  applyMutation: (input) => {
    try {
      return applyModelHarnessOverrideMutation(input);
    } catch (error) {
      throw asRefusal(error);
    }
  },
};

export function createDaemonModelHarnesses(options: {
  readonly dataRoot: string;
  readonly platform?: ModelHarnessOverridesDiskPlatform;
}): { readonly overrides: RuntimeModule; readonly assignments: RuntimeModule } {
  const platform = options.platform ?? daemonPlatform;
  const store = createModelHarnessOverrideFileStore({
    filePath: join(options.dataRoot, MODEL_HARNESS_OVERRIDES_FILE_NAME),
    platform,
  });
  return {
    overrides: createDaemonModelHarnessOverrides({
      dataRoot: options.dataRoot,
      store,
    }),
    assignments: createCoreModelHarnessAssignmentsModule({
      store,
      policy: daemonModelHarnessPolicy,
    }),
  };
}
