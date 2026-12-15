import 'server-only';
import {
  checkHostedRemoteControlAdmission,
  type HostedAdmissionFailureCode,
  type HostedAdmissionUser,
} from '@/lib/device-relay/hosted-token';
import { SSE_KEEPALIVE_INTERVAL_MS } from '@/lib/mcp-server/remotes/reads/sse-keepalive';
import {
  getOrCreateHostedControllerIdentity,
  type HostedControllerIdentity,
} from './hosted-device';
import { linkHostedPairing, type HostedPairingLink } from './hosted-linkage';
import {
  acquireHostedSessionLease,
  HOSTED_SESSION_RENEW_MS,
  releaseHostedSessionLease,
  renewHostedSessionLease,
} from './session-leases';

/** The desktop user has this long to compare the code and choose Allow. */
export const HOSTED_PAIRING_TIMEOUT_MS = 3 * 60_000;
const LINK_WRITE_ATTEMPTS = 3;
/**
 * How long the result waits on the slot release. A stalled lease store must
 * not hold the pairing result; the slot still frees itself at lease expiry.
 */
export const HOSTED_PAIRING_RELEASE_WAIT_MS = 3_000;

export type HostedPairingFailure =
  | 'denied'
  | 'offline'
  | 'host_unsupported'
  | 'timeout'
  | 'cancelled'
  | 'failed';

export type HostedRootPairingOutcome =
  | {
      ok: true;
      stableDeviceIdentity: string;
      /** The computer's key to pin for later delegated sessions. */
      hostPublicKey: string;
      hostName: string;
    }
  | { ok: false; reason: HostedPairingFailure };

/**
 * Connects the account's hosted root to one of its computers. Implementations
 * open a `pair` session with kind `hosted`, always ask for desktop approval
 * (never a link proof), report the code once the handshake has one, and on
 * approval read the computer's stable install identity. Every Connect asks
 * on the computer again, including a retry after a failed link write. The
 * relay only routes within the account, so another account's computer is
 * unreachable.
 */
export interface HostedRootPairer {
  pair(input: {
    user: HostedAdmissionUser;
    root: HostedControllerIdentity;
    targetDeviceId: string;
    signal: AbortSignal;
    onCode(code: string): void;
  }): Promise<HostedRootPairingOutcome>;
}

export type HostedPairingEvent =
  | { type: 'code'; code: string }
  | { type: 'paired'; remoteId: string }
  | { type: 'failed'; reason: HostedPairingFailure | 'link_failed' };

export type HostedPairingRefusal =
  | HostedAdmissionFailureCode
  | 'hosted_pairing_busy'
  | 'hosted_capacity';

export type HostedPairingAdmission =
  | { ok: true; start(signal: AbortSignal): ReadableStream<Uint8Array> }
  | { ok: false; code: HostedPairingRefusal };

/** The one result of an admitted pairing. */
export type HostedPairingResult =
  | { ok: true; link: HostedPairingLink }
  | { ok: false; reason: HostedPairingFailure | 'link_failed' };

/**
 * An admitted pairing that holds the account's pairing slot. Call `run`
 * exactly once: it pairs, writes the link and always frees the slot.
 */
export interface AdmittedHostedPairing {
  run(input: {
    /** Aborting it cancels the pairing (`cancelled`). */
    signal: AbortSignal;
    onCode(code: string): void;
    /** Defaults to {@link HOSTED_PAIRING_TIMEOUT_MS}. */
    timeoutMs?: number;
  }): Promise<HostedPairingResult>;
}

export type HostedPairingCoreAdmission =
  | { ok: true; pairing: AdmittedHostedPairing }
  | { ok: false; code: HostedPairingRefusal };

interface HostedPairingDeps {
  pairer: HostedRootPairer;
  admission?: typeof checkHostedRemoteControlAdmission;
  getRoot?: typeof getOrCreateHostedControllerIdentity;
  link?: typeof linkHostedPairing;
  leases?: {
    acquire: typeof acquireHostedSessionLease;
    renew: typeof renewHostedSessionLease;
    release: typeof releaseHostedSessionLease;
  };
}

export const HOSTED_PAIRING_SSE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform, no-store',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

async function linkWithRetry(
  link: typeof linkHostedPairing,
  userId: number,
  input: Parameters<typeof linkHostedPairing>[1],
): Promise<HostedPairingLink | null> {
  for (let attempt = 0; attempt < LINK_WRITE_ATTEMPTS; attempt += 1) {
    try {
      return await link(userId, input);
    } catch {
      // Retried in place; a later Connect pairs again on the computer.
    }
  }
  return null;
}

/**
 * Admits one hosted pairing without a transport. Admission, the account's
 * single pairing slot and the root are settled before it returns, so
 * refusals are plain values. `run` reports the code through `onCode` and
 * resolves to exactly one result; it renews the slot while it waits, stops
 * on its timeout, a lost slot or `signal`, and releases the slot on every
 * exit. The SSE route and Slack desktop-connect (CAN-7606) both wrap it.
 */
