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
  CORE_AGENT_SIGN_IN_HOST_ERROR_CODE,
  CORE_AGENT_SIGN_IN_HOST_GRANT,
  SIGN_IN_TERMINAL_TTL_MS,
  WORKER_AGENT_SIGN_IN_HOST_PENDING_MAX,
  WorkerAgentSignInHostReplySchema,
  WorkerAgentSignInHostRequestSchema,
  type CanopyErrorKind,
  type CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS,
  type CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS,
  type WorkerAgentSignInHostReply,
  type WorkerAgentSignInHostRequest,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9909: the daemon end of the sign-in host channel, with the MCP proxy
 * host channel's rules (mcp-proxy-host-channel.ts). The daemon asks the owner
 * (Electron main), over `core.agent.signInHost.requests`, to launch, verify
 * or cancel a sign-in attempt, and the owner answers each request with
 * `core.agent.signInHost.respond`. Both are core-plane operations, so each
 * handler sees the real caller and the lease the transport admitted: only
 * the launching desktop's proven owner (or proven leased peer) holding
 * `core.agent.signInHost.owner` reaches them, under a live lease. One
 * responder at a time, bound to that client instance and lease, never taken
 * over; the lease ending releases it. A launch or verify whose reply is lost after it was sent
 * settles `outcomeUnknown`: never retried here, and never read as success.
 */

export type SignInHostMethod = WorkerAgentSignInHostRequest['method'];
export type SignInHostParams<M extends SignInHostMethod> = Extract<
  WorkerAgentSignInHostRequest,
  { method: M }
>['params'];
export type SignInHostSuccess<M extends SignInHostMethod> = Extract<
  WorkerAgentSignInHostReply,
  { method: M; ok: true }
>;
export type SignInHostOutcome<M extends SignInHostMethod> =
  | SignInHostSuccess<M>
  | {
      readonly ok: false;
      /**
       * `unavailable`: never delivered, so nothing ran in the owner.
       * `notStaged`/`denied`/`expired`: the owner refused and did nothing.
       * `outcomeUnknown`: delivered, then the reply was lost.
       */
      readonly reason:
        | 'unavailable'
        | 'notStaged'
        | 'denied'
        | 'expired'
        | 'invalid'
        | 'outcomeUnknown';
    };

type StreamDefinitions = typeof CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS;
type InstructionDefinitions =
  typeof CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS;
type RequestSink = Parameters<
  CanopyDispatcherStreamHandlerMap<StreamDefinitions>['core.agent.signInHost.requests']
>[2];

/** A cancel is short; a launch or verify waits as long as its attempt does. */
export const SIGN_IN_HOST_CANCEL_TIMEOUT_MS = 15_000;

export interface SignInHostSendOptions {
  readonly signInRunId: string;
  readonly timeoutMs: number;
  /** Present only for a terminal launch. Stop revokes input before the exit grace. */
  readonly terminal?: {
    readonly windowMs: number;
    readonly live: () => boolean;
  };
  readonly signal?: AbortSignal;
}

export interface SignInHostChannel {
  readonly handlers: {
    readonly streams: CanopyDispatcherStreamHandlerMap<StreamDefinitions>;
    readonly instructions: CanopyDispatcherInstructionHandlerMap<InstructionDefinitions>;
  };
  /** Whether an owner is subscribed now. */
  responding(): boolean;
  send<M extends SignInHostMethod>(
    method: M,
    params: SignInHostParams<M>,
    options: SignInHostSendOptions,
  ): Promise<SignInHostOutcome<M>>;
  /** The transport ended this lease: a responder bound under it goes. */
  leaseEnded(leaseId: string): void;
  close(): void;
}

export interface SignInHostChannelOptions {
  readonly now?: () => number;
  readonly maxPending?: number;
}

interface Responder {
  readonly clientInstanceId: string;
  readonly leaseId: string;
  readonly sink: RequestSink;
}

interface Pending {
  readonly terminal?: {
    readonly live: () => boolean;
    readonly expiresAtMs: number;
    lastSequence: number;
  };
  readonly method: SignInHostMethod;
  readonly signInRunId: string;
  readonly responder: Responder;
  readonly deadlineAtMs: number;
  readonly settle: (reply: WorkerAgentSignInHostReply) => void;
  readonly lose: () => void;
}

