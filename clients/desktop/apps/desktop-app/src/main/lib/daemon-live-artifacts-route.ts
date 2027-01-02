import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  LIVE_ARTIFACT_HOST_PEER_GRANT,
  type LiveArtifactHostReply,
  type LiveArtifactHostRequest,
  type LiveArtifactHostShareParams,
  type LiveArtifactHostRenameOutcome,
  type LiveArtifactHostUnshareOutcome,
  type LiveArtifactServingStatus,
  type LiveArtifactShareOutcome,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { LiveArtifactWorkspace } from '@canopy/protocol/shared-artifacts';
import { daemonCloudAccountAdmissionIdentity } from '../canopy-cloud/daemon-account-provisioning';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getFeatureFlagService } from '../feature-flags';
import { signedInAccountId } from '../ipc/cloud-chats';
import {
  canopyListenerFacts,
  isReservedLoopbackPort,
} from './loopback-listeners';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_LIVE_ARTIFACT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const CLIENT_ID = 'electron-main:live-artifacts';
const OP_REQUESTS = 'core.liveArtifactHost.requests' as const;
const OP_RESPOND = 'core.liveArtifactHost.respond' as const;
const RECONNECT_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

type Session = ElectronDaemonSession<ElectronDaemonClient>;

interface Bridge {
  readonly session: Session;
  readonly close: () => void;
}

const owner = new AbortController();
let bridge: Bridge | null = null;
let opening: Promise<Session> | null = null;
let started = false;
let stopping = false;
let retry: ReturnType<typeof setTimeout> | null = null;
let retryDelay = RECONNECT_MS;
let unsubscribe: (() => void) | null = null;

export function selectDaemonLiveArtifacts(): boolean {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  return (
    DAEMON_LIVE_ARTIFACT_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

export function liveArtifactsEnabled(): boolean {
  try {
    return getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopySharedLiveArtifacts.key,
    );
  } catch {
    return false;
  }
}

async function connect(): Promise<Session> {
  if (!selectDaemonLiveArtifacts())
    throw new Error('Live artifacts are unavailable on this host.');
  const { authorityId, canonicalDataRoot } =
    await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(canonicalDataRoot, getDataDir())))
    throw new Error('The background service uses another data folder.');
  return getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: CLIENT_ID,
      authorityId,
      interfaceKind: 'desktop',
      grants: [LIVE_ARTIFACT_HOST_PEER_GRANT],
    },
    owner.signal,
  );
}

const live = (session: Session): boolean =>
  !session.signal.aborted && !session.client.signal.aborted;

export async function answerLiveArtifactHostRequest(
  request: LiveArtifactHostRequest,
): Promise<LiveArtifactHostReply> {
  const { requestId, method } = request;
  const left = request.deadlineAtMs - Date.now();
  if (left <= 0) return { requestId, method, ok: false, reason: 'expired' };
  try {
    switch (request.method) {
      case 'portReserved':
        return {
          requestId,
          method: 'portReserved',
          ok: true,
          result: { reserved: isReservedLoopbackPort(request.params.port) },
        };
      case 'listeners': {
        const facts = await canopyListenerFacts(
          request.params.port,
          AbortSignal.timeout(left),
        );
        return {
          requestId,
          method: 'listeners',
          ok: true,
          result: {
            reserved: facts.reserved,
            processIds: Array.from(facts.processIds),
          },
        };
      }
      case 'relayDevice': {
        const { getRemoteControlRuntime } =
          await import('../remote-control/electron-remote-control');
        const runtime = getRemoteControlRuntime();
        if (!runtime) throw new Error('Remote Control is not ready.');
        return {
          requestId,
          method: 'relayDevice',
          ok: true,
          result: { deviceId: await runtime.service.thisRelayDeviceId() },
        };
      }
    }
  } catch {
    return { requestId, method, ok: false, reason: 'unavailable' };
  }
}

const holds = (session: Session): boolean => bridge?.session === session;

function dropBridge(): void {
  const current = bridge;
  bridge = null;
  current?.close();
}

function lost(session: Session): void {
  if (!holds(session)) return;
  dropBridge();
  scheduleAttach();
}

function scheduleAttach(): void {
  if (!started || stopping || retry !== null || !liveArtifactsEnabled()) return;
  retry = setTimeout(() => {
    retry = null;
    attach();
  }, retryDelay);
  retry.unref?.();
  retryDelay = Math.min(retryDelay * 2, RECONNECT_MAX_MS);
}

