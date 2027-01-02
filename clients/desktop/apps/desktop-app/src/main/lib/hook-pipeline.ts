import { z } from 'zod';
import {
  OperationCancelRefusedError,
  OperationRecoveryUnavailableError,
} from '@canopy/core-runtime/node/operations/service';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferencesOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  isRecoveryUnavailable,
  retryQueuedRead,
  saveQueuedStop,
  savedWorktreeMatches,
} from './hook-queue-retry';
import {
  InitiatedWorkHookOriginContextSchema,
  isTerminalOperationStatus,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import type {
  HookQueueHost,
  HookQueueEntryRef,
  HookQueueSavedEntry,
} from '@canopy/core-runtime/node/initiated-work';
import { getHookQueue } from './hook-initiated-work';
import { revalidateQueuedHookWork } from './hook-recovery';
import { getErrorCode, isRecord } from './error-properties';
import { validateId } from './validation';
import { logMainProcessWarn } from './main-process-logging';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import type { ChildPipelineAuthorization } from '@canopy/execution-engine/node/pipelines/executor/child-pipeline-resolver';
import {
  backgroundExecutionDeniedMessage,
  backgroundExecutionRetryMessage,
} from '@canopy/desktop-shared/node/background-execution-context';
import {
  pipelineContextResources,
  localPipelineContextResources,
} from '@canopy/desktop-shared/node/background-execution-context';
import {
  authorizeBackgroundExecution,
  backgroundExecutionContextEnabled,
} from '../services/background-execution-context';
import { publishForeignPipelineQueueActivity } from '../services/foreign-activity-sources';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  interpolateHookTemplate,
  pipelineHookUnsupportedSpeedError,
  type PipelineHookAction,
} from '@canopy/desktop-shared/hooks';
import {
  DEFAULT_CODEX_SPEED,
  isCodexSpeed,
  type CodexSpeed,
  readCodexSpeedRecord,
  withCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import type { AgentModelConfig } from '@canopy/desktop-shared/types';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import {
  getTriggerTypes,
  type Pipeline,
  type PipelineData,
  type PipelineInputDef,
  type PipelinePreferenceLocator,
} from '@canopy/execution-engine/types/pipeline';
import { sendToWindow } from './window-send';
import {
  createPipelineExecutionId,
  loadExecutionState,
  getNormalizedTriggerInputDefs,
  resolvePipelineInputs,
  type ExecutePipelineRequestOptions,
  type PipelineTriggerSource,
} from '@canopy/execution-engine/node/pipelines/executor';
import { getProjectPipelinesDirCandidates } from '../pipelines/config-paths';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';
import {
  getCreatedAt,
  getProjectPipelineId,
  ProjectPipelineFileRefusal,
  loadProjectPipelineWithinBounds,
} from '../pipelines/project-pipeline-discovery';
import {
  startPipelineExecutionFromMain,
  validateProjectPipelineAccess,
} from '../pipelines/pipeline-handlers';
import { onPerformanceLimitsChange } from './performance-limits';
import { readPreferencesFile } from './preferences-store';
import {
  hasActivePipelineExecutions,
  hasFreeExecutionSlot,
  getActiveExecutionHandle,
  isExecutionReservedBy,
  releaseExecutionReservation,
  reserveExecution,
  subscribeToActiveCountChange,
} from '../pipelines/pipeline-execution-registry';

export type HookPipelineLaunchResult =
  | { status: 'started'; pipelineName: string; executionId: string }
  | { status: 'queued'; pipelineName: string; queueId: string }
  | { status: 'ended'; pipelineName: string; queueId: string };

interface ResolvedHookPipeline {
  pipeline: PipelineData;
  pipelineId: string;
  pipelineFilePath?: string;
  repoPath: string;
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
  pipelineName: string;
}

export interface QueuedHookPipelinePayload {
  identity: { operationId: string; actionIndex: number };
  projectId: string;
  worktreeId: string;
  cwd: string;
  action: PipelineHookAction;
  pipelineId: string;
  pipelineName: string;
  executionId: string;
  inputs?: Record<string, string>;
  codexSpeed: CodexSpeed;
  triggerSource: PipelineTriggerSource;
  enqueuedAt: string;
}

const queuedHookPipelinePayloadSchema = z.object({
  identity: z.object({
    operationId: z.string(),
    actionIndex: z.number().int().nonnegative(),
  }),
  projectId: z.string(),
  worktreeId: z.string(),
  cwd: z.string(),
  action: z.object({
    type: z.literal('pipeline'),
    source: z.enum(['bundled', 'curated', 'local', 'project']),
    id: z.string(),
    inputs: z.record(z.string(), z.string()).optional(),
    executionContext: z.string().optional(),
  }),
  pipelineId: z.string(),
  pipelineName: z.string(),
  executionId: z.string(),
  inputs: z.record(z.string(), z.string()).optional(),
  codexSpeed: z.custom<CodexSpeed>(
    (value) => isCodexSpeed(value) && value !== 'ultrafast',
  ),
  triggerSource: z.object({
    kind: z.literal('hook'),
    hook_key: z.string(),
    hook_label: z.string(),
    trigger_name: z.string(),
    target: z.enum(['project', 'workspace-root', 'workspace-repo']),
    action_index: z.number().int(),
    triggered_at: z.string(),
    repo_id: z.string().optional(),
    repo_name: z.string().optional(),
  }),
  enqueuedAt: z.string(),
});

export function parseQueuedHookPipelinePayload(
  value: unknown,
): QueuedHookPipelinePayload | null {
  const parsed = queuedHookPipelinePayloadSchema.safeParse(value);
  if (!parsed.success) return null;
  try {
    validateId(parsed.data.identity.operationId, 'operationId');
    validateId(parsed.data.projectId, 'projectId');
    validateId(parsed.data.worktreeId, 'worktreeId');
    return parsed.data;
  } catch {
    return null;
  }
}

interface QueuedHookPipelineInvocation {
  queueId: string;
  identity: QueuedHookPipelinePayload['identity'];
  action: PipelineHookAction;
  inputs?: Record<string, string>;
  codexSpeed: CodexSpeed;
  operationId?: string;
  admission: Promise<void>;
  recoveryOrder?: number;
  recovery?: {
    abort: AbortController;
    checking: boolean;
    priorityMs?: number;
    prepare(onRetry?: () => void): Promise<RecoveredWorkflow>;
  };
  recovering: boolean;
  cancelPending?: Promise<void>;
  cancellationCleanup?: Promise<void>;
  cancelConfirmed?: boolean;
  held?: boolean;
  retryTimer?: NodeJS.Timeout;
  retryDelayMs?: number;
  releaseCheck?: object;
  waitReason?: string;
  starting: boolean;
  projectId: string;
  worktreeId: string;
  pipelineId: string;
  pipelineName: string;
  pipeline: Pipeline;
  options: ExecutePipelineRequestOptions & { cwd: string; executionId: string };
  triggerSource: PipelineTriggerSource;
  getWindow: () => BrowserWindow | null;
  enqueuedAt: string;
  cancelled: boolean;
  contextResources: ReturnType<typeof pipelineContextResources>;
  executionContext?: string;
}

type RecoveredWorkflow =
  | { status: 'invalidated'; message: string }
  | { status: 'valid'; invocation: QueuedHookPipelineInvocation };

type QueuedHookPipelineCard = Pick<
  QueuedHookPipelineInvocation,
  | 'queueId'
  | 'projectId'
  | 'worktreeId'
  | 'pipelineId'
  | 'pipelineName'
  | 'enqueuedAt'
  | 'triggerSource'
  | 'getWindow'
> & { options: { executionId: string }; waitReason?: string };

const queuedHookPipelines: QueuedHookPipelineInvocation[] = [];
let drainChain = Promise.resolve();
const MAX_PRIORITY_MS = 5_000;
let preferred: QueuedHookPipelineInvocation | undefined;
let admissionChain = Promise.resolve();
let suppressActiveCountDrain = false;
const recoveringHookPipelines = new Map<
  string,
  {
    operationId: string;
    projectId: string | undefined;
    worktreeId: string | undefined;
    recoveryOrder: number;
    abort: AbortController;
    resuming: boolean;
    cancelled: boolean;
    held?: QueuedHookPipelineCard;
    endedBecause?: string;
  }
>();
let nextRecoveryOrder = 0;
let hookPipelineQueueHostRegistered = false;
const RECOVERY_RETRY_REASON =
  "Couldn't check this queued workflow. Trying again. You can cancel it.";
const CANOPY_TEMPLATE_TOKEN_PATTERN = /\{\{CANOPY_[A-Z0-9_]+\}\}/g;

function isSafeProjectPipelineRelativePath(relativePath: string): boolean {
  if (
    path.posix.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath)
  ) {
    return false;
  }

  const segments = relativePath.split(/[\\/]/);
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === '.' || segment === '..',
    )
  ) {
    return false;
  }

  const extension = path.posix
    .extname(relativePath.replace(/\\/g, '/'))
    .toLowerCase();
  return extension === '.yml' || extension === '.yaml';
}