function refused(kind: CanopyErrorKind): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'Sign-in host unavailable',
    code: CORE_AGENT_SIGN_IN_HOST_ERROR_CODE,
    retry: { kind: 'never' },
  });
}

/**
 * True for the launching desktop's proven owner, or its proven leased peer,
 * holding the sign-in host grant (the MCP proxy host channel's rule).
 */
export function isProvenSignInHostPeer(context: CanopyHandlerContext): boolean {
  const { caller } = context;
  const provenPrincipal =
    caller.principalId === CANOPY_DAEMON_OWNER_PRINCIPAL_ID ||
    (caller.principalId === CANOPY_DAEMON_LEASED_PRINCIPAL_ID &&
      caller.dispatchTagPrincipal === DESKTOP_DISPATCH_TAG_PRINCIPAL);
  return (
    provenPrincipal &&
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes(CORE_AGENT_SIGN_IN_HOST_GRANT)
  );
}

/** The live lease the transport admitted this call under; else refused. */
function provenLeaseOf(context: CanopyHandlerContext): string {
  const { lease } = context;
  if (!lease || !isProvenSignInHostPeer(context))
    throw refused('permission_denied');
  return lease.leaseId;
}

/** A successful reply to `method`, narrowed without a cast. */
function isSuccessFor<M extends SignInHostMethod>(
  reply: WorkerAgentSignInHostReply,
  method: M,
): reply is SignInHostSuccess<M> {
  return reply.ok && reply.method === method;
}

