import {
  getAppErrorDefinition,
  toAppError,
  type AppErrorCode,
} from '@canopy/protocol/app-errors';
import {
  CoworkFolderMissingSchema,
  readCoworkFolderMissing,
  type CoworkFolderMissing,
} from '@canopy/protocol/canopy-core';
import {
  ARGUMENTS_REFUSED_CODE,
  CHANNEL_UNAVAILABLE_CODE,
  CONTROLLER_REFUSED_CODE,
  REMOTE_FILE_TOO_LARGE_CODE,
  REMOTE_PROTOCOL_MISMATCH_CODE,
  UNKNOWN_METHOD_CODE,
} from '@canopy/protocol/remote-control';
import { classifySystemError } from '@canopy/desktop-shared/node/lib/app-error-classification';
import { z } from 'zod';
import {
  RemoteOperationFailureSchema,
  readRemoteOperationFailure,
  type RemoteOperationFailure,
} from '@canopy/protocol/remote-control';
import type { MessageCodecOptions } from './message-codec';
import type { SecureSession, SessionCloseReason } from './session-manager';

/**
 * Request/response and event messaging over one secure session, with
 * keepalive. Both sides are symmetric peers; which methods each side serves
 * is decided by the host and client services built on top.
 */
const RequestSchema = z.object({
  kind: z.literal('request'),
  id: z.number().int().nonnegative(),
  method: z.string().min(1),
  params: z.unknown(),
});
const SuccessSchema = z.object({
  kind: z.literal('response'),
  id: z.number().int().nonnegative(),
  ok: z.literal(true),
  value: z.unknown(),
});
const FailureSchema = z.object({
  kind: z.literal('response'),
  id: z.number().int().nonnegative(),
  ok: z.literal(false),
  error: z.object({
    message: z.string(),
    code: z.string().optional(),
    coworkFolderMissing: CoworkFolderMissingSchema.optional(),
    operationFailure: RemoteOperationFailureSchema.optional(),
    referenceId: z.unknown().optional(),
  }),
});
const EventSchema = z.object({
  kind: z.literal('event'),
  name: z.string().min(1),
  payload: z.unknown(),
});
const CloseSchema = z.object({
  kind: z.literal('close'),
  reason: z.string(),
});
const SessionMessageSchema = z.union([
  RequestSchema,
  SuccessSchema,
  FailureSchema,
  EventSchema,
  CloseSchema,
]);

export class RpcRemoteError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly coworkFolderMissing?: CoworkFolderMissing,
    readonly operationFailure?: RemoteOperationFailure,
    /** The host's failure reference, unvalidated (CAN-8606). */
    readonly referenceId?: unknown,
  ) {
    super(message);
    this.name = 'RpcRemoteError';
  }
}

/**
 * A host failure whose message is fixed copy, already safe for the paired
 * device. Any other host error reaches the peer as its code and catalog copy.
 * `code` is sent as the RPC error code: a bridged failure's app error code
 * (CAN-8365), or a fixed protocol code.
 */
export class RpcPublicError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly referenceId?: string,
  ) {
    super(message);
    this.name = 'RpcPublicError';
  }
}

export class RpcClosedError extends Error {
  constructor(readonly reason: SessionCloseReason) {
    super('The connection to the other computer closed.');
    this.name = 'RpcClosedError';
  }
}

/**
 * A request handler's result that carries bytes only a still authorized
 * peer may get, such as a chat attachment picture (PM 262). Its reply is
 * revocable: `SecureSession.revokeRevocable` drops it while it waits to be
 * sealed and refuses it afterwards, and `discardUnsent` drops it whatever
 * its size. Every other reply up to 32 KiB is kept, so `pair.revoke`'s still
 * goes out before the ending.
 */
export class RpcDiscardableReply {
  constructor(readonly value: unknown) {}
}

export type RpcRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown>;

export type RpcEventHandler = (name: string, payload: unknown) => void;

export interface RpcPeerOptions {
  onRequest: RpcRequestHandler;
  onEvent: RpcEventHandler;
  keepaliveIntervalMs?: number;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  /** Time left before the request times out, or null for no deadline. */
  remainingMs: number | null;
  /** When the running timer started; its time is spent from here. */
  startedAt: number;
}

