import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import {
  checkPipelineRelayCoreMessage,
  checkPipelineRelayRunnerMessage,
  PIPELINE_RELAY_ATTACHED_METHOD,
  PIPELINE_RELAY_CLOSE_CODES,
  PIPELINE_RELAY_CORE_PATH,
  PIPELINE_RELAY_DETACHED_METHOD,
  PIPELINE_RELAY_MAX_MESSAGE_BYTES,
  PIPELINE_RELAY_RUNNER_PATH,
  PIPELINE_RELAY_SUBPROTOCOL,
  pipelineRelayTokenFromSubprotocols,
  type PipelineRelayAttached,
  type PipelineRelayDetached,
  type PipelineRelayTokenClaims,
} from '@canopy/protocol/pipeline-relay';
import { WebSocket, WebSocketServer, type RawData } from 'ws';

import type { Logger } from '../logger';
import { QUEUED_FRAME_OVERHEAD_BYTES, rejectUpgrade } from '../server';
import { verifyPipelineRelayToken } from './token';

export const PIPELINE_RELAY_HEALTH_PATH = '/healthz';

const DEFAULT_MAX_CONNECTIONS = 2_048;
const DEFAULT_SOCKET_HIGH_WATER_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_QUEUED_BYTES = 256 * 1024 * 1024;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_MAX_MISSED_PONGS = 2;
const DEFAULT_STALL_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const HELD_CHUNK_ALLOWANCE_BYTES = 1024 * 1024;
const HELD_MESSAGE_OVERHEAD_BYTES = 64;
const DEFAULT_CLOSE_GRACE_MS = 1_000;
const DEFAULT_MAX_LEGS_PER_DELEGATION = 8;
const EMPTY = Buffer.alloc(0);

export interface PipelineRelayServerOptions {
  port: number;
  host?: string;
  tokenSecret: string;
  logger: Logger;
  now?: () => number;
  maxConnections?: number;
  maxMessageBytes?: number;
  socketHighWaterBytes?: number;
  maxQueuedBytes?: number;
  heartbeatIntervalMs?: number;
  maxMissedPongs?: number;
  stallTimeoutMs?: number;
  closeGraceMs?: number;
  maxLegsPerDelegation?: number;
  shutdownGraceMs?: number;
}

export interface PipelineRelayServer {
  readonly port: number;
  queuedBytes(): number;
  close(): Promise<void>;
}

type Role = PipelineRelayTokenClaims['role'];

interface Leg {
  readonly socket: WebSocket;
  readonly claims: PipelineRelayTokenClaims;
  readonly attachmentId: string;
  pendingNotice: PipelineRelayAttached | PipelineRelayDetached | null;
  queuedBytes: number;
  lastDrainAt: number;
  readonly waiting: Set<Leg>;
  blockedBy: Leg | 'relay' | null;
  readonly held: Buffer[];
  heldBytes: number;
  closeTimer: NodeJS.Timeout | null;
  unansweredPings: number;
  closing: boolean;
  released: boolean;
}

interface Route {
  runner: Leg | null;
  core: Leg | null;
  accepted: Leg | null;
}

type CloseCode =
  (typeof PIPELINE_RELAY_CLOSE_CODES)[keyof typeof PIPELINE_RELAY_CLOSE_CODES];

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

function roleOfPath(path: string): Role | null {
  if (path === PIPELINE_RELAY_RUNNER_PATH) return 'runner';
  if (path === PIPELINE_RELAY_CORE_PATH) return 'core';
  return null;
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Pipeline relay did not bind a TCP port.'));
        return;
      }
      resolve(address.port);
    });
  });
}

