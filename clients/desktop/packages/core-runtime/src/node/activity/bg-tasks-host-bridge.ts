import { randomUUID } from 'node:crypto';
import type {
  CoreActivityBgProcessStopOutcome,
  CoreActivityBgTasksHostError,
  CoreActivityBgTasksHostRequestPayload,
  CoreActivityBgTasksHostRequestRespondParams,
  CoreActivityBgTasksHostRequestRespondResult,
  CoreActivityBgTasksHostRequestsItem,
  CoreActivityBgTasksHostResponsePayload,
  CoreActivityLiveBgTasksChatState,
  CoreActivityRecordedTaskOutput,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';

export const DEFAULT_ACTIVITY_BG_TASKS_HOST_REQUEST_TIMEOUT_MS = 30_000;
const MAX_PENDING_ACTIVITY_BG_TASKS_HOST_REQUESTS = 128;

export interface CoreActivityBgTasksHostPort {
  stopTaskForSession(
    projectId: string,
    worktreeId: string,
    chatId: string,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<CoreActivityBgProcessStopOutcome>;
  getLiveBackgroundTaskSnapshot(
    projectId: string,
    worktreeId: string,
    signal?: AbortSignal,
  ):
    | Record<string, CoreActivityLiveBgTasksChatState>
    | Promise<Record<string, CoreActivityLiveBgTasksChatState>>;
  getRecordedTaskOutput(
    projectId: string,
    worktreeId: string,
    chatId: string,
    taskId: string,
    signal?: AbortSignal,
  ):
    | CoreActivityRecordedTaskOutput
    | null
    | Promise<CoreActivityRecordedTaskOutput | null>;
}

interface PendingHostRequest {
  readonly requestId: string;
  readonly payload: CoreActivityBgTasksHostRequestPayload;
  subscriberId: string;
  subscriberClientInstanceId: string;
  readonly settle: (
    outcome: CoreActivityBgTasksHostRequestRespondParams['outcome'],
  ) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

interface HostSubscriber {
  readonly id: string;
  readonly clientInstanceId: string;
  readonly emit: (item: CoreActivityBgTasksHostRequestsItem) => unknown;
}

export interface CoreActivityBgTasksHostBridge {
  readonly port: CoreActivityBgTasksHostPort;
  subscribe(
    clientInstanceId: string,
    emit: (item: CoreActivityBgTasksHostRequestsItem) => unknown,
  ): () => void;
  respond(
    callerClientInstanceId: string,
    requestId: string,
    outcome: CoreActivityBgTasksHostRequestRespondParams['outcome'],
  ): CoreActivityBgTasksHostRequestRespondResult;
  hasSubscriber(): boolean;
  dispose(): void;
}

export function activityBgTasksHostUnavailableError(
  message = 'The agent session host is not connected to core-daemon.',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.activity.agentHostUnavailable',
    message,
    retry: { kind: 'never' },
  });
}

function mapHostError(
  error: CoreActivityBgTasksHostError,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: error.kind,
    message: error.message,
    retry: { kind: 'never' },
  });
}

function mismatchedAnswerError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message:
      'The agent session host answered a different background task request.',
    retry: { kind: 'never' },
  });
}

function cancelledError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'Background task request was cancelled.',
    retry: { kind: 'never' },
  });
}