function getStoredPipelineSource(
  source: PipelineHookAction['source'],
): 'bundled' | 'user' {
  return source === 'bundled' ? 'bundled' : 'user';
}

const UNREADABLE_DETAILS =
  "This queued hook work's saved details could not be read, so it was not run.";

const START_FAILED = 'The queued workflow could not start.';

const RELEASED_REASON =
  "This workflow is paused because its saved details can't be checked. You can cancel it.";

const CATALOG_REFUSAL =
  "Couldn't load the workflow. The catalog denied access or returned invalid details.";

class QueuedReadUnavailable extends Error {}

function unavailableDefinition(error: unknown): boolean {
  if (error instanceof QueuedReadUnavailable) return true;
  if (error instanceof ProjectPipelineFileRefusal)
    return error.reason === 'changed-during-read';
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code !== 'ENOENT' &&
    error.code !== 'ENOTDIR'
  );
}

async function resolveHookPipeline(args: {
  action: PipelineHookAction;
  cwd: string;
  strict?: boolean;
}): Promise<ResolvedHookPipeline> {
  const id = args.action.id.trim();
  if (!id) {
    throw new Error('Workflow hook action id must not be empty');
  }

  if (args.action.source === 'curated') {
    const { getManagedCuratedPipeline, InvalidCatalogResponseError } =
      await import('../pipelines/curated-pipeline-catalog');
    const pipeline = await getManagedCuratedPipeline(id, args.strict).catch(
      (error: unknown) => {
        if (!args.strict) throw error;
        if (
          error instanceof InvalidCatalogResponseError ||
          (isRecord(error) &&
            error.status === 403 &&
            (!('isValidatedServerError' in error) ||
              error.isValidatedServerError === true))
        )
          throw new Error(CATALOG_REFUSAL);
        throw new QueuedReadUnavailable();
      },
    );
    return {
      pipeline,
      pipelineId: id,
      repoPath: args.cwd,
      pipelinePreferenceLocator: {
        type: 'stored',
        source: 'curated',
        value: id,
        ...(pipeline.info.curatedContentHash
          ? { contentHash: pipeline.info.curatedContentHash }
          : {}),
      },
      pipelineName: pipeline.content.name ?? id,
    };
  }

  if (args.action.source !== 'project') {
    const result = getStoredPipelineBySource(
      getStoredPipelineSource(args.action.source),
      id,
      args.strict,
    );
    if (!result.success || !result.data) {
      throw new Error(result.error || `Workflow not found: ${id}`);
    }
    return {
      pipeline: result.data,
      pipelineId: id,
      repoPath: args.cwd,
      pipelinePreferenceLocator: {
        type: 'stored',
        source: getStoredPipelineSource(args.action.source),
        value: id,
      },
      pipelineName: result.data.content.name ?? id,
    };
  }

  if (!isSafeProjectPipelineRelativePath(id)) {
    throw new Error(
      'Project workflow hook id must be a safe relative .yml or .yaml path',
    );
  }

  const normalizedRelativePath = id.replace(/\\/g, '/');
  const pipelineId = getProjectPipelineId(normalizedRelativePath);
  let validated:
    | Awaited<ReturnType<typeof validateProjectPipelineAccess>>
    | undefined;

  for (const rootDir of getProjectPipelinesDirCandidates(args.cwd)) {
    const normalizedFilePath = path.resolve(rootDir, normalizedRelativePath);
    const candidate = await validateProjectPipelineAccess({
      id: pipelineId,
      cwd: args.cwd,
      filePath: normalizedFilePath,
    }).catch((error: unknown) => {
      const code = getErrorCode(error);
      if (args.strict && (code === 'ELOOP' || code === 'ENAMETOOLONG'))
        throw new ProjectPipelineFileRefusal('not-a-file');
      throw error;
    });
    if (!candidate.success) {
      validated ??= candidate;
      continue;
    }
    try {
      await stat(candidate.data.filePath);
      validated = candidate;
      break;
    } catch (error) {
      if (args.strict && unavailableDefinition(error)) throw error;
      if (!args.strict) validated ??= candidate;
    }
  }

  if (!validated?.success) {
    throw new Error(
      validated?.error ?? 'Project workflow could not be resolved',
    );
  }

  const [content, fileStats] = await Promise.all([
    loadProjectPipelineWithinBounds(args.cwd, validated.data.filePath),
    stat(validated.data.filePath),
  ]).catch((error: unknown) => {
    const code = getErrorCode(error);
    if (args.strict && (code === 'ENOENT' || code === 'ENOTDIR'))
      throw new ProjectPipelineFileRefusal('changed-during-read');
    throw error;
  });
  const relativeFilePath = path
    .relative(validated.data.rootDir, validated.data.filePath)
    .split(path.sep)
    .join('/');

  return {
    pipeline: {
      info: {
        id: pipelineId,
        name: content.name,
        description: content.description ?? '',
        icon: content.icon ?? '',
        filename: relativeFilePath,
        createdAt: getCreatedAt(fileStats),
        updatedAt: fileStats.mtime.toISOString(),
        source: 'project',
        readonly: true,
        filePath: validated.data.filePath,
      },
      content,
    },
    pipelineId,
    pipelineFilePath: validated.data.filePath,
    repoPath: args.cwd,
    pipelinePreferenceLocator: {
      type: 'file',
      value: validated.data.filePath,
    },
    pipelineName: content.name ?? id,
  };
}

function isCanopyPlaceholderOnlyTemplate(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const remainder = trimmed.replace(CANOPY_TEMPLATE_TOKEN_PATTERN, '');
  return remainder.trim().length === 0;
}

