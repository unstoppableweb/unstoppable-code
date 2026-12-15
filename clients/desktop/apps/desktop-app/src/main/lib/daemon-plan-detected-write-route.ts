import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyCancelledError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
  type DetectedPlanScanParamsSchema,
  type DetectedPlanScanResultSchema,
  type DetectedPlanUpdateParamsSchema,
  type DetectedPlanUpdateResultSchema,
} from '@canopy/protocol/canopy-core';
import { daemonUnreachableReason } from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';

/**
 * Electron main's detected-plan writes on the daemon (CAN-9910). The daemon
 * is the detected-plans file's only writer: every `core.plan.detected.scan`
 * and `core.plan.detected.update` main serves is sent on main's own plan
 * write session, with the caller's key bound to its principal. Nothing runs
 * in process. A daemon that can't be reached, or doesn't offer the write,
 * refuses it as `unavailable` before anything is sent; a reply lost after
 * the send, one that misses its deadline or outlives the caller's call, or a
 * lease fenced after dispatch, is "may have completed", retried under the
 * same key.
 */

/** Which hosts send detected-plan writes to the daemon: every one. */
export const DAEMON_PLAN_DETECTED_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

type DetectedPlanWrite =
  | 'core.plan.detected.scan'
  | 'core.plan.detected.update';
type DetectedPlanScanParams = z.input<typeof DetectedPlanScanParamsSchema>;
type DetectedPlanScanResult = z.output<typeof DetectedPlanScanResultSchema>;
type DetectedPlanUpdateParams = z.input<typeof DetectedPlanUpdateParamsSchema>;
type DetectedPlanUpdateResult = z.output<typeof DetectedPlanUpdateResultSchema>;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't update the detected plans because the app's background service is unavailable. Try again in a moment.",
    // Nothing was sent. A keyed instruction can't carry same_request, and
    // same_idempotency_key would tell the caller the write may have landed.
    retry: { kind: 'never' },
  });
}

function mayHaveCompleted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't confirm the detected plans were updated because the app's background service stopped answering. Try again.",
    retry: { kind: 'same_idempotency_key' },
  });
}

/**
 * The key a routed write is sent with. The daemon scopes keys per peer and
 * every routed write shares main's session, so the caller's key is bound to
 * its principal, as the in-process handler scoped it.
 */
export function forwardedDetectedPlanKey(
  operation: DetectedPlanWrite,
  principalId: string,
  idempotencyKey: string,
): string {
  return createHash('sha256')
    .update(`${operation}\0`)
    .update(principalId)
    .update('\0')
    .update(idempotencyKey)
    .digest('hex');
}

/**
 * How long a sent write waits for the daemon's reply at most. A scan reads
 * rules and probes the checkout's repositories; past this, or the caller's
 * own earlier deadline, the write is reported as "may have completed" and the
 * windows read the file again. The daemon is sent that same deadline, so it
 * saves nothing after it.
 */
export const DAEMON_PLAN_DETECTED_WRITE_DEADLINE_MS = 30_000;

/** Options a write is sent with: its key, and the reply deadline. */
export interface DetectedPlanSendOptions {
  readonly metadata: { idempotencyKey: string; deadlineAt: string };
  readonly signal: AbortSignal;
}

const owner = new AbortController();

/**
 * How long after reopening a session that lacked the writes another reopen
 * waits: a daemon that still hasn't reclaimed ownership is not asked again
 * on every write.
 */
const REOPEN_INTERVAL_MS = 2_000;
let lastReopenAt = Number.NEGATIVE_INFINITY;
/** The reopen under way, which concurrent writes share. */
let reopening: Promise<ElectronDaemonSession<ElectronDaemonClient>> | null =
  null;

async function openSession(): Promise<
  ElectronDaemonSession<ElectronDaemonClient>
