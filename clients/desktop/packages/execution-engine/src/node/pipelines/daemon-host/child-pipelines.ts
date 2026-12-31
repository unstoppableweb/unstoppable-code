import {
  classifyDaemonPipeline,
  resolveDaemonPipelineInputs,
  type DaemonPipelineClassifierContext,
  type DaemonPipelineClassifierOptions,
} from '../daemon-eligibility';
import type {
  ChildPipelineAdmission,
  ChildPipelineAdmissionRequest,
} from '../executor/types';
import {
  declaresOwnCapabilities,
  type ChildCapabilities,
  type ChildCapabilityStore,
} from './child-capabilities';
import { isRunPipelineStep } from '@canopy/pipeline-interop/cloud-child-workflows';
import { hasCloudModelSteps } from '@canopy/pipeline-interop/cloud-model-preflight';
import { codexServablePluginCollections } from './codex-plugin-mcp';

export function CHILD_REFUSED_MESSAGE(pipelineId: string): string {
  return `Child workflow "${pipelineId}" can't run in this cloud run.`;
}

export interface ChildAdmissionSetup {
  readonly runtime: DaemonPipelineClassifierContext['runtime'];
  readonly repoPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly options: DaemonPipelineClassifierOptions;
  readonly modelsReady: boolean;
  readonly codexReady: boolean;
  readonly capabilities?: ChildCapabilityStore;
}

function asksItsCore(
  pipeline: ChildPipelineAdmissionRequest['pipeline'],
): boolean {
  return (
    declaresOwnCapabilities(pipeline) ||
    hasCloudModelSteps(pipeline) ||
    Object.values(pipeline.jobs).some(
      (job) => Array.isArray(job.steps) && job.steps.some(isRunPipelineStep),
    )
  );
}

export function childAdmissionFor(
  setup: ChildAdmissionSetup,
): (request: ChildPipelineAdmissionRequest) => Promise<ChildPipelineAdmission> {
  return async (request) => {
    const refuse = (detail: string): never => {
      throw new Error(`${CHILD_REFUSED_MESSAGE(request.pipelineId)} ${detail}`);
    };
    let own: ChildCapabilities | undefined;
    if (setup.capabilities === undefined) {
      if (declaresOwnCapabilities(request.pipeline))
        refuse(
          'Cloud runs only use plugin collections and model aliases the parent workflow declares.',
        );
    } else if (asksItsCore(request.pipeline))
      try {
        own = await setup.capabilities.resolve(request);
      } catch (error) {
        if (request.signal?.aborted === true) throw error;
        refuse(error instanceof Error ? error.message : String(error));
      }
    const replaced = request.kind === 'start' ? own?.pipeline : undefined;
    const classification = classifyDaemonPipeline(
      replaced ?? request.pipeline,
      {
        runtime: setup.runtime,
        repoPath: request.repoPath ?? setup.repoPath,
        inputs:
          request.kind === 'start'
            ? resolveDaemonPipelineInputs(
                replaced ?? request.pipeline,
                request.inputs,
              )
            : request.inputs,
        env: setup.env,
        ...(own !== undefined && {
          modelAliases: own.modelAliases,
          pluginCollections: new Set(Object.keys(own.pluginCollections)),
          codexPluginCollections: codexServablePluginCollections(
            own.pluginCollections,
          ),
        }),
      },
      { ...setup.options, expressionModels: 'owner' },
    );
    if (!classification.eligible)
      return refuse(
        `Step ${String(classification.stepIndex + 1)} of job "${classification.jobId}" is refused (${classification.reason}).`,
      );
    if (classification.modelSteps > 0 && !setup.modelsReady)
      refuse("This run's host has no models to run the child's agent steps.");
    if (classification.modelHarnesses.includes('codex') && !setup.codexReady)
      refuse("This run's host can't run the child's Codex steps.");
    return replaced === undefined ? {} : { pipeline: replaced };
  };
}

export function refuseUncheckedChildPlace(
  {
    pipelineId,
    resumesElsewhere,
  }: Pick<ChildPipelineAdmissionRequest, 'pipelineId' | 'resumesElsewhere'>,
  checksPlaces: boolean,
): void {
  if (resumesElsewhere && !checksPlaces)
    throw new Error(
      `Couldn't continue child workflow "${pipelineId}": it started in another folder than its step names now. Run the workflow again.`,
    );
}
