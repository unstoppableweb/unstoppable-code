import type { WorkerPipelineBotModeStep } from '@canopy/protocol/canopy-core';
import type {
  ActionRuns,
  PipelinePackageCapabilityOverlay,
  Step,
} from '@canopy/execution-engine/types/pipeline';
import type { ExecutionRuntime } from './types';
import {
  resolveActionRuntime,
  type ResolvedActionRuntime,
} from '../action-resolver';
import { hostActionIdOf, hostPortTakesAction } from './host-action-runner';
import { MAX_NESTED_STEP_DEPTH } from './nesting-limit';

type StepKindRuntime = Pick<
  ExecutionRuntime,
  | 'pipelineHostActions'
  | 'bundledActionsDir'
  | 'getProjectActionsDir'
  | 'getProjectActionsDirCandidates'
>;

export function effectiveRunsUsing(
  action: ResolvedActionRuntime,
  runtime: Pick<ExecutionRuntime, 'pipelineHostActions' | 'bundledActionsDir'>,
): ActionRuns['using'] {
  const runs = action.definition.runs;
  if (
    runs.using === 'host' &&
    runs.fallback !== undefined &&
    !hostPortTakesAction(action, runtime)
  ) {
    return runs.fallback.using;
  }
  return runs.using;
}

export function botModeStepOfAction(
  action: ResolvedActionRuntime,
  runtime: Pick<ExecutionRuntime, 'pipelineHostActions' | 'bundledActionsDir'>,
): WorkerPipelineBotModeStep {
  const using = effectiveRunsUsing(action, runtime);
  if (using === 'composite' || using === 'pipeline') return { kind: using };
  if (using === 'host')
    return {
      kind: 'host',
      action: hostActionIdOf(action, runtime.bundledActionsDir),
    };
  return { kind: 'process' };
}

export type PipelineBotModeStepKind =
  | { readonly name: string; readonly step: WorkerPipelineBotModeStep }
  | { readonly name: string; readonly checkedAtRun: true };

export function pipelineBotModeStepKinds(
  jobs: Readonly<Record<string, { readonly steps: readonly Step[] }>>,
  runtime: StepKindRuntime,
  repoPath?: string,
  packageOverlay?: PipelinePackageCapabilityOverlay,
): PipelineBotModeStepKind[] {
  const kinds: PipelineBotModeStepKind[] = [];
  const visit = (
    steps: readonly Step[],
    depth: number,
    label: string,
  ): void => {
    steps.forEach((step, index) => {
      const name = step.name ?? step.id ?? `${label} step ${String(index + 1)}`;
      if (step.run !== undefined) {
        kinds.push({ name, step: { kind: 'run' } });
        return;
      }
      const uses = step.uses ?? '';
      if (uses.length === 0 || uses.includes('${{')) {
        kinds.push({ name, checkedAtRun: true });
        return;
      }
      let action: ResolvedActionRuntime | null;
      try {
        action = resolveActionRuntime(uses, runtime, repoPath, packageOverlay);
      } catch {
        action = null;
      }
      if (action === null || depth >= MAX_NESTED_STEP_DEPTH) {
        kinds.push({ name, checkedAtRun: true });
        return;
      }
      const kind = botModeStepOfAction(action, runtime);
      if (kind.kind === 'pipeline') {
        kinds.push({ name, checkedAtRun: true });
        return;
      }
      const runs = action.definition.runs;
      if (kind.kind === 'composite' && runs.using === 'composite') {
        visit(runs.steps, depth + 1, name);
        return;
      }
      kinds.push({ name, step: kind });
    });
  };
  for (const [jobId, job] of Object.entries(jobs)) visit(job.steps, 0, jobId);
  return kinds;
}
