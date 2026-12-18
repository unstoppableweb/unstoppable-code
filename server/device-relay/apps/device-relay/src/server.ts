import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';

import {
  decodeDeviceRelayDataFrame,
  decodeDeviceRelayLiveShareDataFrame,
  deviceKindOrDefault,
  deviceRelayLiveShareGrant,
  deviceRelayLiveShareRevocationsUrl,
  DEVICE_RELAY_CLOSE_CODES,
  DEVICE_RELAY_FEATURE_DEVICE_KIND,
  DEVICE_RELAY_FEATURE_LIVE_SHARE,
  DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_KIND,
  DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES,
  DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES,
  DEVICE_RELAY_CONNECT_PATH,
  DEVICE_RELAY_SHUTDOWN_REASON,
  DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES,
  DEVICE_RELAY_SUBPROTOCOL,
  deviceRelayTokenFromSubprotocols,
  encodeDeviceRelayDataFrame,
  encodeDeviceRelayLiveShareDataFrame,
  parseDeviceRelayClientMessage,
  type DeviceRelayCloseCode,
  type DeviceRelayDeviceInfo,
  type DeviceRelayErrorCode,
  type DeviceRelayLiveShareGrant,
  type DeviceRelayServerMessage,
  type DeviceRelayTokenClaims,
} from '@canopy/protocol/device-relay';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

import {
  DEFAULT_DEVICE_RELAY_MEMORY_BUDGET_BYTES,
  DEFAULT_MAX_LIVE_SHARE_VIEWERS_PER_HOST,
  MAX_HELD_MESSAGES,
  MAX_LIVE_SHARE_SOCKETS_PER_GRANT,
  MIN_CLIENT_DATA_FRAME_BYTES,
  MIN_CLIENT_TEXT_MESSAGE_BYTES,
  resolveDeviceRelayLimits,
  type DeviceRelayLimits,
} from './limits';
import type { Logger } from './logger';
import {
  createConnectionRateLimiter,
  DEFAULT_DEVICE_RELAY_RATE_LIMITS,
  type ConnectionRateLimiter,
  type DeviceRelayRateLimits,
} from './rate-limit';
import {
  createRevocationList,
  LIVE_SHARE_GRANT_REVOCATIONS,
  REVOCATION_LIST_BYTES,
  type RevocationMatch,
  type RevocationPullOptions,
} from './revocations';
import {
  COMPUTER_CONNECTED_BYTES,
  createComputerConnectedNotice,
  type ComputerConnectedOptions,
} from './computer-connected';
import { deviceIdForPublicKey, verifyDeviceRelayToken } from './token';

export const DEVICE_RELAY_HEALTH_PATH = '/healthz';

/** Connect paths of earlier protocol versions, answered with 426. */
const RETIRED_CONNECT_PATHS: ReadonlySet<string> = new Set(['/v1/connect']);

/** Moved to the wire contract; re-exported for the relay's own callers. */
export { DEVICE_RELAY_CLOSE_CODES };

const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_MAX_MISSED_PONGS = 2;
const DEFAULT_STALL_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const DEFAULT_STATS_INTERVAL_MS = 60_000;
/** How long a revoked client has to answer the close before it is cut off. */
const DEFAULT_REVOKED_CLOSE_GRACE_MS = 1_000;
const EMPTY = Buffer.alloc(0);
/**
 * What a queued frame costs beyond its payload: the WebSocket header and the
 * socket's queue entry. Counting it keeps floods of empty frames (pings,
 * pongs) inside the same limits and stall checks as data.
 */
export const QUEUED_FRAME_OVERHEAD_BYTES = 256;

export interface DeviceRelayServerOptions {
  /** TCP port; `0` binds an ephemeral port (see `DeviceRelayServer.port`). */
  port: number;
  host?: string;
  /** HMAC secret shared with the web app that mints relay tokens. */
  tokenSecret: string;
  logger: Logger;
  /** Clock for token expiry and rate limits. */
  now?: () => number;
  /**
   * Memory the relay's buffers may use; every limit derives from it (see
   * `limits.ts`). Individual limits can be overridden through `limits`.
   */
  memoryBudgetBytes?: number;
  limits?: Partial<DeviceRelayLimits>;
  /** Time a connection has to send `hello` after the upgrade. */
  helloTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  /** Unanswered pings tolerated before the socket is terminated. */
  maxMissedPongs?: number;
  /**
   * How long a socket may stay over its high-water mark without draining
   * anything before it is closed as stalled.
   */
  stallTimeoutMs?: number;
  /**
   * Devices one account may have connected at once; shorthand for
   * `limits.maxDevicesPerAccount`.
   */
  maxDevicesPerAccount?: number;
  rateLimits?: Partial<DeviceRelayRateLimits>;
  /** How long `close()` waits for clients to finish the close handshake. */
  shutdownGraceMs?: number;
  /** How long a revoked client has to answer the close before it is cut off. */
  revokedCloseGraceMs?: number;
  /** How often the relay logs its connection counts and stats. */
  statsIntervalMs?: number;
  /**
   * Advertised in `ready` as the longest a connection is expected to live
   * (the load balancer's WebSocket timeout), so clients can reconnect before
   * it cuts them. The relay does not enforce it.
   */
  maxConnectionAgeMs?: number;
  /**
   * Where to pull the revoked-token list (CAN-7468). Unset, the relay checks
   * tokens only for their signature and expiry, as before.
   */
  revocations?: RevocationPullOptions;
  /**
   * The live-share kill switch (CAN-10166): accept live-share viewer tokens
   * and route them to the host device their grant names. Off by default.
   * Needs `revocations`, whose endpoint's sibling lists revoked grants, so a
   * revoked viewer's socket closes promptly.
   */
  liveShareEnabled?: boolean;
  /**
   * Where to tell the web app that a controllable computer registered
   * (CAN-10425). Unset, the relay sends nothing.
   */
  computerConnected?: ComputerConnectedOptions;
}

export interface DeviceRelayServer {
  /** The bound TCP port. */
  readonly port: number;
  /** The limits in effect. */
  readonly limits: DeviceRelayLimits;
  /** Bytes queued for sending, all sockets together. */
  queuedBytes(): number;
  close(): Promise<void>;
}

interface DeviceSession {
  userId: string;
  device: DeviceRelayDeviceInfo;
  /** What the device advertised in `hello` or its latest `device.update`. */
  features: ReadonlySet<string>;
  /**
   * The grant of a live-share viewer socket, from its verified token; null
   * for an account's own device. A viewer is registered apart from every
   * account's devices and only ever meets this grant's host.
   */
  liveShare: DeviceRelayLiveShareGrant | null;
}

/** Why a connection is not being read. */
type Blocker = RelayConnection | 'relay' | 'rate';

/** Why the relay terminated a socket without a close handshake. */
type TerminateCause = 'flood_while_paused' | 'stalled' | 'missed_pongs';

