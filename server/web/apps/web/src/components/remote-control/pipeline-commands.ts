'use client';

import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlPipelineDescriptorEntity,
  RemoteControlPipelineRunEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';
import type {
  RemoteControlAgentModelConfig,
  RemoteControlChatFileReference,
  RemoteControlPipelinePauseResponse,
} from '@canopy/protocol/remote-control/shell';
import { isSharedPipelineRow } from '@canopy/protocol/pipelines';

export type RemoteControlPanelCommandRequest = Parameters<
  NonNullable<RemoteControlPanelProps['onSendCommand']>
>[0];

/**
 * Whether a descriptor is a shared (cloud) pipeline, testing the id as well as
 * `origin`.
 *
 * Thin descriptor-typed wrapper over the protocol's `isSharedPipelineRow`, so
 * this file's call sites keep their precise parameter type while the RULE
 * lives in one place shared with `synced-inventory-client` and the Plugins
 * page.
 */
export function isSharedRemoteControlPipeline(
  pipeline: Pick<
    RemoteControlPipelineDescriptorEntity,
    'origin' | 'pipelineId'
  >,
): boolean {
  return isSharedPipelineRow(pipeline);
}

export interface PipelineListEntry {
  pipeline: RemoteControlPipelineDescriptorEntity;
  recentRuns: RemoteControlPipelineRunEntity[];
  runningRun?: RemoteControlPipelineRunEntity;
  /**
   * The descriptor came from the synced inventory, not the live cache, so it
   * may be out of date while the desktop has paused syncing (CAN-7262).
   */
  fromSyncedInventory: boolean;
}

/**
 * Pipelines for one workspace/worktree target:
 * the live cached descriptors first, then any synced-inventory descriptors
 * (CAN-2830) the live cache does not already hold for the same scoped identity.
 * Runs only ever come from the live cache.
 *
 * Shared (cloud) pipelines are EXCLUDED by default (CAN-3021). The desktop now
 * syncs them into the same inventory document, but the only portal surface
 * they were opened up for is the plan picker; every other caller of this helper
 * — the worktree dispatch menu, the sidebar pipeline entries — predates them
 * and stays exactly as it was until it is deliberately opted in.
 *
 * The exclusion checks the id as well as `origin` because `origin` is droppable
 * and the id is not. `projectRemoteControlPipelineMetadata` silently omits an origin
 * it does not recognize, so a web build that predates CAN-3021 — or a web
 * rollback taken after the desktop release ships — reads a shared row as
 * `origin: undefined` and would treat it as a project pipeline. The
 * `shared:<serverId>:<remoteId>` id is the row's only stable handle and is
 * never projected away, so it is the reliable half of the test.
 */