async function openBridge(): Promise<Session> {
  const session = await connect();
  if (holds(session) && live(session)) return session;
  dropBridge();
  const { client } = session;
  const handle = await client.openStream(OP_REQUESTS, { cursor: null });
  if (stopping || !live(session)) {
    handle.close();
    throw new Error('Live artifacts are stopping.');
  }
  const clientSignal = client.signal;
  const onLost = (): void => lost(session);
  let removeFrames: () => void = () => undefined;
  const close = (): void => {
    session.signal.removeEventListener('abort', onLost);
    clientSignal.removeEventListener('abort', onLost);
    removeFrames();
    handle.close();
  };
  bridge = { session, close };
  session.signal.addEventListener('abort', onLost, { once: true });
  clientSignal.addEventListener('abort', onLost, { once: true });
  removeFrames = handle.onFrame((frame) => {
    if (!holds(session)) return;
    if (frame.kind === 'end') {
      onLost();
      return;
    }
    void answerLiveArtifactHostRequest(frame.item)
      .then(async (reply) => {
        if (!live(session)) return;
        await client.instruction(
          OP_RESPOND,
          { reply },
          { signal: clientSignal },
        );
      })
      .catch(() => undefined);
  });
  if (!holds(session)) throw new Error('The live artifact connection ended.');
  retryDelay = RECONNECT_MS;
  return session;
}

function attached(): Promise<Session> {
  if (stopping)
    return Promise.reject(new Error('Live artifacts are stopping.'));
  if (bridge && live(bridge.session)) return Promise.resolve(bridge.session);
  opening ??= openBridge().finally(() => {
    opening = null;
  });
  return opening;
}

function attach(): void {
  attached().catch(() => scheduleAttach());
}

function follow(): void {
  if (!started || stopping) return;
  if (liveArtifactsEnabled()) {
    if (bridge === null && retry === null) attach();
    return;
  }
  if (retry !== null) clearTimeout(retry);
  retry = null;
  dropBridge();
}

export interface LiveArtifactDaemonShareInput extends Omit<
  LiveArtifactHostShareParams,
  'accountId' | 'roots' | '_meta'
> {
  readonly roots?: readonly string[];
  readonly idempotencyKey: string;
}

export async function shareLiveArtifact(
  input: LiveArtifactDaemonShareInput,
): Promise<LiveArtifactShareOutcome> {
  if (!liveArtifactsEnabled()) return { status: 'refused', reason: 'disabled' };
  try {
    const accountId = await signedInAccountId();
    if (accountId === null) return { status: 'refused', reason: 'disabled' };
    const { client } = await attached();
    await daemonCloudAccountAdmissionIdentity(client).catch(() => undefined);
    const { idempotencyKey, roots, ...rest } = input;
    return await client.instruction('core.liveArtifactHost.share', {
      ...rest,
      accountId,
      ...(roots === undefined ? {} : { roots: Array.from(roots) }),
      _meta: { idempotencyKey },
    });
  } catch {
    return { status: 'refused', reason: 'unavailable' };
  }
}

export async function listServedLiveArtifacts(
  accountId: string,
  workspace: LiveArtifactWorkspace,
): Promise<readonly LiveArtifactServingStatus[]> {
  if (!liveArtifactsEnabled()) return [];
  const { client } = await attached();
  const { artifacts } = await client.query(
    'core.liveArtifactHost.served.list',
    {
      accountId,
      workspace,
    },
  );
  return artifacts;
}

export async function renameArtifact(input: {
  readonly accountId: string;
  readonly artifactId: string;
  readonly title: string;
  readonly idempotencyKey: string;
}): Promise<LiveArtifactHostRenameOutcome> {
  const { idempotencyKey, ...target } = input;
  try {
    if (
      !getFeatureFlagService().isEnabled(
        CLIENT_FEATURE_FLAGS.canopySharedArtifactRename.key,
      )
    )
      return { status: 'refused', kind: 'capability_unavailable' };
    const { client } = await connect();
    await daemonCloudAccountAdmissionIdentity(client);
    return await client.instruction('core.liveArtifactHost.rename', {
      ...target,
      _meta: { idempotencyKey },
    });
  } catch {
    return { status: 'refused', kind: 'unavailable' };
  }
}

export async function unshareArtifact(input: {
  readonly accountId: string;
  readonly artifactId: string;
  readonly idempotencyKey: string;
}): Promise<LiveArtifactHostUnshareOutcome> {
  const { idempotencyKey, ...target } = input;
  try {
    const { client } = await connect();
    await daemonCloudAccountAdmissionIdentity(client).catch(() => undefined);
    return await client.instruction('core.liveArtifactHost.unshare', {
      ...target,
      _meta: { idempotencyKey },
    });
  } catch {
    return { status: 'refused', kind: 'unavailable' };
  }
}

export function startLiveArtifacts(): void {
  if (started || stopping) return;
  started = true;
  unsubscribe = getFeatureFlagService().onSnapshotChanged(follow);
  follow();
}

export function wakeLiveArtifacts(): void {
  if (!started || stopping || !liveArtifactsEnabled()) return;
  retryDelay = RECONNECT_MS;
  if (retry !== null) clearTimeout(retry);
  retry = null;
  attached()
    .then(({ client }) => client.instruction('core.liveArtifactHost.wake', {}))
    .catch(() => scheduleAttach());
}

export function stopLiveArtifacts(): void {
  stopping = true;
  unsubscribe?.();
  unsubscribe = null;
  if (retry !== null) clearTimeout(retry);
  retry = null;
  dropBridge();
}
