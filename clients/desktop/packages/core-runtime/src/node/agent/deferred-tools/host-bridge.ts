import { randomUUID } from 'node:crypto';
import type {
  CoreAgentDeferredToolsHostError,
  CoreAgentDeferredToolsHostRequestPayload,
  CoreAgentDeferredToolsHostRequestRespondParams,
  CoreAgentDeferredToolsHostRequestRespondResult,
  CoreAgentDeferredToolsHostRequestsItem,
  CoreAgentDeferredToolsHostResponsePayload,
  CoreAgentDeferredToolsReloadAdmission,
  DeferredToolsCatalogSnapshotEntry,
  DeferredToolsEffectiveSelections,
  DeferredToolsNormalizedSelections,
  DeferredToolsProvider,
  DeferredToolsRecipient,
  DeferredToolsReloadAck,
  DeferredToolsReloadAdditions,
  DeferredToolsResourceSummary,
  DeferredToolsSession,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';

export const DEFAULT_DEFERRED_TOOLS_HOST_REQUEST_TIMEOUT_MS = 30_000;
const MAX_PENDING_DEFERRED_TOOLS_HOST_REQUESTS = 128;

export interface DeferredToolsCatalogReadResult {
  readonly entries: readonly DeferredToolsCatalogSnapshotEntry[];
  readonly effectiveSelections: DeferredToolsEffectiveSelections;
}

export interface DeferredToolsReloadRequestInput {
  readonly recipient: DeferredToolsRecipient;
  readonly toolCallId: string;
  readonly providerType?: DeferredToolsSession['providerType'];
  readonly interfaceMode?: DeferredToolsSession['interfaceMode'];
  readonly assistantMode?: DeferredToolsSession['assistantMode'];
  readonly additions: DeferredToolsReloadAdditions;
  readonly enabledResources: readonly DeferredToolsResourceSummary[];
}

export interface DeferredToolsReloadStatusInput {
  readonly recipient: DeferredToolsRecipient;
  readonly toolCallId: string;
  readonly requestId: string;
}

export interface DeferredToolsReloadCancelInput extends DeferredToolsReloadStatusInput {
  readonly reason?: string;
}

export interface DeferredToolsHostPort {
  readCatalog(
    input: {
      readonly provider: DeferredToolsProvider;
      readonly pluginSelections?: DeferredToolsNormalizedSelections;
    },
    signal?: AbortSignal,
  ): Promise<DeferredToolsCatalogReadResult>;
  requestReload(
    input: DeferredToolsReloadRequestInput,
    signal?: AbortSignal,
  ): Promise<CoreAgentDeferredToolsReloadAdmission>;
  beginReload(
    input: DeferredToolsReloadStatusInput,
    signal?: AbortSignal,
  ): Promise<DeferredToolsReloadAck>;
  finishReload(
    input: DeferredToolsReloadStatusInput,
    signal?: AbortSignal,
  ): Promise<DeferredToolsReloadAck>;
  cancelReload(
    input: DeferredToolsReloadCancelInput,
    signal?: AbortSignal,
  ): Promise<DeferredToolsReloadAck>;
}

interface PendingHostRequest {
  readonly requestId: string;
  readonly payload: CoreAgentDeferredToolsHostRequestPayload;
  subscriberId: string;
  subscriberClientInstanceId: string;
  readonly resolve: (value: CoreAgentDeferredToolsHostResponsePayload) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

interface HostSubscriber {
  readonly id: string;
  readonly clientInstanceId: string;
  readonly emit: (item: CoreAgentDeferredToolsHostRequestsItem) => unknown;
}

export interface DeferredToolsHostBridge {
  readonly port: DeferredToolsHostPort;
  subscribe(
    clientInstanceId: string,
    emit: (item: CoreAgentDeferredToolsHostRequestsItem) => unknown,
  ): () => void;
  respond(
    callerClientInstanceId: string,
    requestId: string,
    outcome: CoreAgentDeferredToolsHostRequestRespondParams['outcome'],
  ): CoreAgentDeferredToolsHostRequestRespondResult;
  hasSubscriber(): boolean;
  subscriberClientInstanceId(): string | null;
  dispose(): void;
}

// Fails closed with `unavailable` while main's host is not connected.
// `never` is the one retry directive valid for both the inherent search and
// the keyed load error schemas.
function unavailableError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.agent.deferredTools.unavailable',
    message,
    retry: { kind: 'never' },
  });
}