> {
  getElectronDaemonHealth().setConsumerEnabled('plan_reads', true);
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:plan-detected-writes',
    authorityId,
    interfaceKind: 'desktop',
    grants: [PLAN_GRANTS.write],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

/** Main's plan write session; nothing was sent if it can't be opened. */
async function reachSession(): Promise<
  ElectronDaemonSession<ElectronDaemonClient>
> {
  try {
    return await openSession();
  } catch (error) {
    // Nothing was sent; an unreachable daemon is shown as one.
    const reason = daemonUnreachableReason(error);
    if (reason !== null)
      getElectronDaemonHealth().noteFallback('plan_reads', reason);
    throw unavailable();
  }
}

/**
 * The session's client while it is open and offers `operation`, else null.
 * A session recovering its lease may have no client to give: nothing is sent.
 */
function offeringClient(
  session: ElectronDaemonSession<ElectronDaemonClient>,
  operation: DetectedPlanWrite,
): ElectronDaemonClient | null {
  if (session.signal.aborted) return null;
  try {
    const client = session.client;
    return !client.signal.aborted &&
      client.manifest.has('operations', operation)
      ? client
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether the session is open, its lease active, with a client that doesn't
 * offer `operation`: one opened before ownership was reclaimed. A session
 * acquiring or recovering its lease is not one, so it is never closed under
 * a write in flight or mid-acquisition.
 */
function lacksWrite(
  session: ElectronDaemonSession<ElectronDaemonClient>,
  operation: DetectedPlanWrite,
): boolean {
  if (session.signal.aborted) return false;
  try {
    if (session.lease.state !== 'active') return false;
    const client = session.client;
    return (
      !client.signal.aborted && !client.manifest.has('operations', operation)
    );
  } catch {
    return false;
  }
}

/** Closes a session that lacks the writes and opens one new one, shared. */
function reopenSession(
  stale: ElectronDaemonSession<ElectronDaemonClient>,
): Promise<ElectronDaemonSession<ElectronDaemonClient>> {
  if (reopening) return reopening;
  lastReopenAt = performance.now();
  const next = (async (): Promise<
    ElectronDaemonSession<ElectronDaemonClient>
  > => {
    await stale.close().catch(() => undefined);
    return reachSession();
  })();
  reopening = next;
  const clear = (): void => {
    if (reopening === next) reopening = null;
  };
  next.then(clear, clear);
  return next;
}

/**
 * One write on main's plan write session. `send` gets the session and the
 * options to send with (the forwarded key, the reply deadline); what it
 * throws after the send is the daemon's answer, or its loss.
 * `callerDeadlineAt` is the caller's own deadline, if it has one.
 */
async function sendOnDaemon<T>(
  operation: DetectedPlanWrite,
  caller: CanopyCallerDescriptor,
  idempotencyKey: string | undefined,
  signal: AbortSignal | undefined,
  callerDeadlineAt: string | undefined,
  send: (
    session: ElectronDaemonClient,
    options: DetectedPlanSendOptions,
  ) => Promise<T>,
): Promise<T> {
  const platform = hostPlatform();
  if (
    platform === null ||
    DAEMON_PLAN_DETECTED_WRITE_PLATFORMS[platform] !== true ||
    getElectronDaemonHealth().isLatched()
  )
    throw unavailable();
  let opened = reopening ? await reopening : await reachSession();
  // The daemon offers the writes only to the launching desktop's proven
  // peer. A session opened before this app reclaimed ownership (a quick quit
  // and reopen) never gains them, so it is replaced once, at most every
  // REOPEN_INTERVAL_MS, by one reopen that concurrent writes share. No write
  // was ever sent on a session lacking them, so closing it cuts nothing short.
  let session = offeringClient(opened, operation);
  if (session === null && reopening !== null) {
    // Another write is already replacing this session: share its reopen.
    opened = await reopening;
    session = offeringClient(opened, operation);
  } else if (
    session === null &&
    lacksWrite(opened, operation) &&
    performance.now() - lastReopenAt >= REOPEN_INTERVAL_MS
  ) {
    opened = await reopenSession(opened);
    session = offeringClient(opened, operation);
  } else if (session === null && opened.signal.aborted) {
    // Closed while this write looked it up (a reopen that just finished):
    // the cache now holds its replacement.
    opened = await reachSession();
    session = offeringClient(opened, operation);
  }
  // A daemon from before this build serves no detected-plan write, one that
  // hasn't reclaimed ownership offers none, and a closed or recovering
  // session sends nothing.
  if (session === null) throw unavailable();
  // The caller's call already ended (its deadline, or a cancel) while the
  // session was opening: it has answered, so nothing may be sent for it.
  if (signal?.aborted) throw canopyCancelledError();
  const key = forwardedDetectedPlanKey(
    operation,
    caller.principalId,
    idempotencyKey ?? randomUUID(),
  );
  // The write's deadline: the route's own, or the caller's if that is
  // earlier. The daemon is sent it and ends the write there too, checking
  // again under the file's lock, so nothing is saved after the caller's call
  // has timed out. The wire carries no cancel: a caller's cancel (main's
  // callers cancel only when their connection closes or the runtime shuts
  // down) ends the wait here, but the daemon may still save until that
  // deadline, so the outcome is uncertain and the windows read it again.
  const callerDeadline =
    callerDeadlineAt === undefined ? Number.NaN : Date.parse(callerDeadlineAt);
  const deadline = Math.min(
    Date.now() + DAEMON_PLAN_DETECTED_WRITE_DEADLINE_MS,
    Number.isFinite(callerDeadline) ? callerDeadline : Number.POSITIVE_INFINITY,
  );
  // Past the deadline, or once the caller's own call ends, the reply is no
  // longer waited for, even from a client that never gives it up: the
  // outcome is then uncertain.
  const ended = new AbortController();
  let giveUp = (): void => undefined;
  const abandoned = new Promise<never>((_resolve, reject) => {
    giveUp = (): void => {
      // Settled first, so the abort's own refusal never answers instead.
      reject(mayHaveCompleted());
      ended.abort();
    };
  });
  abandoned.catch(() => undefined);
  const timer = setTimeout(giveUp, Math.max(0, deadline - Date.now()));
  signal?.addEventListener('abort', giveUp, { once: true });
  try {
    return await Promise.race([
      send(session, {
        metadata: {
          idempotencyKey: key,
          deadlineAt: new Date(deadline).toISOString(),
        },
        signal: ended.signal,
      }),
      abandoned,
    ]);
  } catch (error) {
    if (
      session.signal.aborted ||
      daemonUnreachableReason(error) !== null ||
      !(error instanceof CanopyClientError)
    )
      throw mayHaveCompleted();
    // A lease that ended after dispatch is fenced with the same-key retry
    // (the writes are sameKeyFenced): the write may have committed. A lease
    // missing at dispatch is not_found that never retries: nothing ran. The
    // writes themselves never answer not_found.
    if (error.payload.retry.kind === 'same_idempotency_key')
      throw mayHaveCompleted();
    if (error.payload.kind === 'not_found') throw unavailable();
    throw new CanopyOperationError(error.payload, error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', giveUp);
  }
}

/** A scan of the paths a turn touched, on the daemon. */
export function scanDetectedPlansOnDaemon(
  params: DetectedPlanScanParams,
  caller: CanopyCallerDescriptor,
  idempotencyKey: string | undefined,
  signal?: AbortSignal,
  callerDeadlineAt?: string,
): Promise<DetectedPlanScanResult> {
  return sendOnDaemon(
    'core.plan.detected.scan',
    caller,
    idempotencyKey,
    signal,
    callerDeadlineAt,
    (session, options) =>
      session.instruction('core.plan.detected.scan', params, options),
  );
}

/** One detected plan's update, on the daemon. */
export function updateDetectedPlanOnDaemon(
  params: DetectedPlanUpdateParams,
  caller: CanopyCallerDescriptor,
  idempotencyKey: string | undefined,
  signal?: AbortSignal,
  callerDeadlineAt?: string,
): Promise<DetectedPlanUpdateResult> {
  return sendOnDaemon(
    'core.plan.detected.update',
    caller,
    idempotencyKey,
    signal,
    callerDeadlineAt,
    (session, options) =>
      session.instruction('core.plan.detected.update', params, options),
  );
}
