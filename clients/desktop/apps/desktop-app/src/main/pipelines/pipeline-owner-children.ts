import { randomUUID } from 'node:crypto';
import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type {
  ExecutionRuntime,
  ResolvePipelineTargetResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { PipelineExecutionInitiator } from '@canopy/execution-engine/types/pipeline';
import {
  authorBotModeOrigins,
  unionStoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import {
  WorkerPipelineOwnerResultSchema,
  type WorkerPipelineChildWorkflowPlace,
  type WorkerPipelineChildWorkflowQuestion,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { isPathInside } from '../lib/path-safety';
import {
  daemonCommitHookScansSettled,
  hasDaemonCommitSteps,
  markDaemonCommitHooksPending,
} from './daemon-pipeline-commit-hooks';
import {
  admitDaemonPipelineChildHostSteps,
  daemonPipelineHostStepsContext,
} from './daemon-pipeline-owner';
import type { PipelineOwnerRunScope } from './pipeline-owner-requests';
import { noteWorkflowWriter } from './run-bots';
import { savedUserChildWorkflowId } from './saved-child-workflow';

type Resource = ResourceContextInput['resource'];
type Question<K extends WorkerPipelineChildWorkflowQuestion['ask']> = Extract<
  WorkerPipelineChildWorkflowQuestion,
  { ask: K }
>;

const UNREADABLE_CHILD = 'The app could not read this child workflow.';
const FOREIGN_RESOURCE = 'This child workflow belongs to another workflow run.';

function answered(answer: unknown): WorkerPipelineOwnerResult {
  const parsed = WorkerPipelineOwnerResultSchema.safeParse(
    JSON.parse(JSON.stringify({ kind: 'pipeline.childWorkflow', answer })),
  );
  if (!parsed.success) throw new Error(UNREADABLE_CHILD);
  return parsed.data;
}

async function desktopRuntime(): Promise<ExecutionRuntime> {
  return (await import('./execution-runtime')).createElectronExecutionRuntime();
}

export class PipelineOwnerChildren {
  private readonly resources = new Map<string, Resource>();
  private readonly children = new Map<string, () => void>();
  private readonly scopes = new Map<string, PipelineOwnerRunScope>();

  constructor(
    private readonly executionId: string,
    private readonly runtimeOf: () => Promise<ExecutionRuntime> = desktopRuntime,
  ) {}

  has(childExecutionId: string): boolean {
    return this.children.has(childExecutionId);
  }

  scopeOf(childExecutionId: string | null): PipelineOwnerRunScope | undefined {
    return childExecutionId === null
      ? undefined
      : this.scopes.get(childExecutionId);
  }

  async answer(
    question: WorkerPipelineChildWorkflowQuestion,
    request: Pick<WorkerPipelineHostRequest, 'childExecutionId'>,
    scope: PipelineOwnerRunScope,
  ): Promise<WorkerPipelineOwnerResult> {
    const runtime = await this.runtimeOf();
    switch (question.ask) {
      case 'parent': {
        const { ask, workspaceId, ...parent } = question;
        const projectId =
          workspaceId === undefined
            ? scope.projectId
            : (workspaceId ?? undefined);
        const resource = await runtime.resolvePipelineContextResource?.(
          { ...parent, ...(projectId !== undefined && { projectId }) },
          scope.executionContext,
        );
        if (resource === undefined) return answered({ ask, resource: null });
        const reference = randomUUID();
        this.resources.set(reference, resource);
        return answered({ ask, resource: reference });
      }
      case 'resolve': {
        const child = await runtime.resolvePipelineResource?.(
          question.reference,
          this.resourceOf(question.resource),
          question.file,
          undefined,
          scope.executionContext,
        );
        if (child === undefined)
          return answered({ ask: question.ask, child: null });
        const locator = child.preferenceLocator;
        return answered({
          ask: question.ask,
          child: {
            document: JSON.stringify(child.pipeline),
            pipelineId: child.pipelineId,
            pipelineFileDir: child.pipelineFileDir,
            locator,
            agentAuthor:
              locator?.type === 'stored' && locator.source === 'user'
                ? runtime.pipelineOwnership?.readAgentAuthor(locator)
                : undefined,
          },
        });
      }
      case 'target':
        await runtime.resolvePipelineResource?.(
          question.reference,
          this.resourceOf(question.resource),
          question.file,
          targetAt(question.place ?? runPlace(question, scope)),
          scope.executionContext,
        );
        return answered({ ask: question.ask });
      case 'worktree': {
        await authorizeWorktree(
          runtime,
          question,
          scope,
          daemonPipelineHostStepsContext(
            request.childExecutionId ?? this.executionId,
          )?.initiator,
        );
        const resolved = await runtime.resolvePipelineTarget?.({
          parent: { cwd: scope.folder, scope: 'worktree' },
          requested: {
            scope: 'worktree',
            workspace_id: question.workspaceId,
            worktree: { id: question.worktreeId },
          },
        });
        if (resolved?.target.scope !== 'worktree')
          throw new Error(UNREADABLE_CHILD);
        return answered({
          ask: question.ask,
          worktreeId: resolved.target.worktree_id,
          path: resolved.target.path,
        });
      }
      case 'start':
        return this.start(question, request, scope, runtime);
    }
  }

  close(): void {
    for (const release of this.children.values()) release();
    this.children.clear();
    this.scopes.clear();
    this.resources.clear();
  }

  private resourceOf(reference: string | undefined): Resource | undefined {
    if (reference === undefined) return undefined;
    const resource = this.resources.get(reference);
    if (resource === undefined) throw new Error(FOREIGN_RESOURCE);
    return resource;
  }

  private async start(
    question: Question<'start'>,
    request: Pick<WorkerPipelineHostRequest, 'childExecutionId'>,
    scope: PipelineOwnerRunScope,
    runtime: ExecutionRuntime,
  ): Promise<WorkerPipelineOwnerResult> {
    const { childExecutionId, pipelineId, locator, place } = question;
    const parentId = request.childExecutionId ?? this.executionId;
    const parent = daemonPipelineHostStepsContext(parentId);
    if (
      parent === undefined ||
      childExecutionId === this.executionId ||
      (request.childExecutionId !== null && !this.has(parentId))
    )
      throw new Error(FOREIGN_RESOURCE);
    const stored = await loadExecutionState(
      childExecutionId,
      runtime.executionsDir,
    );
    if (
      stored &&
      (stored.parent_execution_id !== parentId ||
        stored.execution_context !== scope.executionContext)
    )
      throw new Error(FOREIGN_RESOURCE);
    const pipeline =
      stored?.pipeline_snapshot ??
      normalizePipeline(parsePipelineText(question.document));
    const childScope = place ? childScopeAt(place, scope) : scope;
    if (
      place?.scope === 'worktree' &&
      place.workspaceId !== null &&
      place.worktreeId !== null &&
      !isSameTask(childScope, scope)
    )
      await authorizeWorktree(
        runtime,
        { workspaceId: place.workspaceId, worktreeId: place.worktreeId },
        scope,
        parent.initiator,
      );
    await runtime.assertChildPipelineStart?.(pipelineId, locator);
    runtime.assertChildPipelineStartNow?.(pipelineId, locator);
    const { resolveChildWorkflowCapabilities } =
      await import('./daemon-pipeline-route');
    const { modelAliases, pluginCollections } =
      await resolveChildWorkflowCapabilities(
        stored ? { model_aliases: pipeline.model_aliases } : pipeline,
        {
          cwd: place?.cwd ?? scope.folder,
          pipelineId,
          runtime,
          projectId: childScope.projectId,
          worktreeId: childScope.worktreeId,
          executionContext: scope.executionContext,
          pipelinePreferenceLocator: locator,
          ...(stored?.model_alias_preferences && {
            modelAliasPreferences: stored.model_alias_preferences,
          }),
        },
      );
    if (hasDaemonCommitSteps(pipeline)) {
      await daemonCommitHookScansSettled(childExecutionId);
      await markDaemonCommitHooksPending(
        runtime.executionsDir,
        childExecutionId,
      );
    }
    const author =
      parent.agentOrigin === undefined &&
      locator?.type === 'stored' &&
      locator.source === 'user'
        ? runtime.pipelineOwnership?.readAgentAuthor(locator)
        : undefined;
    const answer = answered({
      ask: question.ask,
      modelAliasResolutions: modelAliases,
      pluginCollectionSnapshots:
        stored?.resolved_plugin_collections ?? pluginCollections,
    });
    if (parent.initiator?.kind === 'automation') {
      const [{ getAutomationsService }, savedId] = await Promise.all([
        import('../automations/service'),
        savedUserChildWorkflowId(pipelineId, locator),
      ]);
      if (savedId !== undefined)
        await noteWorkflowWriter(childExecutionId, savedId);
      await getAutomationsService().noteCalledRun({
        scheduleId: parent.initiator.automationId,
        callerId: parentId,
        executionId: childExecutionId,
        startsAgain: stored !== null,
        ...(savedId !== undefined && {
          workflow: {
            id: savedId,
            content: parsePipelineText(question.document),
          },
        }),
      });
    }
    if (place) this.scopes.set(childExecutionId, childScope);
    this.children.get(childExecutionId)?.();
    this.children.set(
      childExecutionId,
      admitDaemonPipelineChildHostSteps(this.executionId, childExecutionId, {
        ...parent,
        pipelineId,
        pipelineName: pipeline.name,
        agentOrigin: parent.agentOrigin ?? author?.chat,
        botModeOrigins: unionStoredBotModeOrigins(
          parent.botModeOrigins,
          authorBotModeOrigins(author),
        ),
      }),
    );
    return answer;
  }
}

function authorizeWorktree(
  runtime: ExecutionRuntime,
  worktree: { readonly workspaceId: string; readonly worktreeId: string },
  { executionContext }: PipelineOwnerRunScope,
  initiator: PipelineExecutionInitiator | undefined,
): Promise<void> | undefined {
  return runtime.pipelineOwnership?.authorizeTarget({
    executionContext,
    initiator,
    target: {
      scope: 'worktree',
      workspace_id: worktree.workspaceId,
      worktree_id: worktree.worktreeId,
    },
  });
}

function isSameTask(
  child: PipelineOwnerRunScope,
  parent: PipelineOwnerRunScope,
): boolean {
  return (
    child.projectId === parent.projectId &&
    child.worktreeId === parent.worktreeId
  );
}

function childScopeAt(
  { workspaceId, worktreeId, cwd, repoPath }: WorkerPipelineChildWorkflowPlace,
  parent: PipelineOwnerRunScope,
): PipelineOwnerRunScope {
  const child: PipelineOwnerRunScope = {
    ...parent,
    projectId: workspaceId ?? undefined,
    worktreeId: worktreeId ?? undefined,
  };
  if (isSameTask(child, parent) && isPathInside(parent.folder, cwd))
    return child;
  return {
    ...child,
    folder:
      repoPath !== undefined && isPathInside(repoPath, cwd) ? repoPath : cwd,
  };
}

function runPlace(
  { cwd, repoPath, scope }: Question<'target'>,
  { projectId, worktreeId }: PipelineOwnerRunScope,
): WorkerPipelineChildWorkflowPlace {
  return {
    scope,
    workspaceId: projectId ?? null,
    worktreeId: worktreeId ?? null,
    cwd,
    ...(repoPath !== undefined && { repoPath }),
  };
}

function targetAt({
  scope,
  workspaceId,
  worktreeId,
  cwd,
  repoPath,
}: WorkerPipelineChildWorkflowPlace): ResolvePipelineTargetResult {
  const place = {
    cwd,
    ...(workspaceId !== null && { projectId: workspaceId }),
    ...(worktreeId !== null && { worktreeId }),
    ...(repoPath !== undefined && { repoPath }),
  };
  if (scope === 'worktree' && workspaceId !== null && worktreeId !== null)
    return {
      ...place,
      scope,
      target: {
        scope,
        workspace_id: workspaceId,
        worktree_id: worktreeId,
        path: cwd,
        created: false,
      },
    };
  return scope === 'global'
    ? { ...place, scope, target: { scope } }
    : {
        ...place,
        scope: 'directory',
        target: { scope: 'directory', path: cwd },
      };
}
