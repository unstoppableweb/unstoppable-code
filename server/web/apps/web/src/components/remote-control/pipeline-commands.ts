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
  fromSyncedInventory: boolean;
}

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
      runningRun: runs.find(
        (r) => r.status === 'running' || r.status === 'queued',
      ),
      fromSyncedInventory: fromSynced.has(pipeline),
    };
  });
}

export interface PipelineRunCommandOptions {
  readonly inputs?: Record<string, string>;
  readonly modelConfig?: RemoteControlAgentModelConfig;
  readonly fileReferences?: RemoteControlChatFileReference[];
  readonly planId?: string;
  readonly eventName?: 'task_ready' | 'plan_ready';
  readonly eventData?: {
    task_ready?: { task_text?: string };
    plan_ready?: { plan_text?: string; planId?: string };
  };
  readonly expectedRevision?: string;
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
