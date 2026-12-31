import { access } from 'node:fs/promises';
import * as path from 'node:path';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import {
  PIPELINE_RUNNER_DEFINITIONS,
  isPipelineRelayCoreHello,
  servePipelineRelayLeg,
  type PipelineHostModule,
  type PipelineOwnerLease,
  type PipelineRelayLeg,
} from '@canopy/core-runtime/node/pipeline/host';
import {
  WORKER_PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  CloudRunnerActivationSchema,
  PIPELINE_RELAY_CLOSE_CODES,
  PIPELINE_RELAY_MAX_MESSAGE_BYTES,
  pipelineRelaySubprotocols,
  type CloudRunnerActivation,
} from '@canopy/protocol/pipeline-relay';
import { WebSocket, type RawData } from 'ws';
import { listExecutionSummariesForArchival } from '../executor/execution-state';

export type PipelineRunnerRelayEnd =
  | 'superseded'
  | 'unauthorized'
  | 'replaced'
  | 'expired'
  | 'stopped';

export interface PipelineRunnerRelaySocket {
  send(text: string): boolean;
  readonly bufferedAmount: number;
  close(code?: number, reason?: string): void;
}

export interface PipelineRunnerRelaySocketHandlers {
  onOpen(): void;
  onMessage(text: string): void;
  onClose(code: number): void;
}

const ABNORMAL_CLOSE = 1006;
const NORMAL_CLOSE = 1000;

export const PIPELINE_RUNNER_RELAY_UPGRADE_CONFLICT = 4900;

function upgradeRefusalCode(status: number | undefined): number {
  switch (status) {
    case 401:
      return PIPELINE_RELAY_CLOSE_CODES.unauthorized;
    case 409:
      return PIPELINE_RUNNER_RELAY_UPGRADE_CONFLICT;
    default:
      return ABNORMAL_CLOSE;
  }
}

export const PIPELINE_RUNNER_RELAY_HANDSHAKE_TIMEOUT_MS = 15_000;

export const PIPELINE_RUNNER_RELAY_LIVENESS_INTERVAL_MS = 15_000;

function openNodeRelaySocketWith(
  url: string,
  protocols: string[],
  handlers: PipelineRunnerRelaySocketHandlers,
): PipelineRunnerRelaySocket {
  const socket = new WebSocket(url, protocols, {
    maxPayload: PIPELINE_RELAY_MAX_MESSAGE_BYTES,
    handshakeTimeout: PIPELINE_RUNNER_RELAY_HANDSHAKE_TIMEOUT_MS,
  });
  let closed = false;
  let heard = true;
  let liveness: ReturnType<typeof setInterval> | undefined;
  const closeOnce = (code: number): void => {
    if (closed) return;
    closed = true;
    if (liveness !== undefined) clearInterval(liveness);
    handlers.onClose(code);
  };
  const alive = (): void => {
    heard = true;
  };
  socket.on('open', () => {
    liveness = setInterval(() => {
      if (!heard) {
        socket.terminate();
        closeOnce(ABNORMAL_CLOSE);
        return;
      }
      heard = false;
      socket.ping();
    }, PIPELINE_RUNNER_RELAY_LIVENESS_INTERVAL_MS);
    handlers.onOpen();
  });
  socket.on('pong', alive);
  socket.on('ping', alive);
  socket.on('message', (data, isBinary) => {
    alive();
    if (isBinary) socket.close(PIPELINE_RELAY_CLOSE_CODES.invalidMessage);
    else handlers.onMessage(rawText(data));
  });
  socket.on('unexpected-response', (request, response) => {
    closeOnce(upgradeRefusalCode(response.statusCode));
    request.destroy();
  });
  socket.on('close', (code) => closeOnce(code));
  socket.on('error', () => closeOnce(ABNORMAL_CLOSE));
  return {
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
    send: (text) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(text);
      return true;
    },
    close: (code = NORMAL_CLOSE, reason) => {
      if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
        closeOnce(code);
        return;
      }
      try {
        socket.close(code, reason);
      } catch {}
    },
  };
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return Buffer.from(new Uint8Array(data)).toString('utf8');
}

export interface PipelineRunnerRelayBackoff {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly stableMs: number;
}

export const PIPELINE_RUNNER_RELAY_MAX_BUFFERED_BYTES =
  4 * PIPELINE_RELAY_MAX_MESSAGE_BYTES;

export const PIPELINE_RUNNER_RELAY_UPGRADE_CONFLICT_MS = 60_000;

export const PIPELINE_RUNNER_RELAY_BACKOFF: PipelineRunnerRelayBackoff =
  Object.freeze({
    initialMs: 500,
    maxMs: 15_000,
    stableMs: 30_000,
  });

export interface DialPipelineRelayOptions {
  readonly url: string;
  readonly token: string;
  readonly expiresAt: number;
  readonly serve: (attachment: {
    readonly send: (text: string) => boolean;
    readonly onEnded: () => void;
  }) => PipelineRelayLeg;
  readonly onConnection?: (
    event:
      | { readonly kind: 'open'; readonly attempt: number }
      | {
          readonly kind: 'closed';
          readonly code: number;
          readonly retryInMs: number | null;
        },
  ) => void;
}

