import type { CanopyClientError } from '@canopy/core-client';
import { logMainProcessWarn } from '../lib/main-process-logging';

const ACQUIRE = 'core.client.lease.acquire';
const RENEW = 'core.client.lease.renew';
/** While a lease call waits, how often main shows its event loop still runs. */
const TICK_MS = 1_000;

interface WaitingCall {
  readonly name: typeof ACQUIRE | typeof RENEW;
  readonly sentAt: number;
  tickAt: number;
  blockedMs: number;
}

export interface LeaseCallWatch {
  /** Follows an acquire or renewal until its reply, which it hands back. */
  sent<T>(name: string, reply: Promise<T>): Promise<T>;
  /** Writes the one main.log line for an established lease that failed. */
  logLost(error: CanopyClientError, socketOpen: boolean): void;
}

/**
 * What one session's lease calls showed main, for the line that says why its
 * lease was lost: a daemon that never answered, or a main process too busy to
 * read the answer. It only observes; the lease owns every deadline and retry.
 */
export function createLeaseCallWatch(): LeaseCallWatch {
  let renewedAt: number | undefined;
  let waiting: WaitingCall | undefined;
  /** The longest the tick ran late, a tick still due now included. */
  const blockedMs = (call: WaitingCall): number =>
    Math.max(call.blockedMs, performance.now() - call.tickAt - TICK_MS);
  return {
    sent(name, reply) {
      if (name !== ACQUIRE && name !== RENEW) return reply;
      const sentAt = performance.now();
      const call: WaitingCall = { name, sentAt, tickAt: sentAt, blockedMs: 0 };
      waiting = call;
      const tick = setInterval(() => {
        call.blockedMs = blockedMs(call);
        call.tickAt = performance.now();
      }, TICK_MS);
      tick.unref();
      const settled = (): void => {
        clearInterval(tick);
        if (waiting === call) waiting = undefined;
      };
      reply.then(() => {
        renewedAt = performance.now();
        settled();
      }, settled);
      return reply;
    },
    logLost(error, socketOpen) {
      const { kind, code } = error.payload;
      const now = performance.now();
      logMainProcessWarn('Background service lease lost', {
        kind,
        ...(code !== undefined && { code }),
        socketOpen,
        ...(renewedAt !== undefined && {
          sinceRenewedMs: Math.round(now - renewedAt),
        }),
        ...(waiting && {
          inFlight: waiting.name === RENEW ? 'renew' : 'acquire',
          inFlightMs: Math.round(now - waiting.sentAt),
          mainBlockedMs: Math.round(blockedMs(waiting)),
        }),
      });
    },
  };
}