export function listPipelinesForTarget(
  state: RemoteControlSessionShellState,
  target: {
    workspaceLocalId: string;
    worktreeLocalId: string;
  },
  syncedPipelines: readonly RemoteControlPipelineDescriptorEntity[] = [],
  options: { includeShared?: boolean } = {},
): PipelineListEntry[] {
  const scopedIdentity = (
    pipeline: RemoteControlPipelineDescriptorEntity,
  ): string =>
    [
      pipeline.workspaceLocalId,
      pipeline.worktreeLocalId,
      pipeline.pipelineId ?? pipeline.localId,
    ].join('\0');
  const liveIds = new Set(state.pipelines.map(scopedIdentity));
  const syncedOnly = syncedPipelines.filter(
    (p) => !liveIds.has(scopedIdentity(p)),
  );
  const fromSynced = new Set<RemoteControlPipelineDescriptorEntity>(syncedOnly);
  const pipelines = [...state.pipelines, ...syncedOnly].filter(
    (p) =>
      p.workspaceLocalId === target.workspaceLocalId &&
      p.worktreeLocalId === target.worktreeLocalId &&
      (options.includeShared === true || !isSharedRemoteControlPipeline(p)),
  );
  const runsByPipeline = new Map<string, RemoteControlPipelineRunEntity[]>();
  const legacyRunsByName = new Map<string, RemoteControlPipelineRunEntity[]>();
  const pipelineNameCounts = new Map<string, number>();
  for (const pipeline of pipelines) {
    pipelineNameCounts.set(
      pipeline.name,
      (pipelineNameCounts.get(pipeline.name) ?? 0) + 1,
    );
  }
  for (const run of state.pipelineRuns) {
    if (
      run.workspaceLocalId !== target.workspaceLocalId ||
      run.worktreeLocalId !== target.worktreeLocalId
    ) {
      continue;
    }
    const key = run.pipelineId ?? run.pipelineLocalId;
    const map = key ? runsByPipeline : legacyRunsByName;
    const mapKey = key ?? run.pipelineName;
    const arr = map.get(mapKey);
    if (arr) arr.push(run);
    else map.set(mapKey, [run]);
  }
  for (const arr of [
    ...runsByPipeline.values(),
    ...legacyRunsByName.values(),
  ]) {
    arr.sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
  }
  return pipelines.map((pipeline) => {
    const pipelineId = pipeline.pipelineId ?? pipeline.localId;
    const runs =
      runsByPipeline.get(pipelineId) ??
      runsByPipeline.get(pipeline.localId) ??
      (pipelineNameCounts.get(pipeline.name) === 1
        ? legacyRunsByName.get(pipeline.name)
        : undefined) ??
      [];
    return {
      pipeline,
      recentRuns: runs.slice(0, 5),
      // Pipelines may queue runs in addition to running them, so the
      // "in-flight" lookup must accept both. Surfacing the queued run gives
      // Cancel a target while the pipeline waits to start.
      runningRun: runs.find(
        (r) => r.status === 'running' || r.status === 'queued',
      ),
      fromSyncedInventory: fromSynced.has(pipeline),
    };
  });
}

/**
 * Optional dispatch context. The sidebar worktree menu supplies none of it;
 * New Task pipeline mode supplies typed inputs, a model config, and the
 * `task_ready` trigger; the Plans card supplies the `plan_ready` trigger plus
 * the plan text and its tracked plan id (CAN-3019). Threading them through the
 * one builder is what stops the menu path from silently dropping a caller's
 * inputs (CAN-2865).
 */
export interface PipelineRunCommandOptions {
  readonly inputs?: Record<string, string>;
  readonly modelConfig?: RemoteControlAgentModelConfig;
  readonly fileReferences?: RemoteControlChatFileReference[];
  /**
   * Tracked plan the run targets (CAN-3019). Only meaningful alongside the
   * `plan_ready` trigger; the desktop rejects it on a `task_ready` run.
   */
  readonly planId?: string;
  readonly eventName?: 'task_ready' | 'plan_ready';
  readonly eventData?: {
    task_ready?: { task_text?: string };
    plan_ready?: { plan_text?: string; planId?: string };
  };
  /** The workflow revision the run was chosen against (CAN-7513). */
  readonly expectedRevision?: string;
  /** The worktree whose copy of the workflow was checked (CAN-7513). */
  readonly definitionWorktreeId?: string;
}

export function buildPipelineRunCommand(
  pipeline: RemoteControlPipelineDescriptorEntity,
  workspaceLocalId: string | undefined,
  worktreeLocalId: string | undefined,
  options: PipelineRunCommandOptions = {},
): RemoteControlPanelCommandRequest {
  return buildPipelineRunCommandById(
    pipeline.pipelineId ?? pipeline.localId,
    workspaceLocalId,
    worktreeLocalId,
    options,
  );
}

/**
 * Same payload, for callers that already hold a resolved pipeline id and no
 * descriptor (New Task pipeline mode). Both entry points build the run
 * envelope here so neither can drift from the other.
 */
