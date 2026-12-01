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

/*
 * The cloud models a run's person chose for its child workflows (CAN-7044).
 *
 * A run's start records every choice its start check asked for, the
 * children's under the key of the `run-pipeline` step that starts them
 * (`<jobId>#<stepIndex>/`). A child's request names that step by its job
 * and step id, so each execution keeps its scope: the choices for it and
 * its own children, and where its child-starting steps are. A child's scope
 * is the part of its parent's under its step; the run's comes from its
 * start, a same-target child's is recorded with its answer, and a child in
 * a sandbox of its own records it in its start as a run does.
 */

/** The most child-starting steps one scope maps. */
const CHILD_STEPS_MAX = 4_096;

export const CloudRunChildModelScopeSchema = z.strictObject({
  /** The choices for the execution and its children, by item key. */
  choices: CloudModelChoicesSchema,
  /** Each child-starting step: its job, its step id and its index. */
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

/** Where a definition's child-starting steps are; none when it can't be read. */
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

/** A run's scope, from its start: the choices it records and its definition. */
export function cloudRunModelScopeOf(start: {
  readonly document: string;
  readonly modelChoices?: readonly {
    readonly itemKey: string;
    readonly modelId: string;
    /** What the step ran before; not part of a child's scope. */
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

/**
 * The scope of the child that `step` of the execution with `parent` starts,
 * with the child's definition: no choices when the step isn't one the
 * parent maps (a step of a matrix variant, which runs under another job id).
 */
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