function interpolateAndNormalizeInputs(args: {
  inputs: Record<string, string> | undefined;
  env: Record<string, string | undefined>;
  definitions: Record<string, PipelineInputDef> | undefined;
}): Record<string, string> | undefined {
  if (!args.inputs) {
    return undefined;
  }

  const nextInputs: Record<string, string> = {};
  for (const [key, rawValue] of Object.entries(args.inputs)) {
    const interpolatedValue = interpolateHookTemplate(rawValue, args.env);
    const definition = args.definitions?.[key];
    const shouldDropBlankOptionalInput =
      interpolatedValue.length === 0 &&
      definition !== undefined &&
      definition.required !== true;
    const shouldDropMissingRequiredPlaceholderInput =
      interpolatedValue.length === 0 &&
      definition?.required === true &&
      isCanopyPlaceholderOnlyTemplate(rawValue);
    if (
      shouldDropBlankOptionalInput ||
      shouldDropMissingRequiredPlaceholderInput
    ) {
      continue;
    }
    nextInputs[key] = interpolatedValue;
  }

  return Object.keys(nextInputs).length > 0 ? nextInputs : undefined;
}

function getDispatchInputDefinitions(args: {
  pipeline: Pipeline;
  label: string;
}): Record<string, PipelineInputDef> | undefined {
  if (!getTriggerTypes(args.pipeline.on).includes('dispatch')) {
    throw new Error(
      `Workflow "${args.label}" does not define a dispatch trigger`,
    );
  }

  const normalized = normalizePipeline(args.pipeline);
  return getNormalizedTriggerInputDefs(normalized, 'dispatch');
}

function assertDispatchPipeline(args: {
  inputDefinitions: Record<string, PipelineInputDef> | undefined;
  inputs: Record<string, string> | undefined;
}): void {
  resolvePipelineInputs(args.inputDefinitions, args.inputs);
}

function behindRecovery(entry: QueuedHookPipelineInvocation): boolean {
  const place = queuedHookPipelines.indexOf(entry);
  for (const [queueId, waiting] of recoveringHookPipelines) {
    const waitingPlace = queuedHookPipelines.findIndex(
      (other) => other.queueId === queueId && !other.cancelled,
    );
    const ahead =
      waitingPlace >= 0 && place >= 0
        ? waitingPlace < place
        : waiting.recoveryOrder < (entry.recoveryOrder ?? Infinity);
    if (
      !waiting.held &&
      entry.projectId === waiting.projectId &&
      entry.worktreeId === waiting.worktreeId &&
      ahead
    )
      return true;
  }
  return false;
}

function removeInvocation(invocation: QueuedHookPipelineInvocation): void {
  const index = queuedHookPipelines.indexOf(invocation);
  if (index >= 0) queuedHookPipelines.splice(index, 1);
}

function awaitingRelease(
  ref: HookQueueEntryRef,
): QueuedHookPipelineInvocation | undefined {
  return queuedHookPipelines.find(
    (entry) =>
      entry.recovering &&
      !entry.cancelled &&
      entry.operationId === ref.operationId,
  );
}

function nextInvocation(): QueuedHookPipelineInvocation | undefined {
  const seen = new Set<string>();
  return queuedHookPipelines.find((entry) => {
    if (entry.cancelled || entry.held || entry.releaseCheck) return false;
    const target = `${entry.projectId}/${entry.worktreeId}`;
    if (seen.has(target)) return false;
    seen.add(target);
    return (
      entry.operationId !== undefined &&
      !entry.recovering &&
      !recoveringHookPipelines.has(entry.queueId) &&
      !entry.recovery?.checking &&
      !entry.cancellationCleanup &&
      !(entry.recovery && getHookQueue().recoverySignal?.aborted) &&
      !entry.cancelPending &&
      !entry.starting &&
      !behindRecovery(entry)
    );
  });
}

function toQueuedEntry(invocation: QueuedHookPipelineCard): {
  queueId: string;
  executionId: string;
  projectId: string;
  worktreeId: string;
  pipelineId: string;
  pipelineName: string;
  reason: 'pipeline-concurrency';
  reasonLabel: string;
  enqueuedAt: string;
  trigger_source: PipelineTriggerSource;
} {
  return {
    queueId: invocation.queueId,
    executionId: invocation.options.executionId,
    projectId: invocation.projectId,
    worktreeId: invocation.worktreeId,
    pipelineId: invocation.pipelineId,
    pipelineName: invocation.pipelineName,
    reason: 'pipeline-concurrency',
    reasonLabel:
      invocation.waitReason ?? 'Waiting for active pipeline runs to finish',
    enqueuedAt: invocation.enqueuedAt,
    trigger_source: invocation.triggerSource,
  };
}

function emitQueueEvent(
  target: QueuedHookPipelineCard | Pick<QueuedHookPipelineCard, 'getWindow'>,
  event:
    | { type: 'queued'; entry: ReturnType<typeof toQueuedEntry> }
    | { type: 'started'; queueId: string }
    | { type: 'cancelled'; queueId: string }
    | {
        type: 'failed';
        queueId: string;
        entry: ReturnType<typeof toQueuedEntry>;
        error: string;
      },
): void {
  if ('projectId' in target)
    publishForeignPipelineQueueActivity({
      type: event.type,
      executionId: target.options.executionId,
      projectId: target.projectId,
      worktreeId: target.worktreeId,
    });
  sendToWindow(
    target.getWindow(),
    PIPELINE_CHANNELS.PIPELINE_QUEUE_EVENT,
    event,
  );
}

function emitEnded(
  invocation: QueuedHookPipelineCard,
  status: OperationRecord['status'],
  error: string,
): void {
  const { queueId } = invocation;
  emitQueueEvent(
    invocation,
    status === 'completed'
      ? { type: 'started', queueId }
      : {
          type: 'failed',
          queueId,
          entry: toQueuedEntry(invocation),
          error,
        },
  );
}

function holdUntilReleased(
  invocation: QueuedHookPipelineInvocation,
  released: Promise<void>,
): void {
  invocation.recovering = true;
  invocation.admission = released;
  void released.then((): void => {
    if (invocation.admission !== released) return;
    invocation.recovering = false;
    scheduleDrain();
  });
}

const RETRY_INITIAL_MS = 1_000;
const RETRY_MAX_MS = 60_000;

function retryLater(
  invocation: QueuedHookPipelineInvocation,
  retry: () => void,
): void {
  const delay = invocation.retryDelayMs ?? RETRY_INITIAL_MS;
  invocation.retryDelayMs = Math.min(delay * 2, RETRY_MAX_MS);
  clearTimeout(invocation.retryTimer);
  invocation.retryTimer = setTimeout(retry, delay);
  invocation.retryTimer.unref();
}

function holdForRetry(invocation: QueuedHookPipelineInvocation): void {
  if (invocation.held) return;
  invocation.held = true;
  retryLater(invocation, () => {
    invocation.held = false;
    scheduleDrain();
  });
}

function releaseWithoutDrain(executionId: string): void {
  suppressActiveCountDrain = true;
  try {
    releaseExecutionReservation(executionId);
  } finally {
    suppressActiveCountDrain = false;
  }
}

interface InvocationAccess {
  decision: Awaited<ReturnType<typeof authorizeBackgroundExecution>>;
  authorizations: ChildPipelineAuthorization[] | undefined;
}

