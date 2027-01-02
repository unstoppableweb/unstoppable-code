import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_APPROVAL_PENDING_GRANTS,
  CORE_APPROVAL_PENDING_LIST_EVERY_SCOPE_REVISION,
  CORE_APPROVAL_PENDING_OPEN_DESKTOP_ONLY_REVISION,
  CORE_APPROVAL_PENDING_SECRET_PLACE_REVISIONS,
  withoutSecretPlace,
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

export class ApprovalResponderIneligibleError extends Error {
  constructor() {
    super('The approval responder is no longer eligible.');
    this.name = 'ApprovalResponderIneligibleError';
  }
}

export type ApprovalSessionLane = 'control' | 'events';

const APPROVAL_LANE_CLIENT: Readonly<Record<ApprovalSessionLane, string>> = {
  control: 'electron-main:approval-host',
  events: 'electron-main:approval-events',
};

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

function servedRevision(
  { manifest }: ElectronDaemonClient,
  operation: 'open' | 'list' | 'events',
): number {
  return (
    manifest.schemaRevisions?.get(`core.approval.pending.${operation}`) ?? 1
  );
}

const readsSecretPlaces = (
  client: ElectronDaemonClient,
  operation: 'open' | 'list' | 'events',
): boolean =>
  servedRevision(client, operation) >=
  CORE_APPROVAL_PENDING_SECRET_PLACE_REVISIONS[operation];

export async function openApprovalInDaemon(params: {
  requestId: string;
  presentation: CoreApprovalPendingPresentation;
  sessionKey: string;
  timeoutMs: number | null;
  delivery?: 'wait' | 'events';
  desktopOnly?: boolean;
  signal?: AbortSignal;
}): Promise<CoreApprovalPendingOpenResult> {
  return onApprovalSession((s) =>
    s.instruction(
      'core.approval.pending.open',
      {
        requestId: params.requestId,
        presentation:
          params.presentation.details.kind !== 'agent-secret-use' ||
          readsSecretPlaces(s, 'open')
            ? params.presentation
            : withoutSecretPlace(params.presentation),
        sessionKey: params.sessionKey,
        timeoutMs: params.timeoutMs,
        ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
        ...(params.desktopOnly !== undefined &&
        servedRevision(s, 'open') >=
          CORE_APPROVAL_PENDING_OPEN_DESKTOP_ONLY_REVISION
          ? { desktopOnly: params.desktopOnly }
          : {}),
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

export interface DaemonHeldApproval {
  readonly requestId: string;
  readonly policyRevision: number;
  readonly presentation: CoreApprovalPendingPresentation;
}

export async function listApprovalsPendingInDaemon(params: {
  projectId: string;
  worktreeId: string;
  chatId: string | null;
}): Promise<{ pending: DaemonHeldApproval[] }> {
  return onApprovalSession((s) =>
    s.query('core.approval.pending.list', {
      ...params,
      ...(readsSecretPlaces(s, 'list') && { secretPlaces: true }),
    }),
  );
}

export async function listEveryApprovalPendingInDaemon({
  forPairedDevice,
}: {
  forPairedDevice: boolean;
}): Promise<DaemonHeldApproval[] | null> {
  return onApprovalSession(async (s) => {
    if (
      servedRevision(s, 'list') <
      CORE_APPROVAL_PENDING_LIST_EVERY_SCOPE_REVISION
    )
      return null;
    const { pending } = await s.query('core.approval.pending.list', {
      projectId: null,
      worktreeId: null,
      chatId: null,
      ...(forPairedDevice && { forPairedDevice }),
      ...(readsSecretPlaces(s, 'list') && { secretPlaces: true }),
    });
    return pending;
  });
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

export async function subscribeApprovalEventsFromDaemon(params: {
  projectId: string;
  worktreeId: string;
  chatId: string | null;
  onEvent: (event: CoreApprovalPendingEventItem) => void;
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
        ...(readsSecretPlaces(s, 'events') && { secretPlaces: true }),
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

export interface ApprovalPendingHost {
  readonly kind: 'daemon' | 'in-process';
  open: typeof openApprovalInDaemon;
  cancel: typeof cancelApprovalInDaemon;
  revise: typeof reviseApprovalPolicyInDaemon;
  hostRelease: typeof hostReleaseApprovalInDaemon;
  list: typeof listApprovalsPendingInDaemon;
  listEvery: typeof listEveryApprovalPendingInDaemon;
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
  listEvery: listEveryApprovalPendingInDaemon,
  respond: respondApprovalInDaemon,
  dismiss: dismissApprovalInDaemon,
  secretInput: secretInputApprovalInDaemon,
  openEvents: subscribeApprovalEventsFromDaemon,
};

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

function isLaunchingPeer(): boolean {
  return peekElectronDaemonHost()?.owner.hasSpawned() === true;
}

const attachedAsPeer = new WeakSet<object>();

async function laneOffersApprovals(
  lane: ApprovalSessionLane,
): Promise<boolean> {
  const session = await approvalSession(lane);
  if (offersApprovalPending(session.client)) return true;
  if (attachedAsPeer.has(session) || !isLaunchingPeer()) return false;
  await session.close().catch(() => undefined);
  const fresh = await approvalSession(lane);
  attachedAsPeer.add(fresh);
  return offersApprovalPending(fresh.client);
}

export async function selectApprovalPendingHost(): Promise<ApprovalPendingHost> {
  if (!selectDaemonApprovalPending()) return getInProcessApprovalPendingHost();
  try {
    const lanes = await Promise.all([
      laneOffersApprovals('control'),
      laneOffersApprovals('events'),
    ]);
    if (lanes.every(Boolean)) return DAEMON_APPROVAL_PENDING_HOST;
  } catch {}
  return getInProcessApprovalPendingHost();
}
