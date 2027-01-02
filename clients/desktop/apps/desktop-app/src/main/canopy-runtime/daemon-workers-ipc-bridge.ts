import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  IPC_CHANNELS,
  type AgentAuditLinkTarget,
  type ApprovalMode,
  type ChatModel,
  type ThinkingLevel,
  type WorkerCardData,
  type WorkerExitedEvent,
  type WorkerStartedEvent,
  type WorkerStatus,
  type WorkerUpdatedEvent,
} from '@canopy/desktop-shared/types';
import type { HelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import {
  CORE_AGENT_CLAUDE_WORKER_MAX_STARTUP_TIMEOUT_MS,
  CORE_AGENT_CLAUDE_WORKER_MAX_TIMEOUT_MS,
  type CoreAgentClaudeWorkerEventsItem,
  type CoreAgentClaudeWorkerPatch,
  type CoreAgentClaudeWorkerScope,
  type CoreAgentClaudeWorkerSnapshot,
  type CoreAgentClaudeWorkerStageParams,
  type WorkerAgentClaudeWorkerResult,
} from '@canopy/protocol/canopy-core';
import {
  getDaemonClaudeWorkerRunner,
  type DaemonClaudeWorkerRunnerRoute,
} from './daemon-claude-worker-runner-route';
import { isDaemonOwnerUnavailable } from './electron-daemon-owner';
import { acquireDaemonClaudeWorkerSlot } from '../lib/claude-worker-slots';

const DEFAULT_PROJECT_ID = 'claude-worker';
const POLL_WAIT_MS = 30_000;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 15_000;

export type WorkerPushChannel =
  | typeof IPC_CHANNELS.workerStarted
  | typeof IPC_CHANNELS.workerUpdated
  | typeof IPC_CHANNELS.workerExited;

export type WorkerPushPayload =
  | WorkerStartedEvent
  | WorkerUpdatedEvent
  | WorkerExitedEvent;

export type WorkerPushSender = (
  channel: WorkerPushChannel,
  payload: WorkerPushPayload,
) => void;

export interface ClaudeWorkerRunResult<T> {
  workerId: string;
  result: T | string | null;
  finalText: string;
  usage: HelperUsage;
  transcriptJsonl: string;
  status: WorkerStatus;
  error?: string;
}

export interface DaemonWorkersIpcBridge {
  setSender(sender: WorkerPushSender): void;
  ensureEventsSubscribed(): void;
  listWorkers(): Promise<WorkerCardData[]>;
  cancelWorker(workerId: string): Promise<void>;
  retryWorker(workerId: string): Promise<void>;
  dispose(): void;
}

function buildDefaultLinkTarget(
  projectId: string,
  worktreeId: string,
  chatId: string,
): AgentAuditLinkTarget {
  return {
    page: 'main',
    kind: 'worktree-chat',
    projectId,
    worktreeId,
    chatId,
  };
}

function snapshotToWorkerCardData(
  snapshot: CoreAgentClaudeWorkerSnapshot,
): WorkerCardData {
  const projectId = snapshot.projectId ?? DEFAULT_PROJECT_ID;
  const worktreeId = snapshot.worktreeId ?? snapshot.workerId;
  const chatId = snapshot.chatId ?? snapshot.workerId;
  return {
    workerId: snapshot.workerId,
    kind: snapshot.kind,
    label: snapshot.label,
    status: snapshot.status,
    terminalId: '',
    liveOutput: false,
    startedAt: snapshot.startedAt,
    ...(snapshot.projectId !== undefined && { projectId: snapshot.projectId }),
    ...(snapshot.worktreeId !== undefined && {
      worktreeId: snapshot.worktreeId,
    }),
    ...(snapshot.chatId !== undefined && { chatId: snapshot.chatId }),
    linkTarget: buildDefaultLinkTarget(projectId, worktreeId, chatId),
    restartable: !isWorkerSnapshotSettled(snapshot),
  };
}

function patchToWorkerCardPatch(
  patch: CoreAgentClaudeWorkerPatch,
): Partial<WorkerCardData> {
  const cardPatch: Partial<WorkerCardData> = {};
  if (patch.status !== undefined) {
    cardPatch.status = patch.status;
    cardPatch.restartable =
      patch.status === 'queued' ||
      patch.status === 'starting' ||
      patch.status === 'running';
  }
  if (patch.startedAt !== undefined) {
    cardPatch.startedAt = patch.startedAt;
  }
  return cardPatch;
}

type ReconcileTouch =
  | { readonly kind: 'lifecycle' }
  | { readonly kind: 'updated'; readonly patch: Partial<WorkerCardData> };

function isWorkerSnapshotSettled(
  snapshot: CoreAgentClaudeWorkerSnapshot,
): boolean {
  return (
    snapshot.status !== 'queued' &&
    snapshot.status !== 'starting' &&
    snapshot.status !== 'running'
  );
}

function isErrorKind(
  error: unknown,
  kind: 'not_found' | 'unavailable' | 'failed_precondition',
): boolean {
  if (error instanceof CanopyOperationError) {
    return error.payload.kind === kind;
  }
  if (error instanceof CanopyClientError) {
    return error.payload.kind === kind;
  }
  return false;
}

function assertValidWorkerId(workerId: string): string {
  if (typeof workerId !== 'string' || workerId.trim().length === 0) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'Worker id must be a non-empty string.',
      retry: { kind: 'never' },
    });
  }
  return workerId;
}

