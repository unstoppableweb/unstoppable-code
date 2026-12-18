import 'server-only';
import { olderComputerRefusal } from './first-party-refusal';
import {
  deviceKindOrDefault,
  type DeviceRelayDeviceInfo,
} from '@canopy/protocol/device-relay';
import {
  HOSTED_DELEGATION_MAX_MS,
  type HostedFirstPartyClient,
} from '@canopy/protocol/remote-control';
import {
  createWebSocketRelaySocketFactory,
  generateDeviceIdentity,
  HostUnsupportedError,
  pairWithHost,
  RelayClient,
  RemoteControllerConnection,
  RemoteSessionManager,
  signHostedDelegation,
  webControllerProfile,
  type DeviceIdentity,
  type RelayConnectionStatus,
} from '@canopy/remote-session';
import { z } from 'zod';
import { getDefaultBrand } from '@/lib/brand';
import {
  mintHostedDeviceRelayToken,
  type HostedAdmissionFailureCode,
  type HostedAdmissionUser,
} from '@/lib/device-relay/hosted-token';
import { loadHostedRootSessionIdentity } from './hosted-device';
import {
  isHostedPairingLinked,
  listHostedPairingLinks,
} from './hosted-linkage';
import type { HostedRootPairer } from './hosted-pairing';
import type { HostedRootRevoker } from './hosted-removal';
import {
  createHostedSessionPool,
  type HostedDirectSession,
  type HostedSessionOpener,
  type HostedSessionPool,
} from './session-pool';
import {
  acquireHostedSessionLease,
  releaseHostedSessionLease,
} from './session-leases';

/** Shown to the user only; compatibility follows the protocol version. */
const HOSTED_APP_VERSION = 'hosted';
/**
 * Delegations stay well inside the host's ten-minute limit, so modest clock
 * skew between this server and the computer never refuses a session.
 */
const DELEGATION_LIFETIME_MS = HOSTED_DELEGATION_MAX_MS - 2 * 60_000;
const RELAY_READY_TIMEOUT_MS = 15_000;
/** A computer list read within this window reuses one presence snapshot. */
const PRESENCE_CACHE_MS = 15_000;

const CONTROLLER = webControllerProfile('hosted', HOSTED_APP_VERSION);

const InstallIdResultSchema = z.object({
  installId: z.string().min(1).max(128),
});

/** The relay token was refused for this account; never retried. */
class HostedRelayRefusedError extends Error {
  constructor(readonly code: HostedAdmissionFailureCode) {
    super(`Hosted admission refused: ${code}.`);
    this.name = 'HostedRelayRefusedError';
  }
}

function agentsName(): string {
  return `${getDefaultBrand().displayName} agents`;
}

interface RelayHandle {
  relay: RelayClient;
  sessions: RemoteSessionManager;
  stop(): void;
}

/**
 * Connects one hosted identity to the relay and waits for `ready`. Every
 * connection mints its own token, which rechecks admission (for `revoke`,
 * everything but the entitlement).
 */
async function openRelay(
  user: HostedAdmissionUser,
  identity: DeviceIdentity,
  signal?: AbortSignal,
  purpose: 'control' | 'revoke' = 'control',
): Promise<RelayHandle> {
  let settle: ((status: RelayConnectionStatus) => void) | null = null;
  const settled = new Promise<RelayConnectionStatus>((resolve) => {
    settle = resolve;
  });
  const relay = new RelayClient({
    kind: 'hosted',
    mintToken: async () => {
      const minted = await mintHostedDeviceRelayToken(
        user,
        identity.deviceId,
        purpose,
      );
      if (!minted.ok) throw new HostedRelayRefusedError(minted.code);
      return minted.token;
    },
    isRetryableTokenError: (error) =>
      !(error instanceof HostedRelayRefusedError) ||
      error.code === 'entitlement_unavailable',
    deviceInfo: () => ({
      deviceId: identity.deviceId,
      name: agentsName(),
      platform: 'linux',
      appVersion: HOSTED_APP_VERSION,
      publicKey: identity.publicKey,
      acceptsRemoteControl: false,
    }),
    createSocket: createWebSocketRelaySocketFactory(WebSocket),
    onStatusChange: (status) => {
      if (
        status === 'connected' ||
        status === 'unsupported' ||
        status === 'failed'
      )
        settle?.(status);
    },
  });
  const sessions = new RemoteSessionManager({
    transport: relay,
    identity: () => identity,
  });
  const stop = (): void => {
    sessions.dispose();
    relay.stop();
  };
  relay.start();
  const timeout = new Promise<'timeout'>((resolve) =>
    setTimeout(() => resolve('timeout'), RELAY_READY_TIMEOUT_MS),
  );
  const aborted = new Promise<'aborted'>((resolve) => {
    if (signal?.aborted) resolve('aborted');
    signal?.addEventListener('abort', () => resolve('aborted'), {
      once: true,
    });
  });
  const outcome = await Promise.race([settled, timeout, aborted]);
  if (outcome !== 'connected') {
    stop();
    throw new Error(`Hosted connection ${outcome}.`);
  }
  return { relay, sessions, stop };
}

