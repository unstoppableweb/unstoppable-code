import {
  classifyDaemonReachedStep,
  type DaemonClassifiedPipeline,
  type DaemonPipelineClassifierContext,
  type DaemonPipelineClassifierOptions,
  type DaemonPipelineRefusalReason,
} from '../daemon-eligibility';
import type { PipelineStepAdmissionRequest } from '../executor/types';

export function reachedStepRefusedMessage(step: string): string {
  return `Couldn't run "${step}". It was added or changed after this workflow run started, so the background service couldn't prepare for it. Run the workflow again.`;
}

export function nestedChildRefusedMessage(step: string): string {
  return `Couldn't run "${step}" because the background service can't start a workflow from inside an action in this run. Move the step into one of the workflow's own jobs, then run the workflow again.`;
}

export interface ReachedStepAdmissionSetup {
  readonly executionId: string;
  readonly pipeline: DaemonClassifiedPipeline;
  readonly context: DaemonPipelineClassifierContext;
  readonly options: DaemonPipelineClassifierOptions;
  readonly nodeReady: boolean;
  readonly modelsReady: boolean;
  readonly codexReady: boolean;
}

export function reachedStepAdmissionFor(
  setup: ReachedStepAdmissionSetup,
): (request: PipelineStepAdmissionRequest) => string | null {
  const {
    packageOverlay: _packageOverlay,
    packageBindings: _packageBindings,
    onStepDeferred: _onStepDeferred,
    ...context
  } = setup.context;
  void [_packageOverlay, _packageBindings, _onStepDeferred];
  return ({ executionId, step, action, nested, packageOverlay }) => {
    if (executionId !== setup.executionId) return null;
    let needsNode = false;
    let needsModel = false;
    let needsCodex = false;
    let reason: DaemonPipelineRefusalReason | null;
    try {
      reason = classifyDaemonReachedStep(
        setup.pipeline,
        { step, action, nested },
        {
          ...context,
          ...(packageOverlay && { packageOverlay }),
          onNodeRuntimeRequired: (): void => {
            needsNode = true;
          },
          onModelSelection: ({ harness }): void => {
            needsModel = true;
            needsCodex ||= harness === 'codex';
          },
          onMessageModel: (): void => {
            needsModel = true;
          },
          onRuntimeModel: (): void => {
            needsModel = true;
          },
        },
        setup.options,
      );
    } catch {
      reason = 'unresolved_action';
    }
    const refused =
      reason !== null ||
      (needsNode && !setup.nodeReady) ||
      (needsModel && !setup.modelsReady) ||
      (needsCodex && !setup.codexReady);
    if (!refused) return null;
    const name = step.uses ?? step.name ?? step.id;
    return nested && reason === 'child_pipeline'
      ? nestedChildRefusedMessage(name)
      : reachedStepRefusedMessage(name);
  };
}
