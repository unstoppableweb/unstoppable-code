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
  MCP_PROXY_HOST_PEER_GRANT,
  McpProxyHostReplySchema,
  McpProxyHostRequestSchema,
  type CanopyErrorKind,
  type CORE_CATALOG_MCP_PROXY_HOST_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_MCP_PROXY_HOST_STREAM_DEFINITIONS,
  type McpProxyHostReply,
  type McpProxyHostRequest,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9911: the daemon end of the MCP proxy host channel, with the skill host
 * channel's rules (skill-host-channel.ts). The daemon asks Electron main, over
 * `core.catalog.mcpServer.proxyHost.requests`, to check, prefer or bind a
 * port on the loopback listener main still runs, and main answers each with
 * `core.catalog.mcpServer.proxyHost.respond`. Only the launching desktop's
 * proven main connection, under a live lease the transport admitted, may
 * bind; one responder at a time, never taken over. A request that changes
 * the listener and whose reply is lost after it was sent settles as
 * `outcomeUnknown`: never retried here, and never read as rolled back.
 */

export type McpProxyHostMethod = McpProxyHostRequest['method'];
export type McpProxyHostParams<M extends McpProxyHostMethod> = Extract<
  McpProxyHostRequest,
  { method: M }
>['params'];
/** Main's answer on success; `respond` pinned its method to the request's. */
export type McpProxyHostSuccess = Extract<McpProxyHostReply, { ok: true }>;
export type McpProxyHostOutcome =
  | McpProxyHostSuccess
  | {
      readonly ok: false;
      readonly reason: 'portInUse' | 'failed';
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'unavailable'
        | 'expired'
        | 'denied'
        | 'invalid'
        | 'outcomeUnknown';
    };

type StreamDefinitions = typeof CORE_CATALOG_MCP_PROXY_HOST_STREAM_DEFINITIONS;
type InstructionDefinitions =
  typeof CORE_CATALOG_MCP_PROXY_HOST_INSTRUCTION_DEFINITIONS;
type RequestSink = Parameters<
  CanopyDispatcherStreamHandlerMap<StreamDefinitions>['core.catalog.mcpServer.proxyHost.requests']
>[2];

export const MCP_PROXY_HOST_DEFAULT_TIMEOUT_MS = 15_000;
export const MCP_PROXY_HOST_MAX_PENDING = 16;

/** Only a port check leaves main's listener as it was. */
const READ_METHODS: ReadonlySet<McpProxyHostMethod> = new Set(['checkPort']);

export interface McpProxyHostSendOptions {
  /** The daemon operation the request serves; with the request id, its key. */
  readonly parentId: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface McpProxyHostChannel {
  readonly handlers: {
    readonly streams: CanopyDispatcherStreamHandlerMap<StreamDefinitions>;
    readonly instructions: CanopyDispatcherInstructionHandlerMap<InstructionDefinitions>;
  };
  send<M extends McpProxyHostMethod>(
    method: M,
    params: McpProxyHostParams<M>,
    options: McpProxyHostSendOptions,
  ): Promise<McpProxyHostOutcome>;
  /** The transport ended this lease: a responder bound under it goes. */
  leaseEnded(leaseId: string): void;
  close(): void;
}

export interface McpProxyHostChannelOptions {
  readonly now?: () => number;
  readonly maxPending?: number;
}

interface Responder {
  readonly clientInstanceId: string;
  readonly leaseId: string;
  readonly sink: RequestSink;
}

interface Pending {
  readonly method: McpProxyHostMethod;
  readonly responder: Responder;
  readonly deadlineAtMs: number;
  readonly settle: (reply: McpProxyHostReply) => void;
  readonly lose: (cause: 'expired' | 'unavailable') => void;
}

/** Fixed text and no retry, as both definitions declare. */
function refused(kind: CanopyErrorKind): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'MCP proxy host unavailable',
    code: 'core.catalog.mcpServer.proxyHost.unavailable',
    retry: { kind: 'never' },
  });
}

/** True for the launching desktop's proven owner or proven leased desktop peer. */
export function isProvenMcpProxyHostPeer(
  context: CanopyHandlerContext,
): boolean {
  const { caller } = context;
  const provenPrincipal =
    caller.principalId === CANOPY_DAEMON_OWNER_PRINCIPAL_ID ||
    (caller.principalId === CANOPY_DAEMON_LEASED_PRINCIPAL_ID &&
      caller.dispatchTagPrincipal === DESKTOP_DISPATCH_TAG_PRINCIPAL);
  return (
    provenPrincipal &&
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes(MCP_PROXY_HOST_PEER_GRANT)
  );
}

function provenLeaseOf(context: CanopyHandlerContext): string {
  const { lease } = context;
  if (!lease || !isProvenMcpProxyHostPeer(context))
    throw refused('permission_denied');
  return lease.leaseId;
}