async function authorizeInvocation(
  invocation: QueuedHookPipelineInvocation,
): Promise<InvocationAccess> {
  const authorizations: ChildPipelineAuthorization[] | undefined =
    backgroundExecutionContextEnabled() ? [] : undefined;
  const decision = await authorizeBackgroundExecution(
    invocation.executionContext,
    invocation.contextResources,
    { projectId: invocation.projectId, worktreeId: invocation.worktreeId },
    authorizations,
  );
  return { decision, authorizations };
}

async function startReservedInvocation(
  invocation: QueuedHookPipelineInvocation,
  { decision, authorizations }: InvocationAccess,
  signal?: AbortSignal,
): Promise<{ success: true } | { success: false; error: string }> {
  if (signal?.aborted) {
    releaseExecutionReservation(invocation.options.executionId);
    return { success: false, error: 'Hook run cancelled.' };
  }
  if (!decision.allow) {
    releaseExecutionReservation(invocation.options.executionId);
    return {
      success: false,
      error: decision.transient
        ? backgroundExecutionRetryMessage('run')
        : backgroundExecutionDeniedMessage(decision.reason, {
            ...(decision.subject ? { subject: decision.subject } : {}),
          }),
    };
  }
  const result = await startPipelineExecutionFromMain({
    pipeline: invocation.pipeline,
    options: {
      ...invocation.options,
      ...(authorizations === undefined
        ? {}
        : { childPipelineAuthorizations: authorizations }),
      executionId: invocation.options.executionId,
      triggerSource: invocation.triggerSource,
    },
    getWindow: invocation.getWindow,
    executionReservationClaimed: true,
  });

  if (!result.success) {
    releaseExecutionReservation(invocation.options.executionId);
    return { success: false, error: result.error };
  }

  return { success: true };
}

async function checkBeforeStart(
  entry: QueuedHookPipelineInvocation,
  yieldTurn: () => void,
): Promise<void> {
  const { recovery, operationId, queueId } = entry;
  if (!recovery || !operationId) return;
  recovery.checking = true;
  try {
    const result = await recovery.prepare(yieldTurn);
    while (result.status === 'invalidated' && entry.cancelPending) {
      yieldTurn();
      await entry.cancelPending;
    }
    if (
      recovery.abort.signal.aborted ||
      getHookQueue().recoverySignal?.aborted ||
      entry.cancelled ||
      entry.held ||
      entry.releaseCheck ||
      entry.cancellationCleanup ||
      entry.cancelPending ||
      !queuedHookPipelines.includes(entry)
    )
      return;
    if (entry.recovering || recoveringHookPipelines.has(queueId)) {
      scheduleDrain();
      return;
    }
    if (result.status === 'invalidated') {
      yieldTurn();
      await saveQueuedStop(
        recovery.abort.signal,
        operationId,
        queueId,
        result.message,
      );
      removeInvocation(entry);
      emitQueueEvent(entry, {
        type: 'failed',
        queueId,
        entry: toQueuedEntry(entry),
        error: result.message,
      });
      scheduleDrain();
      return;
    }
    if (hasActivePipelineExecutions() || !hasFreeExecutionSlot()) {
      recovery.priorityMs = Math.min(
        2 * (recovery.priorityMs ?? 100),
        MAX_PRIORITY_MS,
      );
      return;
    }
    const fresh = result.invocation;
    entry.options = fresh.options;
    entry.pipeline = fresh.pipeline;
    entry.contextResources = fresh.contextResources;
    entry.executionContext = fresh.executionContext;
    if (preferred === entry) preferred = undefined;
    await drainOnce(entry);
  } catch (error) {
    if (
      !recovery.abort.signal.aborted &&
      !getHookQueue().recoverySignal?.aborted
    )
      logMainProcessWarn(
        '[hook-pipeline] Could not recheck a queued workflow.',
        error,
      );
  } finally {
    recovery.checking = false;
  }
}

async function drainOnce(
  checked?: QueuedHookPipelineInvocation,
): Promise<void> {
  while (!hasActivePipelineExecutions() && hasFreeExecutionSlot()) {
    const invocation = checked ?? nextInvocation();
    if (!invocation?.operationId) return;
    if (!checked && preferred) return;
    if (!checked && invocation.recovery) {
      preferred = invocation;
      const yieldTurn = (): void => {
        if (preferred !== invocation) return;
        preferred = undefined;
        scheduleDrain();
      };
      const timer = setTimeout(
        yieldTurn,
        invocation.recovery.priorityMs ?? 100,
      );
      void checkBeforeStart(invocation, yieldTurn).finally(() => {
        clearTimeout(timer);
        yieldTurn();
      });
      return;
    }
    checked = undefined;

    reserveExecution(invocation.options.executionId);
    invocation.starting = true;
    const access = authorizeInvocation(invocation);
    const decision = await access.then(
      (result) => result.decision,
      () => undefined,
    );
    if (decision && !decision.allow && decision.transient) {
      invocation.starting = false;
      holdForRetry(invocation);
      releaseWithoutDrain(invocation.options.executionId);
      continue;
    }
    let marked: 'started' | 'ended' | 'forceExpired';
    let ended: OperationRecord | null = null;
    try {
      marked = await getHookQueue().markStarting(invocation.operationId);
      if (marked === 'forceExpired')
        throw new Error('Unexpected Force response for a workflow.');
      if (marked === 'ended') {
        if (
          invocation.cancellationCleanup ||
          (await getHookQueue().reconcileCancelledPipeline(
            invocation.operationId,
            invocation.queueId,
          ))
        )
          await completeCancellation(invocation);
        else
          ended = await getHookQueue()
            .getOperation(invocation.operationId)
            .catch((error: unknown) => {
              holdForRetry(invocation);
              throw error;
            });
      }
    } catch (error) {
      invocation.starting = false;
      releaseWithoutDrain(invocation.options.executionId);
      logMainProcessWarn(
        '[hook-pipeline] Could not record how a queued workflow ended.',
        error,
      );
      if (invocation.held) continue;
      return;
    }
    if (marked === 'ended') {
      removeInvocation(invocation);
      releaseExecutionReservation(invocation.options.executionId);
      if (!invocation.cancelled)
        emitEnded(
          invocation,
          ended?.status ?? 'failed',
          ended?.error?.message ?? START_FAILED,
        );
      continue;
    }
    let started: Awaited<ReturnType<typeof startReservedInvocation>>;
    try {
      started = await startReservedInvocation(invocation, await access);
    } catch (error) {
      releaseExecutionReservation(invocation.options.executionId);
      logMainProcessWarn(
        '[hook-pipeline] Could not start a queued workflow.',
        error,
      );
      started = {
        success: false,
        error: START_FAILED,
      };
    }
    removeInvocation(invocation);
    try {
      if (started.success) {
        await getHookQueue().finishStarted(
          invocation.operationId,
          invocation.queueId,
          {
            kind: 'pipeline',
            executionId: invocation.options.executionId,
            result: 'started',
          },
        );
      } else {
        await getHookQueue().finishFailed(
          invocation.operationId,
          invocation.queueId,
          'core.initiatedWork.hookQueue.startFailed',
          START_FAILED,
        );
      }
    } catch (error) {
      logMainProcessWarn(
        '[hook-pipeline] Could not record how a queued workflow ended.',
        error,
      );
    }
    if (started.success) {
      emitQueueEvent(invocation, {
        type: 'started',
        queueId: invocation.queueId,
      });
      return;
    }
    emitQueueEvent(invocation, {
      type: 'failed',
      queueId: invocation.queueId,
      entry: toQueuedEntry(invocation),
      error: started.error,
    });
  }
}

