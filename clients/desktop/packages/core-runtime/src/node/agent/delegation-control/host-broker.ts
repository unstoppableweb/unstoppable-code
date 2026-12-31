import { randomUUID } from 'node:crypto';
import type {
  ManagedDelegationHostRequestItem,
  ManagedDelegationHostRequestPayload,
  ManagedDelegationHostResponsePayload,
} from '@canopy/protocol/canopy-core';

const DEFAULT_DELEGATION_HOST_REQUEST_TIMEOUT_MS = 30_000;
const MAX_PENDING_DELEGATION_HOST_REQUESTS = 128;

export type DelegationHostRequestErrorReason =
  | 'owner_unavailable'
  | 'queue_full'
  | 'cancelled'
  | 'timed_out'
  | 'closed';

export class DelegationHostRequestError extends Error {
  constructor(
    readonly reason: DelegationHostRequestErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'DelegationHostRequestError';
  }
}

function matchesAction<A extends ManagedDelegationHostRequestPayload['action']>(
  action: A,
  response: ManagedDelegationHostResponsePayload,
): response is Extract<
  ManagedDelegationHostResponsePayload,
  { readonly action: A }
> {
  return response.action === action;
}

interface PendingHostRequest {
  readonly requestId: string;
  readonly payload: ManagedDelegationHostRequestPayload;
  readonly resolve: (response: ManagedDelegationHostResponsePayload) => void;
  readonly reject: (error: DelegationHostRequestError) => void;
  readonly cleanup: () => void;
}

interface ActiveOwnerSink {
  readonly id: string;
  readonly emit: (item: ManagedDelegationHostRequestItem) => void;
  readonly close: () => void;
}

/**
 * Reverse host-request broker for `core.managedDelegation.hostRequests` and
 * `core.managedDelegation.hostRequest.respond` (CAN-9909).
 *
 * Keeps at most one active `owning-core` subscription, enforces a strict
 * pending cap and timeout per request, withdraws aborted/timed-out requests,
 * and validates that every owner response variant matches the pending
 * request's action before settling.
 */
export class DelegationControlHostBroker {
  private owner: ActiveOwnerSink | null = null;
  private readonly pending = new Map<string, PendingHostRequest>();
  private closed = false;
  private readonly defaultTimeoutMs: number;

  constructor(options: { readonly timeoutMs?: number } = {}) {
    this.defaultTimeoutMs =
      options.timeoutMs ?? DEFAULT_DELEGATION_HOST_REQUEST_TIMEOUT_MS;
  }

  hasOwner(): boolean {
    return !this.closed && this.owner !== null;
  }

  /**
   * Attaches the proven owner's host-request stream. A new owner stream
   * replaces any prior one and replays pending requests so an owner reconnect
   * never strands an in-flight control call.
   */
  attachOwner(
    emit: (item: ManagedDelegationHostRequestItem) => void,
    close: () => void,
  ): { readonly subscriptionId: string; readonly detach: () => void } {
    if (this.closed) {
      throw new DelegationHostRequestError(
        'closed',
        'Delegation host broker is closed.',
      );
    }
    const previous = this.owner;
    const subscriptionId = `delegation-host:${randomUUID()}`;
    const sink: ActiveOwnerSink = { id: subscriptionId, emit, close };
    this.owner = sink;
    if (previous) {
      try {
        previous.close();
      } catch {
        /* Superseded owner sink is already torn down. */
      }
    }
    for (const entry of this.pending.values()) {
      try {
        sink.emit({
          kind: 'request',
          requestId: entry.requestId,
          payload: entry.payload,
        });
      } catch {
        /* Sink failed during replay; pending requests remain timed out safely. */
      }
    }
    return {
      subscriptionId,
      detach: (): void => {
        if (this.owner === sink) {
          this.owner = null;
        }
      },
    };
  }

