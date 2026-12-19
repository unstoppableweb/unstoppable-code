/*
 * CAN-10162 R5: the kind each workflow step runs as, for the Bot mode gate.
 * The executor asks the gate with `botModeStepOfAction` at the moment a
 * step would run; the schedule preflight reads the same kinds from the
 * definition with `pipelineBotModeStepKinds`, so the two never disagree on
 * what a step is. Only the run decides a step whose action resolves when it
 * starts (an expression, a missing action, a nested workflow, whose author
 * can add Bots): the preflight names it `checkedAtRun`.
 */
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

/**
 * How `action` runs on this host: a host action a port doesn't take runs
 * its Node fallback, as a process.
 */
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

/** The gate's kind for a step that runs `action` on this host. */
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

/**
 * Every step a run of `jobs` could ask the gate about, in order: a
 * composite's own steps in its place. A composite asks as `read` and each
 * of its steps asks again, as at run time.
 */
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
      // An expression resolves only when the run reaches the step.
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