const KEEPALIVE_EVENT = 'rpc.keepalive';
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

function errorCode(error: unknown): string | undefined {
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}

/** Protocol errors whose fixed text the peer's controller matches on. */
const FIXED_TEXT_CODES: ReadonlySet<string> = new Set([
  UNKNOWN_METHOD_CODE,
  CHANNEL_UNAVAILABLE_CODE,
  ARGUMENTS_REFUSED_CODE,
  REMOTE_PROTOCOL_MISMATCH_CODE,
  CONTROLLER_REFUSED_CODE,
  REMOTE_FILE_TOO_LARGE_CODE,
]);

/**
 * What the paired device may read. A raw error message can carry host paths or
 * user content, so only fixed text passes; everything else is a code plus the
 * catalog copy local failures show.
 */
function wireError(error: unknown): { message: string; code?: string } {
  let appCode: AppErrorCode = 'app.unexpected';
  try {
    const code = errorCode(error);
    if (
      error instanceof Error &&
      (error instanceof RpcPublicError ||
        (code !== undefined && FIXED_TEXT_CODES.has(code)))
    ) {
      return {
        message: error.message,
        ...(code === undefined ? {} : { code }),
      };
    }
    appCode = toAppError(classifySystemError(error))?.code ?? appCode;
  } catch {
    // A value that throws when read still gets an answer, never its text.
  }
  const { copy } = getAppErrorDefinition(appCode);
  return {
    message: `${copy.title}${copy.description ? ` ${copy.description}` : ''}`,
    code: appCode,
  };
}

