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
      } catch {}
    }
    for (const entry of this.pending.values()) {
      try {
        sink.emit({
          kind: 'request',
          requestId: entry.requestId,
          payload: entry.payload,
        });
      } catch {}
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

  request<A extends ManagedDelegationHostRequestPayload['action']>(
    payload: Extract<
      ManagedDelegationHostRequestPayload,
      { readonly action: A }
    >,
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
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
        } catch {}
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
      } catch {}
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