export interface PipelineRunnerRelay {
  readonly ended: Promise<PipelineRunnerRelayEnd>;
  stop(): void;
  supersede(): void;
}

const TIMER_MAX_MS = 2_147_483_647;

interface Connection {
  socket: PipelineRunnerRelaySocket | null;
  leg: PipelineRelayLeg | null;
}

function endOf(code: number): PipelineRunnerRelayEnd | null {
  switch (code) {
    case PIPELINE_RELAY_CLOSE_CODES.superseded:
    case PIPELINE_RELAY_CLOSE_CODES.staleEpoch:
      return 'superseded';
    case PIPELINE_RELAY_CLOSE_CODES.unauthorized:
      return 'unauthorized';
    case PIPELINE_RELAY_CLOSE_CODES.replaced:
      return 'replaced';
    default:
      return null;
  }
}

export function dialPipelineRelay(
  options: DialPipelineRelayOptions,
): PipelineRunnerRelay {
  const backoff = PIPELINE_RUNNER_RELAY_BACKOFF;
  const protocols = pipelineRelaySubprotocols(options.token);
  let resolveEnded: (end: PipelineRunnerRelayEnd) => void = () => undefined;
  const ended = new Promise<PipelineRunnerRelayEnd>((resolve) => {
    resolveEnded = resolve;
  });
  let finished = false;
  let attempt = 0;
  let delayMs = backoff.initialMs;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let current: Connection | null = null;
  let conflictSince: number | null = null;

  const finish = (end: PipelineRunnerRelayEnd): void => {
    if (finished) return;
    finished = true;
    if (retry !== undefined) clearTimeout(retry);
    retry = undefined;
    clearTimeout(expiry);
    const open = current;
    current = null;
    open?.leg?.close();
    open?.socket?.close(NORMAL_CLOSE, end);
    resolveEnded(end);
  };

  const dial = (): void => {
    retry = undefined;
    if (finished) return;
    if (Date.now() >= options.expiresAt) return finish('expired');
    attempt += 1;
    let openedAt: number | null = null;
    const connection: Connection = { socket: null, leg: null };
    current = connection;
    const live = (): boolean => current === connection;
    const serveLeg = (): PipelineRelayLeg =>
      options.serve({
        send: (text) => {
          const socket = connection.socket;
          if (!live() || socket === null) return false;
          if (socket.bufferedAmount > PIPELINE_RUNNER_RELAY_MAX_BUFFERED_BYTES)
            return false;
          return socket.send(text);
        },
        onEnded: () => {
          if (live()) connection.socket?.close();
        },
      });
    connection.socket = openNodeRelaySocketWith(options.url, protocols, {
      onOpen: () => {
        if (!live()) return;
        openedAt = Date.now();
        conflictSince = null;
        options.onConnection?.({ kind: 'open', attempt });
        connection.leg = serveLeg();
      },
      onMessage: (text) => {
        if (!live()) return;
        if (
          connection.leg?.established === true &&
          isPipelineRelayCoreHello(text)
        ) {
          connection.leg.close();
          connection.leg = serveLeg();
        }
        connection.leg?.receive(text);
      },
      onClose: (code) => {
        if (!live()) return;
        current = null;
        connection.leg?.close();
        let end = endOf(code);
        if (code === PIPELINE_RUNNER_RELAY_UPGRADE_CONFLICT) {
          conflictSince ??= Date.now();
          if (
            Date.now() - conflictSince >=
            PIPELINE_RUNNER_RELAY_UPGRADE_CONFLICT_MS
          )
            end = 'superseded';
        }
        if (end !== null) {
          options.onConnection?.({ kind: 'closed', code, retryInMs: null });
          return finish(end);
        }
        if (openedAt !== null && Date.now() - openedAt >= backoff.stableMs)
          delayMs = backoff.initialMs;
        const wait = Math.round(delayMs / 2 + (Math.random() * delayMs) / 2);
        delayMs = Math.min(backoff.maxMs, delayMs * 2);
        options.onConnection?.({ kind: 'closed', code, retryInMs: wait });
        retry = setTimeout(dial, wait);
      },
    });
    if (!live() && finished) connection.socket.close(NORMAL_CLOSE);
  };

  const expiry = setTimeout(
    () => finish('expired'),
    Math.min(TIMER_MAX_MS, Math.max(0, options.expiresAt - Date.now())),
  );
  expiry.unref?.();
  dial();
  return {
    ended,
    stop: () => finish('stopped'),
    supersede: () => finish('superseded'),
  };
}

export const PIPELINE_RUNNER_RELAY_EXIT_CODES = Object.freeze({
  terminal: 0,
  paused: 10,
  drained: 11,
  fenced: 12,
  leaseLapsed: 13,
});

const FINISHED: ReadonlySet<string> = new Set([
  'success',
  'failure',
  'cancelled',
]);