export function createCoreActivityBgTasksHostBridge(options?: {
  readonly timeoutMs?: number;
}): CoreActivityBgTasksHostBridge {
  const timeoutMs =
    options?.timeoutMs ?? DEFAULT_ACTIVITY_BG_TASKS_HOST_REQUEST_TIMEOUT_MS;
  let subscriber: HostSubscriber | null = null;
  let disposed = false;
  const pending = new Map<string, PendingHostRequest>();

  const emitWithdrawal = (
    target: HostSubscriber | null,
    requestId: string,
    reason: 'cancelled' | 'timed_out' | 'closed',
  ): void => {
    if (!target) return;
    try {
      void Promise.resolve(
        target.emit({ kind: 'withdrawal', requestId, reason }),
      ).catch(() => undefined);
    } catch {}
  };

  const invoke = (
    payload: CoreActivityBgTasksHostRequestPayload,
    signal?: AbortSignal,
  ): Promise<CoreActivityBgTasksHostResponsePayload> => {
    if (disposed) {
      return Promise.reject(
        activityBgTasksHostUnavailableError(
          'The background task host bridge is closed.',
        ),
      );
    }
    if (signal?.aborted) return Promise.reject(cancelledError());
    const current = subscriber;
    if (!current) {
      return Promise.reject(activityBgTasksHostUnavailableError());
    }
    if (pending.size >= MAX_PENDING_ACTIVITY_BG_TASKS_HOST_REQUESTS) {
      return Promise.reject(
        new CanopyOperationError({
          kind: 'resource_exhausted',
          message: 'Too many background task host requests are in flight.',
          retry: { kind: 'same_request', delayMs: 250 },
        }),
      );
    }

    const requestId = `activity-bg-tasks-host:${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const active = pending.get(requestId);
        if (!active) return;
        pending.delete(requestId);
        active.cleanup();
        emitWithdrawal(subscriber, requestId, 'timed_out');
        reject(
          new CanopyOperationError({
            kind: 'deadline_exceeded',
            message: 'The agent session host did not answer in time.',
            retry: { kind: 'same_request' },
          }),
        );
      }, timeoutMs);
      timer.unref?.();

      const onAbort = (): void => {
        const active = pending.get(requestId);
        if (!active) return;
        pending.delete(requestId);
        active.cleanup();
        emitWithdrawal(subscriber, requestId, 'cancelled');
        reject(cancelledError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      pending.set(requestId, {
        requestId,
        payload,
        subscriberId: current.id,
        subscriberClientInstanceId: current.clientInstanceId,
        settle: (outcome) => {
          if (!outcome.ok) {
            reject(mapHostError(outcome.error));
            return;
          }
          if (outcome.value.action !== payload.action) {
            reject(mismatchedAnswerError());
            return;
          }
          resolve(outcome.value);
        },
        reject,
        cleanup,
      });

      const deliveryFailed = (): void => {
        const active = pending.get(requestId);
        if (!active) return;
        pending.delete(requestId);
        active.cleanup();
        reject(
          activityBgTasksHostUnavailableError(
            'The agent session host stream failed while delivering a request.',
          ),
        );
      };
      try {
        void Promise.resolve(
          current.emit({ kind: 'request', requestId, payload }),
        ).catch(deliveryFailed);
      } catch {
        deliveryFailed();
      }
    });
  };

  const port: CoreActivityBgTasksHostPort = {
    getLiveBackgroundTaskSnapshot: async (projectId, worktreeId, signal) => {
      const answered = await invoke(
        { action: 'liveTasks.snapshot', projectId, worktreeId },
        signal,
      );
      if (answered.action !== 'liveTasks.snapshot') {
        throw mismatchedAnswerError();
      }
      return answered.chats;
    },
    getRecordedTaskOutput: async (
      projectId,
      worktreeId,
      chatId,
      taskId,
      signal,
    ) => {
      const answered = await invoke(
        { action: 'taskOutput.resolve', projectId, worktreeId, chatId, taskId },
        signal,
      );
      if (answered.action !== 'taskOutput.resolve') {
        throw mismatchedAnswerError();
      }
      return answered.recorded;
    },
    stopTaskForSession: async (
      projectId,
      worktreeId,
      chatId,
      taskId,
      signal,
    ) => {
      const answered = await invoke(
        { action: 'task.stop', projectId, worktreeId, chatId, taskId },
        signal,
      );
      if (answered.action !== 'task.stop') throw mismatchedAnswerError();
      return answered.outcome;
    },
  };

  return {
    port,
    subscribe(clientInstanceId, emit) {
      if (disposed) {
        throw activityBgTasksHostUnavailableError(
          'The background task host bridge is closed.',
        );
      }
      const next: HostSubscriber = {
        id: `activity-bg-tasks-sub:${randomUUID()}`,
        clientInstanceId,
        emit,
      };
      subscriber = next;
      for (const entry of pending.values()) {
        entry.subscriberId = next.id;
        entry.subscriberClientInstanceId = next.clientInstanceId;
        try {
          void Promise.resolve(
            next.emit({
              kind: 'request',
              requestId: entry.requestId,
              payload: entry.payload,
            }),
          ).catch(() => undefined);
        } catch {}
      }
      return (): void => {
        if (subscriber?.id !== next.id) return;
        subscriber = null;
        for (const [requestId, entry] of Array.from(pending.entries())) {
          if (entry.subscriberId !== next.id) continue;
          pending.delete(requestId);
          entry.cleanup();
          entry.reject(
            activityBgTasksHostUnavailableError(
              'The agent session host disconnected before answering.',
            ),
          );
        }
      };
    },
    respond(callerClientInstanceId, requestId, outcome) {
      const entry = pending.get(requestId);
      if (!entry || entry.subscriberClientInstanceId !== callerClientInstanceId)
        return { settled: false };
      pending.delete(requestId);
      entry.cleanup();
      entry.settle(outcome);
      return { settled: true };
    },
    hasSubscriber: () => !disposed && subscriber !== null,
    dispose() {
      if (disposed) return;
      disposed = true;
      const active = subscriber;
      subscriber = null;
      for (const [requestId, entry] of Array.from(pending.entries())) {
        pending.delete(requestId);
        entry.cleanup();
        emitWithdrawal(active, requestId, 'closed');
        entry.reject(
          activityBgTasksHostUnavailableError(
            'The background task host bridge shut down.',
          ),
        );
      }
    },
  };
}