export function buildPipelineRunCommandById(
  pipelineId: string,
  workspaceLocalId: string | undefined,
  worktreeLocalId: string | undefined,
  options: PipelineRunCommandOptions = {},
): RemoteControlPanelCommandRequest {
  return {
    type: 'portal.pipeline.run',
    target: {
      workspaceLocalId,
      worktreeLocalId,
      pipelineLocalId: pipelineId,
    },
    payload: {
      pipelineId,
      projectId: workspaceLocalId,
      worktreeId: worktreeLocalId,
      ...(options.inputs ? { inputs: options.inputs } : {}),
      ...(options.modelConfig ? { modelConfig: options.modelConfig } : {}),
      ...(options.fileReferences?.length
        ? { fileReferences: options.fileReferences }
        : {}),
      ...(options.planId ? { planId: options.planId } : {}),
      ...(options.eventName ? { eventName: options.eventName } : {}),
      ...(options.eventData ? { eventData: options.eventData } : {}),
      ...(options.expectedRevision
        ? { expectedRevision: options.expectedRevision }
        : {}),
      ...(options.definitionWorktreeId
        ? { definitionWorktreeId: options.definitionWorktreeId }
        : {}),
    },
  };
}

interface ExecutionCommandTarget {
  readonly workspaceLocalId: string | undefined;
  readonly worktreeLocalId: string | undefined;
}

function executionCommand(
  type: string,
  executionId: string,
  target: ExecutionCommandTarget,
  payload: Record<string, unknown> = {},
): RemoteControlPanelCommandRequest {
  return {
    type,
    target: {
      workspaceLocalId: target.workspaceLocalId,
      worktreeLocalId: target.worktreeLocalId,
    },
    payload: { executionId, ...payload },
  };
}

export function buildPipelineCancelCommand(
  executionId: string,
  target: ExecutionCommandTarget,
): RemoteControlPanelCommandRequest {
  return executionCommand('portal.pipeline.cancel', executionId, target);
}

/**
 * Resume carries the checkpoint ids the desktop is waiting on. Answers are
 * pre-collected in the browser; the portal has no interactive checkpoint
 * round trip, so a resume with no responses answers nothing and simply
 * releases a checkpoint-free pause.
 */
export function buildPipelineResumeCommand(
  executionId: string,
  target: ExecutionCommandTarget,
  pauseResponses?: readonly RemoteControlPipelinePauseResponse[],
): RemoteControlPanelCommandRequest {
  return executionCommand(
    'portal.pipeline.resume',
    executionId,
    target,
    pauseResponses && pauseResponses.length > 0
      ? { pauseResponses: [...pauseResponses] }
      : {},
  );
}

export function buildPipelineRetryCommand(
  executionId: string,
  target: ExecutionCommandTarget,
): RemoteControlPanelCommandRequest {
  return executionCommand('portal.pipeline.retry', executionId, target);
}

export function buildPipelineRerunCommand(
  executionId: string,
  target: ExecutionCommandTarget,
): RemoteControlPanelCommandRequest {
  return executionCommand('portal.pipeline.rerun', executionId, target);
}

export function buildPipelineExecutionGetCommand(
  executionId: string,
  target: ExecutionCommandTarget,
): RemoteControlPanelCommandRequest {
  return executionCommand('portal.pipeline.execution.get', executionId, target);
}

export function buildPipelineExecutionListCommand(
  target: ExecutionCommandTarget,
  limit?: number,
): RemoteControlPanelCommandRequest {
  return {
    type: 'portal.pipeline.execution_list',
    target: {
      workspaceLocalId: target.workspaceLocalId,
      worktreeLocalId: target.worktreeLocalId,
    },
    payload: {
      projectId: target.workspaceLocalId,
      worktreeId: target.worktreeLocalId,
      ...(limit === undefined ? {} : { limit }),
    },
  };
}

export function buildPipelineLogRequestCommand(
  executionId: string,
  jobId: string,
  stepId: string,
  target: ExecutionCommandTarget,
): RemoteControlPanelCommandRequest {
  return executionCommand('portal.pipeline.log_request', executionId, target, {
    jobId,
    stepId,
  });
}