export async function createPipelineRelayServer(
  options: PipelineRelayServerOptions,
): Promise<PipelineRelayServer> {
  const { logger, tokenSecret } = options;
  const now = options.now ?? Date.now;
  const clock = (): number => performance.now();
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxMessageBytes =
    options.maxMessageBytes ?? PIPELINE_RELAY_MAX_MESSAGE_BYTES;
  const highWater =
    options.socketHighWaterBytes ?? DEFAULT_SOCKET_HIGH_WATER_BYTES;
  const lowWater = Math.floor(highWater / 2);
  const maxQueued = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
  const relayLowWater = Math.floor(maxQueued / 2);
  const relayWaiting = new Set<Leg>();
  const maxMissedPongs = options.maxMissedPongs ?? DEFAULT_MAX_MISSED_PONGS;
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  const closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
  const maxLegsPerDelegation =
    options.maxLegsPerDelegation ?? DEFAULT_MAX_LEGS_PER_DELEGATION;
  const maxHeldBytes = maxMessageBytes + HELD_CHUNK_ALLOWANCE_BYTES;
  const delegationSockets = new Map<string, number>();
  const releaseDelegationSocket = (delegationId: string): void => {
    const count = (delegationSockets.get(delegationId) ?? 1) - 1;
    if (count <= 0) delegationSockets.delete(delegationId);
    else delegationSockets.set(delegationId, count);
  };

  const legs = new Set<Leg>();
  const routes = new Map<string, Route>();
  let totalQueued = 0;
  let shuttingDown = false;

  const routeOf = (delegationId: string): Route => {
    const existing = routes.get(delegationId);
    if (existing !== undefined) return existing;
    const created: Route = { runner: null, core: null, accepted: null };
    routes.set(delegationId, created);
    return created;
  };

  const peerOf = (leg: Leg): Leg | null => {
    const route = routes.get(leg.claims.delegationId);
    if (route === undefined) return null;
    const peer = leg.claims.role === 'runner' ? route.core : route.runner;
    return peer !== null &&
      !peer.closing &&
      peer.claims.leaseEpoch === leg.claims.leaseEpoch
      ? peer
      : null;
  };

  const onDrained = (leg: Leg): void => {
    if (relayWaiting.size > 0 && totalQueued <= relayLowWater)
      for (const source of Array.from(relayWaiting)) resume(source);
    if (leg.queuedBytes > lowWater) return;
    const notice = leg.pendingNotice;
    if (notice !== null) {
      leg.pendingNotice = null;
      enqueue(leg, 'text', Buffer.from(JSON.stringify(notice), 'utf8'));
    }
    for (const source of Array.from(leg.waiting)) resume(source);
  };

  const enqueue = (
    destination: Leg,
    kind: 'text' | 'ping' | 'pong',
    payload: Buffer,
  ): boolean => {
    if (destination.closing || destination.socket.readyState !== WebSocket.OPEN)
      return false;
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
      else destination.socket.send(payload, { binary: false }, settle);
    } catch {
      settle();
      return false;
    }
    return true;
  };

  const notify = (
    core: Leg,
    message: PipelineRelayAttached | PipelineRelayDetached,
  ): void => {
    if (core.pendingNotice !== null || core.queuedBytes > highWater) {
      core.pendingNotice = message;
      return;
    }
    enqueue(core, 'text', Buffer.from(JSON.stringify(message), 'utf8'));
  };

  const pause = (source: Leg, blocker: Leg | 'relay'): void => {
    if (source.closing || source.blockedBy !== null) return;
    source.blockedBy = blocker;
    if (blocker === 'relay') relayWaiting.add(source);
    else blocker.waiting.add(source);
    if (!source.socket.isPaused) source.socket.pause();
  };

  function resume(source: Leg): void {
    const blocker = source.blockedBy;
    if (blocker === null) return;
    if (blocker === 'relay') relayWaiting.delete(source);
    else blocker.waiting.delete(source);
    source.blockedBy = null;
    if (blocker !== 'relay' && peerOf(source) !== blocker) {
      source.held.length = 0;
      source.heldBytes = 0;
    }
    while (
      source.held.length > 0 &&
      source.blockedBy === null &&
      !source.closing
    ) {
      const next = source.held.shift();
      if (next === undefined) continue;
      source.heldBytes -= next.byteLength + HELD_MESSAGE_OVERHEAD_BYTES;
      processMessage(source, next);
    }
    if (
      source.blockedBy === null &&
      !source.closing &&
      source.socket.readyState === WebSocket.OPEN
    )
      source.socket.resume();
  }

  const close = (leg: Leg, code: CloseCode, reason: string): void => {
    if (leg.closing) return;
    leg.closing = true;
    leg.socket.close(code, reason);
    leg.closeTimer = setTimeout(() => {
      leg.closeTimer = null;
      leg.socket.terminate();
    }, closeGraceMs);
    leg.closeTimer.unref();
  };

  const terminate = (leg: Leg, reason: string): void => {
    logger.warn('pipeline relay terminated a leg', {
      delegationId: leg.claims.delegationId,
      role: leg.claims.role,
      reason,
      queuedBytes: leg.queuedBytes,
    });
    leg.closing = true;
    leg.socket.terminate();
  };

  const attachedMessage = (
    runner: Leg,
    method: typeof PIPELINE_RELAY_ATTACHED_METHOD,
  ): PipelineRelayAttached | null =>
    runner.claims.role === 'runner'
      ? {
          jsonrpc: '2.0',
          method,
          params: {
            credentialId: runner.claims.credentialId,
            leaseEpoch: runner.claims.leaseEpoch,
            attachmentId: runner.attachmentId,
          },
        }
      : null;

  const announceAttached = (route: Route): void => {
    const { runner, core } = route;
    if (
      runner === null ||
      core === null ||
      runner.claims.leaseEpoch !== core.claims.leaseEpoch
    )
      return;
    const message = attachedMessage(runner, PIPELINE_RELAY_ATTACHED_METHOD);
    if (message !== null) notify(core, message);
  };

  const detach = (leg: Leg): void => {
    const { delegationId, role } = leg.claims;
    const route = routes.get(delegationId);
    if (route === undefined) return;
    if (role === 'runner' && route.runner === leg) {
      const core = route.core;
      route.runner = null;
      if (route.accepted === leg) route.accepted = null;
      if (
        core !== null &&
        leg.claims.role === 'runner' &&
        core.claims.leaseEpoch === leg.claims.leaseEpoch
      )
        notify(core, {
          jsonrpc: '2.0',
          method: PIPELINE_RELAY_DETACHED_METHOD,
          params: {
            credentialId: leg.claims.credentialId,
            leaseEpoch: leg.claims.leaseEpoch,
            attachmentId: leg.attachmentId,
          },
        });
    } else if (role === 'core' && route.core === leg) {
      route.core = null;
      route.accepted = null;
    }
    if (route.runner === null && route.core === null)
      routes.delete(delegationId);
  };

  const admits = (claims: PipelineRelayTokenClaims): boolean => {
    const route = routes.get(claims.delegationId);
    if (route === undefined) return true;
    const { runner, accepted } = route;
    if (
      claims.role === 'runner' &&
      runner !== null &&
      accepted === runner &&
      runner.claims.leaseEpoch === claims.leaseEpoch
    )
      return false;
    return [route.runner, route.core].every(
      (leg) => leg === null || leg.claims.leaseEpoch <= claims.leaseEpoch,
    );
  };

  const logSuperseded = (
    leg: Leg,
    byLeaseEpoch: number,
    reason: 'superseded' | 'replaced',
  ): void => {
    logger.info('pipeline relay leg superseded', {
      delegationId: leg.claims.delegationId,
      role: leg.claims.role,
      leaseEpoch: leg.claims.leaseEpoch,
      byLeaseEpoch,
      reason,
    });
  };

  const join = (leg: Leg): void => {
    const { delegationId, role, leaseEpoch } = leg.claims;
    const route = routeOf(delegationId);
    const same = role === 'runner' ? route.runner : route.core;
    const other = role === 'runner' ? route.core : route.runner;
    if (same !== null) {
      const reason =
        same.claims.leaseEpoch < leaseEpoch ? 'superseded' : 'replaced';
      logSuperseded(same, leaseEpoch, reason);
      detach(same);
      close(
        same,
        reason === 'superseded'
          ? PIPELINE_RELAY_CLOSE_CODES.superseded
          : PIPELINE_RELAY_CLOSE_CODES.replaced,
        reason,
      );
    }
    if (other !== null && other.claims.leaseEpoch < leaseEpoch) {
      logSuperseded(other, leaseEpoch, 'superseded');
      detach(other);
      close(other, PIPELINE_RELAY_CLOSE_CODES.superseded, 'superseded');
    }
    const current = routeOf(delegationId);
    if (role === 'runner') current.runner = leg;
    else {
      current.core = leg;
      current.accepted = null;
    }
    logger.info('pipeline relay leg connected', {
      delegationId,
      role,
      leaseEpoch,
    });
    announceAttached(current);
  };

  const refuseMessage = (leg: Leg, reason: 'invalid' | 'control'): void => {
    logger.warn('pipeline relay refused a message', {
      delegationId: leg.claims.delegationId,
      role: leg.claims.role,
      reason,
    });
    close(leg, PIPELINE_RELAY_CLOSE_CODES.invalidMessage, 'invalid message');
  };

  const answerAttachment = (
    core: Leg,
    answer: 'accept' | 'refuse',
    attachmentId: string,
  ): void => {
    const route = routes.get(core.claims.delegationId);
    const runner = peerOf(core);
    if (route === undefined || runner === null) return;
    if (runner.attachmentId !== attachmentId) return;
    if (answer === 'accept') {
      route.accepted = runner;
      return;
    }
    logger.warn('pipeline relay closed a runner the core refused', {
      delegationId: core.claims.delegationId,
    });
    detach(runner);
    close(runner, PIPELINE_RELAY_CLOSE_CODES.unauthorized, 'refused');
  };

  const acceptedPeerOf = (leg: Leg): Leg | null => {
    const peer = peerOf(leg);
    if (peer === null) return null;
    const accepted = routes.get(leg.claims.delegationId)?.accepted ?? null;
    const runner = leg.claims.role === 'runner' ? leg : peer;
    return accepted === runner ? peer : null;
  };

  function processMessage(leg: Leg, data: Buffer): void {
    const text = data.toString('utf8');
    if (leg.claims.role === 'core') {
      const check = checkPipelineRelayCoreMessage(text);
      switch (check.kind) {
        case 'invalid':
          close(
            leg,
            PIPELINE_RELAY_CLOSE_CODES.invalidMessage,
            'invalid message',
          );
          return;
        case 'accept':
        case 'refuse':
          answerAttachment(leg, check.kind, check.attachmentId);
          return;
        case 'forward':
          break;
      }
    } else {
      const check = checkPipelineRelayRunnerMessage(text);
      if (check === 'invalid') {
        close(
          leg,
          PIPELINE_RELAY_CLOSE_CODES.invalidMessage,
          'invalid message',
        );
        return;
      }
      if (check === 'control') {
        refuseMessage(leg, 'control');
        return;
      }
    }
    const peer = acceptedPeerOf(leg);
    if (peer === null || !enqueue(peer, 'text', data)) return;
    if (peer.queuedBytes > highWater) pause(leg, peer);
    else if (totalQueued > maxQueued) pause(leg, 'relay');
  }

  const handleMessage = (leg: Leg, raw: RawData, isBinary: boolean): void => {
    if (leg.closing) return;
    if (isBinary) {
      close(leg, PIPELINE_RELAY_CLOSE_CODES.invalidMessage, 'text only');
      return;
    }
    const data = toBuffer(raw);
    if (leg.blockedBy === null && leg.held.length === 0) {
      processMessage(leg, data);
      return;
    }
    const cost = data.byteLength + HELD_MESSAGE_OVERHEAD_BYTES;
    if (leg.heldBytes + cost > maxHeldBytes) {
      terminate(leg, 'flood_while_paused');
      return;
    }
    leg.heldBytes += cost;
    leg.held.push(data);
  };

  const handlePing = (leg: Leg, data: Buffer): void => {
    if (
      leg.closing ||
      leg.blockedBy !== null ||
      leg.held.length > 0 ||
      leg.queuedBytes > highWater
    )
      return;
    enqueue(leg, 'pong', data);
  };

  const handleClosed = (leg: Leg, code: number): void => {
    leg.closing = true;
    legs.delete(leg);
    if (!leg.released) {
      leg.released = true;
      totalQueued -= leg.queuedBytes;
      leg.queuedBytes = 0;
    }
    const blocker = leg.blockedBy;
    if (blocker === 'relay') relayWaiting.delete(leg);
    else blocker?.waiting.delete(leg);
    leg.blockedBy = null;
    leg.held.length = 0;
    leg.heldBytes = 0;
    if (leg.closeTimer !== null) clearTimeout(leg.closeTimer);
    leg.closeTimer = null;
    releaseDelegationSocket(leg.claims.delegationId);
    for (const source of Array.from(leg.waiting)) resume(source);
    if (relayWaiting.size > 0 && totalQueued <= relayLowWater)
      for (const source of Array.from(relayWaiting)) resume(source);
    detach(leg);
    logger.info('pipeline relay leg disconnected', {
      delegationId: leg.claims.delegationId,
      role: leg.claims.role,
      leaseEpoch: leg.claims.leaseEpoch,
      closeCode: code,
    });
  };

  const handleConnection = (
    socket: WebSocket,
    claims: PipelineRelayTokenClaims,
  ): void => {
    const leg: Leg = {
      socket,
      claims,
      attachmentId: randomUUID(),
      pendingNotice: null,
      queuedBytes: 0,
      lastDrainAt: clock(),
      waiting: new Set(),
      blockedBy: null,
      held: [],
      heldBytes: 0,
      closeTimer: null,
      unansweredPings: 0,
      closing: false,
      released: false,
    };
    legs.add(leg);
    socket.on('message', (data, isBinary) => {
      handleMessage(leg, data, isBinary);
    });
    socket.on('ping', (data) => {
      handlePing(leg, data);
    });
    socket.on('pong', () => {
      leg.unansweredPings = 0;
    });
    socket.on('error', (error) => {
      logger.warn('pipeline relay socket error', {
        delegationId: claims.delegationId,
        role: claims.role,
        errorName: error.name,
        errorCode: 'code' in error ? error.code : undefined,
      });
    });
    socket.on('close', (code) => {
      handleClosed(leg, code);
    });
    if (!admits(claims)) {
      close(leg, PIPELINE_RELAY_CLOSE_CODES.staleEpoch, 'stale epoch');
      return;
    }
    join(leg);
  };

  const handleRequest = (
    request: IncomingMessage,
    response: ServerResponse,
  ): void => {
    if (
      request.method === 'GET' &&
      pathnameOf(request.url) === PIPELINE_RELAY_HEALTH_PATH
    ) {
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
    maxPayload: maxMessageBytes,
    handleProtocols: (protocols: Set<string>): string | false =>
      protocols.has(PIPELINE_RELAY_SUBPROTOCOL)
        ? PIPELINE_RELAY_SUBPROTOCOL
        : false,
  });
  const httpServer = createServer({ maxHeaderSize: 8 * 1024 }, handleRequest);
  httpServer.headersTimeout = 10_000;
  httpServer.requestTimeout = 15_000;
  httpServer.maxConnections = maxConnections + 64;
  httpServer.on('upgrade', (request, socket, head) => {
    if (shuttingDown) {
      rejectUpgrade(socket, '503 Service Unavailable');
      return;
    }
    const role = roleOfPath(pathnameOf(request.url));
    if (role === null) {
      rejectUpgrade(socket, '404 Not Found');
      return;
    }
    if (legs.size >= maxConnections) {
      logger.warn('pipeline relay refused a leg over the limit', {
        connections: legs.size,
      });
      rejectUpgrade(socket, '503 Service Unavailable');
      return;
    }
    const token = pipelineRelayTokenFromSubprotocols(
      offeredSubprotocols(request),
    );
    if (token === null) {
      rejectUpgrade(socket, '400 Bad Request');
      return;
    }
    const verification = verifyPipelineRelayToken(token, tokenSecret, now());
    if (!verification.ok || verification.claims.role !== role) {
      logger.warn('pipeline relay upgrade rejected', {
        reason: verification.ok ? 'wrong_role' : verification.reason,
      });
      rejectUpgrade(socket, '401 Unauthorized');
      return;
    }
    const { claims } = verification;
    const open = delegationSockets.get(claims.delegationId) ?? 0;
    if (open >= maxLegsPerDelegation) {
      logger.warn('pipeline relay refused a leg over the delegation limit', {
        delegationId: claims.delegationId,
      });
      rejectUpgrade(socket, '429 Too Many Requests');
      return;
    }
    if (!admits(claims)) {
      logger.warn('pipeline relay upgrade rejected', {
        delegationId: claims.delegationId,
        reason: 'stale_epoch',
      });
      rejectUpgrade(socket, '409 Conflict');
      return;
    }
    delegationSockets.set(claims.delegationId, open + 1);
    let handedOver = false;
    socket.once('close', () => {
      if (!handedOver) releaseDelegationSocket(claims.delegationId);
    });
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      handedOver = true;
      handleConnection(webSocket, claims);
    });
  });

  const heartbeat = setInterval(() => {
    const current = clock();
    for (const leg of Array.from(legs)) {
      if (leg.socket.readyState !== WebSocket.OPEN) continue;
      if (leg.queuedBytes > 0 && current - leg.lastDrainAt > stallTimeoutMs) {
        terminate(leg, 'stalled');
        continue;
      }
      if (leg.queuedBytes > highWater || leg.blockedBy !== null) continue;
      if (leg.unansweredPings >= maxMissedPongs) {
        terminate(leg, 'missed_pongs');
        continue;
      }
      leg.unansweredPings += 1;
      enqueue(leg, 'ping', EMPTY);
    }
  }, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  let port: number;
  try {
    port = await listen(httpServer, options.port, options.host ?? '0.0.0.0');
  } catch (error) {
    clearInterval(heartbeat);
    webSocketServer.close();
    throw error;
  }
  logger.info('pipeline relay listening', { port, maxConnections });

  let closed: Promise<void> | null = null;
  const shutdown = async (): Promise<void> => {
    shuttingDown = true;
    clearInterval(heartbeat);
    const open = Array.from(legs);
    const allClosed = Promise.all(
      open.map(
        (leg) =>
          new Promise<void>((resolve) => {
            if (leg.socket.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            leg.socket.once('close', () => resolve());
          }),
      ),
    );
    for (const leg of open)
      close(leg, PIPELINE_RELAY_CLOSE_CODES.shuttingDown, 'shutting down');
    let graceTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      allClosed,
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, shutdownGraceMs);
      }),
    ]);
    clearTimeout(graceTimer);
    for (const leg of legs) leg.socket.terminate();
    webSocketServer.close();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections();
    });
    logger.info('pipeline relay stopped');
  };

  return {
    port,
    queuedBytes: () => totalQueued,
    close: () => {
      closed ??= shutdown();
      return closed;
    },
  };
}