let activeBridge: DaemonWorkersIpcBridge | undefined;

export function setActiveDaemonWorkersIpcBridge(
  bridge: DaemonWorkersIpcBridge | undefined,
): void {
  activeBridge = bridge;
}

export function createDaemonWorkersIpcBridge(): DaemonWorkersIpcBridge {
  const route = getDaemonClaudeWorkerRunner();

  let disposed = false;
  let connecting = false;
  let sender: WorkerPushSender | undefined;
  let activeStream: { close(): void } | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  let disconnected = false;
  let streamGeneration = 0;

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const knownDaemonWorkers = new Set<string>();
  let touchedDuringReconcile: Map<string, ReconcileTouch> | null = null;

  const forwardEvent = (item: CoreAgentClaudeWorkerEventsItem): void => {
    const eventWorkerId =
      item.type === 'started' ? item.worker.workerId : item.workerId;
    if (touchedDuringReconcile !== null) {
      const prior = touchedDuringReconcile.get(eventWorkerId);
      if (item.type === 'updated') {
        if (prior === undefined || prior.kind === 'updated') {
          touchedDuringReconcile.set(eventWorkerId, {
            kind: 'updated',
            patch: {
              ...(prior?.kind === 'updated' ? prior.patch : {}),
              ...patchToWorkerCardPatch(item.patch),
            },
          });
        }
      } else {
        touchedDuringReconcile.set(eventWorkerId, { kind: 'lifecycle' });
      }
    }
    if (item.type === 'started') {
      knownDaemonWorkers.add(eventWorkerId);
    } else if (item.type === 'exited') {
      knownDaemonWorkers.delete(eventWorkerId);
    }
    if (disposed || !sender) return;
    if (item.type === 'started') {
      sender(IPC_CHANNELS.workerStarted, {
        worker: snapshotToWorkerCardData(item.worker),
      });
      return;
    }
    if (item.type === 'updated') {
      const patch = patchToWorkerCardPatch(item.patch);
      if (Object.keys(patch).length > 0) {
        sender(IPC_CHANNELS.workerUpdated, {
          workerId: item.workerId,
          patch,
        });
      }
      return;
    }
    sender(IPC_CHANNELS.workerExited, {
      workerId: item.workerId,
      status: item.status,
    });
  };

  const reconcileAfterOpen = async (generation: number): Promise<void> => {
    const touched = new Map<string, ReconcileTouch>();
    touchedDuringReconcile = touched;
    const knownBefore = new Set(knownDaemonWorkers);
    let snapshot: CoreAgentClaudeWorkerSnapshot[];
    try {
      snapshot = (await route.list({ includeSettled: true })).workers;
    } catch {
      return;
    } finally {
      if (touchedDuringReconcile === touched) touchedDuringReconcile = null;
    }
    if (disposed || !sender || generation !== streamGeneration) return;
    const listed = new Set<string>();
    for (const worker of snapshot) {
      listed.add(worker.workerId);
      const touch = touched.get(worker.workerId);
      if (touch?.kind === 'lifecycle') continue;
      if (isWorkerSnapshotSettled(worker)) {
        if (knownDaemonWorkers.delete(worker.workerId)) {
          sender(IPC_CHANNELS.workerExited, {
            workerId: worker.workerId,
            status: worker.status,
          });
        }
        continue;
      }
      if (touch?.kind === 'updated') {
        if (knownBefore.has(worker.workerId)) continue;
        knownDaemonWorkers.add(worker.workerId);
        sender(IPC_CHANNELS.workerStarted, {
          worker: {
            ...snapshotToWorkerCardData(worker),
            ...touch.patch,
            workerId: worker.workerId,
          },
        });
        continue;
      }
      knownDaemonWorkers.add(worker.workerId);
      sender(IPC_CHANNELS.workerStarted, {
        worker: snapshotToWorkerCardData(worker),
      });
    }
    for (const workerId of [...knownDaemonWorkers]) {
      if (listed.has(workerId) || touched.has(workerId)) continue;
      knownDaemonWorkers.delete(workerId);
      sender(IPC_CHANNELS.workerExited, { workerId, status: 'interrupted' });
    }
  };

  const scheduleReconnect = (): void => {
    if (disposed || activeStream !== null || connecting) return;
    if (reconnectTimer !== undefined) return;
    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      INITIAL_RECONNECT_DELAY_MS * Math.pow(2, Math.min(reconnectAttempt, 6)),
    );
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void openStream();
    }, delay);
    reconnectTimer.unref?.();
  };

  const openStream = async (): Promise<void> => {
    if (disposed || activeStream !== null || connecting) return;
    connecting = true;
    clearReconnectTimer();
    disconnected = false;
    let shouldReconnect = false;
    try {
      let endedDuringOpen = false;
      const handle = await route.subscribeEvents(
        (item) => {
          reconnectAttempt = 0;
          forwardEvent(item);
        },
        {
          onEnd: () => {
            endedDuringOpen = true;
            if (activeStream !== null && activeStream === handle) {
              activeStream = null;
              disconnected = true;
              scheduleReconnect();
            }
          },
        },
      );
      if (disposed || endedDuringOpen) {
        handle.close();
        shouldReconnect = !disposed;
        return;
      }
      activeStream = handle;
      reconnectAttempt = 0;
      streamGeneration += 1;
      void reconcileAfterOpen(streamGeneration);
    } catch (error) {
      disconnected =
        isDaemonOwnerUnavailable(error) || isErrorKind(error, 'unavailable');
      shouldReconnect = !disposed;
    } finally {
      connecting = false;
      if (shouldReconnect && !disposed) {
        scheduleReconnect();
      }
    }
  };

  const ensureEventsSubscribed = (): void => {
    if (
      disposed ||
      activeStream !== null ||
      connecting ||
      (reconnectTimer !== undefined && !disconnected)
    )
      return;
    void openStream();
  };

  return {
    setSender(nextSender: WorkerPushSender): void {
      sender = nextSender;
    },

    ensureEventsSubscribed,

    async listWorkers(): Promise<WorkerCardData[]> {
      ensureEventsSubscribed();
      const { workers } = await route.list({ includeSettled: false });
      for (const { workerId } of workers) knownDaemonWorkers.add(workerId);
      return workers.map(snapshotToWorkerCardData);
    },

    async cancelWorker(workerId: string): Promise<void> {
      const id = assertValidWorkerId(workerId);
      try {
        await route.cancel({ workerId: id });
      } catch (error) {
        if (isErrorKind(error, 'not_found')) {
          return;
        }
        throw error;
      }
    },

    async retryWorker(workerId: string): Promise<void> {
      const id = assertValidWorkerId(workerId);
      try {
        await route.retry({ workerId: id, inPlace: true });
      } catch (error) {
        if (
          isErrorKind(error, 'not_found') ||
          isErrorKind(error, 'failed_precondition')
        ) {
          return;
        }
        throw error;
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearReconnectTimer();
      activeStream?.close();
      activeStream = null;
    },
  };
}

