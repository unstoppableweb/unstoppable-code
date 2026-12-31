import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_APPROVAL_PENDING_GRANTS,
  type CanopyCallerDescriptor,
  type CoreApprovalPendingDecision,
  type CoreApprovalPendingEventItem,
  type CoreApprovalPendingOpenResult,
  type CoreApprovalPendingPresentation,
  type CoreApprovalPendingVerdict,
} from '@canopy/protocol/canopy-core';
import { markUnreachable } from './electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  peekElectronDaemonHost,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getInProcessApprovalPendingHost } from '../approvals/in-process-approval-host';

/**
 * Which hosts may open approvals via the daemon broker. The daemon offers the
 * pending approval operations only to the launching desktop's proven peer,
 * which Windows main is too since its spawns carry the owner credential
 * (CAN-5771 D19) and since the owner handover takes over a reopened desktop's
 * daemon (CAN-6986). A desktop that only attached is no peer: the host choice
 * reads that from the session's manifest on every platform and keeps such a
 * request in process (`in-process-approval-host.ts`), so nothing is refused
 * after the send.
 */
export const DAEMON_APPROVAL_PENDING_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonApprovalPending(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_APPROVAL_PENDING_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

const owner = new AbortController();

/** A responder whose eligibility lapsed while the daemon session was set up. */
export class ApprovalResponderIneligibleError extends Error {
  constructor() {
    super('The approval responder is no longer eligible.');
    this.name = 'ApprovalResponderIneligibleError';
  }
}

/**
 * Every approval instruction and query (`open`, `cancel`, `revise`,
 * `hostRelease`, `respond`, `dismiss`, `secretInput`, `list`) runs on the
 * `control` connection so `open`, `revise` and `cancel` stay ordered on one
 * socket; with `delivery: 'events'`, `open` returns at once and holds no
 * slot while waiting. Long-lived `events` streams run on the `events`
 * connection so worktree subscriptions never consume control request slots.
 */
export type ApprovalSessionLane = 'control' | 'events';

const APPROVAL_LANE_CLIENT: Readonly<Record<ApprovalSessionLane, string>> = {
  control: 'electron-main:approval-host',
  events: 'electron-main:approval-events',
};

/** The daemon session one approval lane runs on. */
async function approvalSession(
  lane: ApprovalSessionLane,
): Promise<ElectronDaemonSession<ElectronDaemonClient>> {
  getElectronDaemonHealth().setConsumerEnabled('approval_pending', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: APPROVAL_LANE_CLIENT[lane],
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      CORE_APPROVAL_PENDING_GRANTS.host,
      CORE_APPROVAL_PENDING_GRANTS.read,
      CORE_APPROVAL_PENDING_GRANTS.respond,
    ],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

export async function onApprovalSession<T>(
  fn: (session: ElectronDaemonClient) => Promise<T>,
  stillEligible?: () => boolean,
  lane: ApprovalSessionLane = 'control',
): Promise<T> {
  const session = (await approvalSession(lane)).client;
  // An answer is dispatched only while its responder is still eligible; the
  // awaits above can outlast a Remote Control pairing or a window change.
  if (stillEligible !== undefined && !stillEligible()) {
    throw new ApprovalResponderIneligibleError();
  }
  try {
    return await fn(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

// Census senders: all ops in both families must have actual dispatch calls here.

/**
 * Opens a pending approval on the shared `control` lane so `open`, `revise`,
 * and `cancel` stay ordered on one socket. Production callers always pass
 * `delivery: 'events'`, which returns `{ state: 'open' }` immediately and
 * never holds a control request slot while waiting; callers must not use
 * blocking `delivery: 'wait'` concurrently on this lane.
 */
export async function openApprovalInDaemon(params: {
  requestId: string;
  presentation: CoreApprovalPendingPresentation;
  sessionKey: string;
  timeoutMs: number | null;
  /** `events`: return `open` at once; the settlement arrives on the stream. */
  delivery?: 'wait' | 'events';
  signal?: AbortSignal;
}): Promise<CoreApprovalPendingOpenResult> {
  return onApprovalSession((s) =>
    s.instruction(
      'core.approval.pending.open',
      {
        requestId: params.requestId,
        presentation: params.presentation,
        sessionKey: params.sessionKey,
        timeoutMs: params.timeoutMs,
        ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
      },
      params.signal ? { signal: params.signal } : undefined,
    ),
  );
}

export async function cancelApprovalInDaemon(
  requestId: string,
  reason: string,
): Promise<{ cancelled: boolean }> {
  return onApprovalSession((s) =>
    s.instruction('core.approval.pending.cancel', { requestId, reason }),
  );
}

/** Advances the daemon's policy revision with main's verdict for each open request. */
export async function reviseApprovalPolicyInDaemon(params: {
  verdicts: CoreApprovalPendingVerdict[];
  authorityRevision: number;
}): Promise<Record<string, never>> {
  return onApprovalSession((s) =>
    s.instruction('core.approval.pending.revise', params),
  );
}

export async function hostReleaseApprovalInDaemon(
  params: {
    requestId: string;
    sessionKey: string;
    decision: CoreApprovalPendingDecision;
    authorityRevision: number;
  },
  stillEligible?: () => boolean,
): Promise<{ settled: boolean }> {
  return onApprovalSession(
    (s) => s.instruction('core.approval.pending.hostRelease', params),
    stillEligible,
  );
}

export async function listApprovalsPendingInDaemon(params: {
  projectId: string;
  worktreeId: string;
  chatId: string | null;
}): Promise<{
  pending: {
    requestId: string;
    policyRevision: number;
    presentation: CoreApprovalPendingPresentation;
  }[];
}> {
  return onApprovalSession((s) =>
    s.query('core.approval.pending.list', params),
  );
}

export async function respondApprovalInDaemon(
  params: {
    requestId: string;
    projectId: string;
    worktreeId: string;
    chatId: string;
    decision: CoreApprovalPendingDecision;
    policyRevision: number | null;
    _meta: { idempotencyKey: string };
  },
  stillEligible?: () => boolean,
): Promise<{ settled: boolean }> {
  return onApprovalSession(
    (s) => s.instruction('core.approval.pending.respond', params),
    stillEligible,
  );
}

export async function dismissApprovalInDaemon(
  params: {
    requestId: string;
    projectId: string;
    worktreeId: string;
    chatId: string;
  },
  stillEligible?: () => boolean,
): Promise<{ settled: boolean }> {
  return onApprovalSession(
    (s) => s.instruction('core.approval.pending.dismiss', params),
    stillEligible,
  );
}

export async function secretInputApprovalInDaemon(
  params: {
    requestId: string;
    bindingId: string;
    projectId: string;
    worktreeId: string;
    chatId: string;
    secret: string;
    policyRevision: number | null;
  },
  stillEligible?: () => boolean,
): Promise<{ settled: boolean }> {
  return onApprovalSession(
    (s) => s.instruction('core.approval.pending.secretInput', params),
    stillEligible,
  );
}

/**
 * Subscribes to the daemon's approval-pending events stream for a scope.
 * Returns an unsubscribe function. Used by main to bridge deliver/withdraw
 * events to the renderer window via IPC (CAN-6995 S4).
 */
export async function subscribeApprovalEventsFromDaemon(params: {
  projectId: string;
  worktreeId: string;
  /** null: every chat of the worktree. */
  chatId: string | null;
  onEvent: (event: CoreApprovalPendingEventItem) => void;
  /** The stream ended or its connection was lost. */
  onEnd?: () => void;
}): Promise<() => void> {
  const { onEvent, onEnd, projectId, worktreeId, chatId } = params;
  return onApprovalSession(
    async (s) => {
      const handle = await s.openStream('core.approval.pending.events', {
        projectId,
        worktreeId,
        chatId,
        cursor: null,
      });
      let closed = false;
      const ended = (): void => {
        if (closed) return;
        closed = true;
        onEnd?.();
      };
      const unsub = handle.onFrame((frame) => {
        if ('item' in frame) onEvent(frame.item);
        else ended();
      });
      s.signal.addEventListener('abort', ended, { once: true });
      return (): void => {
        closed = true;
        s.signal.removeEventListener('abort', ended);
        unsub();
        handle.close();
      };
    },
    undefined,
    'events',
  );
}

/**
 * The broker one request is opened on and answered through: core-daemon, or
 * the same broker in process where main cannot reach the daemon as its proven
 * peer. A request stays on the host it was opened on until it settles.
 */
export interface ApprovalPendingHost {
  readonly kind: 'daemon' | 'in-process';
  open: typeof openApprovalInDaemon;
  cancel: typeof cancelApprovalInDaemon;
  revise: typeof reviseApprovalPolicyInDaemon;
  hostRelease: typeof hostReleaseApprovalInDaemon;
  list: typeof listApprovalsPendingInDaemon;
  respond: typeof respondApprovalInDaemon;
  dismiss: typeof dismissApprovalInDaemon;
  secretInput: typeof secretInputApprovalInDaemon;
  openEvents: typeof subscribeApprovalEventsFromDaemon;
}

export const DAEMON_APPROVAL_PENDING_HOST: ApprovalPendingHost = {
  kind: 'daemon',
  open: openApprovalInDaemon,
  cancel: cancelApprovalInDaemon,
  revise: reviseApprovalPolicyInDaemon,
  hostRelease: hostReleaseApprovalInDaemon,
  list: listApprovalsPendingInDaemon,
  respond: respondApprovalInDaemon,
  dismiss: dismissApprovalInDaemon,
  secretInput: secretInputApprovalInDaemon,
  openEvents: subscribeApprovalEventsFromDaemon,
};

/** Offered by the daemon only to the launching desktop's proven peer. */
const APPROVAL_PENDING_OPERATIONS = [
  'core.approval.pending.open',
  'core.approval.pending.cancel',
  'core.approval.pending.revise',
  'core.approval.pending.hostRelease',
  'core.approval.pending.list',
  'core.approval.pending.respond',
  'core.approval.pending.dismiss',
  'core.approval.pending.secretInput',
] as const;
const APPROVAL_PENDING_STREAM = 'core.approval.pending.events';

/** Whether a daemon session's manifest offers this desktop the approval broker. */
export function offersApprovalPending(client: {
  readonly manifest?: Pick<ElectronDaemonClient['manifest'], 'has'>;
}): boolean {
  const { manifest } = client;
  return (
    manifest !== undefined &&
    APPROVAL_PENDING_OPERATIONS.every((name) =>
      manifest.has('operations', name),
    ) &&
    manifest.has('streams', APPROVAL_PENDING_STREAM)
  );
}

/** This process spawned the running daemon or took it over (CAN-6986). */
function isLaunchingPeer(): boolean {
  return peekElectronDaemonHost()?.owner.hasSpawned() === true;
}

// Sessions attached once this process was already the launching peer: their
// manifest is final, so a missing broker is never reconnected for again.
const attachedAsPeer = new WeakSet<object>();

/** Whether one approval lane's session reaches the broker as the proven peer. */
async function laneOffersApprovals(
  lane: ApprovalSessionLane,
): Promise<boolean> {
  const session = await approvalSession(lane);
  if (offersApprovalPending(session.client)) return true;
  if (attachedAsPeer.has(session) || !isLaunchingPeer()) return false;
  // The session attached before an owner handover completed, so it carries no
  // peer proof. No approval ever ran on it (its manifest offers none): close
  // it and attach once more, now with the proof.
  await session.close().catch(() => undefined);
  const fresh = await approvalSession(lane);
  attachedAsPeer.add(fresh);
  return offersApprovalPending(fresh.client);
}

/**
 * The host a new request opens on. The daemon broker where this platform is
 * selected, the daemon is not latched and both approval lanes reach it as the
 * proven peer; otherwise, or when no session could be set up, the in-process
 * broker. Nothing has been sent yet, so the fallback never decides a request
 * twice. A request stays on the host it opened on until it settles, so a
 * handover mid-session moves only later requests to the daemon.
 */
export async function selectApprovalPendingHost(): Promise<ApprovalPendingHost> {
  if (!selectDaemonApprovalPending()) return getInProcessApprovalPendingHost();
  try {
    const lanes = await Promise.all([
      laneOffersApprovals('control'),
      laneOffersApprovals('events'),
    ]);
    if (lanes.every(Boolean)) return DAEMON_APPROVAL_PENDING_HOST;
  } catch {
    // No session: the daemon is unreachable, so nothing was sent.
  }
  return getInProcessApprovalPendingHost();
}
