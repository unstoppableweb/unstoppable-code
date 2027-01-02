import {
  WorkerPipelineSurvivalAssessmentSchema,
  type CorePipelineExecutionState,
  type CorePipelineWorktreeListItem,
  type CorePipelineWorktreeListResult,
} from '@canopy/protocol/canopy-core';
import { withSharedProjectDiscovery } from '../pipelines/shared-project-discovery';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import {
  isPipelineDefinitionNotFound,
  listDesktopPipelines,
  PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER,
  pipelineSourceFailure,
  readDesktopPipeline,
  readDesktopPipelineSnapshot,
} from '../canopy-runtime/pipeline-definition-dispatch';
import {
  filterPersonalStoredPipelines,
  filterStoredPipelineContexts,
  filterProjectPipelineContexts,
} from '../pipelines/pipeline-install-context';
import { pipelineResourceContextEnabled } from '../pipelines/resource-lanes';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import type {
  RemoteControlEntityEnvelope,
  RemoteControlPipelineExecutionListPayload,
  RemoteControlPipelineExecutionListResult,
  RemoteControlPipelineExecutionGetPayload,
  RemoteControlPipelineGetPayload,
  RemoteControlPipelineGetResult,
  RemoteControlPipelineListPayload,
  RemoteControlPipelineRun,
  RemoteControlPipelineRunVariant,
  RemoteControlPipelinePauseCheckpoint,
  RemoteControlPipelineSummary,
} from '@canopy/desktop-shared/types';
import { access, open, readFile, realpath } from 'node:fs/promises';
import {
  exceedsSerializedBudget,
  measureSerializedBytes,
} from '@canopy/core-runtime/node/serialized-size-budget';
import {
  hasOnlyLocalPipelineTriggers,
  portablePipelineTriggerTypes,
} from '@canopy/protocol/pipelines';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import { pipelineDocumentRevision } from '../pipelines/pipeline-file-revision';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import { pausedActionMessage } from '@canopy/execution-engine/pipelines/paused-action-message';
import { getDefaultShellTypeForCurrentProcess } from '@canopy/execution-engine/node/pipelines/default-shell';
import { join, resolve } from 'node:path';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import {
  validateId,
  validatePipelineDefinitionLocator,
} from '../lib/validation';
import {
  executionOwnerKind,
  stepBillingRoute,
} from '@canopy/execution-engine/pipelines/step-billing-route';
import { RemoteControlServiceError } from './remote-control-service-error';
import { readPipelineFailureDebugContext } from '@canopy/execution-engine/node/pipelines/failure-debug-context';
import { isPathInside } from '../lib/path-safety';
import { getFileBrowserRoots } from '../lib/file-browser-roots';
import {
  getDataDir,
  getWorktreeDir,
  getWorkspaceWorktreeRootRepoDir,
} from '../lib/paths';
import { readAllSidebarItems } from '../lib/sidebar-items';
import {
  UNATTENDED_PROJECT_DISCOVERY_LIMITS,
  discoverProjectPipelinesBoundedWithDocuments,
  type DiscoverProjectPipelinesLimits,
  loadProjectPipelineFromDisk,
  loadProjectPipelineWithinBounds,
  readProjectPipelinesWithinBounds,
  validateProjectCheckoutRoot,
} from '../pipelines/project-pipeline-discovery';
import {
  getStoredPipelinePath,
  listStoredPipelines,
  withStoredPipelineIndexSnapshot,
} from '@canopy/execution-engine/pipelines/store-read';
import {
  isPathInsideExecutionsDir,
  listExecutionSummaries,
  loadExecutionState,
  parseExecutionStateText,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { listSharedPipelines } from '../pipelines/canopy-server-client';
import {
  loadCanopyCloudAccountPublicState,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { authorShareRemoteIds } from '@canopy/protocol/sharing';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  buildSharedPipelineId,
  isAddressableSharedPipelineRemoteId,
  isSharedPipelineLocalId,
  parseSharedPipelineLocalId,
} from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import { getStepLogFilePath } from '@canopy/execution-engine/node/pipelines/executor/step-runner';
import type {
  ExecutionState,
  JobResult,
  StepResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  getTriggerInputDefs,
  getTriggerTypes,
  setTriggerTypes,
  type Pipeline,
  type PipelineInputDef,
} from '@canopy/execution-engine/types/pipeline';
import { withInferredInputPickers } from '@canopy/execution-engine/pipelines/input-pickers';
import {
  projectRemoteControlPipelineDispatchInputs,
  projectRemoteControlPipelineMetadata,
  sanitizePipelineSummaryForSync,
  worktreeScopedParentLocalId,
  type RemoteControlPipelineChatFollowUpPreparePayload,
  type RemoteControlPipelineListResult,
} from '@canopy/protocol/remote-control/shell';
import {
  getPipelineRunChatLinks,
  type PipelineRunChatLinksScope,
} from './pipeline-run-chat-links';
import { logMainProcessError } from '../lib/main-process-logging';
import { toPipelineDefinitionViewModelWithoutCanonicalYaml } from '@canopy/desktop-shared/pipelines/pipeline-read-detail-adapter';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import { listExecutions } from '../canopy-tools/worktree-actions';

function getPipelineExecutionsDir(): string {
  return join(getDataDir(), 'pipeline-executions');
}
const RUN_TAIL_MAX_BYTES = 8 * 1024;
const REMOTE_CONTROL_PAUSE_REQUESTS_MAX_BYTES = 64 * 1024;
const remoteControlPipelineProjectionQueues = new Map<string, Promise<void>>();

function serializeKeyedOperation<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const result = (queues.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.finally(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}

function remoteControlInputDefs(
  pipeline: Pipeline,
  triggerType: 'dispatch' | 'plan_ready' | 'task_ready',
): Record<string, PipelineInputDef> | undefined {
  const defs = getTriggerInputDefs(pipeline.on, triggerType);
  return defs ? withInferredInputPickers(defs, pipeline) : undefined;
}

async function pipelineRunChatTurns(
  scope: PipelineRunChatLinksScope,
  executionId: string,
): Promise<Pick<RemoteControlPipelineRun, 'chatTurns'>> {
  try {
    return {
      chatTurns: await getPipelineRunChatLinks().chatTurnsFor(
        scope,
        executionId,
      ),
    };
  } catch (error) {
    logMainProcessError('Pipeline run chat links unavailable', error);
    return {};
  }
}

const STEP_TAIL_MAX_BYTES = 2 * 1024;
const STEP_TAIL_READ_BYTES = STEP_TAIL_MAX_BYTES * 2 + 4;
const STEP_TAIL_READ_CONCURRENCY = 8;

interface AsyncLimit {
  run<T>(operation: () => Promise<T>): Promise<T>;
}

function createAsyncLimit(maxConcurrency: number): AsyncLimit {
  let active = 0;
  const waiting: Array<() => void> = [];

  const acquire = async (): Promise<void> => {
    if (active < maxConcurrency) {
      active += 1;
      return;
    }
    await new Promise<void>((resolveWaiting) => {
      waiting.push((): void => {
        active += 1;
        resolveWaiting();
      });
    });
  };

  const release = (): void => {
    active -= 1;
    const next = waiting.shift();
    if (next) next();
  };

  return {
    run: async <T>(operation: () => Promise<T>): Promise<T> => {
      await acquire();
      try {
        return await operation();
      } finally {
        release();
      }
    },
  };
}

const stepTailReadLimit = createAsyncLimit(STEP_TAIL_READ_CONCURRENCY);

function mapRunStatus(status: string): RemoteControlPipelineRun['status'] {
  return status === 'failure' ? 'failed' : status;
}

function resolveWorkspaceId(request: {
  workspaceLocalId?: string;
  workspaceId?: string;
  projectId?: string;
}): string | undefined {
  return request.workspaceLocalId ?? request.workspaceId ?? request.projectId;
}

async function resolvePipelineDefinitionTarget(
  projectId: string,
  requestedWorktreeId?: string,
): Promise<{
  item: Awaited<ReturnType<typeof readAllSidebarItems>>['items'][number];
  worktreeId: string;
} | null> {
  const { items } = await readAllSidebarItems();
  const item = items.find((candidate) => candidate.id === projectId);
  if (!item) return null;
  const worktrees = 'worktrees' in item ? item.worktrees : [];
  if (requestedWorktreeId !== undefined) {
    return worktrees.some((worktree) => worktree.uuid === requestedWorktreeId)
      ? { item, worktreeId: requestedWorktreeId }
      : null;
  }
  const worktreeId = (
    worktrees.find((worktree) => worktree.setupPhase !== 'git-pending') ??
    worktrees[0]
  )?.uuid;
  return worktreeId ? { item, worktreeId } : null;
}

async function resolvePipelineCwd(
  projectId: string,
  worktreeId: string,
): Promise<string> {
  const { items } = await readAllSidebarItems();
  const item = items.find((candidate) => candidate.id === projectId);
  return item?.type === 'single-repo'
    ? getWorktreeDir(projectId, worktreeId)
    : getWorkspaceWorktreeRootRepoDir(projectId, worktreeId);
}

interface PipelineExecutionScope {
  projectId?: string;
  worktreeId?: string;
}

function validatePipelineExecutionScope(scope: PipelineExecutionScope): void {
  try {
    if (scope.projectId) validateId(scope.projectId, 'projectId');
    if (scope.worktreeId) validateId(scope.worktreeId, 'worktreeId');
  } catch (error) {
    throw new RemoteControlServiceError(
      'invalid_target',
      error instanceof Error ? error.message : 'Invalid pipeline target scope.',
    );
  }
}

function assertExecutionMatchesScope(
  state: ExecutionState | null | undefined,
  scope: PipelineExecutionScope,
): asserts state is ExecutionState {
  if (!state) {
    throw new RemoteControlServiceError(
      'not_found',
      'Workflow execution not found.',
    );
  }
  if (
    (scope.projectId && state.project_id !== scope.projectId) ||
    (scope.worktreeId && state.worktree_id !== scope.worktreeId)
  ) {
    throw new RemoteControlServiceError(
      'not_found',
      'Workflow execution not found.',
    );
  }
}

const STRICT_PIPELINE_SUMMARY_MAX_BYTES = 16 * 1024;

const STRICT_DISCOVERY_LIMITS: DiscoverProjectPipelinesLimits =
  UNATTENDED_PROJECT_DISCOVERY_LIMITS;

export interface PipelineListTarget {
  workspaceLocalId: string;
  worktreeLocalId: string;
  cwd: string;
}

export function pipelineListTargetFor(
  item: Awaited<ReturnType<typeof readAllSidebarItems>>['items'][number],
  worktreeLocalId: string,
): PipelineListTarget {
  const workspaceLocalId = item.id;
  const cwd =
    item.type === 'single-repo'
      ? getWorktreeDir(workspaceLocalId, worktreeLocalId)
      : getWorkspaceWorktreeRootRepoDir(workspaceLocalId, worktreeLocalId);
  return { workspaceLocalId, worktreeLocalId, cwd };
}

export async function resolvePipelineListTarget(
  request: RemoteControlPipelineListPayload,
): Promise<PipelineListTarget | null> {
  const workspaceLocalId = resolveWorkspaceId(request);
  if (!workspaceLocalId) return null;
  const target = await resolvePipelineDefinitionTarget(
    workspaceLocalId,
    request.worktreeId,
  );
  if (!target) return null;
  return pipelineListTargetFor(target.item, target.worktreeId);
}

async function listRemoteControlPipelineInfos(scope: {
  workspaceId: string;
  worktreeId: string;
}): Promise<PipelineInfo[]> {
  const list = (
    sources: ('bundled' | 'user' | 'project')[],
  ): Promise<PipelineInfo[]> =>
    listDesktopPipelines(
      { sources, scope },
      PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER,
    ).then((listing) => listing.rows);
  const rows = await list(['bundled', 'user', 'project']).catch(() =>
    list(['project']).catch((): PipelineInfo[] => []),
  );
  const stored = withStoredPipelineIndexSnapshot(() => {
    const resolvedRows: PipelineInfo[] = [];
    for (const info of rows) {
      if (info.source !== 'bundled' && info.source !== 'user') continue;
      const resolved = getStoredPipelinePath(info.id);
      if (resolved.success && resolved.data)
        resolvedRows.push({ ...info, filePath: resolved.data });
    }
    return resolvedRows;
  });
  return mergeRemoteControlPipelineInfos(
    stored,
    rows.filter((info) => info.source === 'project'),
  );
}

async function listStoredPipelineInfos(options: {
  strict: boolean;
  projectId: string;
  personalOnly?: boolean;
}): Promise<PipelineInfo[]> {
  const listing = withStoredPipelineIndexSnapshot(
    (): { infos: PipelineInfo[] } | { error: string | undefined } => {
      const stored = listStoredPipelines();
      if (!stored.success || !stored.data) return { error: stored.error };
      const resolvedInfos: PipelineInfo[] = [];
      for (const info of stored.data) {
        const resolved = getStoredPipelinePath(info.id);
        if (!resolved.success || !resolved.data) continue;
        resolvedInfos.push({ ...info, filePath: resolved.data });
      }
      return { infos: resolvedInfos };
    },
  );
  if ('error' in listing) {
    if (options.strict) {
      throw new Error(
        listing.error ?? 'Could not read the local pipeline store.',
      );
    }
    return [];
  }
  const infos = listing.infos;
  return options.personalOnly
    ? filterPersonalStoredPipelines(infos)
    : filterStoredPipelineContexts(infos, options.projectId);
}

function mergeRemoteControlPipelineInfos(
  storedInfos: PipelineInfo[],
  projectInfos: PipelineInfo[],
): PipelineInfo[] {
  const projectIds = new Set(projectInfos.map((info) => info.id));
  return [
    ...storedInfos.filter((info) => !projectIds.has(info.id)),
    ...projectInfos,
  ];
}

const SHARED_PIPELINE_LIST_LIMIT = 50;
const SHARED_PIPELINE_LIST_TTL_MS = 60_000;

interface SharedPipelineListMemo {
  fetchedAt: number;
  rows: UnstampedSharedPipelineSummary[];
}

type UnstampedSharedPipelineSummary = Omit<
  RemoteControlPipelineSummary,
  'workspaceLocalId' | 'worktreeLocalId'
> & {
  createdById?: string;
  remoteId: string;
};

let sharedPipelineListMemo: SharedPipelineListMemo | null = null;
let sharedPipelineListInFlight: Promise<
  UnstampedSharedPipelineSummary[]
> | null = null;
let sharedPipelineListFailedAt: number | null = null;
let personalSharedPipelineListMemo: SharedPipelineListMemo | null = null;
let personalSharedPipelineListInFlight: Promise<
  UnstampedSharedPipelineSummary[]
> | null = null;
let personalSharedPipelineListFailedAt: number | null = null;
let personalSharedPipelineListContextMismatch: Error | null = null;
let personalSharedPipelineListContextMismatchAt: number | null = null;

const SHARED_PIPELINE_LIST_FAILURE_TTL_MS = 10_000;

const LIVE_SHARED_PIPELINE_DEADLINE_MS = 1_500;

let sharedPipelineListGeneration = 0;

export function clearSharedPipelineListCache(): void {
  sharedPipelineListMemo = null;
  sharedPipelineListInFlight = null;
  sharedPipelineListFailedAt = null;
  personalSharedPipelineListMemo = null;
  personalSharedPipelineListInFlight = null;
  personalSharedPipelineListFailedAt = null;
  personalSharedPipelineListContextMismatch = null;
  personalSharedPipelineListContextMismatchAt = null;
  sharedPipelineListGeneration += 1;
}

subscribeCanopyCloudAccountChanges((): void => {
  clearSharedPipelineListCache();
});

async function fetchSharedPipelineSummaries(): Promise<
  UnstampedSharedPipelineSummary[]
> {
  const response = await listSharedPipelines({
    limit: SHARED_PIPELINE_LIST_LIMIT,
    triggerType: 'plan_ready',
  });
  return response.data
    .filter((row) => isAddressableSharedPipelineRemoteId(row.id))
    .slice(0, SHARED_PIPELINE_LIST_LIMIT)
    .map((row): UnstampedSharedPipelineSummary => {
      return {
        pipelineId: buildSharedPipelineId(CANOPY_CLOUD_SERVER_ID, row.id),
        remoteId: row.id,
        createdById: row.createdBy.id,
        name: row.name,
        ...(row.description ? { description: row.description } : {}),
        source: '',
        origin: 'shared',
        ...(row.triggerTypes
          ? { triggerTypes: portablePipelineTriggerTypes(row.triggerTypes) }
          : {}),
        scopes: row.scopes ?? ['directory'],
      };
    });
}

async function fetchPersonalSharedPipelineSummaries(): Promise<
  UnstampedSharedPipelineSummary[]
> {
  const response = await listSharedPipelines(
    {
      limit: SHARED_PIPELINE_LIST_LIMIT,
      triggerType: 'plan_ready',
    },
    { personalOnly: true },
  );
  return response.data
    .filter((row) => isAddressableSharedPipelineRemoteId(row.id))
    .slice(0, SHARED_PIPELINE_LIST_LIMIT)
    .map((row) => ({
      pipelineId: buildSharedPipelineId(CANOPY_CLOUD_SERVER_ID, row.id),
      remoteId: row.id,
      createdById: row.createdBy.id,
      name: row.name,
      ...(row.description ? { description: row.description } : {}),
      source: '',
      origin: 'shared' as const,
      ...(row.triggerTypes
        ? { triggerTypes: portablePipelineTriggerTypes(row.triggerTypes) }
        : {}),
      scopes: row.scopes ?? ['directory'],
    }));
}

async function loadSharedPipelineSummaries(): Promise<
  UnstampedSharedPipelineSummary[]
> {
  if (pipelineResourceContextEnabled()) return fetchSharedPipelineSummaries();
  const now = Date.now();
  if (
    sharedPipelineListMemo &&
    now - sharedPipelineListMemo.fetchedAt < SHARED_PIPELINE_LIST_TTL_MS
  ) {
    return sharedPipelineListMemo.rows;
  }
  if (
    sharedPipelineListFailedAt !== null &&
    now - sharedPipelineListFailedAt < SHARED_PIPELINE_LIST_FAILURE_TTL_MS
  ) {
    return [];
  }
  if (sharedPipelineListInFlight) return sharedPipelineListInFlight;
  const generation = sharedPipelineListGeneration;
  const operation = fetchSharedPipelineSummaries().then(
    (rows) => {
      if (generation !== sharedPipelineListGeneration) return [];
      sharedPipelineListMemo = { fetchedAt: Date.now(), rows };
      sharedPipelineListFailedAt = null;
      return rows;
    },
    (error: unknown) => {
      if (generation === sharedPipelineListGeneration) {
        sharedPipelineListFailedAt = Date.now();
      }
      throw error;
    },
  );
  sharedPipelineListInFlight = operation;
  const clearInFlight = (): void => {
    if (sharedPipelineListInFlight === operation) {
      sharedPipelineListInFlight = null;
    }
  };
  void operation.then(clearInFlight, clearInFlight);
  return operation;
}

async function loadPersonalSharedPipelineSummaries(): Promise<
  UnstampedSharedPipelineSummary[]
> {
  const now = Date.now();
  if (
    personalSharedPipelineListContextMismatch &&
    personalSharedPipelineListContextMismatchAt !== null &&
    now - personalSharedPipelineListContextMismatchAt <
      SHARED_PIPELINE_LIST_FAILURE_TTL_MS
  ) {
    throw personalSharedPipelineListContextMismatch;
  }
  personalSharedPipelineListContextMismatch = null;
  personalSharedPipelineListContextMismatchAt = null;
  if (
    personalSharedPipelineListMemo &&
    now - personalSharedPipelineListMemo.fetchedAt < SHARED_PIPELINE_LIST_TTL_MS
  ) {
    return personalSharedPipelineListMemo.rows;
  }
  if (
    personalSharedPipelineListFailedAt !== null &&
    now - personalSharedPipelineListFailedAt <
      SHARED_PIPELINE_LIST_FAILURE_TTL_MS
  ) {
    return [];
  }
  if (personalSharedPipelineListInFlight)
    return personalSharedPipelineListInFlight;
  const generation = sharedPipelineListGeneration;
  const operation = fetchPersonalSharedPipelineSummaries().then(
    (rows) => {
      if (generation !== sharedPipelineListGeneration) return [];
      personalSharedPipelineListMemo = { fetchedAt: Date.now(), rows };
      personalSharedPipelineListFailedAt = null;
      personalSharedPipelineListContextMismatch = null;
      personalSharedPipelineListContextMismatchAt = null;
      return rows;
    },
    (error: unknown) => {
      if (generation === sharedPipelineListGeneration) {
        if (
          error instanceof Error &&
          error.message.includes('context-mismatch')
        ) {
          personalSharedPipelineListContextMismatch = error;
          personalSharedPipelineListContextMismatchAt = Date.now();
          personalSharedPipelineListFailedAt = null;
        } else {
          personalSharedPipelineListFailedAt = Date.now();
        }
      }
      throw error;
    },
  );
  personalSharedPipelineListInFlight = operation;
  const clearInFlight = (): void => {
    if (personalSharedPipelineListInFlight === operation) {
      personalSharedPipelineListInFlight = null;
    }
  };
  void operation.then(clearInFlight, clearInFlight);
  return operation;
}

async function listSharedPipelineSummaries(
  target: PipelineListTarget,
  localPipelines: readonly PipelineInfo[],
  options: { deadlineMs?: number; personalOnly?: boolean } = {},
): Promise<RemoteControlPipelineSummary[]> {
  const load = (
    options.personalOnly
      ? loadPersonalSharedPipelineSummaries()
      : loadSharedPipelineSummaries()
  )
    .catch((error: unknown): UnstampedSharedPipelineSummary[] => {
      if (
        options.personalOnly &&
        error instanceof Error &&
        error.message.includes('context-mismatch')
      ) {
        throw error;
      }
      return [];
    })
    .then((rows) => withoutAuthorLinkedShares(rows, localPipelines));
  const visible =
    options.deadlineMs === undefined
      ? await load
      : await raceSharedPipelineDeadline(load, options.deadlineMs);
  return visible.map((unstamped) => {
    const {
      createdById: _createdById,
      remoteId: _remoteId,
      ...row
    } = unstamped;
    void _createdById;
    void _remoteId;
    return {
      ...row,
      workspaceLocalId: target.workspaceLocalId,
      worktreeLocalId: target.worktreeLocalId,
    };
  });
}

async function withoutAuthorLinkedShares(
  rows: UnstampedSharedPipelineSummary[],
  localPipelines: readonly PipelineInfo[],
): Promise<UnstampedSharedPipelineSummary[]> {
  if (rows.length === 0) return rows;
  let viewerId: string | undefined;
  try {
    const state = await loadCanopyCloudAccountPublicState();
    viewerId =
      state.hasApiKey === true && state.account ? state.account.id : undefined;
  } catch {
    return rows;
  }
  if (!viewerId) return rows;
  const authorIds = authorShareRemoteIds(localPipelines, viewerId);
  if (authorIds.size === 0) return rows;
  return rows.filter(
    (row) => !(row.createdById === viewerId && authorIds.has(row.remoteId)),
  );
}

function publishedLocalPipelines(
  pipelines: readonly PipelineInfo[],
  published: readonly (RemoteControlPipelineSummary | null)[],
): PipelineInfo[] {
  const ids = new Set<string>();
  for (const summary of published) {
    if (summary && !summary.ownedByAutomation) ids.add(summary.pipelineId);
  }
  return pipelines.filter((pipeline) => ids.has(pipeline.id));
}

async function raceSharedPipelineDeadline(
  load: Promise<UnstampedSharedPipelineSummary[]>,
  deadlineMs: number,
): Promise<UnstampedSharedPipelineSummary[]> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<UnstampedSharedPipelineSummary[]>((resolve) => {
    timer = setTimeout((): void => resolve([]), deadlineMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([load, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function listPipelines(
  request: RemoteControlPipelineListPayload = {},
): Promise<RemoteControlPipelineSummary[]> {
  if (request.worktreeId !== undefined) {
    try {
      validateId(request.worktreeId, 'worktreeId');
    } catch (error) {
      throw new RemoteControlServiceError(
        'invalid_payload',
        error instanceof Error ? error.message : 'Invalid worktreeId.',
      );
    }
  }
  const target = await resolvePipelineListTarget(request);
  if (!target) return [];
  const scope = {
    workspaceId: target.workspaceLocalId,
    worktreeId: target.worktreeLocalId,
  };
  let infos: PipelineInfo[] = [];
  const summaries = await withSharedProjectDiscovery(async () => {
    infos = await listRemoteControlPipelineInfos(scope);
    return summarizePipelines(target, infos, {
      loadDefinition: (pipeline) =>
        readDesktopPipelineSnapshot(
          pipeline.id,
          scope,
          PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER,
        ).then(
          (read) => ({ pipeline: read.data.content, document: read.document }),
          (): null => null,
        ),
    });
  });
  return [
    ...summaries.filter((summary) => summary !== null),
    ...(await listSharedPipelineSummaries(
      target,
      publishedLocalPipelines(infos, summaries),
      {
        deadlineMs: LIVE_SHARED_PIPELINE_DEADLINE_MS,
      },
    )),
  ];
}

function isPortableCheckoutRelativePath(value: string): boolean {
  if (!value || value.includes('\\') || value.startsWith('/')) return false;
  if (/^[a-zA-Z]:/.test(value)) return false;
  return value
    .split('/')
    .every(
      (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
    );
}

async function resolveConfinedCheckoutFilePath(
  cwd: string,
  realCwd: string | null,
  checkoutRelativePath: string | undefined,
): Promise<string | undefined> {
  if (
    !checkoutRelativePath ||
    !isPortableCheckoutRelativePath(checkoutRelativePath)
  ) {
    return undefined;
  }
  const candidatePath = resolve(cwd, checkoutRelativePath);
  if (!isPathInside(cwd, candidatePath)) return undefined;
  if (realCwd === null) return undefined;
  let realFile: string;
  try {
    realFile = await realpath(candidatePath);
  } catch {
    return undefined;
  }
  if (!isPathInside(realCwd, realFile)) return undefined;
  return candidatePath;
}

function isValidPipelineJobs(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((job: unknown) => {
    if (typeof job !== 'object' || job === null || Array.isArray(job)) {
      return false;
    }
    return Array.isArray(Reflect.get(job, 'steps'));
  });
}

function safeParseDaemonPipelineDocument(
  document: string,
): { pipeline: Pipeline; document: string } | null {
  try {
    const pipeline = parsePipelineText(document);
    if (!isValidPipelineJobs(pipeline.jobs)) return null;
    if (
      measureSerializedBytes(
        pipeline,
        UNATTENDED_PROJECT_DISCOVERY_LIMITS.maxSerializedBytes,
      ).exceeded
    ) {
      return null;
    }
    return { pipeline, document };
  } catch {
    return null;
  }
}

function toLocalPipelineInfo(
  item: CorePipelineWorktreeListItem,
  filePath: string,
): PipelineInfo {
  return {
    id: item.pipelineId,
    name: item.name,
    description: item.description,
    icon: item.icon,
    filename: item.filename,
    source: item.source,
    readonly: item.readonly,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    filePath,
    ...(item.triggerTypes ? { triggerTypes: item.triggerTypes } : {}),
    ...(item.stepCount !== undefined ? { stepCount: item.stepCount } : {}),
    ...(item.scopes ? { scopes: item.scopes } : {}),
    ...(item.remote
      ? {
          remote: {
            remoteId: item.remote.remoteId,
            shareScope: item.remote.shareScope,
            ...(item.remote.accountId
              ? { accountId: item.remote.accountId }
              : {}),
            contentHash: '',
            sharedAt: '',
          },
        }
      : {}),
  };
}

export const WORKTREE_COMPAT_PROJECT_DISCOVERY_BUDGET_MS = 5_000;

async function resolveCompatProjectCheckout(
  target: PipelineListTarget,
): Promise<{ readonly excludedDescendantRoots: readonly string[] } | null> {
  try {
    const { roots } = await getFileBrowserRoots(
      target.workspaceLocalId,
      target.worktreeLocalId,
    );
    const nonAttachment = roots.filter(
      (root) => root.rootKind !== 'attachments',
    );
    const root =
      nonAttachment.find((entry) => entry.rootKind === 'workspace-root') ??
      nonAttachment.find(
        (entry) =>
          entry.rootKind === 'standalone' &&
          entry.repoId === COWORK_WORKSPACE_FILE_ROOT_ID,
      ) ??
      (nonAttachment.length === 1 ? nonAttachment[0] : undefined);
    if (!root || resolve(root.absolutePath) !== resolve(target.cwd)) {
      return null;
    }
    const validated = await validateProjectCheckoutRoot(
      root.absolutePath,
      getDataDir(),
    );
    if (!validated.valid) return null;
    return { excludedDescendantRoots: root.excludedDescendantRoots };
  } catch {
    return null;
  }
}

export async function listPipelinesForWorktreeReadOnlyFallback(
  target: PipelineListTarget,
): Promise<RemoteControlPipelineListResult> {
  const checkout = await resolveCompatProjectCheckout(target);
  const signal = AbortSignal.timeout(
    WORKTREE_COMPAT_PROJECT_DISCOVERY_BUDGET_MS,
  );
  const [storedInfos, boundedProject] = await Promise.all([
    listStoredPipelineInfos({
      strict: false,
      projectId: target.workspaceLocalId,
    }),
    checkout
      ? readProjectPipelinesWithinBounds(
          target.cwd,
          UNATTENDED_PROJECT_DISCOVERY_LIMITS,
          'full',
          {
            excludedDescendantRoots: checkout.excludedDescendantRoots,
            signal,
          },
        ).catch(() => ({ pipelines: [], truncated: true }))
      : Promise.resolve({ pipelines: [], truncated: true }),
  ]);

  const allowedProject = await filterProjectPipelineContexts(
    boundedProject.pipelines,
    target.cwd,
    target.workspaceLocalId,
  );
  const infos = mergeRemoteControlPipelineInfos(storedInfos, allowedProject);
  const summaries = await summarizePipelines(target, infos, {
    loadDefinition: async (pipeline) => {
      if (!pipeline.filePath) return null;
      if (pipeline.source === 'project') {
        try {
          if (!checkout) return null;
          const loaded = await loadProjectPipelineWithinBounds(
            target.cwd,
            pipeline.filePath,
            undefined,
            {
              excludedDescendantRoots: checkout.excludedDescendantRoots,
              signal,
            },
          );
          return { pipeline: loaded };
        } catch {
          return null;
        }
      }
      try {
        const raw = await readFile(pipeline.filePath, 'utf8');
        return safeParseDaemonPipelineDocument(raw);
      } catch {
        return null;
      }
    },
  });
  return {
    pipelines: [
      ...summaries.filter((summary) => summary !== null),
      ...(await listSharedPipelineSummaries(
        target,
        publishedLocalPipelines(infos, summaries),
        {
          deadlineMs: LIVE_SHARED_PIPELINE_DEADLINE_MS,
        },
      )),
    ],
    ...(boundedProject.truncated || signal.aborted ? { truncated: true } : {}),
  };
}

export async function projectWorktreePipelineList(
  target: PipelineListTarget,
  daemonResult: Pick<
    CorePipelineWorktreeListResult,
    'pipelines' | 'shadowedStoredPipelines' | 'localOnlyProjectPipelines'
  >,
): Promise<RemoteControlPipelineSummary[]> {
  const realCwd = await realpath(target.cwd).catch(() => null);

  const storedCandidates: Array<{
    readonly order: number;
    readonly id: string;
    readonly item: CorePipelineWorktreeListItem;
    readonly parsed: { pipeline: Pipeline; document: string };
  }> = [];

  const allStoredItems = [
    ...daemonResult.pipelines.filter((item) => item.source !== 'project'),
    ...(daemonResult.shadowedStoredPipelines ?? []).filter(
      (item) => item.source !== 'project',
    ),
  ];
  const seenStoredIds = new Set<string>();
  for (const item of allStoredItems) {
    if (seenStoredIds.has(item.pipelineId)) continue;
    const parsed = safeParseDaemonPipelineDocument(item.document);
    if (!parsed) continue;
    seenStoredIds.add(item.pipelineId);
    storedCandidates.push({
      order: storedCandidates.length,
      id: item.pipelineId,
      item,
      parsed,
    });
  }

  const visibleProjectItems = daemonResult.pipelines.filter(
    (item) => item.source === 'project',
  );
  const projectCandidates: Array<{
    readonly order: number;
    readonly id: string;
    readonly filePath: string;
    readonly kind: 'visible' | 'local-only';
    readonly item?: CorePipelineWorktreeListItem;
    readonly parsed?: { pipeline: Pipeline; document: string };
  }> = [];

  const seenProjectIds = new Set<string>();
  for (const item of visibleProjectItems) {
    if (seenProjectIds.has(item.pipelineId)) continue;
    const parsed = safeParseDaemonPipelineDocument(item.document);
    if (!parsed) continue;
    const safeFilePath = await resolveConfinedCheckoutFilePath(
      target.cwd,
      realCwd,
      item.checkoutRelativePath,
    );
    if (!safeFilePath) continue;
    seenProjectIds.add(item.pipelineId);
    projectCandidates.push({
      order: projectCandidates.length,
      id: item.pipelineId,
      filePath: safeFilePath,
      kind: 'visible',
      item,
      parsed,
    });
  }

  for (const localOnly of daemonResult.localOnlyProjectPipelines ?? []) {
    if (seenProjectIds.has(localOnly.pipelineId)) continue;
    const safeFilePath = await resolveConfinedCheckoutFilePath(
      target.cwd,
      realCwd,
      localOnly.checkoutRelativePath,
    );
    if (!safeFilePath) continue;
    seenProjectIds.add(localOnly.pipelineId);
    projectCandidates.push({
      order: projectCandidates.length,
      id: localOnly.pipelineId,
      filePath: safeFilePath,
      kind: 'local-only',
    });
  }

  const [allowedStored, allowedProject] = await Promise.all([
    filterStoredPipelineContexts(storedCandidates, target.workspaceLocalId),
    filterProjectPipelineContexts(
      projectCandidates,
      target.cwd,
      target.workspaceLocalId,
    ),
  ]);

  const authorizedProjectIds = new Set(allowedProject.map((entry) => entry.id));
  const survivingStored = allowedStored
    .filter((entry) => !authorizedProjectIds.has(entry.id))
    .sort((left, right) => left.order - right.order);
  const authorizedVisibleProject = allowedProject
    .filter(
      (
        entry,
      ): entry is typeof entry & {
        readonly item: CorePipelineWorktreeListItem;
        readonly parsed: { pipeline: Pipeline; document: string };
      } => entry.kind === 'visible' && Boolean(entry.item && entry.parsed),
    )
    .sort((left, right) => left.order - right.order);

  const parsedByPipelineId = new Map<
    string,
    { pipeline: Pipeline; document: string }
  >();
  const mergedInfos: PipelineInfo[] = [];

  for (const entry of survivingStored) {
    parsedByPipelineId.set(entry.id, entry.parsed);
    mergedInfos.push(toLocalPipelineInfo(entry.item, entry.item.filename));
  }
  for (const entry of authorizedVisibleProject) {
    parsedByPipelineId.set(entry.id, entry.parsed);
    mergedInfos.push(toLocalPipelineInfo(entry.item, entry.filePath));
  }

  const summaries = await summarizePipelines(target, mergedInfos, {
    loadDefinition: (pipeline) =>
      Promise.resolve(parsedByPipelineId.get(pipeline.id) ?? null),
  });

  return [
    ...summaries.filter((summary) => summary !== null),
    ...(await listSharedPipelineSummaries(
      target,
      publishedLocalPipelines(mergedInfos, summaries),
      {
        deadlineMs: LIVE_SHARED_PIPELINE_DEADLINE_MS,
      },
    )),
  ];
}

export function projectWorktreePipelineGetResult(
  pipeline: Pipeline,
): RemoteControlPipelineGetResult {
  const triggerTypes = getTriggerTypes(pipeline.on);
  if (hasOnlyLocalPipelineTriggers(triggerTypes)) {
    throw new RemoteControlServiceError('not_found', 'Workflow not found.');
  }
  const remoteControlPipeline: Pipeline = {
    ...pipeline,
    on: setTriggerTypes(
      pipeline.on,
      portablePipelineTriggerTypes(triggerTypes),
    ),
  };
  return {
    definition: toPipelineDefinitionViewModelWithoutCanonicalYaml(
      remoteControlPipeline,
    ),
    ...(getTriggerTypes(pipeline.on).includes('dispatch')
      ? projectRemoteControlPipelineDispatchInputs(
          remoteControlInputDefs(pipeline, 'dispatch'),
        )
      : {}),
  };
}

export interface StrictPipelineList {
  pipelines: RemoteControlPipelineSummary[];
  truncated: boolean;
}

export interface StrictPipelineListPass {
  storedInfos(): Promise<PipelineInfo[]>;
  loadStoredDefinition(
    pipeline: PipelineInfo,
  ): Promise<{ pipeline: Pipeline } | null>;
}

export function createStrictPipelineListPass(): StrictPipelineListPass {
  let stored: Promise<PipelineInfo[]> | undefined;
  const definitions = new Map<string, Promise<{ pipeline: Pipeline } | null>>();
  return {
    storedInfos() {
      if (stored) return stored;
      const read = listStoredPipelineInfos({
        strict: true,
        projectId: '',
        personalOnly: true,
      });
      stored = read;
      read.catch(() => {
        if (stored === read) stored = undefined;
      });
      return read;
    },
    loadStoredDefinition(pipeline) {
      const filePath = pipeline.filePath;
      if (!filePath) return Promise.resolve(null);
      let loaded = definitions.get(filePath);
      if (!loaded) {
        loaded = loadProjectPipelineFromDisk(filePath).then(
          (definition) => ({ pipeline: definition }),
          (): null => null,
        );
        definitions.set(filePath, loaded);
      }
      return loaded;
    },
  };
}

export async function listPipelinesStrict(
  target: PipelineListTarget,
  pass?: StrictPipelineListPass,
): Promise<StrictPipelineList> {
  await access(target.cwd);
  const discovered = await discoverProjectPipelinesBoundedWithDocuments(
    target.cwd,
    STRICT_DISCOVERY_LIMITS,
  );
  const merged = mergeRemoteControlPipelineInfos(
    await (pass
      ? pass.storedInfos()
      : listStoredPipelineInfos({
          strict: true,
          projectId: target.workspaceLocalId,
          personalOnly: true,
        })),
    await filterProjectPipelineContexts(
      discovered.pipelines,
      target.cwd,
      target.workspaceLocalId,
      serializeWorkspaceContext(PERSONAL_WORKSPACE_CONTEXT),
    ),
  );
  const summaries = await summarizePipelines(target, merged, {
    definitionBudget: {
      remainingBytes: STRICT_DISCOVERY_LIMITS.maxSerializedBytes,
    },
    checkoutDocuments: discovered.documents,
    ...(pass
      ? {
          loadDefinition: (
            pipeline: PipelineInfo,
          ): Promise<{ pipeline: Pipeline } | null> =>
            pipeline.source === 'user' || pipeline.source === 'bundled'
              ? pass.loadStoredDefinition(pipeline)
              : loadDefinitionFromDisk(pipeline),
        }
      : {}),
  });
  const pipelines: RemoteControlPipelineSummary[] = [];
  for (const summary of summaries) {
    if (
      summary &&
      !exceedsSerializedBudget(
        withoutInstalledAt(summary),
        STRICT_PIPELINE_SUMMARY_MAX_BYTES,
      )
    ) {
      pipelines.push(sanitizePipelineSummaryForSync(summary));
    }
  }
  const shared = await listSharedPipelineSummaries(
    target,
    publishedLocalPipelines(merged, pipelines),
    { personalOnly: true },
  );
  const localPipelineCount = pipelines.length;
  for (const summary of shared) {
    if (!exceedsSerializedBudget(summary, STRICT_PIPELINE_SUMMARY_MAX_BYTES)) {
      pipelines.push(sanitizePipelineSummaryForSync(summary));
    }
  }
  return {
    pipelines,
    truncated: discovered.truncated || localPipelineCount < summaries.length,
  };
}

function withoutInstalledAt(
  summary: RemoteControlPipelineSummary,
): RemoteControlPipelineSummary {
  const undated = { ...summary };
  delete undated.installedAt;
  return undated;
}

function canShareRemoteControlPipeline(pipeline: PipelineInfo): boolean {
  return pipeline.source !== 'shared' && Boolean(pipeline.filePath);
}

async function ownedByAutomations(): Promise<ReadonlySet<string>> {
  try {
    const { automationOwnedPipelineIds } =
      await import('../automations/owned-pipeline');
    return await automationOwnedPipelineIds();
  } catch {
    return new Set();
  }
}

const sameSet = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean =>
  JSON.stringify([...(a ?? [])].sort()) ===
  JSON.stringify([...(b ?? [])].sort());

const REVISION_DEFINITION_MAX_SERIALIZED_BYTES = 1024 * 1024;

function rereadMatchesDiscovery(
  definition: Pipeline,
  pipeline: PipelineInfo,
): boolean {
  if (definition.name !== pipeline.name) return false;
  if (!sameSet(getTriggerTypes(definition.on), pipeline.triggerTypes))
    return false;
  if (
    measureSerializedBytes(definition, REVISION_DEFINITION_MAX_SERIALIZED_BYTES)
      .exceeded
  )
    return false;
  try {
    return sameSet(
      normalizePipeline(definition, {
        defaultShell: getDefaultShellTypeForCurrentProcess(),
      }).scope ?? ['directory'],
      pipeline.scopes ?? ['directory'],
    );
  } catch {
    return false;
  }
}

function loadDefinitionFromDisk(
  pipeline: PipelineInfo,
): Promise<{ pipeline: Pipeline } | null> {
  return pipeline.filePath
    ? loadProjectPipelineFromDisk(pipeline.filePath).then(
        (loaded) => ({ pipeline: loaded }),
        (): null => null,
      )
    : Promise.resolve(null);
}

async function summarizePipelines(
  { workspaceLocalId, worktreeLocalId }: PipelineListTarget,
  pipelines: PipelineInfo[],
  options: {
    definitionBudget?: { remainingBytes: number };
    loadDefinition?: (
      pipeline: PipelineInfo,
    ) => Promise<{ pipeline: Pipeline; document?: string } | null>;
    checkoutDocuments?: ReadonlyMap<
      string,
      { pipeline: Pipeline; serializedBytes: number }
    >;
  } = {},
): Promise<(RemoteControlPipelineSummary | null)[]> {
  const load: (
    pipeline: PipelineInfo,
  ) => Promise<{ pipeline: Pipeline; document?: string } | null> =
    options.loadDefinition ?? loadDefinitionFromDisk;
  const loadRow = (
    pipeline: PipelineInfo,
  ): Promise<{
    pipeline: Pipeline;
    document?: string;
    serializedBytes?: number;
  } | null> => {
    if (options.checkoutDocuments && pipeline.source === 'project') {
      const document = pipeline.filePath
        ? options.checkoutDocuments.get(pipeline.filePath)
        : undefined;
      return Promise.resolve(document ?? null);
    }
    return load(pipeline);
  };
  const owned = await ownedByAutomations();
  return Promise.all(
    pipelines
      .filter(
        (pipeline) => !hasOnlyLocalPipelineTriggers(pipeline.triggerTypes),
      )
      .map(async (pipeline) => {
        const loaded =
          pipeline.filePath &&
          (pipeline.triggerTypes?.includes('dispatch') ||
            pipeline.triggerTypes?.includes('task_ready') ||
            pipeline.triggerTypes?.includes('plan_ready'))
            ? await loadRow(pipeline)
            : null;
        const definition = loaded?.pipeline ?? null;
        const revision =
          loaded?.document !== undefined &&
          rereadMatchesDiscovery(loaded.pipeline, pipeline)
            ? pipelineDocumentRevision(loaded.document)
            : undefined;
        if (definition && options.definitionBudget) {
          const budget = options.definitionBudget;
          const recorded = loaded?.serializedBytes;
          const measured =
            recorded === undefined
              ? measureSerializedBytes(definition, budget.remainingBytes)
              : { bytes: recorded, exceeded: recorded > budget.remainingBytes };
          budget.remainingBytes = Math.max(
            0,
            budget.remainingBytes - measured.bytes,
          );
          if (measured.exceeded) return null;
        }
        const taskReadyInputs = definition
          ? remoteControlInputDefs(definition, 'task_ready')
          : undefined;
        const planReadyInputs = definition
          ? remoteControlInputDefs(definition, 'plan_ready')
          : undefined;
        const installedAt =
          pipeline.source === 'user'
            ? normalizeInstalledAt(pipeline.createdAt)
            : undefined;
        return {
          workspaceLocalId,
          worktreeLocalId,
          pipelineId: pipeline.id,
          name: pipeline.name,
          ...(definition
            ? {
                hasRequiredInputs: Object.values(
                  getTriggerInputDefs(definition.on, 'dispatch') ?? {},
                ).some(
                  (input) =>
                    input.required === true && input.default === undefined,
                ),
              }
            : {}),
          description: pipeline.description,
          source: pipeline.filename,
          origin:
            pipeline.source === 'bundled' || pipeline.source === 'user'
              ? pipeline.source
              : 'project',
          ...(pipeline.triggerTypes
            ? {
                triggerTypes: portablePipelineTriggerTypes(
                  pipeline.triggerTypes,
                ),
              }
            : {}),
          ...(pipeline.stepCount !== undefined
            ? { stepCount: pipeline.stepCount }
            : {}),
          scopes: pipeline.scopes ?? ['directory'],
          ...(canShareRemoteControlPipeline(pipeline)
            ? { shareable: true }
            : {}),
          ...(pipeline.remote
            ? {
                shareRemoteId: pipeline.remote.remoteId,
                shareScope: pipeline.remote.shareScope,
              }
            : {}),
          ...(pipeline.source === 'user' && owned.has(pipeline.id)
            ? { ownedByAutomation: true }
            : {}),
          ...(installedAt === undefined ? {} : { installedAt }),
          ...(taskReadyInputs && Object.keys(taskReadyInputs).length > 0
            ? projectRemoteControlPipelineMetadata({ taskReadyInputs })
            : {}),
          ...(planReadyInputs && Object.keys(planReadyInputs).length > 0
            ? projectRemoteControlPipelineMetadata({ planReadyInputs })
            : {}),
          ...(revision ? { revision } : {}),
        };
      }),
  );
}

function parseCanopyCloudPipelineId(
  pipelineId: string,
): { serverId: string; remoteId: string } | null {
  if (!isSharedPipelineLocalId(pipelineId)) return null;
  const parsed = parseSharedPipelineLocalId(pipelineId);
  if (!parsed || parsed.serverId !== CANOPY_CLOUD_SERVER_ID) return null;
  return parsed;
}

export async function resolveWorktreeScope(
  projectId: string,
  worktreeId?: string,
): Promise<boolean> {
  return (
    (await resolvePipelineDefinitionTarget(projectId, worktreeId)) !== null
  );
}

export async function getPipeline(
  request: RemoteControlPipelineGetPayload,
): Promise<RemoteControlPipelineGetResult> {
  try {
    validatePipelineDefinitionLocator(request.pipelineId, 'pipelineId');
    validateId(request.projectId, 'projectId');
    if (request.worktreeId !== undefined) {
      validateId(request.worktreeId, 'worktreeId');
    }
  } catch (error) {
    throw new RemoteControlServiceError(
      'invalid_payload',
      error instanceof Error ? error.message : 'Invalid pipeline locator.',
    );
  }
  const sharedRef = parseCanopyCloudPipelineId(request.pipelineId);
  if (sharedRef) {
    const pipeline = await readDesktopPipeline(
      request.pipelineId,
      { workspaceId: request.projectId },
      PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER,
    ).then(
      (data) => data.content,
      (): null => null,
    );
    if (!pipeline) {
      throw new RemoteControlServiceError('not_found', 'Workflow not found.');
    }
    if (!getTriggerTypes(pipeline.on).includes('plan_ready')) {
      throw new RemoteControlServiceError('not_found', 'Workflow not found.');
    }
    const planReadyInputs = remoteControlInputDefs(pipeline, 'plan_ready');
    return {
      definition: toPipelineDefinitionViewModelWithoutCanonicalYaml(pipeline),
      ...(planReadyInputs && Object.keys(planReadyInputs).length > 0
        ? projectRemoteControlPipelineMetadata({ planReadyInputs })
        : {}),
    };
  }
  const target = await resolvePipelineDefinitionTarget(
    request.projectId,
    request.worktreeId,
  );
  if (!target) {
    throw new RemoteControlServiceError('not_found', 'Workflow not found.');
  }
  let pipeline: Pipeline;
  try {
    pipeline = (
      await readDesktopPipeline(
        request.pipelineId,
        { workspaceId: request.projectId, worktreeId: target.worktreeId },
        PIPELINE_DEFINITION_REMOTE_CONTROL_CALLER,
      )
    ).content;
  } catch (error) {
    if (isPipelineDefinitionNotFound(error))
      throw new RemoteControlServiceError('not_found', 'Workflow not found.');
    throw pipelineSourceFailure(error);
  }
  const triggerTypes = getTriggerTypes(pipeline.on);
  if (hasOnlyLocalPipelineTriggers(triggerTypes)) {
    throw new RemoteControlServiceError('not_found', 'Workflow not found.');
  }
  const remoteControlPipeline: Pipeline = {
    ...pipeline,
    on: setTriggerTypes(
      pipeline.on,
      portablePipelineTriggerTypes(triggerTypes),
    ),
  };
  return {
    definition: toPipelineDefinitionViewModelWithoutCanonicalYaml(
      remoteControlPipeline,
    ),
    ...(getTriggerTypes(pipeline.on).includes('dispatch')
      ? projectRemoteControlPipelineDispatchInputs(
          remoteControlInputDefs(pipeline, 'dispatch'),
        )
      : {}),
  };
}

export async function listPipelineRuns(
  request: RemoteControlPipelineListPayload & {
    workspaceLocalId?: string;
    workspaceId?: string;
    worktreeLocalId?: string;
  } = {},
): Promise<RemoteControlPipelineRun[]> {
  const workspaceLocalId = resolveWorkspaceId(request);
  const worktreeLocalId = request.worktreeLocalId ?? request.worktreeId;
  if (!workspaceLocalId || !worktreeLocalId) return [];
  const summaries = await listExecutionSummaries(getPipelineExecutionsDir());
  const selected = summaries
    .filter(
      (summary) =>
        summary.project_id === workspaceLocalId &&
        summary.worktree_id === worktreeLocalId,
    )
    .slice(0, request.limit ?? 20);
  const runs = await Promise.all(
    selected.map(async (summary) => {
      const state = await loadExecutionState(
        summary.id,
        getPipelineExecutionsDir(),
      ).catch(() => null);
      return state
        ? stateToRemoteControlRun(state)
        : {
            localId: summary.id,
            runId: summary.id,
            pipelineId: summary.pipeline_id,
            pipelineName: summary.pipeline_name,
            workspaceLocalId,
            worktreeLocalId,
            status: mapRunStatus(summary.status),
            startedAt: summary.started_at,
            finishedAt: summary.completed_at,
            parentExecutionId: summary.parent_execution_id,
            hidden: summary.hidden,
            ...(await pipelineRunChatTurns(
              { projectId: workspaceLocalId, worktreeId: worktreeLocalId },
              summary.id,
            )),
          };
    }),
  );
  return runs.flatMap((run) => (run ? [run] : []));
}

function throwForPipelineActionFailure(response: {
  ok: boolean;
  error?: { code: string; message: string };
}): void {
  if (response.ok) return;
  const code =
    response.error?.code === 'invalid_target' ||
    response.error?.code === 'not_found'
      ? response.error.code
      : 'execution_failed';
  throw new RemoteControlServiceError(
    code,
    response.error?.message ?? 'Workflow execution action failed.',
  );
}

export async function listPipelineExecutions(
  request: RemoteControlPipelineExecutionListPayload,
): Promise<RemoteControlPipelineExecutionListResult> {
  validatePipelineExecutionScope(request);
  if (!request.projectId || !request.worktreeId) {
    throw new RemoteControlServiceError(
      'invalid_target',
      'projectId and worktreeId are required.',
    );
  }
  const cwd = await resolvePipelineCwd(request.projectId, request.worktreeId);
  const response = await listExecutions(
    {
      type: 'pipeline.execution_list',
      ...(request.limit === undefined ? {} : { limit: request.limit }),
    },
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: 'portal.pipeline.execution_list',
      cwd,
      getWindow: () => null,
      interfacePort: windowAgentInterfacePort(() => null),
    },
  );
  throwForPipelineActionFailure(response);
  const result = response.result;
  const executions =
    result &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    Array.isArray(result.executions)
      ? result.executions
      : [];
  const executionIds = executions.flatMap((execution) => {
    if (
      !execution ||
      typeof execution !== 'object' ||
      Array.isArray(execution) ||
      typeof execution.id !== 'string'
    ) {
      return [];
    }
    return [execution.id];
  });
  const states = await Promise.all(
    executionIds.map((executionId) =>
      loadExecutionState(executionId, getPipelineExecutionsDir()).catch(
        () => null,
      ),
    ),
  );
  const runs = (
    await Promise.all(
      states.map(async (state) => {
        if (!state) return null;
        assertExecutionMatchesScope(state, request);
        return stateToRemoteControlRun(state);
      }),
    )
  ).flatMap((run) => (run ? [run] : []));
  const totalMatches =
    result &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    typeof result.totalMatches === 'number'
      ? result.totalMatches
      : runs.length;
  return {
    runs,
    ...(totalMatches > runs.length ? { truncated: true } : {}),
  };
}

function parseDaemonExecutionState(
  state: CorePipelineExecutionState | null,
  expectedExecutionId: string,
): ExecutionState | null {
  if (!state) return null;
  try {
    return parseExecutionStateText(
      JSON.stringify(state),
      expectedExecutionId,
      getPipelineExecutionsDir(),
    );
  } catch {
    return null;
  }
}

export async function projectWorktreePipelineExecutions(
  request: RemoteControlPipelineExecutionListPayload,
  daemon: {
    readonly executions: readonly CorePipelineExecutionState[];
    readonly totalMatches: number;
  },
): Promise<RemoteControlPipelineExecutionListResult> {
  validatePipelineExecutionScope(request);
  if (!request.projectId || !request.worktreeId) {
    throw new RemoteControlServiceError(
      'invalid_target',
      'projectId and worktreeId are required.',
    );
  }
  const runs = (
    await Promise.all(
      daemon.executions.map(async (rawState) => {
        const state = parseDaemonExecutionState(rawState, rawState.id);
        if (!state) return null;
        assertExecutionMatchesScope(state, request);
        return stateToRemoteControlRun(state);
      }),
    )
  ).flatMap((run) => (run ? [run] : []));
  return {
    runs,
    ...(daemon.totalMatches > runs.length ? { truncated: true } : {}),
  };
}

export type DaemonExecutionStateLoader = () => Promise<
  | {
      readonly served: true;
      readonly state: CorePipelineExecutionState | null;
    }
  | { readonly served: false }
>;

async function getPipelineExecutionUnlocked(
  request: RemoteControlPipelineExecutionGetPayload & PipelineExecutionScope,
  options: {
    loadFromDaemon?: DaemonExecutionStateLoader;
  } = {},
): Promise<RemoteControlPipelineRun | null> {
  validateId(request.executionId, 'executionId');
  validatePipelineExecutionScope(request);
  let state: ExecutionState | null;
  if (options.loadFromDaemon) {
    const daemon = await options.loadFromDaemon();
    state = daemon.served
      ? parseDaemonExecutionState(daemon.state, request.executionId)
      : await loadExecutionState(
          request.executionId,
          getPipelineExecutionsDir(),
        );
  } else {
    state = await loadExecutionState(
      request.executionId,
      getPipelineExecutionsDir(),
    );
  }
  assertExecutionMatchesScope(state, request);
  const run = state ? await stateToRemoteControlRun(state) : null;
  return run;
}

export function getPipelineExecution(
  request: RemoteControlPipelineExecutionGetPayload & PipelineExecutionScope,
  options: {
    loadFromDaemon?: DaemonExecutionStateLoader;
  } = {},
): Promise<RemoteControlPipelineRun | null> {
  return serializeKeyedOperation(
    remoteControlPipelineProjectionQueues,
    request.executionId,
    () => getPipelineExecutionUnlocked(request, options),
  );
}

function pipelineChatFollowUpReference(
  state: ExecutionState,
  output: RemoteControlPipelineChatFollowUpPreparePayload['output'],
): string | undefined {
  return output === 'plan'
    ? (state.event_data?.plan_ready?.plan_path ??
        state.event_data?.task_ready?.plan_path)
    : (state.report_outputs?.report_file ??
        state.report_outputs?.report_json_file);
}

export async function getPipelineFailureDebugContext(
  executionId: string,
): Promise<{
  prompt: string;
  failedStepCount: number;
  includedReportKinds: Array<'text' | 'json'>;
}> {
  validateId(executionId, 'executionId');
  const context = await readPipelineFailureDebugContext(
    executionId,
    createElectronExecutionRuntime(),
  );
  if (!context) {
    throw new RemoteControlServiceError(
      'not_found',
      'Workflow execution not found.',
    );
  }
  return context;
}

export async function stateToRemoteControlRun(
  state: Awaited<ReturnType<typeof loadExecutionState>>,
): Promise<RemoteControlPipelineRun | null> {
  if (!state?.project_id || !state.worktree_id) return null;
  const jobs = await buildRemoteControlPipelineJobs(state);
  const outputTail = trimUtf8Tail(
    jobs
      .flatMap((job) => [
        ...job.steps.map((step) => step.outputTail ?? ''),
        ...(job.variants ?? []).flatMap((variant) =>
          variant.steps.map((step) => step.outputTail ?? ''),
        ),
      ])
      .filter(Boolean)
      .join('\n'),
    RUN_TAIL_MAX_BYTES,
  );
  let remainingPauseRequestBytes = REMOTE_CONTROL_PAUSE_REQUESTS_MAX_BYTES;
  const pendingPauses: RemoteControlPipelinePauseCheckpoint[] = (
    state.pending_pauses ?? []
  ).map((checkpoint) => {
    const identity: RemoteControlPipelinePauseCheckpoint = {
      id: checkpoint.id,
      kind: checkpoint.kind,
      jobId: checkpoint.job_id,
      logicalJobId: checkpoint.logical_job_id,
      stepId: checkpoint.step_id,
    };
    const message =
      checkpoint.request?.message ?? pausedActionMessage(state, checkpoint);
    if (!checkpoint.request && message === undefined) return identity;

    const request = {
      ...(checkpoint.request?.title ? { title: checkpoint.request.title } : {}),
      ...(message ? { message } : {}),
      fields: (checkpoint.request?.fields ?? []).map((field) => ({ ...field })),
    };
    const measurement = measureSerializedBytes(
      request,
      remainingPauseRequestBytes,
    );
    if (measurement.exceeded) {
      return { ...identity, requestUnavailableReason: 'too_large' };
    }
    remainingPauseRequestBytes -= measurement.bytes;
    return { ...identity, request };
  });
  return {
    localId: state.id,
    runId: state.id,
    pipelineId: state.pipeline_id,
    pipelineName: state.pipeline_snapshot.name,
    survival: WorkerPipelineSurvivalAssessmentSchema.safeParse(
      state.survival_assessment,
    ).data,
    pausedAt: state.paused_at,
    ownerKind: executionOwnerKind(state.execution_context),
    workspaceLocalId: state.project_id,
    worktreeLocalId: state.worktree_id,
    status: mapRunStatus(state.status),
    startedAt: state.started_at,
    finishedAt: state.completed_at,
    parentExecutionId: state.parent_execution_id,
    hidden: state.hidden,
    outputTail,
    statusReasons: (state.status_reasons ?? []).map((reason) => ({
      id: reason.id,
      kind: reason.kind,
      code: reason.code,
      ...(reason.provider ? { provider: reason.provider } : {}),
      ...(reason.resets_at ? { resetsAt: reason.resets_at } : {}),
    })),
    pendingPauses,
    jobs,
    chatFollowUp: {
      planAvailable: Boolean(pipelineChatFollowUpReference(state, 'plan')),
      reportAvailable: Boolean(pipelineChatFollowUpReference(state, 'report')),
    },
    ...(await pipelineRunChatTurns(
      { projectId: state.project_id, worktreeId: state.worktree_id },
      state.id,
    )),
  };
}

function currentAttempt(job: JobResult | undefined): number {
  return Math.max(job?.retry_count ?? 0, job?.retry_history?.length ?? 0);
}

function currentIteration(job: JobResult | undefined): number {
  return Math.max(1, job?.iteration_count ?? 1);
}

function currentRecovery(step: StepResult): number {
  return step.recovery_count ?? 0;
}

function shouldHydrateMatrixStep(step: StepResult): boolean {
  return (
    step.status === 'running' ||
    step.status === 'paused' ||
    step.status === 'failure'
  );
}

async function buildRemoteControlPipelineJobs(
  state: ExecutionState,
): Promise<NonNullable<RemoteControlPipelineRun['jobs']>> {
  return Promise.all(
    Object.entries(state.pipeline_snapshot.jobs).map(
      async ([logicalJobId, logicalJob]) => {
        const group = state.job_groups?.[logicalJobId];
        const projectPhysical = async (
          physicalJobId: string,
        ): Promise<RemoteControlPipelineRunVariant> => {
          const definition =
            state.job_definitions?.[physicalJobId] ?? logicalJob;
          const result = state.jobs[physicalJobId];
          const steps = await Promise.all(
            definition.steps.map(async (stepDef) => {
              const step = result?.steps[stepDef.id];
              let outputTail: string | undefined;
              if (
                step &&
                result &&
                (group?.kind !== 'matrix' || shouldHydrateMatrixStep(step))
              ) {
                outputTail = await readStepOutputTail(
                  state,
                  definition.artifact_locator?.job_id ?? physicalJobId,
                  stepDef.id,
                  result,
                  step,
                  definition.artifact_locator?.matrix_child_id,
                );
              }
              const billingRoute = stepBillingRoute(step?.outputs);
              return {
                stepId: stepDef.id,
                name: stepDef.name ?? stepDef.id,
                status: mapRunStatus(step?.status ?? 'pending'),
                attempt: currentAttempt(result),
                iteration: currentIteration(result),
                ...(outputTail ? { outputTail } : {}),
                ...(billingRoute ? { billingRoute } : {}),
              };
            }),
          );
          return {
            jobId: physicalJobId,
            name: definition.name ?? physicalJobId,
            status: mapRunStatus(result?.status ?? 'pending'),
            matrix: definition.matrix?.values ?? {},
            steps,
          };
        };

        if (group?.kind === 'matrix') {
          const variants = await Promise.all(
            group.variant_job_ids.map(projectPhysical),
          );
          return {
            jobId: logicalJobId,
            name: logicalJob.name ?? logicalJobId,
            status: mapRunStatus(group.status),
            needs: [...logicalJob.needs],
            steps: [],
            variants,
            expansion: group.expansion,
            ...(group.error ? { expansionError: group.error } : {}),
          };
        }
        const physicalJobId = group?.variant_job_ids[0] ?? logicalJobId;
        const physical = await projectPhysical(physicalJobId);
        return {
          jobId: logicalJobId,
          name: logicalJob.name ?? logicalJobId,
          status: physical.status,
          needs: [...logicalJob.needs],
          steps: physical.steps,
        };
      },
    ),
  );
}

async function readStepOutputTail(
  state: ExecutionState,
  jobId: string,
  stepId: string,
  job: JobResult,
  step: StepResult,
  childId?: string,
): Promise<string | undefined> {
  const runtime = createElectronExecutionRuntime();
  const logPath =
    step.log_file ??
    getStepLogFilePath(
      runtime,
      state.id,
      jobId,
      stepId,
      currentAttempt(job),
      currentIteration(job),
      currentRecovery(step),
      childId,
    );
  const resolvedPath = resolve(logPath);
  if (!isPathInsideExecutionsDir(runtime.executionsDir, resolvedPath))
    return undefined;

  return stepTailReadLimit.run(async (): Promise<string | undefined> => {
    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fileHandle = await open(resolvedPath, 'r');
      const stats = await fileHandle.stat();
      if (!stats.isFile() || stats.size <= 0) return undefined;

      const readLength = Math.min(stats.size, STEP_TAIL_READ_BYTES);
      const start = stats.size - readLength;
      const bytes = Buffer.allocUnsafe(readLength);
      let bytesRead = 0;
      while (bytesRead < readLength) {
        const result = await fileHandle.read(
          bytes,
          bytesRead,
          readLength - bytesRead,
          start + bytesRead,
        );
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      if (bytesRead === 0) return undefined;
      const raw = bytes.subarray(0, bytesRead).toString('utf8');
      return trimUtf8Tail(raw.replace(/\r\n/g, '\n'), STEP_TAIL_MAX_BYTES);
    } catch {
      return undefined;
    } finally {
      await fileHandle?.close().catch(() => undefined);
    }
  });
}

function trimUtf8Tail(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= maxBytes) return value;
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && (bytes[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return bytes.subarray(start).toString('utf8');
}

export function pipelineToRemoteControlEntity(
  pipeline: RemoteControlPipelineSummary,
): RemoteControlEntityEnvelope {
  return {
    entityType: 'pipeline',
    localId: `${pipeline.worktreeLocalId}:${pipeline.pipelineId}`,
    parentLocalId: worktreeScopedParentLocalId(
      pipeline.workspaceLocalId,
      pipeline.worktreeLocalId,
    ),
    payload: pipeline,
  };
}
