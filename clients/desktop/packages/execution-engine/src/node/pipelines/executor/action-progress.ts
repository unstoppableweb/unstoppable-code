import { createHash } from 'node:crypto';
import type {
  ActionStepProgress,
  PauseInputRequest,
  Step,
  StepResult,
} from '@canopy/execution-engine/types/pipeline';
import type { RunStepOptions } from './step-runner';

export const ACTION_CANNOT_CONTINUE: PauseInputRequest = {
  title: 'The action can’t continue',
  message:
    'The action changed, or its saved progress is missing, since it started. Nothing was started again. Restore the action and continue, or cancel this run.',
  fields: [],
};

type NestedChildOptions = Pick<
  RunStepOptions,
  | 'actionProgress'
  | 'keepEarlierSteps'
  | 'onRunningStepPatch'
  | 'resumeChildExecutionId'
  | 'resumeChildPauseResponses'
  | 'resumeChildReasonIds'
>;

export interface ActionProgressLog {
  readonly steps: ActionStepProgress['steps'];
  readonly dynamicEnv: Record<string, string>;
  readonly isFinished: (stepId: string) => boolean;
  readonly optionsFor: (stepId: string) => NestedChildOptions;
  readonly save: () => Promise<void>;
}

export function openActionProgress(
  options: RunStepOptions,
  definition: readonly Step[],
): ActionProgressLog | null {
  const saved = options.actionProgress;
  const hash = createHash('sha256')
    .update(JSON.stringify(definition))
    .digest('hex');
  if (
    saved
      ? saved.definition !== hash
      : options.resumeChildExecutionId !== undefined
  )
    return null;
  const ownStepId = options.parentStepId ?? options.step.id;
  const finished = new Set(Object.keys(saved?.steps ?? {}));
  const steps: ActionStepProgress['steps'] = { ...saved?.steps };
  const dynamicEnv: Record<string, string> = { ...saved?.dynamic_env };
  let kept = saved !== undefined;
  const snapshot = (
    active?: ActionStepProgress['active'],
  ): ActionStepProgress =>
    structuredClone({
      definition: hash,
      steps,
      dynamic_env: dynamicEnv,
      ...(active ? { active } : {}),
    });
  const patchOwnStep = async (patch: Partial<StepResult>): Promise<void> => {
    await options.onRunningStepPatch?.(ownStepId, patch);
  };

  return {
    steps,
    dynamicEnv,
    isFinished: (stepId) => finished.has(stepId),
    optionsFor: (stepId) => {
      const active =
        saved?.active?.step_id === stepId ? saved.active : undefined;
      return {
        actionProgress: active?.progress,
        keepEarlierSteps: async (): Promise<void> => {
          kept = true;
          await patchOwnStep({ action_progress: snapshot() });
        },
        resumeChildExecutionId: active && options.resumeChildExecutionId,
        resumeChildReasonIds: active && options.resumeChildReasonIds,
        resumeChildPauseResponses: active && options.resumeChildPauseResponses,
        onRunningStepPatch: async (_stepId, patch): Promise<void> => {
          const { action_progress: progress } = patch;
          if (patch.child_execution_id === undefined && !progress)
            return patchOwnStep(patch);
          kept = true;
          return patchOwnStep({
            ...patch,
            action_progress: snapshot({
              step_id: stepId,
              ...(progress ? { progress } : {}),
            }),
          });
        },
      };
    },
    save: async () => {
      if (kept) await patchOwnStep({ action_progress: snapshot() });
    },
  };
}

export function isWaitingForActionChild({
  active,
}: ActionStepProgress): boolean {
  if (!active) return false;
  return !active.progress || isWaitingForActionChild(active.progress);
}

export function keepActionProgress(
  result: StepResult,
  running: StepResult | undefined,
): StepResult {
  if (!running?.action_progress) return result;
  return {
    ...result,
    child_execution_id: result.child_execution_id ?? running.child_execution_id,
    ...(result.status === 'paused' || result.status === 'cancelled'
      ? { action_progress: running.action_progress }
      : {}),
  };
}