function isControllableDesktop(peer: DeviceRelayDeviceInfo): boolean {
  return deviceKindOrDefault(peer) === 'desktop' && peer.acceptsRemoteControl;
}

/** Opens a delegated session for one tool call batch, signed by the root. */
async function openDelegatedSession(
  user: HostedAdmissionUser,
  identity: DeviceIdentity,
  targetDeviceId: string,
  firstPartyClient: HostedFirstPartyClient | undefined,
): Promise<HostedDirectSession> {
  const link = (await listHostedPairingLinks(user.id)).find(
    (candidate) =>
      candidate.relayDeviceId === targetDeviceId && !candidate.removalPending,
  );
  if (!link?.hostPublicKey) throw new Error('This computer is not paired.');
  const root = await loadHostedRootSessionIdentity(user.id);
  const expiresAt = Date.now() + DELEGATION_LIFETIME_MS;
  // Only a first-party caller's session names itself (CAN-7604); a computer
  // that predates the v2 delegation refuses that session outright.
  const delegation = await signHostedDelegation(
    root,
    identity.publicKey,
    expiresAt,
    firstPartyClient,
  );
  const handle = await openRelay(user, identity);
  const closedListeners = new Set<() => void>();
  let closed = false;
  const markClosed = (): void => {
    if (closed) return;
    closed = true;
    for (const listener of [...closedListeners]) listener();
  };
  const connection = new RemoteControllerConnection({
    sessions: handle.sessions,
    host: { deviceId: targetDeviceId, publicKey: link.hostPublicKey },
    controller: CONTROLLER,
    delegation,
    autoReconnect: false,
    onSessionEnded: markClosed,
  });
  try {
    await connection.connect();
  } catch (error) {
    connection.close();
    handle.stop();
    throw olderComputerRefusal(error, firstPartyClient);
  }
  return {
    transport: connection.transport,
    expiresAt,
    close: () => {
      connection.close();
      handle.stop();
      markClosed();
    },
    onClosed(listener) {
      closedListeners.add(listener);
      return () => closedListeners.delete(listener);
    },
  };
}

const opener: HostedSessionOpener = {
  async createIdentity(user, targetDeviceId, firstPartyClient) {
    const identity = await generateDeviceIdentity();
    return {
      relayDeviceId: identity.deviceId,
      connect: () =>
        openDelegatedSession(user, identity, targetDeviceId, firstPartyClient),
    };
  },
};

/**
 * Pairs the account's root with a computer. The root is the identity the
 * computer pins; it is used only here, under the account's single pairing
 * slot, so two pods never connect it at once.
 */
const pairer: HostedRootPairer = {
  async pair({ user, targetDeviceId, signal, onCode }) {
    let handle: RelayHandle;
    try {
      handle = await openRelay(
        user,
        await loadHostedRootSessionIdentity(user.id),
        signal,
      );
    } catch {
      return { ok: false, reason: signal.aborted ? 'cancelled' : 'failed' };
    }
    try {
      const peer = handle.relay.peers.find(
        (candidate) => candidate.deviceId === targetDeviceId,
      );
      if (!peer || !isControllableDesktop(peer))
        return { ok: false, reason: 'offline' };
      let pairing;
      try {
        pairing = await pairWithHost({
          sessions: handle.sessions,
          hostDeviceId: targetDeviceId,
          controller: CONTROLLER,
          request: { name: agentsName(), platform: 'linux' },
          onShortAuthenticationString: onCode,
          signal,
        });
      } catch (error) {
        if (signal.aborted) return { ok: false, reason: 'cancelled' };
        if (error instanceof HostUnsupportedError)
          return { ok: false, reason: 'host_unsupported' };
        return { ok: false, reason: 'failed' };
      }
      if (!pairing.approved) return { ok: false, reason: 'denied' };
      // The root, now pinned, reads the computer's stable install identity.
      const connection = new RemoteControllerConnection({
        sessions: handle.sessions,
        host: { deviceId: targetDeviceId, publicKey: pairing.hostPublicKey },
        controller: CONTROLLER,
        autoReconnect: false,
      });
      try {
        await connection.connect();
        const read = InstallIdResultSchema.safeParse(
          await connection.transport.invoke('remote-control:install-id'),
        );
        if (!read.success) return { ok: false, reason: 'failed' };
        return {
          ok: true,
          stableDeviceIdentity: read.data.installId,
          hostPublicKey: pairing.hostPublicKey,
          hostName: pairing.hostName,
        };
      } catch {
        return { ok: false, reason: signal.aborted ? 'cancelled' : 'failed' };
      } finally {
        connection.close();
      }
    } finally {
      handle.stop();
    }
  },
};