function scheduleDrain(): void {
  drainChain = drainChain
    .then(
      () => drainOnce(),
      () => drainOnce(),
    )
    .catch((): void => {});
}

subscribeToActiveCountChange((count): void => {
  if (count === 0 && !suppressActiveCountDrain) {
    scheduleDrain();
  }
});
onPerformanceLimitsChange(scheduleDrain);

async function resolveHookPipelineModelConfig(
  action: PipelineHookAction,
): Promise<AgentModelConfig> {
  const actionError = pipelineHookUnsupportedSpeedError(action);
  if (actionError) {
    throw new Error(actionError);
  }
  const actionSpeed = readCodexSpeedRecord(
    action.modelConfig,
    action.codexFastMode,
  );
  if (actionSpeed !== undefined) {
    return withCodexSpeed(undefined, actionSpeed);
  }
  const prefs = await readPreferencesFile();
  const defaultSpeed =
    readCodexSpeedRecord(
      prefs.providerModelConfigDefaults?.codex,
      prefs.codexFastModeDefaultEnabled,
    ) ?? DEFAULT_CODEX_SPEED;
  if (defaultSpeed === 'ultrafast') {
    throw new Error(
      'Workflow hooks do not support Ultra fast. Choose Regular or Fast for this hook, or change the Codex default speed.',
    );
  }
  return withCodexSpeed(undefined, defaultSpeed);
}

type HookPipelineOptions = ExecutePipelineRequestOptions & {
  cwd: string;
  executionId: string;
};

function buildHookPipelineOptions(args: {
  cwd: string;
  projectId: string;
  worktreeId: string;
  resolved: ResolvedHookPipeline;
  triggerSource: PipelineTriggerSource;
  action: PipelineHookAction;
  modelConfig: AgentModelConfig;
  executionId: string;
  inputs?: Record<string, string>;
}): HookPipelineOptions {
  const { resolved } = args;
  const options: HookPipelineOptions = {
    cwd: args.cwd,
    pipelineId: resolved.pipelineId,
    repoPath: resolved.repoPath,
    eventName: 'dispatch',
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    triggerSource: args.triggerSource,
    initiationSource: 'hook',
    initiator: { kind: 'hook' },
    ...(args.action.executionContext === undefined
      ? {}
      : { executionContext: args.action.executionContext }),
    modelConfig: args.modelConfig,
    executionId: args.executionId,
  };
  if (args.inputs !== undefined) {
    options.inputs = args.inputs;
  }
  if (resolved.pipelinePreferenceLocator !== undefined) {
    options.pipelinePreferenceLocator = resolved.pipelinePreferenceLocator;
  }
  if (resolved.pipelineFilePath !== undefined) {
    options.pipelineFilePath = resolved.pipelineFilePath;
  }

  return options;
}

function buildInvocation(args: {
  queueId: string;
  identity: QueuedHookPipelinePayload['identity'];
  projectId: string;
  worktreeId: string;
  resolved: ResolvedHookPipeline;
  options: HookPipelineOptions;
  triggerSource: PipelineTriggerSource;
  getWindow: () => BrowserWindow | null;
  action: PipelineHookAction;
}): QueuedHookPipelineInvocation {
  const { resolved } = args;
  return {
    queueId: args.queueId,
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    pipelineId: resolved.pipelineId,
    pipelineName: resolved.pipelineName,
    pipeline: resolved.pipeline.content,
    options: args.options,
    triggerSource: args.triggerSource,
    getWindow: args.getWindow,
    enqueuedAt: new Date().toISOString(),
    cancelled: false,
    identity: args.identity,
    action: args.action,
    inputs: args.options.inputs,
    codexSpeed:
      readCodexSpeedRecord(args.options.modelConfig) ?? DEFAULT_CODEX_SPEED,
    admission: Promise.resolve(),
    recovering: false,
    starting: false,
    contextResources: resolved.pipelineFilePath
      ? localPipelineContextResources(resolved.pipeline.content, {
          cwd: args.options.cwd,
          pipelineFileDir: path.dirname(resolved.pipelineFilePath),
          pipelinePreferenceLocator: resolved.pipelinePreferenceLocator,
        })
      : pipelineContextResources(
          resolved.pipeline.content,
          resolved.pipeline.info.owner ??
            (resolved.pipeline.info.source === 'bundled'
              ? { type: 'system' }
              : resolved.pipeline.info.source === 'user'
                ? { shareScope: 'private' }
                : undefined),
          {
            cwd: args.options.cwd,
            repoPath: args.options.repoPath,
            getProjectPipelinesDirCandidates,
            pipelineId: resolved.pipeline.info.id,
            pipelinePreferenceLocator: resolved.pipelinePreferenceLocator,
          },
          resolved.pipeline.info.remoteId ?? resolved.pipeline.info.id,
        ),
    executionContext: args.action.executionContext,
  };
}