export class RpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private lastInboundAt = Date.now();
  private closed = false;
  private readonly closeListeners = new Set<
    (reason: SessionCloseReason) => void
  >();

  constructor(
    readonly session: SecureSession,
    private readonly options: RpcPeerOptions,
  ) {
    session.onMessage((value) => this.handleMessage(value));
    // Runs at once for a session that is already closed.
    session.onClose((reason) => this.handleClosed(reason));
    if (this.closed) return;
    // A suspended session waits for its resume deadline, not the idle
    // timeout; idle time counts again from when it is active.
    session.onStateChange((state) => {
      if (state === 'active') {
        this.lastInboundAt = Date.now();
        for (const [id, pending] of Array.from(this.pending))
          this.startDeadline(id, pending);
      } else {
        // A request held for the resume must not time out here and still
        // run there: its deadline waits too.
        for (const pending of Array.from(this.pending.values()))
          this.pauseDeadline(pending);
      }
    });
    const interval = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;
    const idleTimeout = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.keepalive = setInterval(() => {
      // Paused while suspended or resuming; pending requests stay pending.
      if (this.session.state !== 'active') return;
      const lastActivity = Math.max(
        this.lastInboundAt,
        this.session.lastReceivedAt,
      );
      if (Date.now() - lastActivity > idleTimeout) {
        this.session.close('timeout');
        return;
      }
      this.notify(KEEPALIVE_EVENT, null);
    }, interval);
    this.keepalive.unref?.();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Requests sent and not yet answered. */
  get pendingRequests(): number {
    return this.pending.size;
  }

  onClose(listener: (reason: SessionCloseReason) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  request(
    method: string,
    params: unknown,
    options: { timeoutMs?: number | null } = {},
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new RpcClosedError('closed'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const timeoutMs =
        options.timeoutMs === undefined
          ? (this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
          : options.timeoutMs;
      const pending: PendingRequest = {
        resolve,
        reject,
        timer: null,
        remainingMs: timeoutMs,
        startedAt: Date.now(),
      };
      this.pending.set(id, pending);
      this.startDeadline(id, pending);
      const fail = (error: Error): void => {
        if (pending.timer) clearTimeout(pending.timer);
        this.pending.delete(id);
        reject(error);
      };
      let sent: boolean;
      try {
        sent = this.session.sendMessage({
          kind: 'request',
          id,
          method,
          params,
        });
      } catch (error) {
        // Parameters that cannot be serialized fail only this request.
        fail(error instanceof Error ? error : new Error('Request not sent.'));
        return;
      }
      if (!sent) fail(new RpcClosedError('transport_error'));
    });
  }

  /** Runs a request's deadline, unless its session is not active. */
  private startDeadline(id: number, pending: PendingRequest): void {
    if (
      pending.timer !== null ||
      pending.remainingMs === null ||
      this.session.state !== 'active'
    ) {
      return;
    }
    pending.startedAt = Date.now();
    pending.timer = setTimeout(
      () => {
        if (this.pending.get(id) !== pending) return;
        this.pending.delete(id);
        pending.reject(
          new RpcRemoteError(
            'The other computer took too long to answer.',
            'timeout',
          ),
        );
      },
      Math.max(0, pending.remainingMs),
    );
  }

  private pauseDeadline(pending: PendingRequest): void {
    if (pending.timer === null || pending.remainingMs === null) return;
    clearTimeout(pending.timer);
    pending.timer = null;
    pending.remainingMs -= Date.now() - pending.startedAt;
  }

  /**
   * Fire-and-forget; a payload that cannot be serialized is dropped.
   * `onSerialized` is told the message's serialized size, for diagnostics;
   * `compress: false` sends it uncompressed.
   */
  notify(
    name: string,
    payload: unknown,
    options: Pick<MessageCodecOptions, 'onSerialized' | 'compress'> = {},
  ): boolean {
    if (this.closed) return false;
    try {
      return this.session.sendMessage(
        { kind: 'event', name, payload },
        options,
      );
    } catch {
      return false;
    }
  }

  close(reason: SessionCloseReason = 'closed'): void {
    if (this.closed) return;
    let sentClose = false;
    try {
      sentClose = this.session.sendMessage({ kind: 'close', reason });
    } catch {
      // Closing proceeds regardless.
    }
    // A suspended host session holds the close for the controller's resume.
    this.session.closeAfterDelivery(reason, { inBandCloseSent: sentClose });
  }

  private handleMessage(value: unknown): void {
    this.lastInboundAt = Date.now();
    const parsed = SessionMessageSchema.safeParse(value);
    if (!parsed.success) {
      this.session.close('protocol_error');
      return;
    }
    const message = parsed.data;
    switch (message.kind) {
      case 'request':
        void this.serve(message.id, message.method, message.params);
        return;
      case 'response': {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (pending.timer) clearTimeout(pending.timer);
        if (message.ok) {
          pending.resolve(message.value);
        } else {
          pending.reject(
            Object.assign(
              new RpcRemoteError(
                message.error.message,
                message.error.code,
                message.error.coworkFolderMissing,
                message.error.operationFailure,
                message.error.referenceId,
              ),
              message.error.coworkFolderMissing,
            ),
          );
        }
        return;
      }
      case 'event':
        if (message.name === KEEPALIVE_EVENT) return;
        this.options.onEvent(message.name, message.payload);
        return;
      case 'close':
        this.session.close('peer_closed');
        return;
    }
  }

  private async serve(
    id: number,
    method: string,
    params: unknown,
  ): Promise<void> {
    try {
      const result = await this.options.onRequest(method, params);
      const discardable = result instanceof RpcDiscardableReply;
      const value = discardable ? result.value : result;
      this.session.sendMessage(
        { kind: 'response', id, ok: true, value },
        { keepOnDiscard: !discardable, revocable: discardable },
      );
    } catch (error) {
      const coworkFolderMissing = readCoworkFolderMissing(error);
      const operationFailure = readRemoteOperationFailure(error);
      this.session.sendMessage(
        {
          kind: 'response',
          id,
          ok: false,
          error: {
            ...wireError(error),
            ...(coworkFolderMissing ? { coworkFolderMissing } : {}),
            ...(operationFailure ? { operationFailure } : {}),
            ...(error instanceof RpcPublicError &&
            error.referenceId !== undefined
              ? { referenceId: error.referenceId }
              : {}),
          },
        },
        { keepOnDiscard: true },
      );
    }
  }

  private handleClosed(reason: SessionCloseReason): void {
    if (this.closed) return;
    this.closed = true;
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    for (const pending of Array.from(this.pending.values())) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new RpcClosedError(reason));
    }
    this.pending.clear();
    for (const listener of Array.from(this.closeListeners)) listener(reason);
    this.closeListeners.clear();
  }
}
