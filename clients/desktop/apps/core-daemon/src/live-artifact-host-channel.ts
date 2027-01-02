import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
  CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
} from '@canopy/core-runtime';
import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  LIVE_ARTIFACT_HOST_ERROR_CODES,
  LIVE_ARTIFACT_HOST_PEER_GRANT,
  LiveArtifactHostReplySchema,
  LiveArtifactHostRequestSchema,
  type CORE_LIVE_ARTIFACT_HOST_INSTRUCTION_DEFINITIONS,
  type CORE_LIVE_ARTIFACT_HOST_STREAM_DEFINITIONS,
  type CanopyErrorKind,
  type LiveArtifactHostReply,
  type LiveArtifactHostRequest,
} from '@canopy/protocol/canopy-core';

type Success = Extract<LiveArtifactHostReply, { ok: true }>;
type Question =
  | Pick<
      Extract<LiveArtifactHostRequest, { method: 'portReserved' }>,
      'method' | 'params'
    >
  | Pick<
      Extract<LiveArtifactHostRequest, { method: 'listeners' }>,
      'method' | 'params'
    >
  | Pick<
      Extract<LiveArtifactHostRequest, { method: 'relayDevice' }>,
      'method' | 'params'
    >;

export interface LiveArtifactHostQuestions {
  portReserved(port: number, signal?: AbortSignal): Promise<boolean>;
  listeners(
    port: number,
    signal?: AbortSignal,
  ): Promise<{
    readonly reserved: boolean;
    readonly processIds: readonly number[];
  }>;
  relayDeviceId(): Promise<string>;
}

type StreamDefinitions = typeof CORE_LIVE_ARTIFACT_HOST_STREAM_DEFINITIONS;
type RespondDefinitions = Pick<
  typeof CORE_LIVE_ARTIFACT_HOST_INSTRUCTION_DEFINITIONS,
  'core.liveArtifactHost.respond'
>;
type RequestSink = Parameters<
  CanopyDispatcherStreamHandlerMap<StreamDefinitions>['core.liveArtifactHost.requests']
>[2];

export const LIVE_ARTIFACT_HOST_TIMEOUT_MS = 5_000;
export const LIVE_ARTIFACT_HOST_MAX_PENDING = 512;

export interface LiveArtifactHostChannel {
  readonly handlers: {
    readonly streams: CanopyDispatcherStreamHandlerMap<StreamDefinitions>;
    readonly instructions: CanopyDispatcherInstructionHandlerMap<RespondDefinitions>;
  };
  readonly attached: () => boolean;
  readonly questions: LiveArtifactHostQuestions;
  leaseEnded(leaseId: string): void;
  close(): void;
}

export interface LiveArtifactHostChannelOptions {
  readonly onAttached: () => void;
  readonly onDetached: () => void;
  readonly now?: () => number;
  readonly maxPending?: number;
  readonly timeoutMs?: number;
}

interface Responder {
  readonly clientInstanceId: string;
  readonly leaseId: string;
  readonly sink: RequestSink;
}

interface Pending {
  readonly method: LiveArtifactHostRequest['method'];
  readonly responder: Responder;
  readonly deadlineAtMs: number;
  readonly settle: (reply: Success | null) => void;
}

export function liveArtifactHostRefusal(
  kind: CanopyErrorKind,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'Live artifacts are unavailable.',
    code: LIVE_ARTIFACT_HOST_ERROR_CODES.unavailable,
    retry: { kind: 'never' },
  });
}

function isProvenPeer(context: CanopyHandlerContext): boolean {
  const { caller } = context;
  return (
    (caller.principalId === CANOPY_DAEMON_OWNER_PRINCIPAL_ID ||
      (caller.principalId === CANOPY_DAEMON_LEASED_PRINCIPAL_ID &&
        caller.dispatchTagPrincipal === DESKTOP_DISPATCH_TAG_PRINCIPAL)) &&
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes(LIVE_ARTIFACT_HOST_PEER_GRANT)
  );
}

export function requireLiveArtifactPeer(context: CanopyHandlerContext): string {
  const { lease } = context;
  if (!lease || !isProvenPeer(context))
    throw liveArtifactHostRefusal('permission_denied');
  return lease.leaseId;
}

