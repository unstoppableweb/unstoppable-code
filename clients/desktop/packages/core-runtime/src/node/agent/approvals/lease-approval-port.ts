import type { ChatWaitClientPresence, ChatWaitScope } from '../waits';
import type {
  ApprovalClientPort,
  ApprovalDeliveryPresence,
  CoreApprovalRequests,
  DeliveredApprovalRequest,
} from './approval-requests';

export const APPROVAL_LEASE_ENDED_REASON = 'approval_lease_ended';

export interface ApprovalLeaseSource {
  holder(leaseId: string): string | null;
  onEnd(
    listener: (
      lease: { readonly leaseId: string },
      end: 'released' | 'evicted',
    ) => void,
  ): () => void;
  onChange(listener: () => void): () => void;
}

export interface LeaseApprovalSink<TPresentation> {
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