export async function launchHookPipeline(args: {
  identity: { operationId: string; actionIndex: number };
  action: PipelineHookAction;
  cwd: string;
  projectId: string;
  worktreeId: string;
  env: Record<string, string | undefined>;
  triggerSource: PipelineTriggerSource;
  getWindow: () => BrowserWindow | null;
  signal?: AbortSignal;
}): Promise<HookPipelineLaunchResult> {
  const queueId = `queued-pipeline-${args.identity.operationId}-${args.identity.actionIndex}`;
  validateId(queueId, 'queueId');
  const existing = await getHookQueue().lookup(
    'pipeline',
    queueId,
    args.identity.operationId,
    args.identity.actionIndex,
  );
  if (existing.status !== 'none')
    return {
      status: existing.status === 'waiting' ? 'queued' : 'ended',
      pipelineName: args.action.id,
      queueId,
    };
  const modelConfig = await resolveHookPipelineModelConfig(args.action);
  const resolved = await resolveHookPipeline({
    action: args.action,
    cwd: args.cwd,
  });
  const inputDefinitions = getDispatchInputDefinitions({
    pipeline: resolved.pipeline.content,
    label: resolved.pipelineName,
  });
  const inputs = interpolateAndNormalizeInputs({
    inputs: args.action.inputs,
    env: args.env,
    definitions: inputDefinitions,
  });
  assertDispatchPipeline({ inputDefinitions, inputs });
  const executionId = createPipelineExecutionId();
  const options = buildHookPipelineOptions({
    ...args,
    resolved,
    modelConfig,
    executionId,
    inputs,
  });
  const invocation = buildInvocation({ ...args, queueId, resolved, options });
  if (
    args.action.allowPipelineConcurrency !== true &&
    (hasActivePipelineExecutions() ||
      !hasFreeExecutionSlot() ||
      preferred !== undefined ||
      behindRecovery(invocation) ||
      queuedHookPipelines.some(
        (entry) =>
          !entry.cancelled &&
          entry.projectId === invocation.projectId &&
          entry.worktreeId === invocation.worktreeId,
      ) ||
      nextInvocation() !== undefined)
  ) {
    queuedHookPipelines.push(invocation);
    const payload: QueuedHookPipelinePayload = {
      identity: args.identity,
      projectId: args.projectId,
      worktreeId: args.worktreeId,
      cwd: args.cwd,
      action: args.action,
      pipelineId: resolved.pipelineId,
      pipelineName: resolved.pipelineName,
      executionId,
      inputs,
      codexSpeed: invocation.codexSpeed,
      triggerSource: args.triggerSource,
      enqueuedAt: invocation.enqueuedAt,
    };
    if (
      behindRecovery(invocation) ||
      queuedHookPipelines.some((entry) => entry.recovery && !entry.cancelled)
    ) {
      const abort = new AbortController();
      invocation.recovery = {
        checking: false,
        abort,
        prepare: (onRetry): Promise<RecoveredWorkflow> => {
          if (!invocation.operationId)
            throw new Error('Missing workflow admission.');
          return prepareWorkflow(
            invocation.operationId,
            payload,
            queueId,
            args.getWindow,
            abort.signal,
            onRetry,
          );
        },
      };
    }
    const serialized: unknown = JSON.parse(JSON.stringify(payload));
    invocation.admission = admissionChain
      .then(() =>
        getHookQueue().enqueue({
          kind: 'pipeline',
          queueId,
          runOperationId: args.identity.operationId,
          actionIndex: args.identity.actionIndex,
          scope: {
            workspaceId: args.projectId,
            worktreeId: args.worktreeId,
            executionId,
          },
          payload: z.json().parse(serialized),
        }),
      )
      .then((admitted): void => {
        invocation.operationId =
          admitted.status === 'queued'
            ? admitted.operationId
            : admitted.operation.operationId;
      });
    admissionChain = invocation.admission.catch((): void => {});
    try {
      await invocation.admission;
    } catch (error) {
      if (!invocation.operationId) removeInvocation(invocation);
      scheduleDrain();
      throw error;
    }
    emitQueueEvent(invocation, {
      type: 'queued',
      entry: toQueuedEntry(invocation),
    });
    scheduleDrain();
    return { status: 'queued', pipelineName: resolved.pipelineName, queueId };
  }
  args.signal?.throwIfAborted();
  reserveExecution(executionId);
  const started = await startReservedInvocation(
    invocation,
    await authorizeInvocation(invocation),
    args.signal,
  );
  if (!started.success) throw new Error(started.error);
  return {
    status: 'started',
    pipelineName: resolved.pipelineName,
    executionId,
  };
}

function reportCancellation(invocation: QueuedHookPipelineInvocation): void {
  if (invocation.cancelled) return;
  invocation.cancelled = true;
  invocation.recovery?.abort.abort();
  emitQueueEvent(invocation, {
    type: 'cancelled',
    queueId: invocation.queueId,
  });
}

function clearCancelled(invocation: QueuedHookPipelineInvocation): void {
  void completeCancellation(invocation).catch((error: unknown) => {
    logMainProcessWarn(
      '[hook-pipeline] Could not clear a cancelled workflow.',
      error,
    );
  });
}

function completeCancellation(
  invocation: QueuedHookPipelineInvocation,
): Promise<void> {
  clearTimeout(invocation.retryTimer);
  invocation.cancelConfirmed = true;
  invocation.held = true;
  return (invocation.cancellationCleanup ??= getHookQueue()
    .removeCancelledPipelinePayload(invocation.queueId)
    .then(() => {
      removeInvocation(invocation);
      reportCancellation(invocation);
      scheduleDrain();
    })
    .catch((error: unknown) => {
      invocation.cancellationCleanup = undefined;
      retryLater(invocation, () => clearCancelled(invocation));
      throw error;
    }));
}

function cancelRecovery(queueId: string): boolean {
  const reservation = recoveringHookPipelines.get(queueId);
  if (!reservation) return false;
  reservation.cancelled = true;
  reservation.abort.abort();
  recoveringHookPipelines.delete(queueId);
  if (reservation.held)
    emitQueueEvent(reservation.held, { type: 'cancelled', queueId });
  scheduleDrain();
  return true;
}

export async function cancelQueuedHookPipeline(
  queueId: string,
): Promise<boolean> {
  const recovering = recoveringHookPipelines.get(queueId);
  if (recovering?.held) {
    if (
      !(await getHookQueue().cancelQueuedPipeline(
        recovering.operationId,
        queueId,
      ))
    )
      return false;
    cancelRecovery(queueId);
    await getHookQueue().removeCancelledPipelinePayload(queueId);
    return true;
  }
  const invocation = queuedHookPipelines.find(
    (entry) => entry.queueId === queueId && !entry.cancelled,
  );
  if (!invocation) {
    const queue = getHookQueue();
    const waiting = recoveringHookPipelines.get(queueId);
    const operationId =
      waiting?.operationId ??
      (await queue.pausedPipelineOperationId?.(queueId));
    if (
      !operationId ||
      !(await queue.cancelQueuedPipeline(operationId, queueId))
    )
      return false;
    if (!(await queue.reconcileCancelledPipeline(operationId, queueId)))
      return false;
    if (!waiting) await queue.removeCancelledPipelinePayload(queueId);
    return true;
  }
  if (
    invocation.cancelPending ||
    invocation.starting ||
    isExecutionReservedBy(invocation.options.executionId, 'pipeline-start')
  )
    return false;
  let settle = (): void => {};
  invocation.cancelPending = new Promise<void>((resolve) => {
    settle = resolve;
  });
  try {
    if (!invocation.operationId) await invocation.admission;
    if (!invocation.operationId)
      throw new Error('The queued workflow was not recorded.');
    if (
      !(await getHookQueue().cancelQueuedPipeline(
        invocation.operationId,
        queueId,
      ))
    )
      return false;
    await completeCancellation(invocation);
    return true;
  } finally {
    invocation.cancelPending = undefined;
    settle();
    scheduleDrain();
  }
}

async function hasPipelineExecutionState(
  executionId: string,
): Promise<boolean> {
  return (
    (await loadExecutionState(
      executionId,
      createElectronExecutionRuntime().executionsDir,
    )) !== null
  );
}

async function recoveredPayload(
  ref: HookQueueEntryRef,
  saved: HookQueueSavedEntry,
  signal: AbortSignal,
): Promise<QueuedHookPipelinePayload | null> {
  const payload = parseQueuedHookPipelinePayload(saved.payload);
  const { scope, origin, receipt } = ref.operation;
  const context = InitiatedWorkHookOriginContextSchema.safeParse(
    origin.context,
  );
  if (
    !payload ||
    !context.success ||
    payload.projectId !== scope.workspaceId ||
    !scope.worktreeId ||
    !(await savedWorktreeMatches(ref.operation, payload, signal)) ||
    payload.executionId !== scope.executionId ||
    payload.identity.operationId !== saved.runOperationId ||
    payload.identity.actionIndex !== saved.actionIndex ||
    receipt.idempotencyKey !==
      `queued-pipeline-${saved.runOperationId}-${saved.actionIndex}` ||
    payload.triggerSource.hook_key !== origin.sourceId ||
    payload.triggerSource.action_index !== saved.actionIndex ||
    payload.triggerSource.trigger_name !== context.data.triggerName ||
    payload.triggerSource.target !== context.data.target ||
    payload.triggerSource.repo_id !== context.data.repoId
  )
    return null;
  return { ...payload, worktreeId: scope.worktreeId };
}