export interface DaemonClaudeWorkerExecutionRequest<T> {
  readonly kind: string;
  readonly label: string;
  readonly systemPrompt?: string;
  readonly prompt: string;
  readonly schema?: Record<string, unknown>;
  readonly isResult?: (value: unknown) => value is T;
  readonly model?: ChatModel;
  readonly thinkingLevel?: ThinkingLevel;
  readonly permission?: {
    readonly permissionMode?: 'plan' | 'bypassPermissions' | 'acceptEdits';
    readonly allowDangerouslySkipPermissions?: boolean;
    readonly tools?: string[];
    readonly allowedTools?: string[];
    readonly disallowedTools?: string[];
  };
  readonly approvalMode?: ApprovalMode;
  readonly maxTurns?: number;
  readonly claudeEnvOverride?: Record<string, string>;
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly chatId?: string;
  readonly timeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly onCreated?: (workerId: string) => void;
  readonly onStarted?: (workerId: string) => void;
  readonly onQueued?: (workerId: string) => void;
  readonly signal?: AbortSignal;
}

function mapThinkingLevel(
  thinkingLevel: ThinkingLevel | undefined,
): CoreAgentClaudeWorkerStageParams['thinking'] {
  if (!thinkingLevel || thinkingLevel === 'off') {
    return undefined;
  }
  if (thinkingLevel === 'ultra') {
    return { effort: 'xhigh', ultracode: true };
  }
  if (thinkingLevel === 'persistent') {
    return { effort: 'high' };
  }
  return { effort: thinkingLevel };
}

