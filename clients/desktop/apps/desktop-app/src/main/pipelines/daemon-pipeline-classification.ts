import type {
  DaemonClassifiedPipeline,
  DaemonPipelineClassification,
  DaemonPipelineClassifierContext,
  DaemonPipelineModelSelection,
} from '@canopy/execution-engine/node/pipelines/daemon-eligibility';
import {
  ANTIGRAVITY_MODELS,
  COPILOT_MODELS,
  CURSOR_MODELS,
  OPENCODE_MODELS,
} from '@canopy/execution-engine/model-catalog';
import { getDesktopNodeRuntime } from '../lib/node-runtime';

type DaemonPipelineClassifierRuntime =
  DaemonPipelineClassifierContext['runtime'];

export type DesktopNodeRuntime = Awaited<
  ReturnType<typeof getDesktopNodeRuntime>
>;

export type DaemonPipelineFirstWalk =
  | { readonly classification: DaemonPipelineClassification }
  | {
      readonly lookup: Promise<DesktopNodeRuntime>;
      readonly complete: (
        desktopNodeRuntime: DesktopNodeRuntime,
      ) => DaemonPipelineClassification;
    };

export function classifyWithDesktopNodeRuntime(
  runtime: () => DaemonPipelineClassifierRuntime,
  classify: (
    runtime: DaemonPipelineClassifierRuntime,
  ) => DaemonPipelineClassification,
): DaemonPipelineFirstWalk {
  const classification = classify(runtime());
  if (classification.eligible || classification.reason !== 'tsx_runtime')
    return { classification };
  return {
    lookup: getDesktopNodeRuntime(),
    complete: (desktopNodeRuntime) =>
      classify({ ...runtime(), ...desktopNodeRuntime }),
  };
}

export function nestsPullRequestStep(
  pipeline: DaemonClassifiedPipeline,
  selections: readonly Pick<DaemonPipelineModelSelection, 'action' | 'step'>[],
): boolean {
  const steps = new Set(
    Object.values(pipeline.jobs).flatMap((job) => job.steps),
  );
  return selections.some(
    ({ action, step }) => action === 'github-create-pr' && !steps.has(step),
  );
}

export function appOffersModelsOnlyItRuns(): boolean {
  return (
    CURSOR_MODELS.some((model) => model !== 'cursor-default') ||
    COPILOT_MODELS.length > 0 ||
    OPENCODE_MODELS.length > 0 ||
    ANTIGRAVITY_MODELS.length > 0
  );
}

export function runsOnClaudeWorker(action: string): boolean {
  return action === 'agent-prompt' || action === 'agent-resume';
}

export function needsClaudeWorkerFallback(
  selection: DaemonPipelineModelSelection,
  agentAliases?: ReadonlySet<string>,
): boolean {
  return (
    runsOnClaudeWorker(selection.action) &&
    (selection.harness === 'claude' ||
      (selection.aliasId !== undefined &&
        agentAliases?.has(selection.aliasId) === true))
  );
}