function prepareWorkflow(
  operationId: string,
  payload: QueuedHookPipelinePayload,
  queueId: string,
  getWindow: () => BrowserWindow | null,
  signal: AbortSignal,
  onRetry?: () => void,
  recorded?: HookQueueEntryRef['operation'],
): Promise<RecoveredWorkflow> {
  async function prepare(stop: AbortSignal): Promise<RecoveredWorkflow | null> {
    try {
      const operation =
        recorded ??
        (await getHookQueue()
          .getOperation(operationId)
          .catch(() => undefined));
      if (operation === undefined) return null;
      if (!operation)
        return {
          status: 'invalidated',
          message: 'This queued workflow is no longer recorded.',
        };
      const valid = await revalidateQueuedHookWork(
        operation,
        payload.identity.actionIndex,
        'pipeline',
        stop,
      );
      if (valid.status === 'invalidated') return valid;
      if (
        valid.action.type !== 'pipeline' ||
        valid.action.source !== payload.action.source ||
        valid.action.id !== payload.action.id ||
        !parseWorkspaceContext(valid.action.executionContext ?? 'personal') ||
        (valid.action.executionContext ?? 'personal') !==
          (payload.action.executionContext ?? 'personal')
      )
        return {
          status: 'invalidated',
          message:
            "This hook's action changed, so the queued work was not run.",
        };
      let resolved: ResolvedHookPipeline;
      try {
        resolved = await resolveHookPipeline({
          action: valid.action,
          cwd: valid.cwd,
          strict: true,
        });
        if (resolved.pipelineId !== payload.pipelineId)
          throw new Error('The workflow identity changed.');
      } catch (error) {
        if (unavailableDefinition(error)) return null;
        logMainProcessWarn(
          '[hook-pipeline] Could not load a queued workflow.',
          error,
        );
        return {
          status: 'invalidated',
          message:
            valid.action.source === 'curated'
              ? CATALOG_REFUSAL
              : "This hook's workflow can no longer be loaded, so it was not run.",
        };
      }
      try {
        assertDispatchPipeline({
          inputDefinitions: getDispatchInputDefinitions({
            pipeline: resolved.pipeline.content,
            label: resolved.pipelineName,
          }),
          inputs: payload.inputs,
        });
      } catch (error) {
        logMainProcessWarn(
          '[hook-pipeline] Could not validate queued workflow inputs.',
          error,
        );
        return {
          status: 'invalidated',
          message: "This hook's workflow inputs changed, so it was not run.",
        };
      }
      stop.throwIfAborted();
      const { worktree } = valid;
      const worktreeId =
        worktree &&
        worktreeSavedReferencesOfRow(worktree).includes(payload.worktreeId)
          ? worktree.uuid
          : worktreeIdForSavedReference(payload.projectId, payload.worktreeId);
      const options = buildHookPipelineOptions({
        ...payload,
        worktreeId,
        cwd: valid.cwd,
        action: valid.action,
        resolved,
        modelConfig: withCodexSpeed(undefined, payload.codexSpeed),
      });
      const invocation = buildInvocation({
        ...payload,
        worktreeId,
        action: valid.action,
        queueId,
        resolved,
        options,
        getWindow,
      });
      const access = await authorizeBackgroundExecution(
        invocation.executionContext,
        invocation.contextResources,
        { projectId: invocation.projectId, worktreeId: invocation.worktreeId },
      ).catch(() => null);
      if (!access || (!access.allow && access.transient)) return null;
      if (valid.confirm) {
        const confirmed = await valid.confirm();
        if (!confirmed) return null;
        if (confirmed !== true) return confirmed;
      }
      return { status: 'valid', invocation };
    } catch (error) {
      stop.throwIfAborted();
      if (!onRetry) throw error;
      if (!isRecoveryUnavailable(error))
        logMainProcessWarn(
          '[hook-pipeline] Could not recheck a queued workflow.',
          error,
        );
      return null;
    }
  }
  return retryQueuedRead(signal, prepare, onRetry);
}

function endReleaseCheck(invocation: QueuedHookPipelineInvocation): void {
  invocation.releaseCheck = undefined;
  invocation.waitReason = undefined;
}

async function settleReleased(
  invocation: QueuedHookPipelineInvocation,
  operationId: string,
  check: object,
  delay = RETRY_INITIAL_MS,
): Promise<void> {
  const operation = await getHookQueue()
    .getOperation(operationId)
    .catch(() => undefined);
  if (
    invocation.releaseCheck !== check ||
    invocation.cancelConfirmed ||
    !queuedHookPipelines.includes(invocation)
  )
    return;
  const status = operation === null ? 'failed' : operation?.status;
  if (status === 'queued' && !invocation.cancelPending) {
    endReleaseCheck(invocation);
    scheduleDrain();
    return;
  }
  if (
    !status ||
    !isTerminalOperationStatus(status) ||
    invocation.cancelPending
  ) {
    if (status === 'paused') invocation.waitReason = RELEASED_REASON;
    setTimeout(() => {
      const next = Math.min(delay * 2, RETRY_MAX_MS);
      void settleReleased(invocation, operationId, check, next);
    }, delay).unref();
    return;
  }
  if (status === 'cancelled') {
    clearCancelled(invocation);
    return;
  }
  clearTimeout(invocation.retryTimer);
  invocation.recovery?.abort.abort();
  removeInvocation(invocation);
  emitEnded(invocation, status, UNREADABLE_DETAILS);
  scheduleDrain();
}

async function settleHeld(
  queueId: string,
  operationId: string,
  held: QueuedHookPipelineCard,
  delay = RETRY_INITIAL_MS,
): Promise<void> {
  const operation = await getHookQueue()
    .getOperation(operationId)
    .catch(() => undefined);
  const reservation = recoveringHookPipelines.get(queueId);
  if (reservation?.held !== held || reservation.resuming) return;
  const status = operation === null ? 'failed' : operation?.status;
  if (!status || !isTerminalOperationStatus(status)) {
    if (status === 'paused') held.waitReason = RELEASED_REASON;
    setTimeout(() => {
      const next = Math.min(delay * 2, RETRY_MAX_MS);
      void settleHeld(queueId, operationId, held, next);
    }, delay).unref();
    return;
  }
  recoveringHookPipelines.delete(queueId);
  if (status === 'cancelled')
    emitQueueEvent(held, { type: 'cancelled', queueId });
  else emitEnded(held, status, START_FAILED);
  scheduleDrain();
}

