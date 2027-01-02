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
import { createDaemonPreferenceModelFacts } from './preference-model-facts';

const modelFacts = createDaemonPreferenceModelFacts({
  platform: process.platform,
});

const daemonPlatform: ModelHarnessOverridesDiskPlatform = { flushDirectory };

function asRefusal(error: unknown): unknown {
  return error instanceof ModelHarnessPolicyError
    ? new ModelHarnessPolicyRefusal(error.code, error.message)
    : error;
}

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
}): {
  readonly assignments: RuntimeModule;
  readonly preferred: (model: string) => Promise<string | undefined>;
} {
  const platform = options.platform ?? daemonPlatform;
  const store = createModelHarnessOverrideFileStore({
    filePath: join(options.dataRoot, MODEL_HARNESS_OVERRIDES_FILE_NAME),
    platform,
  });
  return {
    assignments: createCoreModelHarnessAssignmentsModule({
      store,
      policy: daemonModelHarnessPolicy,
    }),
    preferred: async (model) => {
      const saved = await store.get();
      return (
        (saved.state === 'ok' ? saved.overrides[model] : undefined) ??
        modelFacts.executionHarness(model)
      );
    },
  };
}
