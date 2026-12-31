import {
  getProjectActionsDir,
  getProjectActionsDirCandidates,
} from '@canopy/execution-engine/pipelines/config-paths';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type {
  Pipeline,
  PipelineScalar,
} from '@canopy/execution-engine/types/pipeline';
import type { WorkerPipelineHostLaunch } from '@canopy/protocol/canopy-core';
import {
  classifyDaemonPipeline,
  resolveDaemonPipelineInputs,
  type DaemonModelHarness,
  type DaemonPipelineClassifierContext,
  type DaemonPipelineRefusalReason,
} from './daemon-eligibility';

export {
  findVariableThatSteersClaude,
  LOADS_CODE_INTO_NODE,
} from './agent-step-variables';

type StepEnvironment = Readonly<Record<string, PipelineScalar>>;

export type DaemonAgentStepsReading =
  | {
      readonly kind: 'read';
      readonly models: readonly {
        readonly harness: DaemonModelHarness;
        readonly model: string | null;
      }[];
      readonly undecidedModels: number;
      readonly environments: readonly StepEnvironment[];
      readonly agentEnvironments: readonly StepEnvironment[];
    }
  | {
      readonly kind: 'refused';
      readonly reason: DaemonPipelineRefusalReason;
      readonly step: { readonly jobId: string; readonly stepIndex: number };
    };

type ReadLaunch = Pick<
  WorkerPipelineHostLaunch,
  | 'pipeline'
  | 'bundledActionsDir'
  | 'cwd'
  | 'repoPath'
  | 'env'
  | 'inputs'
  | 'tsxRuntime'
>;

const MODEL_STEP_REASONS: ReadonlySet<DaemonPipelineRefusalReason> = new Set([
  'model_step',
  'model_action',
  'model_provider',
  'dynamic_model',
  'model_alias',
  'plugin_collections',
]);

function contextOf(
  pipeline: Pipeline,
  launch: ReadLaunch,
): DaemonPipelineClassifierContext {
  return {
    runtime: {
      bundledActionsDir: launch.bundledActionsDir,
      getProjectActionsDir,
      getProjectActionsDirCandidates,
      ...(launch.tsxRuntime !== undefined && { tsxCli: launch.tsxRuntime }),
    },
    repoPath: launch.repoPath ?? launch.cwd,
    env: launch.env,
    inputs: resolveDaemonPipelineInputs(pipeline, launch.inputs),
  };
}

export function hasDaemonAgentSteps(launch: ReadLaunch): boolean {
  let pipeline: Pipeline;
  try {
    pipeline = parsePipelineText(JSON.stringify(launch.pipeline));
  } catch {
    return false;
  }
  const classification = classifyDaemonPipeline(
    pipeline,
    contextOf(pipeline, launch),
    {
      modelSteps: 'refuse',
      hostSteps: 'owner',
      childPipelines: 'host',
      childTargets: 'checked',
    },
  );
  return (
    !classification.eligible && MODEL_STEP_REASONS.has(classification.reason)
  );
}

export function readDaemonAgentSteps(
  launch: ReadLaunch,
): DaemonAgentStepsReading {
  const pipeline = parsePipelineText(JSON.stringify(launch.pipeline));
  const models: { harness: DaemonModelHarness; model: string | null }[] = [];
  const environments: (StepEnvironment | undefined)[] = [
    pipeline.env,
    ...Object.values(pipeline.jobs).flatMap((job) => [
      job.env,
      ...job.steps.map((step) => step.env),
    ]),
  ];
  const agentEnvironments: (StepEnvironment | undefined)[] = [pipeline.env];
  const classification = classifyDaemonPipeline(
    pipeline,
    {
      ...contextOf(pipeline, launch),
      onModelSelection: ({ harness, model, step }) => {
        models.push({ harness, model });
        environments.push(step.env);
        agentEnvironments.push(step.env);
      },
    },
    {
      modelSteps: 'claude_codex',
      hostSteps: 'owner',
      compositeModels: 'resolve',
    },
  );
  if (!classification.eligible) {
    const { reason, jobId, stepIndex } = classification;
    return { kind: 'refused', reason, step: { jobId, stepIndex } };
  }
  return {
    kind: 'read',
    models,
    undecidedModels: classification.modelSteps - models.length,
    environments: environments.flatMap((env) => (env ? [env] : [])),
    agentEnvironments: agentEnvironments.flatMap((env) => (env ? [env] : [])),
  };
}