/**
 * Who or what ended a connection, logged when it closes. `client` is
 * anything the relay did not start: the device closing, its network or the
 * load balancer in front of the relay dropping the socket.
 */
type CloseCause =
  | 'client'
  | DeviceRelayErrorCode
  | 'hello_timeout'
  | TerminateCause
  | 'shutdown'
  | 'shutdown_terminated'
  | 'revoked';

interface RelayConnection {
  readonly socket: WebSocket;
  readonly claims: DeviceRelayTokenClaims;
  /** When the upgrade completed (monotonic). */
  readonly openedAt: number;
  /** When `hello` registered the device (monotonic), or null before. */
  registeredAt: number | null;
  /** What the relay closed it for; null means the client ended it. */
  closeCause: CloseCause | null;
  readonly limiter: ConnectionRateLimiter;
  readonly deviceUpdateLimiter: ConnectionRateLimiter;
  session: DeviceSession | null;
  helloTimer: NodeJS.Timeout | null;
  rateTimer: NodeJS.Timeout | null;
  /**
   * Bytes handed to `ws` for this socket and not yet flushed, each frame
   * counted with `QUEUED_FRAME_OVERHEAD_BYTES`.
   */
  queuedBytes: number;
  /**
   * When this socket last made progress (monotonic): a send flushed, or its
   * queue went from empty to non-empty.
   */
  lastDrainAt: number;
  /** Senders paused until this socket drains. */
  readonly waiting: Set<RelayConnection>;
  /** What this connection's reading is paused for. */
  readonly blockers: Set<Blocker>;
  /**
   * Messages `ws` decoded after this connection was paused (the rest of the
   * read chunk). They wait, in order, until it is read again.
   */
  readonly held: Array<{ data: Buffer; isBinary: boolean }>;
  /** Peers this connection was last told are online. */
  readonly announced: Set<string>;
  /**
   * Presence notices waiting for this connection to drain, latest per
   * device, in the order they first became due.
   */
  readonly pendingPresence: Map<string, DeviceRelayServerMessage>;
  unansweredPings: number;
  closing: boolean;
  /** Its queued bytes were released from the relay total. */
  released: boolean;
}

function pathnameOf(url: string | undefined): string {
  try {
    return new URL(url ?? '/', 'http://relay.invalid').pathname;
  } catch {
    return '';
  }
}

function offeredSubprotocols(request: IncomingMessage): string[] {
  const header = request.headers['sec-websocket-protocol'];
  if (typeof header !== 'string') return [];
  return header
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * Refuses an upgrade with a bare HTTP status. The client may reset before
 * the response is written; nothing else listens on this socket yet, so an
 * unhandled error would end the process.
 */
export function rejectUpgrade(socket: Duplex, status: string): void {
  socket.on('error', () => socket.destroy());
  socket.once('finish', () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

/**
 * Registrations are per account: a device ID is derived from a public key
 * every device of the account sees, so another account may present it too.
 */
function deviceKey(userId: string, deviceId: string): string {
  return `${userId}\u0000${deviceId}`;
}

/** A live-share viewer socket: one per grant and viewer device. */
function viewerKey(grantId: string, deviceId: string): string {
  return `${grantId}\u0000${deviceId}`;
}

/** A host's presence key for a viewer; never a bare device ID. */
function viewerPresenceKey(grantId: string, deviceId: string): string {
  return `live-share\u0000${grantId}\u0000${deviceId}`;
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Device relay did not bind a TCP port.'));
        return;
      }
      resolve(address.port);
    });
  });
}

/**
 * The device relay.
 *
 * Memory model (see `limits.ts`): every byte the relay sends goes through
 * `enqueue`, which counts it until `ws` reports it flushed. A sender whose
 * message leaves a destination over its high-water mark, or the relay over
 * its total, stops being read until the queue drains; nothing is dropped,
 * because the desktops' encrypted sessions do not tolerate gaps. A socket
 * that stays over its mark without draining is closed as stalled.
 * Authentication happens before the upgrade, so no unauthenticated
 * WebSocket exists.
 */