export function createMcpProxyHostChannel(
  options: McpProxyHostChannelOptions = {},
): McpProxyHostChannel {
  const now = options.now ?? Date.now;
  const maxPending = options.maxPending ?? MCP_PROXY_HOST_MAX_PENDING;
  const pending = new Map<string, Pending>();
  let responder: Responder | null = null;
  let nextRequestId = 0;
  let closed = false;

  const keyOf = (parentId: number, requestId: number): string =>
    `${String(parentId)}:${String(requestId)}`;

  const release = (bound: Responder): void => {
    if (responder !== bound) return;
    responder = null;
    for (const [key, entry] of Array.from(pending))
      if (entry.responder === bound) {
        pending.delete(key);
        entry.lose('unavailable');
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

  const respond = (
    params: { readonly reply: unknown },
    context: CanopyHandlerContext,
  ): Promise<Record<string, never>> => {
    const leaseId = provenLeaseOf(context);
    const bound = responder;
    if (
      !bound ||
      bound.leaseId !== leaseId ||
      bound.clientInstanceId !== context.caller.clientInstanceId
    )
      throw refused('permission_denied');
    const decoded = McpProxyHostReplySchema.safeParse(params.reply);
    if (!decoded.success) throw refused('invalid_argument');
    const reply = decoded.data;
    const key = keyOf(reply.parentId, reply.requestId);
    const entry = pending.get(key);
    // Late, duplicate or unknown: nothing is waiting for it.
    if (!entry || entry.responder !== bound)
      throw refused('failed_precondition');
    // The method was pinned when the request went out.
    if (reply.method !== entry.method) throw refused('invalid_argument');
    pending.delete(key);
    if (now() >= entry.deadlineAtMs) {
      entry.lose('expired');
      throw refused('deadline_exceeded');
    }
    entry.settle(reply);
    return Promise.resolve({});
  };

  const send = <M extends McpProxyHostMethod>(
    method: M,
    params: McpProxyHostParams<M>,
    sendOptions: McpProxyHostSendOptions,
  ): Promise<McpProxyHostOutcome> => {
    const bound = responder;
    const { signal } = sendOptions;
    if (closed || !bound || signal?.aborted || pending.size >= maxPending)
      return Promise.resolve({ ok: false, reason: 'unavailable' });
    if ((bound.sink.buffered?.() ?? 0) >= maxPending)
      return Promise.resolve({ ok: false, reason: 'unavailable' });
    const timeoutMs = Math.max(
      0,
      Math.min(
        sendOptions.timeoutMs ?? MCP_PROXY_HOST_DEFAULT_TIMEOUT_MS,
        MCP_PROXY_HOST_DEFAULT_TIMEOUT_MS,
      ),
    );
    const requestId = ++nextRequestId;
    const deadlineAtMs = now() + timeoutMs;
    const item = McpProxyHostRequestSchema.safeParse({
      parentId: sendOptions.parentId,
      requestId,
      deadlineAtMs,
      method,
      params,
    });
    if (!item.success) return Promise.resolve({ ok: false, reason: 'invalid' });
    const key = keyOf(sendOptions.parentId, requestId);
    const writes = !READ_METHODS.has(method);
    let emitted: unknown = null;
    try {
      emitted = bound.sink.emit(item.data);
    } catch {
      emitted = null;
    }
    // Never delivered: nothing ran in main, whatever the method.
    if (emitted === null)
      return Promise.resolve({ ok: false, reason: 'unavailable' });
    return new Promise<McpProxyHostOutcome>((resolve) => {
      let done = false;
      const finish = (outcome: McpProxyHostOutcome): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        pending.delete(key);
        resolve(outcome);
      };
      // Once sent, a listener change's effect is unknown without its reply.
      const lose = (cause: 'expired' | 'unavailable'): void =>
        finish({ ok: false, reason: writes ? 'outcomeUnknown' : cause });
      const onAbort = (): void => lose('unavailable');
      const timer = setTimeout(() => lose('expired'), timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(key, {
        method,
        responder: bound,
        deadlineAtMs,
        lose,
        settle: finish,
      });
      if (responder !== bound) lose('unavailable');
    });
  };

  return {
    handlers: {
      streams: { 'core.catalog.mcpServer.proxyHost.requests': open },
      instructions: { 'core.catalog.mcpServer.proxyHost.respond': respond },
    },
    send,
    leaseEnded(leaseId) {
      const bound = responder;
      if (!bound || bound.leaseId !== leaseId) return;
      release(bound);
      bound.sink.end('error', refused('unavailable').payload);
    },
    close() {
      closed = true;
      const bound = responder;
      if (!bound) return;
      release(bound);
      bound.sink.end('error', refused('unavailable').payload);
    },
  };
}