export function registerHookPipelineQueueHost(
  getWindow: () => BrowserWindow | null,
): void {
  if (hookPipelineQueueHostRegistered) return;
  hookPipelineQueueHostRegistered = true;
  const sendCancelled = (queueId: string): void => {
    emitQueueEvent({ getWindow }, { type: 'cancelled', queueId });
  };
  const host: HookQueueHost = {
    reserve(ref): void {
      if (
        recoveringHookPipelines.get(ref.queueId)?.operationId ===
          ref.operationId ||
        awaitingRelease(ref)
      )
        return;
      const { workspaceId, worktreeId } = ref.operation.scope;
      recoveringHookPipelines.set(ref.queueId, {
        operationId: ref.operationId,
        projectId: workspaceId,
        worktreeId:
          workspaceId && worktreeId
            ? worktreeIdForSavedReference(workspaceId, worktreeId)
            : worktreeId,
        recoveryOrder: nextRecoveryOrder++,
        abort: new AbortController(),
        resuming: false,
        cancelled: false,
      });
    },
    release(ref): void {
      const reservation = recoveringHookPipelines.get(ref.queueId);
      reservation?.abort.abort();
      const queued = queuedHookPipelines.some(
        (entry) => entry.queueId === ref.queueId && !entry.cancelled,
      );
      if (reservation?.held && reservation.endedBecause === undefined) {
        reservation.abort = new AbortController();
        reservation.resuming = false;
        void settleHeld(ref.queueId, ref.operationId, reservation.held);
        scheduleDrain();
        return;
      }
      recoveringHookPipelines.delete(ref.queueId);
      if (reservation?.held)
        emitEnded(
          reservation.held,
          'failed',
          reservation.endedBecause ?? START_FAILED,
        );
      else if (reservation && !queued) sendCancelled(ref.queueId);
      const waiting = queuedHookPipelines.find(
        (entry) => !entry.cancelled && entry.operationId === ref.operationId,
      );
      if (
        waiting &&
        !waiting.starting &&
        !waiting.cancelPending &&
        !waiting.cancelConfirmed
      ) {
        const check = {};
        waiting.releaseCheck = check;
        void settleReleased(waiting, ref.operationId, check);
      }
      scheduleDrain();
    },
    async resume(ref, saved, released) {
      const reservation = recoveringHookPipelines.get(ref.queueId);
      const live = queuedHookPipelines.find(
        (entry) => entry.queueId === ref.queueId && !entry.cancelled,
      );
      if (
        live &&
        (live.recovering || (reservation && !reservation.cancelled))
      ) {
        live.operationId = ref.operationId;
        live.recoveryOrder ??= reservation?.recoveryOrder;
        endReleaseCheck(live);
        holdUntilReleased(live, released);
        recoveringHookPipelines.delete(ref.queueId);
        return { status: 'queued' };
      }
      if (!reservation || reservation.cancelled)
        return {
          status: 'invalidated',
          message: 'This queued workflow was cancelled.',
        };
      if (reservation.resuming) {
        reservation.abort.abort();
        reservation.abort = new AbortController();
      }
      reservation.resuming = true;
      const { abort } = reservation;
      const payload = await recoveredPayload(ref, saved, abort.signal);
      if (!payload)
        return { status: 'invalidated', message: UNREADABLE_DETAILS };
      const prepare = (onRetry?: () => void): Promise<RecoveredWorkflow> =>
        prepareWorkflow(
          ref.operationId,
          payload,
          ref.queueId,
          getWindow,
          abort.signal,
          onRetry,
          ref.operation,
        );
      const hold = (error: unknown): never => {
        abort.signal.throwIfAborted();
        getHookQueue().recoverySignal?.throwIfAborted();
        const waiting = isRecoveryUnavailable(error)
          ? error
          : new OperationRecoveryUnavailableError(RECOVERY_RETRY_REASON);
        reservation.resuming = false;
        reservation.held = {
          ...payload,
          worktreeId: reservation.worktreeId ?? payload.worktreeId,
          queueId: ref.queueId,
          getWindow,
          options: { executionId: payload.executionId },
          waitReason: waiting.message,
        };
        emitQueueEvent(reservation.held, {
          type: 'queued',
          entry: toQueuedEntry(reservation.held),
        });
        scheduleDrain();
        throw waiting;
      };
      const result = await prepare().catch(hold);
      abort.signal.throwIfAborted();
      if (result.status === 'invalidated') {
        reservation.endedBecause = result.message;
        return result;
      }
      const { invocation } = result;
      invocation.recovery = { prepare, abort, checking: false };
      invocation.operationId = ref.operationId;
      invocation.recoveryOrder = reservation.recoveryOrder;
      holdUntilReleased(invocation, released);
      invocation.enqueuedAt = payload.enqueuedAt;
      const index = queuedHookPipelines.findIndex(
        (entry) =>
          entry.recoveryOrder === undefined ||
          entry.recoveryOrder > reservation.recoveryOrder,
      );
      queuedHookPipelines.splice(
        index < 0 ? queuedHookPipelines.length : index,
        0,
        invocation,
      );
      recoveringHookPipelines.delete(ref.queueId);
      emitQueueEvent(invocation, {
        type: 'queued',
        entry: toQueuedEntry(invocation),
      });
      return { status: 'queued' };
    },
    async reconcile(ref, saved) {
      const reservation = recoveringHookPipelines.get(ref.queueId);
      if (!reservation) return { status: 'lost' };
      const payload = await recoveredPayload(
        ref,
        saved,
        reservation.abort.signal,
      );
      if (!payload) return { status: 'lost' };
      try {
        if (await hasPipelineExecutionState(payload.executionId))
          return {
            status: 'started',
            outcome: {
              kind: 'pipeline',
              executionId: payload.executionId,
              result: 'started',
            },
          };
      } catch (error) {
        logMainProcessWarn(
          '[hook-pipeline] Could not reconcile a queued workflow.',
          error,
        );
      }
      return { status: 'lost' };
    },
    cancelled(ref): void {
      const invocation = queuedHookPipelines.find(
        (entry) =>
          entry.queueId === ref.queueId &&
          entry.operationId === ref.operationId,
      );
      if (invocation) clearCancelled(invocation);
    },
    cancel(ref): Promise<void> {
      const held = recoveringHookPipelines.get(ref.queueId)?.held;
      if (cancelRecovery(ref.queueId)) {
        if (!held) sendCancelled(ref.queueId);
        return Promise.resolve();
      }
      const index = queuedHookPipelines.findIndex(
        (entry) => entry.queueId === ref.queueId,
      );
      const invocation = queuedHookPipelines[index];
      const executionId =
        invocation?.options.executionId ?? ref.operation.scope.executionId;
      if (
        ref.operation.status === 'running' ||
        invocation?.starting ||
        (executionId &&
          (isExecutionReservedBy(executionId, 'pipeline-start') ||
            getActiveExecutionHandle(executionId) !== undefined))
      )
        throw new OperationCancelRefusedError(
          'This workflow already started; stop the run itself.',
        );
      if (invocation) {
        queuedHookPipelines.splice(index, 1);
        reportCancellation(invocation);
        scheduleDrain();
      }
      return Promise.resolve();
    },
  };
  getHookQueue().registerHost('pipeline', host);
}

export function listQueuedHookPipelines(): ReturnType<typeof toQueuedEntry>[] {
  const held = [...recoveringHookPipelines.values()].flatMap((entry) =>
    entry.held ? [entry.held] : [],
  );
  return [
    ...held,
    ...queuedHookPipelines.filter((entry) => !entry.cancelled),
  ].map((entry) => toQueuedEntry(entry));
}

export const hookPipelineTestExports: {
  resetQueueForTests: () => void;
  scheduleDrain: () => void;
} = {
  resetQueueForTests: (): void => {
    queuedHookPipelines.splice(0, queuedHookPipelines.length);
    drainChain = Promise.resolve();
    admissionChain = Promise.resolve();
    suppressActiveCountDrain = false;
    recoveringHookPipelines.clear();
  },
  scheduleDrain,
};