export async function createDeviceRelayServer(
  options: DeviceRelayServerOptions,
): Promise<DeviceRelayServer> {
  const { logger, tokenSecret } = options;
  const now = options.now ?? Date.now;
  const clock = (): number => performance.now();
  const revocationList =
    options.revocations === undefined
      ? null
      : createRevocationList(options.revocations, logger, now);
  const liveShareEnabled = options.liveShareEnabled === true;
  if (liveShareEnabled && options.revocations === undefined) {
    throw new Error(
      'Live share needs the revocation pull, so a revoked grant closes its sockets.',
    );
  }
  const grantRevocationList =
    liveShareEnabled && options.revocations !== undefined
      ? createRevocationList(
          {
            ...options.revocations,
            url: deviceRelayLiveShareRevocationsUrl(options.revocations.url),
          },
          logger,
          now,
          LIVE_SHARE_GRANT_REVOCATIONS,
        )
      : null;
  const computerConnected =
    options.computerConnected === undefined
      ? null
      : createComputerConnectedNotice(options.computerConnected, logger);
  const memoryBudgetBytes =
    options.memoryBudgetBytes ?? DEFAULT_DEVICE_RELAY_MEMORY_BUDGET_BYTES;
  const limits = resolveDeviceRelayLimits(
    memoryBudgetBytes,
    {
      ...options.limits,
      ...(options.maxDevicesPerAccount === undefined
        ? {}
        : { maxDevicesPerAccount: options.maxDevicesPerAccount }),
      maxLiveShareViewersPerHost: liveShareEnabled
        ? (options.limits?.maxLiveShareViewersPerHost ??
          DEFAULT_MAX_LIVE_SHARE_VIEWERS_PER_HOST)
        : 0,
    },
    // The revoked-token lists are held beside the connection buffers.
    (revocationList === null ? 0 : REVOCATION_LIST_BYTES) +
      (grantRevocationList === null ? 0 : REVOCATION_LIST_BYTES) +
      (computerConnected === null ? 0 : COMPUTER_CONNECTED_BYTES),
  );
  const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const maxMissedPongs = options.maxMissedPongs ?? DEFAULT_MAX_MISSED_PONGS;
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const { maxDevicesPerAccount } = limits;
  /**
   * Open sockets an account may hold, registered or still before `hello`:
   * its device limit, twice over so every device can replace its socket.
   * Counted from the upgrade, so one account cannot hold the relay's
   * connection limit with sockets that never say hello.
   */
  const maxSocketsPerAccount = 2 * maxDevicesPerAccount;
  const accountSockets = new Map<string, number>();
  const releaseAccountSocket = (userId: string): void => {
    const count = (accountSockets.get(userId) ?? 1) - 1;
    if (count <= 0) accountSockets.delete(userId);
    else accountSockets.set(userId, count);
  };
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  const revokedCloseGraceMs =
    options.revokedCloseGraceMs ?? DEFAULT_REVOKED_CLOSE_GRACE_MS;
  const rateLimits: DeviceRelayRateLimits = {
    ...DEFAULT_DEVICE_RELAY_RATE_LIMITS,
    ...options.rateLimits,
  };
  const socketLowWaterBytes = Math.floor(limits.socketHighWaterBytes / 2);
  const relayLowWaterBytes = Math.floor(limits.maxQueuedBytes / 2);

  const connections = new Set<RelayConnection>();
  /** Keyed by {@link deviceKey}. */
  const devices = new Map<string, RelayConnection>();
  const userDevices = new Map<string, Set<RelayConnection>>();
  /** Live-share viewer sockets, keyed by {@link viewerKey}. */
  const viewers = new Map<string, RelayConnection>();
  /** Viewer sockets by the {@link deviceKey} of the host their grant names. */
  const hostViewers = new Map<string, Set<RelayConnection>>();
  /** Senders paused until the relay total drains. */
  const relayWaiting = new Set<RelayConnection>();
  let totalQueued = 0;
  let shuttingDown = false;
  /** Refused upgrades by HTTP status, since the last stats line. */
  const upgradeRejections = new Map<number, number>();
  /** Closed connections by cause, since the last stats line. */
  const closesByCause = new Map<CloseCause, number>();
  const refuseUpgrade = (
    socket: Duplex,
    status: number,
    text: string,
  ): void => {
    upgradeRejections.set(status, (upgradeRejections.get(status) ?? 0) + 1);
    rejectUpgrade(socket, `${status} ${text}`);
  };

  // ---------------------------------------------------------------------
  // Flow control
  // ---------------------------------------------------------------------

  const block = (connection: RelayConnection, blocker: Blocker): void => {
    if (connection.closing || connection.blockers.has(blocker)) return;
    connection.blockers.add(blocker);
    if (blocker === 'relay') relayWaiting.add(connection);
    else if (blocker !== 'rate') blocker.waiting.add(connection);
    if (!connection.socket.isPaused) connection.socket.pause();
  };

  const unblock = (connection: RelayConnection, blocker: Blocker): void => {
    if (!connection.blockers.delete(blocker)) return;
    if (blocker === 'relay') relayWaiting.delete(connection);
    else if (blocker !== 'rate') blocker.waiting.delete(connection);
    if (connection.blockers.size === 0) drainHeld(connection);
  };

  /** Pauses `source` if its last send left `destination` or the relay full. */
  const applyBackpressure = (
    source: RelayConnection,
    destination: RelayConnection,
  ): void => {
    if (destination.queuedBytes > limits.socketHighWaterBytes) {
      block(source, destination);
    }
    if (totalQueued > limits.maxQueuedBytes) block(source, 'relay');
  };

  const onDrained = (connection: RelayConnection): void => {
    if (
      connection.pendingPresence.size > 0 &&
      connection.queuedBytes <= socketLowWaterBytes
    ) {
      flushPresence(connection);
    }
    if (
      connection.waiting.size > 0 &&
      connection.queuedBytes <= socketLowWaterBytes
    ) {
      for (const source of Array.from(connection.waiting)) {
        unblock(source, connection);
      }
    }
    if (relayWaiting.size > 0 && totalQueued <= relayLowWaterBytes) {
      for (const source of Array.from(relayWaiting)) unblock(source, 'relay');
    }
  };

  /** Stops reading `connection` until its buckets recover. */
  const shape = (connection: RelayConnection, waitMs: number): void => {
    if (waitMs <= 0 || connection.rateTimer !== null) return;
    block(connection, 'rate');
    connection.rateTimer = setTimeout(() => {
      connection.rateTimer = null;
      unblock(connection, 'rate');
    }, waitMs);
  };

  /**
   * The one way the relay sends anything: counts the bytes until `ws`
   * reports them flushed. Returns false when the socket is not open.
   */
  const enqueue = (
    destination: RelayConnection,
    kind: 'text' | 'binary' | 'ping' | 'pong',
    payload: Buffer,
  ): boolean => {
    if (
      destination.closing ||
      destination.socket.readyState !== WebSocket.OPEN
    ) {
      return false;
    }
    const size = payload.byteLength + QUEUED_FRAME_OVERHEAD_BYTES;
    if (destination.queuedBytes === 0) destination.lastDrainAt = clock();
    destination.queuedBytes += size;
    totalQueued += size;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      if (!destination.released) {
        destination.queuedBytes -= size;
        totalQueued -= size;
      }
      destination.lastDrainAt = clock();
      onDrained(destination);
    };
    try {
      if (kind === 'ping') destination.socket.ping(payload, false, settle);
      else if (kind === 'pong') destination.socket.pong(payload, false, settle);
      else
        destination.socket.send(payload, { binary: kind === 'binary' }, settle);
    } catch {
      settle();
      return false;
    }
    return true;
  };

  const sendMessage = (
    destination: RelayConnection,
    message: DeviceRelayServerMessage,
  ): boolean =>
    enqueue(destination, 'text', Buffer.from(JSON.stringify(message), 'utf8'));

  const sendError = (
    connection: RelayConnection,
    code: DeviceRelayErrorCode,
    message: string,
  ): void => {
    sendMessage(connection, { type: 'error', code, message });
  };

  /**
   * Answers a connection's own message (pong, error, undeliverable). A
   * connection that is not reading its queue gets no more answers, so it
   * cannot make the relay queue replies faster than it drains them.
   */
  const reply = (
    connection: RelayConnection,
    message: DeviceRelayServerMessage,
  ): void => {
    if (connection.queuedBytes > limits.socketHighWaterBytes) return;
    sendMessage(connection, message);
    applyBackpressure(connection, connection);
  };

  const replyError = (
    connection: RelayConnection,
    code: DeviceRelayErrorCode,
    message: string,
  ): void => {
    reply(connection, { type: 'error', code, message });
  };

  // ---------------------------------------------------------------------
  // Registration and presence
  // ---------------------------------------------------------------------

  const peersOf = (session: DeviceSession): RelayConnection[] => {
    const peers: RelayConnection[] = [];
    for (const connection of userDevices.get(session.userId) ?? []) {
      const peerSession = connection.session;
      if (
        peerSession !== null &&
        peerSession.device.deviceId !== session.device.deviceId
      ) {
        peers.push(connection);
      }
    }
    return peers;
  };

  const deliverPresence = (
    recipient: RelayConnection,
    deviceId: string,
    message: DeviceRelayServerMessage,
  ): void => {
    sendMessage(recipient, message);
    if (
      message.type === 'peer.online' ||
      message.type === 'live-share.peer.online'
    ) {
      recipient.announced.add(deviceId);
    } else {
      recipient.announced.delete(deviceId);
    }
  };

  /**
   * Tells `recipient` that `deviceId` came online, changed or went offline.
   * A recipient that is not draining gets one pending notice per device, the
   * latest, so presence churn cannot grow its queue; an online-then-offline
   * pair it was never told about cancels out. Pending notices are therefore
   * bounded by the account's devices (see `limits.ts`).
   */
  const notifyPresence = (
    recipient: RelayConnection,
    deviceId: string,
    message: DeviceRelayServerMessage,
  ): void => {
    if (recipient.closing) return;
    if (
      recipient.pendingPresence.size === 0 &&
      recipient.queuedBytes <= limits.socketHighWaterBytes
    ) {
      deliverPresence(recipient, deviceId, message);
      return;
    }
    if (
      (message.type === 'peer.offline' ||
        message.type === 'live-share.peer.offline') &&
      !recipient.announced.has(deviceId)
    ) {
      recipient.pendingPresence.delete(deviceId);
      return;
    }
    recipient.pendingPresence.set(deviceId, message);
  };

  function flushPresence(recipient: RelayConnection): void {
    const pending = Array.from(recipient.pendingPresence);
    recipient.pendingPresence.clear();
    for (const [deviceId, message] of pending) {
      deliverPresence(recipient, deviceId, message);
    }
  }

  const broadcastToPeers = (
    session: DeviceSession,
    message: DeviceRelayServerMessage,
  ): void => {
    for (const peer of peersOf(session)) {
      notifyPresence(peer, session.device.deviceId, message);
    }
  };

  // ---------------------------------------------------------------------
  // Live share (CAN-10166)
  // ---------------------------------------------------------------------

  /**
   * Whether an account's own device serves live-share viewers now: a desktop
   * (hosts are desktops, CAN-10118 D23) that advertised live share.
   */
  const servesLiveShare = (connection: RelayConnection): boolean =>
    liveShareEnabled &&
    !connection.closing &&
    connection.session !== null &&
    connection.session.liveShare === null &&
    deviceKindOrDefault(connection.session.device) === 'desktop' &&
    connection.session.features.has(DEVICE_RELAY_FEATURE_LIVE_SHARE);

  /** The host a viewer's grant names, while it serves live share. */
  const hostOf = (grant: DeviceRelayLiveShareGrant): RelayConnection | null => {
    const host = devices.get(deviceKey(grant.hostUserId, grant.hostDeviceId));
    return host !== undefined && servesLiveShare(host) ? host : null;
  };

  const announceViewerToHost = (
    host: RelayConnection,
    viewer: DeviceSession,
    grant: DeviceRelayLiveShareGrant,
  ): void => {
    notifyPresence(
      host,
      viewerPresenceKey(grant.grantId, viewer.device.deviceId),
      {
        type: 'live-share.peer.online',
        grantId: grant.grantId,
        userId: viewer.userId,
        peer: viewer.device,
      },
    );
  };

  /** Tells a host and its viewers about each other, once it serves live share. */
  const introduceHost = (
    host: RelayConnection,
    hostSession: DeviceSession,
  ): void => {
    const key = deviceKey(hostSession.userId, hostSession.device.deviceId);
    for (const viewer of hostViewers.get(key) ?? []) {
      const viewerSession = viewer.session;
      if (viewerSession?.liveShare == null) continue;
      announceViewerToHost(host, viewerSession, viewerSession.liveShare);
      notifyPresence(viewer, hostSession.device.deviceId, {
        type: 'peer.online',
        peer: hostSession.device,
      });
    }
  };

  /**
   * Tells a host's viewers it went offline or stopped serving them, and
   * forgets what the host was told about them, so serving again announces
   * them afresh.
   */
  const hostGone = (
    hostSession: DeviceSession,
    host: RelayConnection | null = null,
  ): void => {
    const key = deviceKey(hostSession.userId, hostSession.device.deviceId);
    for (const viewer of hostViewers.get(key) ?? []) {
      notifyPresence(viewer, hostSession.device.deviceId, {
        type: 'peer.offline',
        deviceId: hostSession.device.deviceId,
      });
      const grant = viewer.session?.liveShare;
      if (host !== null && grant != null && viewer.session !== null) {
        const presenceKey = viewerPresenceKey(
          grant.grantId,
          viewer.session.device.deviceId,
        );
        host.announced.delete(presenceKey);
        host.pendingPresence.delete(presenceKey);
      }
    }
  };

  const unregisterViewer = (
    connection: RelayConnection,
    session: DeviceSession,
    grant: DeviceRelayLiveShareGrant,
    announceOffline: boolean,
  ): void => {
    const key = viewerKey(grant.grantId, session.device.deviceId);
    if (viewers.get(key) !== connection) return;
    viewers.delete(key);
    const hostKey = deviceKey(grant.hostUserId, grant.hostDeviceId);
    const siblings = hostViewers.get(hostKey);
    siblings?.delete(connection);
    if (siblings?.size === 0) hostViewers.delete(hostKey);
    const host = hostOf(grant);
    if (announceOffline && host !== null) {
      notifyPresence(
        host,
        viewerPresenceKey(grant.grantId, session.device.deviceId),
        {
          type: 'live-share.peer.offline',
          grantId: grant.grantId,
          deviceId: session.device.deviceId,
        },
      );
    }
  };

  const registerViewer = (
    connection: RelayConnection,
    session: DeviceSession,
    grant: DeviceRelayLiveShareGrant,
  ): void => {
    const { deviceId } = session.device;
    const key = viewerKey(grant.grantId, deviceId);
    const hostKey = deviceKey(grant.hostUserId, grant.hostDeviceId);
    const previous = viewers.get(key);
    const ofHost = hostViewers.get(hostKey) ?? new Set<RelayConnection>();
    let ofGrant = 0;
    for (const other of ofHost) {
      if (other.session?.liveShare?.grantId === grant.grantId) ofGrant += 1;
    }
    if (previous === undefined && ofGrant >= MAX_LIVE_SHARE_SOCKETS_PER_GRANT) {
      logger.warn(
        'device relay refused a live-share viewer over the grant limit',
        {
          deviceId,
        },
      );
      fail(
        connection,
        'too_many_devices',
        `A live share can be watched from at most ${MAX_LIVE_SHARE_SOCKETS_PER_GRANT} devices at once.`,
        DEVICE_RELAY_CLOSE_CODES.tooManyDevices,
      );
      return;
    }
    if (
      previous === undefined &&
      ofHost.size >= limits.maxLiveShareViewersPerHost
    ) {
      logger.warn(
        'device relay refused a live-share viewer over the host limit',
        {
          deviceId,
        },
      );
      fail(
        connection,
        'too_many_devices',
        `A computer can serve at most ${limits.maxLiveShareViewersPerHost} live-share viewers at once.`,
        DEVICE_RELAY_CLOSE_CODES.tooManyDevices,
      );
      return;
    }
    if (previous !== undefined && previous.session !== null) {
      // The replacement announces itself with `live-share.peer.online`.
      unregisterViewer(previous, previous.session, grant, false);
      fail(
        previous,
        'replaced',
        'Another connection for this device replaced this one.',
        DEVICE_RELAY_CLOSE_CODES.replaced,
      );
    }
    connection.session = session;
    connection.registeredAt = clock();
    viewers.set(key, connection);
    const siblings = hostViewers.get(hostKey) ?? new Set();
    siblings.add(connection);
    hostViewers.set(hostKey, siblings);

    const host = hostOf(grant);
    const hostDevice = host?.session?.device;
    sendMessage(connection, {
      type: 'ready',
      deviceId,
      peers: hostDevice === undefined ? [] : [hostDevice],
      features: [
        DEVICE_RELAY_FEATURE_DEVICE_KIND,
        DEVICE_RELAY_FEATURE_LIVE_SHARE,
      ],
      ...(options.maxConnectionAgeMs === undefined
        ? {}
        : { maxConnectionAgeMs: options.maxConnectionAgeMs }),
    });
    if (host !== null && hostDevice !== undefined) {
      connection.announced.add(hostDevice.deviceId);
      announceViewerToHost(host, session, grant);
    }
    logger.info('device relay live-share viewer connected', {
      deviceId,
      hostDeviceId: grant.hostDeviceId,
      hostOnline: host !== null,
    });
  };

  const clearHelloTimer = (connection: RelayConnection): void => {
    if (connection.helloTimer === null) return;
    clearTimeout(connection.helloTimer);
    connection.helloTimer = null;
  };

  const fail = (
    connection: RelayConnection,
    code: DeviceRelayErrorCode,
    message: string,
    closeCode: DeviceRelayCloseCode,
    cause: CloseCause = code,
  ): void => {
    if (connection.closing) return;
    sendError(connection, code, message);
    connection.closing = true;
    connection.closeCause ??= cause;
    clearHelloTimer(connection);
    connection.socket.close(closeCode, code);
  };

  const terminate = (
    connection: RelayConnection,
    reason: TerminateCause,
  ): void => {
    logger.warn('device relay terminated a connection', {
      deviceId: connection.session?.device.deviceId,
      reason,
      queuedBytes: connection.queuedBytes,
    });
    connection.closing = true;
    connection.closeCause ??= reason;
    connection.socket.terminate();
  };

  const unregister = (
    connection: RelayConnection,
    announceOffline: boolean,
  ): void => {
    const session = connection.session;
    if (session === null) return;
    if (session.liveShare !== null) {
      unregisterViewer(connection, session, session.liveShare, announceOffline);
      return;
    }
    const { deviceId } = session.device;
    const key = deviceKey(session.userId, deviceId);
    if (devices.get(key) !== connection) return;
    devices.delete(key);
    const siblings = userDevices.get(session.userId);
    siblings?.delete(connection);
    if (siblings?.size === 0) userDevices.delete(session.userId);
    if (announceOffline) {
      broadcastToPeers(session, { type: 'peer.offline', deviceId });
    }
    if (
      liveShareEnabled &&
      session.features.has(DEVICE_RELAY_FEATURE_LIVE_SHARE)
    ) {
      hostGone(session);
    }
  };

  const register = (
    connection: RelayConnection,
    session: DeviceSession,
  ): void => {
    const { deviceId } = session.device;
    const key = deviceKey(session.userId, deviceId);
    const previous = devices.get(key);
    if (
      previous === undefined &&
      (userDevices.get(session.userId)?.size ?? 0) >= maxDevicesPerAccount
    ) {
      logger.warn('device relay refused a device over the account limit', {
        deviceId,
      });
      fail(
        connection,
        'too_many_devices',
        `An account can connect at most ${maxDevicesPerAccount} devices at once.`,
        DEVICE_RELAY_CLOSE_CODES.tooManyDevices,
      );
      return;
    }
    if (previous !== undefined) {
      // The replacement announces itself with `peer.online`.
      unregister(previous, false);
      fail(
        previous,
        'replaced',
        'Another connection for this device replaced this one.',
        DEVICE_RELAY_CLOSE_CODES.replaced,
      );
      logger.info('device relay connection replaced', { deviceId });
    }

    connection.session = session;
    connection.registeredAt = clock();
    devices.set(key, connection);
    const siblings = userDevices.get(session.userId) ?? new Set();
    siblings.add(connection);
    userDevices.set(session.userId, siblings);

    const peers = peersOf(session);
    const peerDevices = peers.flatMap((peer) =>
      peer.session === null ? [] : [peer.session.device],
    );
    sendMessage(connection, {
      type: 'ready',
      deviceId,
      peers: peerDevices,
      features: liveShareEnabled
        ? [DEVICE_RELAY_FEATURE_DEVICE_KIND, DEVICE_RELAY_FEATURE_LIVE_SHARE]
        : [DEVICE_RELAY_FEATURE_DEVICE_KIND],
      ...(options.maxConnectionAgeMs === undefined
        ? {}
        : { maxConnectionAgeMs: options.maxConnectionAgeMs }),
    });
    for (const peer of peerDevices) connection.announced.add(peer.deviceId);
    broadcastToPeers(session, { type: 'peer.online', peer: session.device });
    // The token's kind, not the hello's: web's own presence reads and pooled
    // sessions are hosted or browser and never accept remote control.
    if (
      deviceKindOrDefault(connection.claims) === 'desktop' &&
      session.device.acceptsRemoteControl
    )
      computerConnected?.connected(session.userId);
    if (servesLiveShare(connection)) introduceHost(connection, session);
    logger.info('device relay device connected', {
      deviceId,
      peerCount: peers.length,
    });
  };

  // ---------------------------------------------------------------------
  // Incoming messages
  // ---------------------------------------------------------------------

  const handleHello = (connection: RelayConnection, data: Buffer): void => {
    const message = parseDeviceRelayClientMessage(data.toString('utf8'));
    if (message === null || message.type !== 'hello') {
      fail(
        connection,
        'invalid_message',
        'The first message must be hello.',
        DEVICE_RELAY_CLOSE_CODES.invalidMessage,
      );
      return;
    }
    const { device } = message;
    if (
      device.deviceId !== connection.claims.deviceId ||
      deviceIdForPublicKey(device.publicKey) !== device.deviceId
    ) {
      logger.warn('device relay hello rejected', { reason: 'device_mismatch' });
      fail(
        connection,
        'unauthorized',
        'The relay token does not match this device.',
        DEVICE_RELAY_CLOSE_CODES.unauthorized,
      );
      return;
    }
    if (
      deviceKindOrDefault(device) !== deviceKindOrDefault(connection.claims)
    ) {
      logger.warn('device relay hello rejected', { reason: 'kind_mismatch' });
      fail(
        connection,
        'unauthorized',
        'The relay token does not match this device kind.',
        DEVICE_RELAY_CLOSE_CODES.unauthorized,
      );
      return;
    }
    clearHelloTimer(connection);
    const grant = deviceRelayLiveShareGrant(connection.claims);
    const session: DeviceSession = {
      userId: connection.claims.userId,
      device,
      features: new Set(grant === null ? (message.features ?? []) : []),
      liveShare: grant,
    };
    if (grant === null) register(connection, session);
    else registerViewer(connection, session, grant);
  };

  const handleControlMessage = (
    connection: RelayConnection,
    session: DeviceSession,
    text: string,
  ): void => {
    const message = parseDeviceRelayClientMessage(text);
    if (message === null) {
      replyError(connection, 'invalid_message', 'Unrecognized message.');
      return;
    }
    switch (message.type) {
      case 'ping':
        reply(connection, { type: 'pong', sentAt: message.sentAt });
        return;
      case 'device.update': {
        if (!connection.deviceUpdateLimiter.tryConsume(0)) {
          replyError(
            connection,
            'rate_limited',
            'Too many device updates; this one was dropped.',
          );
          return;
        }
        const { device } = message;
        if (
          deviceKindOrDefault(device) !== deviceKindOrDefault(session.device) ||
          device.deviceId !== session.device.deviceId ||
          deviceIdForPublicKey(device.publicKey) !== device.deviceId
        ) {
          replyError(
            connection,
            'invalid_message',
            'A device update cannot change the device identity.',
          );
          return;
        }
        session.device = device;
        if (session.liveShare !== null) {
          const host = hostOf(session.liveShare);
          if (host !== null)
            announceViewerToHost(host, session, session.liveShare);
          return;
        }
        const servedBefore = servesLiveShare(connection);
        session.features = new Set(message.features ?? []);
        const servesNow = servesLiveShare(connection);
        broadcastToPeers(session, { type: 'peer.online', peer: device });
        if (servesNow) {
          introduceHost(connection, session);
        } else if (servedBefore) {
          hostGone(session, connection);
        }
        return;
      }
      case 'hello':
        replyError(connection, 'invalid_message', 'Already said hello.');
        return;
    }
  };

  /**
   * A viewer's frame: only to its grant's host, while it serves live share,
   * re-framed with the grant and the viewer's device so the host always knows
   * whose frame it is.
   */
  const forwardViewerFrame = (
    connection: RelayConnection,
    session: DeviceSession,
    grant: DeviceRelayLiveShareGrant,
    data: Buffer,
  ): void => {
    const frame = decodeDeviceRelayDataFrame(data);
    if (
      frame === null ||
      frame.payload.byteLength < DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES ||
      frame.payload.byteLength > DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES
    ) {
      replyError(connection, 'invalid_message', 'Malformed data frame.');
      return;
    }
    const host = frame.deviceId === grant.hostDeviceId ? hostOf(grant) : null;
    if (
      host === null ||
      !enqueue(
        host,
        'binary',
        Buffer.from(
          encodeDeviceRelayLiveShareDataFrame(
            grant.grantId,
            session.device.deviceId,
            frame.payload,
          ),
        ),
      )
    ) {
      reply(connection, { type: 'undeliverable', deviceId: frame.deviceId });
      return;
    }
    applyBackpressure(connection, host);
  };

  /**
   * A host's live-share frame: only to a viewer registered for that grant
   * whose verified token names this host account and device.
   */
  const forwardHostFrame = (
    connection: RelayConnection,
    session: DeviceSession,
    data: Buffer,
  ): void => {
    const frame = servesLiveShare(connection)
      ? decodeDeviceRelayLiveShareDataFrame(data)
      : null;
    if (
      frame === null ||
      frame.payload.byteLength < DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES ||
      frame.payload.byteLength > DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES
    ) {
      replyError(connection, 'invalid_message', 'Malformed data frame.');
      return;
    }
    const viewer = viewers.get(viewerKey(frame.grantId, frame.deviceId));
    const grant = viewer?.session?.liveShare ?? null;
    if (
      viewer === undefined ||
      grant === null ||
      grant.hostUserId !== session.userId ||
      grant.hostDeviceId !== session.device.deviceId ||
      !enqueue(
        viewer,
        'binary',
        Buffer.from(
          encodeDeviceRelayDataFrame(session.device.deviceId, frame.payload),
        ),
      )
    ) {
      reply(connection, {
        type: 'live-share.undeliverable',
        grantId: frame.grantId,
        deviceId: frame.deviceId,
      });
      return;
    }
    applyBackpressure(connection, viewer);
  };

  const forwardDataFrame = (
    connection: RelayConnection,
    session: DeviceSession,
    data: Buffer,
  ): void => {
    if (session.liveShare !== null) {
      forwardViewerFrame(connection, session, session.liveShare, data);
      return;
    }
    if (data[0] === DEVICE_RELAY_LIVE_SHARE_DATA_FRAME_KIND) {
      forwardHostFrame(connection, session, data);
      return;
    }
    const frame = decodeDeviceRelayDataFrame(data);
    // While live share is on the socket takes a host's larger frames, so an
    // ordinary one is held to its own limit here.
    if (
      frame === null ||
      frame.payload.byteLength < DEVICE_RELAY_MIN_DATA_PAYLOAD_BYTES ||
      frame.payload.byteLength > DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES
    ) {
      replyError(connection, 'invalid_message', 'Malformed data frame.');
      return;
    }
    const destination = devices.get(deviceKey(session.userId, frame.deviceId));
    if (
      destination === undefined ||
      !enqueue(
        destination,
        'binary',
        Buffer.from(
          encodeDeviceRelayDataFrame(session.device.deviceId, frame.payload),
        ),
      )
    ) {
      reply(connection, { type: 'undeliverable', deviceId: frame.deviceId });
      return;
    }
    applyBackpressure(connection, destination);
  };

  /** Acts on one message from a connection that is being read. */
  const processMessage = (
    connection: RelayConnection,
    data: Buffer,
    isBinary: boolean,
  ): void => {
    shape(connection, connection.limiter.charge(data.byteLength));
    const session = connection.session;
    if (session === null) {
      if (isBinary) {
        fail(
          connection,
          'invalid_message',
          'The first message must be hello.',
          DEVICE_RELAY_CLOSE_CODES.invalidMessage,
        );
      } else {
        handleHello(connection, data);
      }
      return;
    }
    if (isBinary) forwardDataFrame(connection, session, data);
    else handleControlMessage(connection, session, data.toString('utf8'));
  };

  const isPaused = (connection: RelayConnection): boolean =>
    connection.blockers.size > 0 || connection.held.length > 0;

  const handleMessage = (
    connection: RelayConnection,
    raw: RawData,
    isBinary: boolean,
  ): void => {
    if (connection.closing) return;
    const data = toBuffer(raw);
    if (!isPaused(connection)) {
      processMessage(connection, data, isBinary);
      return;
    }
    // Decoded from the read chunk after the pause: hold it. Nothing valid is
    // this small, and a chunk cannot hold more valid messages than this.
    const minimum = isBinary
      ? MIN_CLIENT_DATA_FRAME_BYTES
      : MIN_CLIENT_TEXT_MESSAGE_BYTES;
    if (
      data.byteLength < minimum ||
      connection.held.length >= MAX_HELD_MESSAGES
    ) {
      terminate(connection, 'flood_while_paused');
      return;
    }
    connection.held.push({ data, isBinary });
  };

  /** Acts on held messages in order, then reads the socket again. */
  const drainHeld = (connection: RelayConnection): void => {
    while (
      connection.held.length > 0 &&
      connection.blockers.size === 0 &&
      !connection.closing
    ) {
      const next = connection.held.shift();
      if (next !== undefined)
        processMessage(connection, next.data, next.isBinary);
    }
    if (
      connection.blockers.size === 0 &&
      connection.held.length === 0 &&
      !connection.closing &&
      connection.socket.readyState === WebSocket.OPEN
    ) {
      connection.socket.resume();
    }
  };

  /**
   * Answers a client ping; `ws` does not (`autoPong: false`). A paused or
   * stalled connection's pings go unanswered: desktops never send them, and
   * answering would let one read chunk of tiny pings queue thousands of
   * pongs.
   */
  const handlePing = (connection: RelayConnection, data: Buffer): void => {
    if (
      connection.closing ||
      isPaused(connection) ||
      connection.queuedBytes > limits.socketHighWaterBytes
    ) {
      return;
    }
    shape(connection, connection.limiter.charge(data.byteLength));
    enqueue(connection, 'pong', data);
    applyBackpressure(connection, connection);
  };

  // ---------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------

  const handleClosed = (
    connection: RelayConnection,
    code: number,
    reason: Buffer,
  ): void => {
    connection.closing = true;
    clearHelloTimer(connection);
    if (connection.rateTimer !== null) clearTimeout(connection.rateTimer);
    connection.rateTimer = null;
    connections.delete(connection);
    releaseAccountSocket(connection.claims.userId);
    // Its queue is gone with the socket.
    if (!connection.released) {
      connection.released = true;
      totalQueued -= connection.queuedBytes;
      connection.queuedBytes = 0;
    }
    for (const blocker of Array.from(connection.blockers)) {
      if (blocker === 'relay') relayWaiting.delete(connection);
      else if (blocker !== 'rate') blocker.waiting.delete(connection);
    }
    connection.blockers.clear();
    connection.held.length = 0;
    connection.pendingPresence.clear();
    for (const source of Array.from(connection.waiting)) {
      unblock(source, connection);
    }
    unregister(connection, true);
    onDrained(connection);
    const cause = connection.closeCause ?? 'client';
    closesByCause.set(cause, (closesByCause.get(cause) ?? 0) + 1);
    const closedAt = clock();
    const registered = connection.registeredAt !== null;
    // A registered device keeps the message that pairs with `device relay
    // device connected`, which tests and log queries match on. The client's
    // close reason is free text; only its size is logged.
    logger.info(
      registered
        ? 'device relay device disconnected'
        : 'device relay connection closed',
      {
        deviceId: connection.claims.deviceId,
        code,
        cause,
        ageMs: Math.round(closedAt - connection.openedAt),
        registered,
        ...(connection.registeredAt === null
          ? {}
          : { registeredMs: Math.round(closedAt - connection.registeredAt) }),
        reasonBytes: reason.byteLength,
      },
    );
  };

  const handleConnection = (
    socket: WebSocket,
    claims: DeviceRelayTokenClaims,
  ): void => {
    const connection: RelayConnection = {
      socket,
      claims,
      openedAt: clock(),
      registeredAt: null,
      closeCause: null,
      limiter: createConnectionRateLimiter(rateLimits, now),
      deviceUpdateLimiter: createConnectionRateLimiter(
        {
          // Updates already pay their bytes to `limiter`.
          burstBytes: Number.POSITIVE_INFINITY,
          bytesPerSecond: 0,
          burstMessages: rateLimits.burstDeviceUpdates,
          messagesPerSecond: rateLimits.deviceUpdatesPerSecond,
        },
        now,
      ),
      session: null,
      helloTimer: null,
      rateTimer: null,
      queuedBytes: 0,
      lastDrainAt: clock(),
      waiting: new Set(),
      blockers: new Set(),
      held: [],
      announced: new Set(),
      pendingPresence: new Map(),
      unansweredPings: 0,
      closing: false,
      released: false,
    };
    connections.add(connection);
    connection.helloTimer = setTimeout(() => {
      connection.helloTimer = null;
      fail(
        connection,
        'invalid_message',
        'No hello in time.',
        DEVICE_RELAY_CLOSE_CODES.helloTimeout,
        'hello_timeout',
      );
    }, helloTimeoutMs);

    socket.on('message', (data, isBinary) => {
      handleMessage(connection, data, isBinary);
    });
    socket.on('ping', (data) => {
      handlePing(connection, data);
    });
    socket.on('pong', () => {
      connection.unansweredPings = 0;
    });
    socket.on('error', (error) => {
      logger.warn('device relay socket error', {
        deviceId: connection.session?.device.deviceId,
        errorName: error.name,
        errorCode: 'code' in error ? error.code : undefined,
      });
    });
    socket.on('close', (code, reason) => {
      handleClosed(connection, code, reason);
    });
  };

  const handleRequest = (
    request: IncomingMessage,
    response: ServerResponse,
  ): void => {
    if (
      request.method === 'GET' &&
      pathnameOf(request.url) === DEVICE_RELAY_HEALTH_PATH
    ) {
      // Draining: take the pod out of the load balancer while clients close.
      const status = shuttingDown ? 503 : 200;
      response.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
      });
      response.end(shuttingDown ? 'shutting down' : 'ok');
      return;
    }
    response.writeHead(404);
    response.end();
  };

  const webSocketServer = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    autoPong: false,
    maxPayload: limits.maxFrameBytes,
    maxFragments: limits.maxFragments,
    maxBufferedChunks: limits.maxBufferedChunks,
    handleProtocols: (protocols: Set<string>): string | false =>
      protocols.has(DEVICE_RELAY_SUBPROTOCOL)
        ? DEVICE_RELAY_SUBPROTOCOL
        : false,
  });
  const httpServer = createServer({ maxHeaderSize: 8 * 1024 }, handleRequest);
  // Bounds sockets that never finish their request or upgrade.
  httpServer.headersTimeout = 10_000;
  httpServer.requestTimeout = 15_000;
  httpServer.maxConnections = limits.maxConnections + 64;
  httpServer.on('upgrade', (request, socket, head) => {
    if (shuttingDown) {
      refuseUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    const path = pathnameOf(request.url);
    if (RETIRED_CONNECT_PATHS.has(path)) {
      refuseUpgrade(socket, 426, 'Upgrade Required');
      return;
    }
    if (path !== DEVICE_RELAY_CONNECT_PATH) {
      refuseUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (connections.size >= limits.maxConnections) {
      logger.warn('device relay refused a connection over the limit', {
        connections: connections.size,
      });
      refuseUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    const token = deviceRelayTokenFromSubprotocols(
      offeredSubprotocols(request),
    );
    if (token === null) {
      refuseUpgrade(socket, 400, 'Bad Request');
      return;
    }
    const verification = verifyDeviceRelayToken(token, tokenSecret, now());
    if (!verification.ok) {
      logger.warn('device relay upgrade rejected', {
        reason: verification.reason,
      });
      refuseUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    const { claims } = verification;
    const grant = deviceRelayLiveShareGrant(claims);
    if (grant !== null && !liveShareEnabled) {
      logger.warn('device relay upgrade rejected', {
        reason: 'live_share_disabled',
      });
      refuseUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    // An owner reaches their own devices with an ordinary token.
    if (grant !== null && grant.hostUserId === claims.userId) {
      logger.warn('device relay upgrade rejected', {
        reason: 'live_share_own_account',
      });
      refuseUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    if (
      revocationList?.isRevoked(claims) === true ||
      grantRevocationList?.isRevoked(claims) === true
    ) {
      logger.warn('device relay upgrade rejected', { reason: 'revoked' });
      refuseUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    const accountOpen = accountSockets.get(claims.userId) ?? 0;
    if (accountOpen >= maxSocketsPerAccount) {
      logger.warn('device relay refused a connection over the account limit', {
        deviceId: claims.deviceId,
      });
      refuseUpgrade(socket, 429, 'Too Many Requests');
      return;
    }
    // Reserved now; the connection releases it when it closes, or the raw
    // socket does if the upgrade never completes.
    accountSockets.set(claims.userId, accountOpen + 1);
    let handedOver = false;
    socket.once('close', () => {
      if (!handedOver) releaseAccountSocket(claims.userId);
    });
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      handedOver = true;
      handleConnection(webSocket, claims);
    });
  });

  const heartbeat = setInterval(() => {
    const current = clock();
    for (const connection of Array.from(connections)) {
      if (connection.socket.readyState !== WebSocket.OPEN) continue;
      // Anything queued that has not moved for the stall timeout means the
      // socket stopped reading; closing it also frees the senders waiting on
      // it, whatever side of the low-water mark its queue stopped at.
      if (
        connection.queuedBytes > 0 &&
        current - connection.lastDrainAt > stallTimeoutMs
      ) {
        terminate(connection, 'stalled');
        continue;
      }
      // A socket over its mark is not reading what it is sent, so it is
      // judged by whether it drains, not by pongs it may not have read.
      if (connection.queuedBytes > limits.socketHighWaterBytes) continue;
      // The relay is not reading a paused sender, so it cannot see its
      // pongs; every blocker ends on its own (a stalled destination is
      // closed above, the relay total drains, the rate timer fires).
      if (connection.blockers.size > 0) continue;
      if (connection.unansweredPings >= maxMissedPongs) {
        terminate(connection, 'missed_pongs');
        continue;
      }
      connection.unansweredPings += 1;
      enqueue(connection, 'ping', EMPTY);
    }
  }, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  const connectionCounts = setInterval(() => {
    const counts = { desktop: 0, mobile: 0, browser: 0, hosted: 0 };
    for (const connection of connections) {
      counts[deviceKindOrDefault(connection.claims)] += 1;
    }
    logger.info('device relay connected counts', counts);
    // Counters cover the time since the previous line; never user IDs.
    logger.info('device relay stats', {
      connections: connections.size,
      registeredDevices: devices.size,
      accounts: userDevices.size,
      queuedBytes: totalQueued,
      upgradeRejections: Object.fromEntries(upgradeRejections),
      closesByCause: Object.fromEntries(closesByCause),
      ...(revocationList === null
        ? {}
        : {
            revocationListAgeMs: revocationList.ageMs(),
            revocationListEntries: revocationList.size(),
          }),
      ...(grantRevocationList === null
        ? {}
        : {
            liveShareViewers: viewers.size,
            grantRevocationListAgeMs: grantRevocationList.ageMs(),
            grantRevocationListEntries: grantRevocationList.size(),
          }),
    });
    upgradeRejections.clear();
    closesByCause.clear();
  }, options.statsIntervalMs ?? DEFAULT_STATS_INTERVAL_MS);
  connectionCounts.unref();

  /**
   * Closes every open connection a pulled page revokes. Its peers see it
   * go offline at once, and a client that never answers the close is cut
   * off after a short grace, so a revoked device neither appears online nor
   * holds its slot through the close handshake.
   */
  const closeRevoked = (match: RevocationMatch): void => {
    for (const connection of connections) {
      if (connection.closing || !match(connection.claims)) continue;
      unregister(connection, true);
      fail(
        connection,
        'unauthorized',
        'This credential was revoked.',
        DEVICE_RELAY_CLOSE_CODES.unauthorized,
        'revoked',
      );
      setTimeout(() => {
        if (connection.socket.readyState !== WebSocket.CLOSED)
          connection.socket.terminate();
      }, revokedCloseGraceMs).unref();
    }
  };
  // Pulled before listening, so a restarted relay refuses a revoked cached
  // token from its first upgrade; a failed first pull doesn't stop it.
  await revocationList?.start(closeRevoked);
  await grantRevocationList?.start(closeRevoked);

  let port: number;
  try {
    port = await listen(httpServer, options.port, options.host ?? '0.0.0.0');
  } catch (error) {
    clearInterval(heartbeat);
    clearInterval(connectionCounts);
    revocationList?.stop();
    grantRevocationList?.stop();
    computerConnected?.stop();
    webSocketServer.close();
    throw error;
  }
  const listeningAt = clock();
  logger.info('device relay listening', {
    port,
    maxConnections: limits.maxConnections,
    maxQueuedBytes: limits.maxQueuedBytes,
    maxConnectionAgeMs: options.maxConnectionAgeMs,
    revocations: revocationList !== null,
    liveShare: liveShareEnabled,
  });

  let closed: Promise<void> | null = null;
  const shutdown = async (): Promise<void> => {
    shuttingDown = true;
    clearInterval(heartbeat);
    clearInterval(connectionCounts);
    revocationList?.stop();
    grantRevocationList?.stop();
    computerConnected?.stop();
    const open = Array.from(connections);
    const allClosed = Promise.all(
      open.map(
        (connection) =>
          new Promise<void>((resolve) => {
            if (connection.socket.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            connection.socket.once('close', () => resolve());
          }),
      ),
    );
    for (const connection of open) {
      connection.closing = true;
      connection.closeCause ??= 'shutdown';
      clearHelloTimer(connection);
      connection.socket.close(
        DEVICE_RELAY_CLOSE_CODES.shuttingDown,
        DEVICE_RELAY_SHUTDOWN_REASON,
      );
    }
    let graceTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      allClosed,
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, shutdownGraceMs);
      }),
    ]);
    clearTimeout(graceTimer);
    // Still open after the grace period: no close handshake came back.
    const terminated = connections.size;
    for (const connection of connections) {
      connection.closeCause = 'shutdown_terminated';
      connection.socket.terminate();
    }
    webSocketServer.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections();
    });
    logger.info('device relay stopped', {
      open: open.length,
      closedGracefully: open.length - terminated,
      terminated,
      uptimeMs: Math.round(clock() - listeningAt),
    });
  };

  return {
    port,
    limits,
    queuedBytes: (): number => totalQueued,
    close(): Promise<void> {
      closed ??= shutdown();
      return closed;
    },
  };
}
