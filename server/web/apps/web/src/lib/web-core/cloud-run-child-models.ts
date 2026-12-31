import 'server-only';
import { z } from 'zod';
import {
  CloudModelChoicesSchema,
  type CloudModelChoice,
} from '@canopy/protocol/canopy-core';
import {
  childCloudModelChoices,
  runPipelineStepIndexes,
} from '@canopy/pipeline-interop/cloud-child-workflows';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';

const CHILD_STEPS_MAX = 4_096;

export const CloudRunChildModelScopeSchema = z.strictObject({
  choices: CloudModelChoicesSchema,
  steps: z
    .array(
      z.tuple([
        z.string().min(1).max(512),
        z.string().min(1).max(512),
        z.number().int().nonnegative(),
      ]),
    )
    .max(CHILD_STEPS_MAX),
});
export type CloudRunChildModelScope = z.output<
  typeof CloudRunChildModelScopeSchema
>;

function stepsOf(document: string): CloudRunChildModelScope['steps'] {
  try {
    return runPipelineStepIndexes(parsePipelineText(document)).slice(
      0,
      CHILD_STEPS_MAX,
    );
  } catch {
    return [];
  }
}

export function cloudRunModelScopeOf(start: {
  readonly document: string;
  readonly modelChoices?: readonly {
    readonly itemKey: string;
    readonly modelId: string;
    readonly from?: string;
  }[];
}): CloudRunChildModelScope {
  return {
    choices: (start.modelChoices ?? []).map(({ itemKey, modelId }) => ({
      itemKey,
      modelId,
    })),
    steps: stepsOf(start.document),
  };
}

export function childModelScope(
  parent: CloudRunChildModelScope,
  step: { readonly jobId: string; readonly stepId: string },
  document: string,
): CloudRunChildModelScope {
  const at = parent.steps.find(
    ([jobId, stepId]) => jobId === step.jobId && stepId === step.stepId,
  );
  const choices: CloudModelChoice[] =
    at === undefined
      ? []
      : childCloudModelChoices(parent.choices, at[0], at[2]);
  return { choices, steps: stepsOf(document) };
}
