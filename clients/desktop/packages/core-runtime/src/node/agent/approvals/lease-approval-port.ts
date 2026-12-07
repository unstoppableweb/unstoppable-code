import type { ChatWaitClientPresence, ChatWaitScope } from '../waits';
import type {
  ApprovalClientPort,
  ApprovalDeliveryPresence,
  CoreApprovalRequests,
  DeliveredApprovalRequest,
} from './approval-requests';

/*
 * Approval requests served to an interface in another process, through its
 * client lease (CAN-6995 S4, ADR 22a rule 4). A request belongs to the lease
 * that asked for it. While that lease is bound to a connection the request is
 * shown there and only that connection may answer it. Inside the ADR 13a
 * reconnect grace nothing is bound, so the request waits unanswerable and is
 * shown again when the same client comes back with `previousLeaseId`. When
 * the lease ends, released or evicted, no eligible client remains and the
 * request is cancelled, which the approval session treats as a denial.
 */

export const APPROVAL_LEASE_ENDED_REASON = 'approval_lease_ended';

/** What a request needs of the daemon's client lease registry (`daemon/leases.ts`). */
export interface ApprovalLeaseSource {
  /** The bound connection; null inside the reconnect grace or once ended. */
  holder(leaseId: string): string | null;
  onEnd(
    listener: (
      lease: { readonly leaseId: string },
      end: 'released' | 'evicted',
    ) => void,
  ): () => void;
  onChange(listener: () => void): () => void;
}

/** Reaches the connection that holds a request's lease. */
export interface LeaseApprovalSink<TPresentation> {
  /** Shows the request on that connection; false when it could not be sent. */
  deliver(
    connectionId: string,
    request: DeliveredApprovalRequest<TPresentation>,
  ): boolean;
  withdraw(connectionId: string, requestId: string): void;
}

const portLeases = new WeakMap<object, string>();

function until(
  leases: ApprovalLeaseSource,
  reached: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  if (reached() || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      stop();
      signal.removeEventListener('abort', done);
      resolve();
    };
    const stop = leases.onChange(() => {
      if (reached()) done();
    });
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The clients of one request: the connection holding `leaseId`. A responder is a connection id. */
export function leaseApprovalPort<TPresentation>(
  leases: ApprovalLeaseSource,
  leaseId: string,
  sink: LeaseApprovalSink<TPresentation>,
): ApprovalClientPort<TPresentation> {
  const holder = (): string | null => leases.holder(leaseId);
  const shownOn = new Map<string, Set<string>>();
  const presence: ApprovalDeliveryPresence = {
    attached: () => holder() !== null,
    whenAttached: (signal) => until(leases, () => holder() !== null, signal),
    // A lease that moves straight to another connection is a detach too, so
    // the request is shown again on the connection that may now answer it.
    // Compare with the holder seen when the wait starts, not the last
    // delivery: a re-attach during revalidation delivers nothing.
    whenDetached: (signal) => {
      const seen = holder();
      return until(leases, () => holder() !== seen || seen === null, signal);
    },
  };
  const port: ApprovalClientPort<TPresentation> = {
    presence,
    deliver: (request): void => {
      const connectionId = holder();
      if (connectionId === null || !sink.deliver(connectionId, request))
        throw new Error('approval card not delivered');
      const shown = shownOn.get(request.requestId) ?? new Set<string>();
      shown.add(connectionId);
      shownOn.set(request.requestId, shown);
    },
    withdraw: (requestId): void => {
      const shown = shownOn.get(requestId);
      shownOn.delete(requestId);
      for (const connectionId of shown ?? [])
        sink.withdraw(connectionId, requestId);
    },
    accepts: (responder): boolean =>
      typeof responder === 'string' && responder === holder(),
  };
  portLeases.set(port, leaseId);
  return port;
}

/**
 * Cancels the open requests of each lease that ends (ADR 22a rule 4: zero
 * eligible leases denies). Returns the unsubscribe.
 */
export function cancelApprovalsOnLeaseEnd<TPresentation>(
  leases: ApprovalLeaseSource,
  broker: Pick<CoreApprovalRequests<TPresentation>, 'pending' | 'cancel'>,
): () => void {
  return leases.onEnd((lease) => {
    for (const request of broker.pending())
      if (portLeases.get(request.port) === lease.leaseId)
        broker.cancel(request.requestId, APPROVAL_LEASE_ENDED_REASON);
  });
}

/**
 * Chat-wait presence over leases: a scope has a client while the lease that
 * serves it is bound. A lease inside its reconnect grace is not, so a new
 * question or approval fails at once with no client.
 */
export function leaseChatWaitPresence(
  leases: ApprovalLeaseSource,
  leaseFor: (scope: ChatWaitScope | null) => string | null,
): ChatWaitClientPresence {
  return {
    attached: (scope): boolean => {
      const leaseId = leaseFor(scope);
      return leaseId !== null && leases.holder(leaseId) !== null;
    },
  };
}