function clampDurationMs(
  value: number | undefined,
  maxMs: number,
): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.min(maxMs, Math.max(1_000, Math.floor(value)));
}

function buildPortableScope(request: {
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly chatId?: string;
}): CoreAgentClaudeWorkerScope {
  const hasCheckoutPair =
    typeof request.projectId === 'string' &&
    request.projectId.length > 0 &&
    typeof request.worktreeId === 'string' &&
    request.worktreeId.length > 0;
  return {
    ...(hasCheckoutPair && {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    }),
    ...(typeof request.chatId === 'string' &&
      request.chatId.length > 0 && { chatId: request.chatId }),
  };
}

function mapUsage(
  usage: Extract<WorkerAgentClaudeWorkerResult, { status: 'success' }>['usage'],
): HelperUsage {
  return {
    ...(usage.inputTokens !== undefined && { inputTokens: usage.inputTokens }),
    ...(usage.outputTokens !== undefined && {
      outputTokens: usage.outputTokens,
    }),
    ...(usage.cacheReadInputTokens !== undefined && {
      cacheReadInputTokens: usage.cacheReadInputTokens,
    }),
    ...(usage.cacheCreationInputTokens !== undefined && {
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
    }),
    ...(usage.reasoningOutputTokens !== undefined && {
      reasoningOutputTokens: usage.reasoningOutputTokens,
    }),
    ...(usage.totalCostUsd !== undefined && {
      totalCostUsd: usage.totalCostUsd,
    }),
    ...(usage.messageCount !== undefined && {
      messageCount: usage.messageCount,
    }),
    ...(usage.assistantMessageCount !== undefined && {
      assistantMessageCount: usage.assistantMessageCount,
    }),
  };
}

function isSettledResult(
  res: WorkerAgentClaudeWorkerResult,
): res is Exclude<
  WorkerAgentClaudeWorkerResult,
  { status: 'queued' | 'starting' | 'running' }
> {
  return (
    res.status !== 'queued' &&
    res.status !== 'starting' &&
    res.status !== 'running'
  );
}