export function createSignInHostChannel(
  options: SignInHostChannelOptions = {},
): SignInHostChannel {
  const now = options.now ?? Date.now;
  const maxPending =
    options.maxPending ?? WORKER_AGENT_SIGN_IN_HOST_PENDING_MAX;
  const pending = new Map<number, Pending>();
  let responder: Responder | null = null;
  let nextRequestId = 0;
  let closed = false;

  const release = (bound: Responder): void => {
    if (responder !== bound) return;
    responder = null;
    for (const [key, entry] of Array.from(pending))
      if (entry.responder === bound) {
        pending.delete(key);
        entry.lose();
      }
  };

  const open = (
    _params: unknown,
    context: CanopyHandlerContext,
    sink: RequestSink,
  ): Promise<() => void> => {
    const leaseId = provenLeaseOf(context);
    if (closed) throw refused('unavailable');
    if (responder) throw refused('failed_precondition');
    const bound: Responder = {
      clientInstanceId: context.caller.clientInstanceId,
      leaseId,
      sink,
    };
    responder = bound;
    return Promise.resolve(() => release(bound));
  };

  const owner = (context: CanopyHandlerContext): Responder => {
    const leaseId = provenLeaseOf(context);
    const bound = responder;
    if (
      !bound ||
      bound.leaseId !== leaseId ||
      bound.clientInstanceId !== context.caller.clientInstanceId
    )
      throw refused('permission_denied');
    return bound;
  };

  // The pending launch pins both the exact subscription and the incarnation
  // of the attempt. A later subscriber cannot inherit its input cursor.
  const admit = (
    {
      signInRunId,
      launchRequestId,
      sequence,
      reference,
      expiresAtMs,
    }: {
      signInRunId: string;
      launchRequestId: number;
      sequence: number;
      reference: string;
      expiresAtMs: number;
    },
    context: CanopyHandlerContext,
  ): Promise<{ reference: string }> => {
    const bound = owner(context);
    const launch = pending.get(launchRequestId);
    const terminal = launch?.terminal;
    if (
      !terminal ||
      launch?.method !== 'launch' ||
      launch.responder !== bound ||
      launch.signInRunId !== signInRunId ||
      !terminal.live() ||
      context.signal.aborted ||
      sequence <= terminal.lastSequence
    )
      return Promise.reject(refused('failed_precondition'));
    const time = now();
    if (
      time >= terminal.expiresAtMs ||
      time >= expiresAtMs ||
      expiresAtMs > time + SIGN_IN_TERMINAL_TTL_MS
    )
      return Promise.reject(refused('deadline_exceeded'));
    terminal.lastSequence = sequence;
    return Promise.resolve({ reference });
  };

  const respond = (
    params: { readonly reply: unknown },
    context: CanopyHandlerContext,
  ): Promise<Record<string, never>> => {
    const bound = owner(context);
    const decoded = WorkerAgentSignInHostReplySchema.safeParse(params.reply);
    if (!decoded.success) throw refused('invalid_argument');
    const reply = decoded.data;
    const entry = pending.get(reply.requestId);
    // Late, duplicate or unknown: nothing is waiting for it.
    if (!entry || entry.responder !== bound)
      throw refused('failed_precondition');
    // The method and attempt were pinned when the request went out.
    if (
      reply.method !== entry.method ||
      reply.signInRunId !== entry.signInRunId
    )
      throw refused('invalid_argument');
    pending.delete(reply.requestId);
    if (now() >= entry.deadlineAtMs) {
      entry.lose();
      throw refused('deadline_exceeded');
    }
    entry.settle(reply);
    return Promise.resolve({});
  };

  const send = <M extends SignInHostMethod>(
    method: M,
    params: SignInHostParams<M>,
    sendOptions: SignInHostSendOptions,
  ): Promise<SignInHostOutcome<M>> => {
    const bound = responder;
    const { signal } = sendOptions;
    const notSent = Promise.resolve({
      ok: false as const,
      reason: 'unavailable' as const,
    });
    if (closed || !bound || signal?.aborted || pending.size >= maxPending)
      return notSent;
    if ((bound.sink.buffered?.() ?? 0) >= maxPending) return notSent;
    const timeoutMs = Math.max(0, sendOptions.timeoutMs);
    const requestId = ++nextRequestId;
    const deadlineAtMs = now() + timeoutMs;
    const item = WorkerAgentSignInHostRequestSchema.safeParse({
      signInRunId: sendOptions.signInRunId,
      requestId,
      deadlineAtMs,
      method,
      params,
    });
    if (!item.success) return Promise.resolve({ ok: false, reason: 'invalid' });
    let emitted: unknown = null;
    try {
      emitted = bound.sink.emit(item.data);
    } catch {
      emitted = null;
    }
    // Never delivered: nothing ran in the owner, whatever the method.
    if (emitted === null) return notSent;
    return new Promise<SignInHostOutcome<M>>((resolve) => {
      let done = false;
      const finish = (outcome: SignInHostOutcome<M>): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', lose);
        pending.delete(requestId);
        resolve(outcome);
      };
      // Once sent, what the owner did is unknown without its reply.
      function lose(): void {
        finish({ ok: false, reason: 'outcomeUnknown' });
      }
      const timer = setTimeout(lose, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', lose, { once: true });
      pending.set(requestId, {
        method,
        signInRunId: sendOptions.signInRunId,
        responder: bound,
        ...(sendOptions.terminal && {
          terminal: {
            live: sendOptions.terminal.live,
            expiresAtMs:
              deadlineAtMs - timeoutMs + sendOptions.terminal.windowMs,
            lastSequence: 0,
          },
        }),
        deadlineAtMs,
        lose,
        settle: (reply) => {
          if (isSuccessFor(reply, method)) {
            finish(reply);
            return;
          }
          // `respond` refuses a reply for another method before settling.
          if (reply.ok) {
            lose();
            return;
          }
          // The owner did nothing; `unavailable` from it means the same.
          finish({
            ok: false,
            reason: reply.reason === 'unavailable' ? 'denied' : reply.reason,
          });
        },
      });
      if (responder !== bound) lose();
    });
  };

  const end = (bound: Responder): void => {
    release(bound);
    bound.sink.end('error', refused('unavailable').payload);
  };

  return {
    handlers: {
      streams: { 'core.agent.signInHost.requests': open },
      instructions: {
        'core.agent.signInHost.respond': respond,
        'core.agent.signInHost.write': admit,
        'core.agent.signInHost.resize': admit,
      },
    },
    responding: () => !closed && responder !== null,
    send,
    leaseEnded(leaseId) {
      const bound = responder;
      if (!bound || bound.leaseId !== leaseId) return;
      end(bound);
    },
    close() {
      closed = true;
      const bound = responder;
      if (bound) end(bound);
    },
  };
}