function mapHostError(
  error: CoreAgentDeferredToolsHostError,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: error.kind,
    ...(error.code === 'core.agent.deferredTools.unavailable'
      ? { code: error.code }
      : {}),
    message: error.message,
    retry: { kind: 'never' },
  });
}

function matchesAction<
  A extends CoreAgentDeferredToolsHostRequestPayload['action'],
>(
  action: A,
  response: CoreAgentDeferredToolsHostResponsePayload,
): response is Extract<
  CoreAgentDeferredToolsHostResponsePayload,
  { readonly action: A }
> {
  return response.action === action;
}

/**
 * Peer-bound reverse host-request bridge for `core.agent.deferredTools.*`
 * (CAN-9909). Keeps at most one active launching-desktop subscriber, replays
 * pending requests on reconnect, enforces a strict pending cap and timeout,
 * withdraws cancelled/timed-out requests, and binds every response to the
 * owning subscriber's `clientInstanceId`.
 */
export function createDeferredToolsHostBridge(options?: {
  readonly timeoutMs?: number;
}): DeferredToolsHostBridge {
  const timeoutMs =
    options?.timeoutMs ?? DEFAULT_DEFERRED_TOOLS_HOST_REQUEST_TIMEOUT_MS;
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
      void target.emit({ kind: 'withdrawal', requestId, reason });
    } catch {
      // Best-effort withdrawal; subscriber may already be closing.
    }
  };

  const failPendingForSubscriber = (
    subscriberId: string,
    error: CanopyOperationError,
  ): void => {
    for (const [requestId, entry] of Array.from(pending.entries())) {
      if (entry.subscriberId !== subscriberId) continue;
      pending.delete(requestId);
      entry.cleanup();
      entry.reject(error);
    }
  };

  const invoke = <A extends CoreAgentDeferredToolsHostRequestPayload['action']>(
    payload: Extract<
      CoreAgentDeferredToolsHostRequestPayload,
      { readonly action: A }
    >,
    signal?: AbortSignal,
  ): Promise<
    Extract<CoreAgentDeferredToolsHostResponsePayload, { readonly action: A }>
  > => {
    if (disposed) {
      return Promise.reject(
        unavailableError('Deferred tools host bridge is closed.'),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new CanopyOperationError({
          kind: 'cancelled',
          message: 'Deferred tools request was cancelled.',
          retry: { kind: 'never' },
        }),
      );
    }
    const current = subscriber;
    if (!current) {
      return Promise.reject(
        unavailableError(
          'Desktop deferred tools host is not connected to core-daemon.',
        ),
      );
    }
    if (pending.size >= MAX_PENDING_DEFERRED_TOOLS_HOST_REQUESTS) {
      return Promise.reject(
        new CanopyOperationError({
          kind: 'resource_exhausted',
          message: 'Too many deferred tools host requests are in flight.',
          retry: { kind: 'same_request', delayMs: 250 },
        }),
      );
    }

    const requestId = `deferred-tools-host:${randomUUID()}`;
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
            message: 'Desktop deferred tools host request timed out.',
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
        reject(
          new CanopyOperationError({
            kind: 'cancelled',
            message: 'Deferred tools request was cancelled.',
            retry: { kind: 'never' },
          }),
        );
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      const entry: PendingHostRequest = {
        requestId,
        payload,
        subscriberId: current.id,
        subscriberClientInstanceId: current.clientInstanceId,
        resolve: (value) => {
          if (!matchesAction(payload.action, value)) {
            reject(
              new CanopyOperationError({
                kind: 'internal',
                message: 'Deferred tools host returned a mismatched response.',
                retry: { kind: 'never' },
              }),
            );
            return;
          }
          resolve(value);
        },
        reject,
        cleanup,
      };
      pending.set(requestId, entry);

      try {
        void Promise.resolve(
          current.emit({ kind: 'request', requestId, payload }),
        ).catch(() => {
          const active = pending.get(requestId);
          if (!active) return;
          pending.delete(requestId);
          active.cleanup();
          reject(
            unavailableError(
              'Desktop deferred tools host stream failed while delivering a request.',
            ),
          );
        });
      } catch {
        pending.delete(requestId);
        cleanup();
        reject(
          unavailableError(
            'Desktop deferred tools host stream failed while delivering a request.',
          ),
        );
      }
    });
  };

  const port: DeferredToolsHostPort = {
    readCatalog: async (input, signal) => {
      const response = await invoke(
        {
          action: 'catalog.read',
          provider: input.provider,
          ...(input.pluginSelections
            ? { pluginSelections: input.pluginSelections }
            : {}),
        },
        signal,
      );
      return {
        entries: response.entries,
        effectiveSelections: response.effectiveSelections,
      };
    },
    requestReload: async (input, signal) => {
      const response = await invoke(
        {
          action: 'reload.request',
          recipient: input.recipient,
          toolCallId: input.toolCallId,
          ...(input.providerType ? { providerType: input.providerType } : {}),
          ...(input.interfaceMode
            ? { interfaceMode: input.interfaceMode }
            : {}),
          ...(input.assistantMode
            ? { assistantMode: input.assistantMode }
            : {}),
          additions: input.additions,
          enabledResources: [...input.enabledResources],
        },
        signal,
      );
      return response.admission;
    },
    beginReload: async (input, signal) => {
      const response = await invoke(
        {
          action: 'reload.begin',
          recipient: input.recipient,
          toolCallId: input.toolCallId,
          requestId: input.requestId,
        },
        signal,
      );
      return response.ack;
    },
    finishReload: async (input, signal) => {
      const response = await invoke(
        {
          action: 'reload.finish',
          recipient: input.recipient,
          toolCallId: input.toolCallId,
          requestId: input.requestId,
        },
        signal,
      );
      return response.ack;
    },
    cancelReload: async (input, signal) => {
      const response = await invoke(
        {
          action: 'reload.cancel',
          recipient: input.recipient,
          toolCallId: input.toolCallId,
          requestId: input.requestId,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
        signal,
      );
      return response.ack;
    },
  };

  return {
    port,
    subscribe(clientInstanceId, emit) {
      if (disposed) {
        throw unavailableError('Deferred tools host bridge is closed.');
      }
      const next: HostSubscriber = {
        id: `deferred-tools-sub:${randomUUID()}`,
        clientInstanceId,
        emit,
      };
      subscriber = next;
      // Replay any pending requests onto the replacing subscriber.
      for (const entry of pending.values()) {
        entry.subscriberId = next.id;
        entry.subscriberClientInstanceId = next.clientInstanceId;
        try {
          void next.emit({
            kind: 'request',
            requestId: entry.requestId,
            payload: entry.payload,
          });
        } catch {
          // Pending timer will bound failures if the new sink drops immediately.
        }
      }
      return (): void => {
        if (subscriber?.id === next.id) {
          subscriber = null;
          failPendingForSubscriber(
            next.id,
            unavailableError(
              'Desktop deferred tools host disconnected before answering.',
            ),
          );
        }
      };
    },
    respond(callerClientInstanceId, requestId, outcome) {
      const entry = pending.get(requestId);
      if (!entry) return { settled: false };
      if (entry.subscriberClientInstanceId !== callerClientInstanceId) {
        return { settled: false };
      }
      pending.delete(requestId);
      entry.cleanup();
      if (outcome.ok) {
        entry.resolve(outcome.value);
      } else {
        entry.reject(mapHostError(outcome.error));
      }
      return { settled: true };
    },
    hasSubscriber: () => !disposed && subscriber !== null,
    subscriberClientInstanceId: () =>
      disposed ? null : (subscriber?.clientInstanceId ?? null),
    dispose() {
      if (disposed) return;
      disposed = true;
      const activeSub = subscriber;
      subscriber = null;
      for (const [requestId, entry] of Array.from(pending.entries())) {
        pending.delete(requestId);
        entry.cleanup();
        emitWithdrawal(activeSub, requestId, 'closed');
        entry.reject(unavailableError('Deferred tools host bridge shut down.'));
      }
    },
  };
}
