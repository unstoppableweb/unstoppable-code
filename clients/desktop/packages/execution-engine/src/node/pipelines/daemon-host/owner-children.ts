import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { PipelineAgentAuthor } from '@canopy/execution-engine/types/pipeline';
import { unionStoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX,
  type WorkerPipelineChildWorkflowAnswer,
  type WorkerPipelineChildWorkflowPlace,
  type WorkerPipelineChildWorkflowQuestion,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import {
  classifyDaemonPipeline,
  resolveDaemonPipelineInputs,
  type DaemonPipelineClassifierContext,
  type DaemonPipelineClassifierOptions,
} from '../daemon-eligibility';
import type { ResolvedChildPipeline } from '../executor/child-pipeline-resolver';
import { MAX_NESTED_STEP_DEPTH } from '../executor/nesting-limit';
import type {
  ChildPipelineAdmission,
  ChildPipelineAdmissionRequest,
  ChildPipelinePlace,
  ExecutionRuntime,
  ResolvePipelineTargetRequest,
  ResolvePipelineTargetResult,
} from '../executor/types';
import type {
  ChildCapabilities,
  ChildCapabilityStore,
} from './child-capabilities';
import {
  PIPELINE_OWNER_DEADLINE_MS,
  type PipelineOwnerClient,
  type PipelineOwnerStep,
} from './owner-client';
import { parseLaunchPluginCollections } from './plugin-collections';

type Resource = ResourceContextInput['resource'];
type Ask = WorkerPipelineChildWorkflowQuestion['ask'];
type AnswerTo<K extends Ask> = Extract<
  WorkerPipelineChildWorkflowAnswer,
  { ask: K }
>;

export type OwnerChildPorts = Required<
  Pick<
    ExecutionRuntime,
    | 'resolvePipelineContextResource'
    | 'resolvePipelineResource'
    | 'pipelineOwnership'
  >
>;

export interface OwnerChildAdmissionSetup {
  readonly runtime: DaemonPipelineClassifierContext['runtime'];
  readonly repoPath: string;
  readonly env: Readonly<Record<string, string>>;
  readonly options: DaemonPipelineClassifierOptions;
  readonly modelsReady: boolean;
  readonly codexReady: boolean;
}

export interface OwnerChildren {
  readonly ports: OwnerChildPorts;
  readonly resolveWorktree?: (
    request: ResolvePipelineTargetRequest,
  ) => Promise<ResolvePipelineTargetResult>;
  readonly capabilities: Pick<ChildCapabilityStore, 'of'>;
  admit(
    request: ChildPipelineAdmissionRequest,
    setup: OwnerChildAdmissionSetup,
  ): Promise<ChildPipelineAdmission>;
}

const UNANSWERED = 'The app could not answer for this child workflow.';
const NEVER = new AbortController().signal;

function placeOf(place: ChildPipelinePlace): WorkerPipelineChildWorkflowPlace {
  return {
    scope: place.scope,
    workspaceId: place.projectId ?? null,
    worktreeId: place.worktreeId ?? null,
    cwd: place.cwd,
    ...(place.repoPath !== undefined && { repoPath: place.repoPath }),
  };
}

function isAnswerTo<K extends Ask>(
  answer: WorkerPipelineChildWorkflowAnswer,
  ask: K,
): answer is AnswerTo<K> {
  return answer.ask === ask;
}

export function createOwnerChildren(
  client: PipelineOwnerClient,
  run: {
    readonly executionId: string;
    readonly owner: WorkerPipelineHostRequest['owner'];
    readonly signal?: AbortSignal;
    readonly childFolders?: boolean;
  },
): OwnerChildren {
  const childFolders = run.childFolders === true;
  const references = new WeakMap<Resource, string>();
  const authors = new Map<string, PipelineAgentAuthor | undefined>();
  const byChild = new Map<string, ChildCapabilities>();

  const ask = async <K extends Ask>(
    question: Extract<WorkerPipelineChildWorkflowQuestion, { ask: K }>,
    kind: K,
    at?: Partial<PipelineOwnerStep>,
    signal?: AbortSignal,
  ): Promise<AnswerTo<K>> => {
    const signals = [run.signal, signal].filter(
      (entry): entry is AbortSignal => entry !== undefined,
    );
    const { result } = await client.request(
      { action: 'owner.pipeline.childWorkflow', question },
      {
        childExecutionId: null,
        jobId: '_run',
        stepId: '_run',
        attempt: 0,
        iteration: 0,
        ...at,
        executionId: run.executionId,
        owner: run.owner,
        deadlineMs: PIPELINE_OWNER_DEADLINE_MS.short,
      },
      signals.length > 0 ? AbortSignal.any(signals) : NEVER,
    );
    if (result.status === 'failure')
      throw new Error(result.message || UNANSWERED);
    if (
      result.status !== 'owner' ||
      result.value.kind !== 'pipeline.childWorkflow' ||
      !isAnswerTo(result.value.answer, kind)
    )
      throw new Error(UNANSWERED);
    return result.value.answer;
  };

  const askWorktree = (
    workspaceId: string,
    worktreeId: string,
  ): Promise<AnswerTo<'worktree'>> =>
    ask({ ask: 'worktree', workspaceId, worktreeId }, 'worktree');

  const resolveWorktree = async ({
    requested,
  }: ResolvePipelineTargetRequest): Promise<ResolvePipelineTargetResult> => {
    if (requested.scope !== 'worktree') throw new Error(UNANSWERED);
    const { workspace_id: projectId, worktree } = requested;
    const { worktreeId, path } = await askWorktree(projectId, worktree.id);
    return {
      cwd: path,
      scope: 'worktree',
      target: {
        scope: 'worktree',
        workspace_id: projectId,
        worktree_id: worktreeId,
        path,
        created: false,
      },
      projectId,
      worktreeId,
      repoPath: path,
    };
  };

  const referenceOf = (resource: Resource): string => {
    const reference = references.get(resource);
    if (reference === undefined) throw new Error(UNANSWERED);
    return reference;
  };

  const ports: OwnerChildPorts = {
    resolvePipelineContextResource: async (parent) => {
      const { resource } = await ask(
        {
          ask: 'parent',
          ...(parent.pipelineId !== undefined && {
            pipelineId: parent.pipelineId,
          }),
          ...(parent.cwd !== undefined && { cwd: parent.cwd }),
          ...(parent.pipelineFileDir !== undefined && {
            pipelineFileDir: parent.pipelineFileDir,
          }),
          ...(parent.pipelineSource !== undefined && {
            pipelineSource: parent.pipelineSource,
          }),
          ...(childFolders && { workspaceId: parent.projectId ?? null }),
        },
        'parent',
      );
      if (resource === null) return undefined;
      const held: Resource = { owner: undefined };
      references.set(held, resource);
      return held;
    },
    resolvePipelineResource: async (
      reference,
      parent,
      file,
      target,
    ): Promise<ResolvedChildPipeline | undefined> => {
      if (target !== undefined) {
        if (parent === undefined) throw new Error(UNANSWERED);
        await ask(
          {
            ask: 'target',
            scope: target.scope,
            reference,
            resource: referenceOf(parent),
            ...(file && { file }),
            cwd: target.cwd,
            ...(target.repoPath !== undefined && { repoPath: target.repoPath }),
            ...(childFolders && { place: placeOf(target) }),
          },
          'target',
        );
        return undefined;
      }
      const { child } = await ask(
        {
          ask: 'resolve',
          reference,
          ...(parent && { resource: referenceOf(parent) }),
          ...(file && { file }),
        },
        'resolve',
      );
      if (child === null) return undefined;
      const { locator: preferenceLocator, agentAuthor } = child;
      if (preferenceLocator?.type === 'stored')
        authors.set(
          preferenceLocator.value,
          agentAuthor && {
            chat: agentAuthor.chat,
            recordedAt: agentAuthor.recordedAt,
            botModeOrigins: unionStoredBotModeOrigins(
              agentAuthor.botModeOrigins,
            ),
          },
        );
      return {
        pipeline: parsePipelineText(child.document),
        pipelineId: child.pipelineId,
        ...(child.pipelineFileDir !== undefined && {
          pipelineFileDir: child.pipelineFileDir,
        }),
        ...(preferenceLocator && { preferenceLocator }),
      };
    },
    pipelineOwnership: {
      authorizeTarget: async ({ target }) => {
        if (!childFolders || target.scope !== 'worktree')
          throw new Error(
            'The background workflow service runs only its own worktree.',
          );
        await askWorktree(target.workspace_id, target.worktree_id);
      },
      readAgentAuthor: (locator) => {
        if (!authors.has(locator.value)) throw new Error(UNANSWERED);
        return authors.get(locator.value);
      },
    },
  };

  return {
    ports,
    ...(childFolders && { resolveWorktree }),
    capabilities: { of: (executionId) => byChild.get(executionId) },
    async admit(request, setup) {
      if (request.depth >= MAX_NESTED_STEP_DEPTH)
        throw new Error('Child workflow depth exceeded.');
      const document = JSON.stringify(request.pipeline);
      if (document.length > WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX)
        throw new Error(
          `Child workflow "${request.pipelineId}" is too large to run.`,
        );
      const { step, place } = request;
      if (childFolders && place === undefined) throw new Error(UNANSWERED);
      const answer = await ask(
        {
          ask: 'start',
          childExecutionId: request.childExecutionId,
          pipelineId: request.pipelineId,
          ...(request.preferenceLocator && {
            locator: request.preferenceLocator,
          }),
          document,
          ...(childFolders && place && { place: placeOf(place) }),
        },
        'start',
        {
          childExecutionId:
            step.executionId === run.executionId ? null : step.executionId,
          jobId: step.jobId,
          stepId: step.stepId,
          attempt: step.attempt,
          iteration: step.iteration,
        },
        request.signal,
      );
      const pluginCollections = parseLaunchPluginCollections(
        answer.pluginCollectionSnapshots ?? {},
      );
      if (pluginCollections === null) throw new Error(UNANSWERED);
      const modelAliases = answer.modelAliasResolutions ?? {};
      const classification = classifyDaemonPipeline(
        request.pipeline,
        {
          runtime: setup.runtime,
          repoPath: request.repoPath ?? setup.repoPath,
          inputs:
            request.kind === 'start'
              ? resolveDaemonPipelineInputs(request.pipeline, request.inputs)
              : request.inputs,
          env: setup.env,
          modelAliases,
          pluginCollections: new Set(Object.keys(pluginCollections)),
          ...(request.packageOverlay && {
            packageOverlay: request.packageOverlay,
          }),
        },
        {
          ...setup.options,
          codexPlugins: 'refuse',
          sendInputs: 'refuse',
          runtimeModels: 'refuse',
          modelProviders: 'refuse',
          modelTurns: 'refuse',
        },
      );
      if (!classification.eligible)
        throw new Error(
          `Couldn't run child workflow "${request.pipelineId}": step ${String(classification.stepIndex + 1)} of job "${classification.jobId}" needs something this run wasn't started with. Run the workflow again.`,
        );
      if (
        (classification.modelSteps > 0 && !setup.modelsReady) ||
        (classification.modelHarnesses.includes('codex') && !setup.codexReady)
      )
        throw new Error(
          `Couldn't run child workflow "${request.pipelineId}": this run was started without the models it needs. Run the workflow again.`,
        );
      byChild.set(request.childExecutionId, {
        pluginCollections,
        modelAliases,
      });
      return answer.env ? { env: answer.env } : {};
    },
  };
}