export async function pipelineRunnerStoreCensus(dataRoot: string): Promise<{
  readonly unfinished: number | null;
  readonly unpaused: number | null;
}> {
  const executionsDir = path.join(dataRoot, 'pipeline-executions');
  try {
    await access(executionsDir);
  } catch (error) {
    const count =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
        ? 0
        : null;
    return { unfinished: count, unpaused: count };
  }
  try {
    const { summaries, unreadableFiles } =
      await listExecutionSummariesForArchival(executionsDir);
    if (unreadableFiles.length > 0) return { unfinished: null, unpaused: null };
    const unfinished = summaries.filter(({ status }) => !FINISHED.has(status));
    return {
      unfinished: unfinished.length,
      unpaused: unfinished.filter(({ status }) => status !== 'paused').length,
    };
  } catch {
    return { unfinished: null, unpaused: null };
  }
}

export function pipelineRunnerRelayExitCode(outcome: {
  readonly end: PipelineRunnerRelayEnd;
  readonly signalled: boolean;
  readonly runningAtSignal: number;
  readonly unfinished: number | null;
  readonly unpaused: number | null;
}): number {
  const codes = PIPELINE_RUNNER_RELAY_EXIT_CODES;
  switch (outcome.end) {
    case 'superseded':
    case 'replaced':
      return codes.fenced;
    case 'expired':
    case 'unauthorized':
      return codes.leaseLapsed;
    case 'stopped':
      break;
  }
  if (
    outcome.signalled &&
    outcome.runningAtSignal > 0 &&
    outcome.unfinished !== null &&
    outcome.unfinished > 0 &&
    outcome.unpaused === 0
  )
    return codes.drained;
  if (outcome.unfinished === null || outcome.unfinished > 0)
    return codes.paused;
  return codes.terminal;
}

export function parsePipelineRunnerActivation(
  text: string,
): CloudRunnerActivation | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = CloudRunnerActivationSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function pipelineRunnerLeaseOf(
  activation: Pick<
    CloudRunnerActivation,
    'leaseEpoch' | 'expiresAt' | 'leaseExpiresAt'
  >,
): PipelineOwnerLease {
  const credentialEnds = Date.parse(activation.expiresAt);
  const leaseEnds =
    activation.leaseExpiresAt === undefined
      ? credentialEnds
      : Date.parse(activation.leaseExpiresAt);
  return {
    leaseEpoch: activation.leaseEpoch,
    expiresAt: Math.min(credentialEnds, leaseEnds),
  };
}

export function pipelineRunnerRelayCaller(
  activation: Pick<CloudRunnerActivation, 'delegationId' | 'leaseEpoch'>,
): CanopyCallerDescriptor {
  return {
    principalId: 'web-core',
    clientInstanceId: `web-core:delegation:${activation.delegationId}:${String(activation.leaseEpoch)}`,
    authorityId: 'web-core',
    interfaceKind: 'worker',
    grants: [
      WORKER_PIPELINE_GRANTS.read,
      WORKER_PIPELINE_GRANTS.write,
      WORKER_PIPELINE_GRANTS.host,
    ],
  };
}

export interface ServePipelineRunnerRelayOptions extends Pick<
  DialPipelineRelayOptions,
  'onConnection'
> {
  readonly runner: PipelineHostModule;
  readonly activation: Pick<
    CloudRunnerActivation,
    'delegationId' | 'leaseEpoch' | 'expiresAt' | 'relay' | 'sessionKey'
  >;
}

export function servePipelineRunnerRelay(
  options: ServePipelineRunnerRelayOptions,
): PipelineRunnerRelay {
  const { runner, activation } = options;
  const { runnerHandlers } = runner;
  if (!runnerHandlers)
    throw new Error('The relay serves a runner built with its operations.');
  const dispatcher = createCanopyDispatcher({
    profile: 'worker',
    definitions: PIPELINE_RUNNER_DEFINITIONS,
    handlers: {
      ...runner.handlers,
      instructions: { ...runner.handlers.instructions, ...runnerHandlers },
    },
  });
  const caller = pipelineRunnerRelayCaller(activation);
  const sessionKey = Buffer.from(activation.sessionKey, 'base64url');
  let supersede: () => void = () => undefined;
  const relay = dialPipelineRelay({
    url: activation.relay.url,
    token: activation.relay.token,
    expiresAt: Date.parse(activation.expiresAt),
    serve: ({ send, onEnded }) =>
      servePipelineRelayLeg({
        dispatcher,
        definitions: PIPELINE_RUNNER_DEFINITIONS,
        caller,
        sessionKey,
        send,
        onEnded,
        onLease: (lease) => {
          if (lease.leaseEpoch < activation.leaseEpoch) return 'refuse';
          runner.supervisor.observeOwnerLease({ kind: 'renewed', lease });
          if (lease.leaseEpoch > activation.leaseEpoch) supersede();
          return undefined;
        },
      }),
    ...(options.onConnection && { onConnection: options.onConnection }),
  });
  supersede = (): void => relay.supersede();
  void relay.ended.then((end) => {
    if (end === 'superseded')
      runner.supervisor.observeOwnerLease({ kind: 'superseded' });
  });
  return relay;
}