  /**
   * Raises one typed delegation control request to the proven owner and waits
   * for its matching response.
   */
  request<A extends ManagedDelegationHostRequestPayload['action']>(
    payload: Extract<
      ManagedDelegationHostRequestPayload,
      { readonly action: A }
    >,
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      /**
       * Stable id for a keyed control, so a same-key retry after an uncertain
       * outcome reaches the owner as the same request and replays its result
       * instead of executing again.
       */
      readonly requestId?: string;
    } = {},
  ): Promise<
    Extract<ManagedDelegationHostResponsePayload, { readonly action: A }>
  > {
    if (this.closed) {
      return Promise.reject(
        new DelegationHostRequestError(
          'closed',
          'Delegation host broker is closed.',
        ),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new DelegationHostRequestError(
          'cancelled',
          'Delegation control request was cancelled.',
        ),
      );
    }
    const sink = this.owner;
    if (!sink) {
      return Promise.reject(
        new DelegationHostRequestError(
          'owner_unavailable',
          'No desktop owner is connected to handle live delegation control.',
        ),
      );
    }
    if (this.pending.size >= MAX_PENDING_DELEGATION_HOST_REQUESTS) {
      return Promise.reject(
        new DelegationHostRequestError(
          'queue_full',
          'Too many delegation control host requests are in flight.',
        ),
      );
    }

    const requestId = options.requestId ?? `dhreq_${randomUUID()}`;
    if (this.pending.has(requestId)) {
      return Promise.reject(
        new DelegationHostRequestError(
          'queue_full',
          'This delegation control is already in flight.',
        ),
      );
    }
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<
      Extract<ManagedDelegationHostResponsePayload, { readonly action: A }>
    >((resolve, reject) => {
      const withdraw = (): void => {
        const active = this.owner;
        if (!active) return;
        try {
          active.emit({ kind: 'withdrawal', requestId });
        } catch {
          /* Best-effort withdrawal. */
        }
      };

      const failPending = (reason: DelegationHostRequestErrorReason): void => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        entry.cleanup();
        withdraw();
        const message =
          reason === 'cancelled'
            ? 'Delegation control request was cancelled.'
            : 'Delegation control host request timed out.';
        entry.reject(new DelegationHostRequestError(reason, message));
      };

      const timer = setTimeout(() => failPending('timed_out'), timeoutMs);
      timer.unref?.();

      const onAbort = (): void => failPending('cancelled');
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const cleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };

      this.pending.set(requestId, {
        requestId,
        payload,
        resolve: (response) => {
          // Guarded in respond(): response.action === payload.action.
          if (!matchesAction(payload.action, response)) {
            reject(
              new DelegationHostRequestError(
                'owner_unavailable',
                'Owner returned a mismatched delegation control response.',
              ),
            );
            return;
          }
          resolve(response);
        },
        reject,
        cleanup,
      });

      try {
        sink.emit({ kind: 'request', requestId, payload });
      } catch {
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          entry.cleanup();
          entry.reject(
            new DelegationHostRequestError(
              'owner_unavailable',
              'Failed to deliver delegation control request to desktop owner.',
            ),
          );
        }
      }
    });
  }

  /**
   * Settles a pending request when `requestId` matches and `response.action`
   * agrees with the pending request's action.
   */
  respond(
    requestId: string,
    response: ManagedDelegationHostResponsePayload,
  ): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    if (entry.payload.action !== response.action) return false;
    this.pending.delete(requestId);
    entry.cleanup();
    entry.resolve(response);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const sink = this.owner;
    this.owner = null;
    if (sink) {
      try {
        sink.close();
      } catch {
        /* Closing during shutdown. */
      }
    }
    for (const entry of Array.from(this.pending.values())) {
      this.pending.delete(entry.requestId);
      entry.cleanup();
      entry.reject(
        new DelegationHostRequestError(
          'closed',
          'Delegation host broker closed before request settled.',
        ),
      );
    }
  }
}