export async function runDaemonClaudeWorker<T>(
  request: DaemonClaudeWorkerExecutionRequest<T>,
): Promise<ClaudeWorkerRunResult<T>> {
  const route = getDaemonClaudeWorkerRunner();
  activeBridge?.ensureEventsSubscribed();

  const scope = buildPortableScope(request);
  const thinking = mapThinkingLevel(request.thinkingLevel);
  const timeoutMs = clampDurationMs(
    request.timeoutMs,
    CORE_AGENT_CLAUDE_WORKER_MAX_TIMEOUT_MS,
  );
  const startupTimeoutMs = clampDurationMs(
    request.startupTimeoutMs,
    CORE_AGENT_CLAUDE_WORKER_MAX_STARTUP_TIMEOUT_MS,
  );

  const stageParams: CoreAgentClaudeWorkerStageParams = {
    kind: request.kind,
    label: request.label,
    scope,
    ...(request.systemPrompt !== undefined &&
      request.systemPrompt.length > 0 && {
        systemPrompt: request.systemPrompt,
      }),
    prompt: request.prompt,
    ...(request.schema !== undefined && {
      structuredOutputSchemaJson: JSON.stringify(request.schema),
    }),
    ...(request.model !== undefined &&
      request.model.length > 0 && { model: request.model }),
    ...(thinking !== undefined && { thinking }),
    ...(request.permission !== undefined && {
      permission: {
        ...(request.permission.permissionMode !== undefined && {
          permissionMode: request.permission.permissionMode,
        }),
        ...(request.permission.allowDangerouslySkipPermissions !==
          undefined && {
          allowDangerouslySkipPermissions:
            request.permission.allowDangerouslySkipPermissions,
        }),
        ...(request.permission.tools !== undefined && {
          tools: request.permission.tools,
        }),
        ...(request.permission.allowedTools !== undefined && {
          allowedTools: request.permission.allowedTools,
        }),
        ...(request.permission.disallowedTools !== undefined && {
          disallowedTools: request.permission.disallowedTools,
        }),
      },
    }),
    ...(request.approvalMode !== undefined && {
      approval: {
        mode: request.approvalMode,
        planMode: request.permission?.permissionMode === 'plan',
      },
    }),
    settingSources: [],
    ...(request.maxTurns !== undefined && { maxTurns: request.maxTurns }),
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(startupTimeoutMs !== undefined && { startupTimeoutMs }),
    ...(request.claudeEnvOverride !== undefined &&
      Object.keys(request.claudeEnvOverride).length > 0 && {
        claudeEnvOverride: request.claudeEnvOverride,
      }),
  };

  const releaseSlot = await acquireDaemonClaudeWorkerSlot(request.signal);
  const tracker: DaemonRunTracker = { workerRunId: undefined, settled: false };
  try {
    return await runAdmittedDaemonClaudeWorker(
      request,
      route,
      stageParams,
      tracker,
    );
  } finally {
    if (tracker.settled || tracker.workerRunId === undefined) {
      releaseSlot();
    } else {
      void holdUntilDaemonWorkerSettled(route, tracker.workerRunId).finally(
        releaseSlot,
      );
    }
  }
}

interface DaemonRunTracker {
  workerRunId: string | undefined;
  settled: boolean;
}

const DEFAULT_SETTLE_HOLD_MS =
  CORE_AGENT_CLAUDE_WORKER_MAX_TIMEOUT_MS +
  CORE_AGENT_CLAUDE_WORKER_MAX_STARTUP_TIMEOUT_MS +
  60_000;
const SETTLE_RETRY_MS = 1_000;

async function holdUntilDaemonWorkerSettled(
  route: DaemonClaudeWorkerRunnerRoute,
  workerRunId: string,
): Promise<void> {
  const deadline = Date.now() + DEFAULT_SETTLE_HOLD_MS;
  while (Date.now() < deadline) {
    try {
      const current = await route.result({
        scope: {},
        workerRunId,
        waitMs: Math.max(0, Math.min(POLL_WAIT_MS, deadline - Date.now())),
      });
      if (isSettledResult(current)) return;
    } catch (error) {
      if (isErrorKind(error, 'not_found')) return;
    }
    await new Promise<void>((resolveRetry) => {
      const timer = setTimeout(resolveRetry, SETTLE_RETRY_MS);
      timer.unref?.();
    });
  }
}