/**
 * Revokes through a delegated session: the computer removes the root that
 * session acts for. Holds a control slot only while it runs.
 */
const revoker: HostedRootRevoker = {
  async revoke({ user, targetDeviceId, signal }) {
    const link = (await listHostedPairingLinks(user.id)).find(
      (candidate) => candidate.relayDeviceId === targetDeviceId,
    );
    if (!link?.hostPublicKey) return 'failed';
    const identity = await generateDeviceIdentity();
    const lease = await acquireHostedSessionLease(
      user.id,
      identity.deviceId,
      'control',
    );
    if (!lease.ok) return 'unreachable';
    let handle: RelayHandle | null = null;
    let connection: RemoteControllerConnection | null = null;
    try {
      handle = await openRelay(user, identity, signal, 'revoke');
      const online = handle.relay.peers.some(
        (peer) =>
          peer.deviceId === targetDeviceId && isControllableDesktop(peer),
      );
      if (!online) return 'unreachable';
      const root = await loadHostedRootSessionIdentity(user.id);
      connection = new RemoteControllerConnection({
        sessions: handle.sessions,
        host: { deviceId: targetDeviceId, publicKey: link.hostPublicKey },
        controller: CONTROLLER,
        delegation: await signHostedDelegation(
          root,
          identity.publicKey,
          Date.now() + DELEGATION_LIFETIME_MS,
        ),
        autoReconnect: false,
      });
      await connection.connect();
      await connection.revokeOwnPairing();
      return 'revoked';
    } catch (error) {
      return error instanceof HostUnsupportedError ? 'failed' : 'unreachable';
    } finally {
      connection?.close();
      handle?.stop();
      await releaseHostedSessionLease(lease.lease).catch(() => undefined);
    }
  },
};

const presenceCache = new Map<
  number,
  { at: number; peers: Promise<readonly DeviceRelayDeviceInfo[]> }
>();

/**
 * The account's controllable computers from fresh relay presence. A short
 * ephemeral connection, shared by reads within a few seconds, so listing
 * never holds a device slot.
 */
async function observeComputers(
  user: HostedAdmissionUser,
): Promise<readonly DeviceRelayDeviceInfo[]> {
  const cached = presenceCache.get(user.id);
  if (cached && Date.now() - cached.at < PRESENCE_CACHE_MS) return cached.peers;
  const peers = (async () => {
    const handle = await openRelay(user, await generateDeviceIdentity());
    try {
      return handle.relay.peers.filter(isControllableDesktop);
    } finally {
      handle.stop();
    }
  })();
  presenceCache.set(user.id, { at: Date.now(), peers });
  peers.catch(() => {
    if (presenceCache.get(user.id)?.peers === peers)
      presenceCache.delete(user.id);
  });
  return peers;
}

/**
 * Drops this process's cached presence for the account, so the next read
 * opens the relay again. A reconnect notice (CAN-10425) calls it: the
 * cached read may predate the computer's registration.
 */
export function forgetObservedComputers(userId: number): void {
  presenceCache.delete(userId);
}

export interface HostedRemoteRuntime {
  pool: HostedSessionPool;
  pairer: HostedRootPairer;
  revoker: HostedRootRevoker;
  observeComputers(
    user: HostedAdmissionUser,
  ): Promise<readonly DeviceRelayDeviceInfo[]>;
}

let runtime: HostedRemoteRuntime | null = null;

/** One per server process; pooled sessions are this pod's own. */
export function getHostedRemoteRuntime(): HostedRemoteRuntime {
  runtime ??= {
    pool: createHostedSessionPool({
      opener,
      isPaired: isHostedPairingLinked,
    }),
    pairer,
    revoker,
    observeComputers,
  };
  return runtime;
}

/**
 * The Slack worker's own pool (CAN-7607). Web pods can't evict the worker's
 * sessions, so a released one closes at once (`idleMs: 0`) and frees the
 * account's slot; the worker drains its lease releases on shutdown.
 */
export function createSlackWorkerSessionPool(): HostedSessionPool {
  return createHostedSessionPool({
    opener,
    isPaired: isHostedPairingLinked,
    idleMs: 0,
  });
}