export async function admitHostedPairingCore(
  user: HostedAdmissionUser,
  targetDeviceId: string,
  deps: HostedPairingDeps,
): Promise<HostedPairingCoreAdmission> {
  const admission = deps.admission ?? checkHostedRemoteControlAdmission;
  const leases = deps.leases ?? {
    acquire: acquireHostedSessionLease,
    renew: renewHostedSessionLease,
    release: releaseHostedSessionLease,
  };
  const refusal = await admission(user);
  if (refusal) return { ok: false, code: refusal };
  const root = await (deps.getRoot ?? getOrCreateHostedControllerIdentity)(
    user.id,
  );
  const leased = await leases.acquire(user.id, root.deviceId, 'pair');
  if (!leased.ok) return { ok: false, code: leased.code };
  const lease = leased.lease;
  const link = deps.link ?? linkHostedPairing;

  return {
    ok: true,
    pairing: {
      async run({ signal, onCode, timeoutMs = HOSTED_PAIRING_TIMEOUT_MS }) {
        const abort = new AbortController();
        let stopReason: HostedPairingFailure | null = null;
        const stop = (reason: HostedPairingFailure): void => {
          stopReason ??= reason;
          abort.abort();
        };
        const cancel = (): void => stop('cancelled');
        // A signal already aborted never fires `abort`; stop before pairing.
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
        // A lost slot means another pod may now hold it: stop at once.
        const renewal = setInterval(() => {
          void leases.renew(lease).then(
            (renewed) => {
              if (!renewed) stop('failed');
            },
            () => stop('failed'),
          );
        }, HOSTED_SESSION_RENEW_MS);
        const timeout = setTimeout(() => stop('timeout'), timeoutMs);
        const settle = async (
          result: HostedPairingResult,
        ): Promise<HostedPairingResult> => {
          clearInterval(renewal);
          clearTimeout(timeout);
          signal.removeEventListener('abort', cancel);
          // Guard against a stalled lease store: if release doesn't settle
          // quickly, answer anyway and let the lease expire naturally.
          let releaseTimeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              leases.release(lease),
              new Promise<void>((resolve) => {
                releaseTimeout = setTimeout(
                  resolve,
                  HOSTED_PAIRING_RELEASE_WAIT_MS,
                );
              }),
            ]);
          } catch {
            // A failed release is recovered by the lease's existing expiry.
          } finally {
            clearTimeout(releaseTimeout);
          }
          return result;
        };

        let outcome: HostedRootPairingOutcome;
        try {
          outcome = await deps.pairer.pair({
            user,
            root,
            targetDeviceId,
            signal: abort.signal,
            onCode,
          });
        } catch {
          outcome = { ok: false, reason: 'failed' };
        }
        clearTimeout(timeout);
        if (!outcome.ok || stopReason !== null) {
          return await settle({
            ok: false,
            reason: stopReason ?? (outcome.ok ? 'failed' : outcome.reason),
          });
        }
        const linked = await linkWithRetry(link, user.id, {
          stableDeviceIdentity: outcome.stableDeviceIdentity,
          relayDeviceId: targetDeviceId,
          hostPublicKey: outcome.hostPublicKey,
          deviceName: outcome.hostName,
        });
        return await settle(
          linked
            ? { ok: true, link: linked }
            : { ok: false, reason: 'link_failed' },
        );
      },
    },
  };
}

/**
 * Admits one hosted pairing. Admission, the account's single pairing slot and
 * the root are settled before any stream starts, so refusals are plain
 * errors. The stream reports the code, then exactly one result; a client
 * disconnect cancels the pairing and frees the slot.
 */
export async function admitHostedPairing(
  user: HostedAdmissionUser,
  targetDeviceId: string,
  deps: HostedPairingDeps,
): Promise<HostedPairingAdmission> {
  const admitted = await admitHostedPairingCore(user, targetDeviceId, deps);
  if (!admitted.ok) return admitted;
  const { pairing } = admitted;

  return {
    ok: true,
    start(signal) {
      const encoder = new TextEncoder();
      const cancelled = new AbortController();
      const cancel = (): void => cancelled.abort();
      let finished = false;
      // A request already gone never fires `abort`; stop before pairing.
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });

      return new ReadableStream<Uint8Array>({
        start(controller) {
          const write = (text: string): void => {
            if (finished || signal.aborted) return;
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              // The client went away; the abort listener cancels pairing.
            }
          };
          const send = (event: HostedPairingEvent): void =>
            write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          const keepalive = setInterval(
            () => write(': keepalive\n\n'),
            SSE_KEEPALIVE_INTERVAL_MS,
          );
          void pairing
            .run({
              signal: cancelled.signal,
              onCode: (code) => send({ type: 'code', code }),
            })
            .then((result) => {
              send(
                result.ok
                  ? { type: 'paired', remoteId: result.link.remoteId }
                  : { type: 'failed', reason: result.reason },
              );
              finished = true;
              clearInterval(keepalive);
              signal.removeEventListener('abort', cancel);
              try {
                controller.close();
              } catch {
                // Already closed by a disconnect.
              }
            });
        },
        cancel() {
          cancel();
        },
      });
    },
  };
}