async function runAdmittedDaemonClaudeWorker<T>(
  request: DaemonClaudeWorkerExecutionRequest<T>,
  route: DaemonClaudeWorkerRunnerRoute,
  stageParams: CoreAgentClaudeWorkerStageParams,
  tracker: DaemonRunTracker,
): Promise<ClaudeWorkerRunResult<T>> {
  const scope = stageParams.scope;
  const { workerRunId } = await route.stage(stageParams, {
    ...(request.signal && { signal: request.signal }),
  });
  tracker.workerRunId = workerRunId;

  const admission: { workerId?: string } = {};
  let cancelRequested = false;
  const sendCancel = (): Promise<void> =>
    route
      .cancel(
        admission.workerId !== undefined
          ? { workerId: admission.workerId, workerRunId }
          : { workerRunId },
      )
      .then(
        () => undefined,
        () => undefined,
      );
  const triggerCancel = (): void => {
    if (cancelRequested) return;
    cancelRequested = true;
    void sendCancel();
  };
  if (request.signal?.aborted) {
    triggerCancel();
  } else {
    request.signal?.addEventListener('abort', triggerCancel, { once: true });
  }

  let workerId: string;
  try {
    ({ workerId } = await route.run(
      {
        scope,
        workerRunId,
        kind: request.kind,
        ...(request.model !== undefined &&
          request.model.length > 0 && { model: request.model }),
      },
      {
        ...(request.signal && { signal: request.signal }),
      },
    ));
  } catch (error) {
    if (request.signal?.aborted) {
      await sendCancel();
    }
    request.signal?.removeEventListener('abort', triggerCancel);
    throw error;
  }
  admission.workerId = workerId;
  if (cancelRequested) {
    await sendCancel();
  }
  request.onCreated?.(workerId);

  let notifiedQueued = false;
  let notifiedStarted = false;
  let postAbortPolls = 0;
  try {
    for (;;) {
      const current = await route.result({
        scope: {},
        workerRunId,
        waitMs: request.signal?.aborted ? 1_000 : POLL_WAIT_MS,
      });
      if (isSettledResult(current)) {
        tracker.settled = true;
        if (current.status === 'success') {
          let typedValue: T | string | null = null;
          if (request.schema !== undefined) {
            if (request.isResult) {
              typedValue = request.isResult(current.value)
                ? current.value
                : null;
            } else if (typeof current.value === 'string') {
              typedValue = current.value;
            }
          } else {
            typedValue = current.finalText;
          }
          return {
            workerId: current.workerId,
            result: typedValue,
            finalText: current.finalText,
            usage: mapUsage(current.usage),
            transcriptJsonl: current.transcriptJsonl ?? '',
            status: 'success',
          };
        }
        if (current.status === 'cancelled') {
          return {
            workerId: current.workerId,
            result: null,
            finalText: current.finalText,
            usage: mapUsage(current.usage),
            transcriptJsonl: current.transcriptJsonl ?? '',
            status: 'cancelled',
          };
        }
        return {
          workerId: current.workerId,
          result: null,
          finalText: current.finalText,
          usage: mapUsage(current.usage),
          transcriptJsonl: current.transcriptJsonl ?? '',
          status: current.status,
          error: current.reason,
        };
      }
      if (request.signal?.aborted) {
        postAbortPolls += 1;
        if (postAbortPolls >= 2) {
          return {
            workerId,
            result: null,
            finalText: '',
            usage: {},
            transcriptJsonl: '',
            status: 'cancelled',
          };
        }
        await sendCancel();
      }
      if (current.status === 'queued' && !notifiedQueued) {
        notifiedQueued = true;
        request.onQueued?.(workerId);
      } else if (
        (current.status === 'starting' || current.status === 'running') &&
        !notifiedStarted
      ) {
        notifiedStarted = true;
        request.onStarted?.(workerId);
      }
    }
  } finally {
    request.signal?.removeEventListener('abort', triggerCancel);
  }
}