export function createLiveArtifactHostChannel(
  options: LiveArtifactHostChannelOptions,
): LiveArtifactHostChannel {
  const now = options.now ?? Date.now;
  const maxPending = options.maxPending ?? LIVE_ARTIFACT_HOST_MAX_PENDING;
  const timeoutMs = options.timeoutMs ?? LIVE_ARTIFACT_HOST_TIMEOUT_MS;
  const pending = new Map<number, Pending>();
  let responder: Responder | null = null;
  let nextRequestId = 0;
  let closed = false;

  const release = (bound: Responder): void => {
    if (responder !== bound) return;
    responder = null;
    for (const entry of Array.from(pending.values()))
      if (entry.responder === bound) entry.settle(null);
    options.onDetached();
  };

  const ask = (question: Question, signal?: AbortSignal): Promise<Success> => {
    const bound = responder;
    if (
      closed ||
      !bound ||
      signal?.aborted === true ||
      pending.size >= maxPending
    )
      return Promise.reject(liveArtifactHostRefusal('unavailable'));
    const requestId = ++nextRequestId;
    const deadlineAtMs = now() + timeoutMs;
    const item = LiveArtifactHostRequestSchema.safeParse({
      requestId,
      deadlineAtMs,
      ...question,
    });
    if (!item.success)
      return Promise.reject(liveArtifactHostRefusal('invalid_argument'));
    return new Promise<Success>((resolve, reject) => {
      const settle = (reply: Success | null): void => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (reply === null) reject(liveArtifactHostRefusal('unavailable'));
        else resolve(reply);
      };
      const onAbort = (): void => settle(null);
      const timer = setTimeout(onAbort, timeoutMs);
      timer.unref?.();
      pending.set(requestId, {
        method: question.method,
        responder: bound,
        deadlineAtMs,
        settle,
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      let emitted: unknown = null;
      try {
        emitted = bound.sink.emit(item.data);
      } catch {
        emitted = null;
      }
      if (emitted === null) settle(null);
    });
  };

  return {
    attached: () => responder !== null && !closed,
    questions: {
      portReserved: async (port, signal) => {
        const reply = await ask(
          { method: 'portReserved', params: { port } },
          signal,
        );
        if (reply.method !== 'portReserved')
          throw liveArtifactHostRefusal('unavailable');
        return reply.result.reserved;
      },
      listeners: async (port, signal) => {
        const reply = await ask(
          { method: 'listeners', params: { port } },
          signal,
        );
        if (reply.method !== 'listeners')
          throw liveArtifactHostRefusal('unavailable');
        return reply.result;
      },
      relayDeviceId: async () => {
        const reply = await ask({ method: 'relayDevice', params: {} });
        if (reply.method !== 'relayDevice')
          throw liveArtifactHostRefusal('unavailable');
        return reply.result.deviceId;
      },
    },
    handlers: {
      streams: {
        'core.liveArtifactHost.requests': (_params, context, sink) => {
          const leaseId = requireLiveArtifactPeer(context);
          if (closed) throw liveArtifactHostRefusal('unavailable');
          if (responder) throw liveArtifactHostRefusal('failed_precondition');
          const bound: Responder = {
            clientInstanceId: context.caller.clientInstanceId,
            leaseId,
            sink,
          };
          responder = bound;
          queueMicrotask(() => {
            if (responder === bound) options.onAttached();
          });
          return Promise.resolve(() => release(bound));
        },
      },
      instructions: {
        'core.liveArtifactHost.respond': ({ reply: raw }, context) => {
          const leaseId = requireLiveArtifactPeer(context);
          const bound = responder;
          if (
            !bound ||
            bound.leaseId !== leaseId ||
            bound.clientInstanceId !== context.caller.clientInstanceId
          )
            throw liveArtifactHostRefusal('permission_denied');
          const decoded = LiveArtifactHostReplySchema.safeParse(raw);
          if (!decoded.success)
            throw liveArtifactHostRefusal('invalid_argument');
          const reply = decoded.data;
          const entry = pending.get(reply.requestId);
          if (!entry || entry.responder !== bound)
            throw liveArtifactHostRefusal('failed_precondition');
          if (reply.method !== entry.method)
            throw liveArtifactHostRefusal('invalid_argument');
          entry.settle(reply.ok && now() < entry.deadlineAtMs ? reply : null);
          return Promise.resolve({});
        },
      },
    },
    leaseEnded(leaseId) {
      const bound = responder;
      if (!bound || bound.leaseId !== leaseId) return;
      release(bound);
      bound.sink.end('error', liveArtifactHostRefusal('unavailable').payload);
    },
    close() {
      closed = true;
      const bound = responder;
      if (!bound) return;
      release(bound);
      bound.sink.end('error', liveArtifactHostRefusal('unavailable').payload);
    },
  };
}
