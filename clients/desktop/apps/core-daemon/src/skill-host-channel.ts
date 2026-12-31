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
  SkillHostReplySchema,
  SkillHostRequestSchema,
  type CanopyErrorKind,
  type CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS,
  type SkillHostReply,
  type SkillHostRequest,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9911 PR3a-2b: the daemon end of the skill host channel. The daemon
 * asks Electron main, over `core.catalog.skillHost.requests`, for the store
 * facts and ledger writes main still owns, and main answers each with
 * `core.catalog.skillHost.respond`. UNROUTED: nothing calls this factory,
 * no module composes its handlers and no principal holds the peer grant.
 * Only the launching desktop's proven main connection, under a live lease
 * the transport admitted, may bind; one responder at a time, never taken
 * over. A mutation whose reply is lost after it was sent settles as
 * `outcomeUnknown`: never retried here, and never read as rolled back.
 */

export type SkillHostMethod = SkillHostRequest['method'];
export type SkillHostParams<M extends SkillHostMethod> = Extract<
  SkillHostRequest,
  { method: M }
>['params'];
export type SkillHostRefusalReason = Extract<
  SkillHostReply,
  { ok: false }
>['reason'];
/** Main's answer itself on success, which carries `result`; else a reason. */
export type SkillHostOutcome<M extends SkillHostMethod> =
  | Extract<SkillHostReply, { method: M; ok: true }>
  | { readonly ok: false; readonly reason: SkillHostRefusalReason };

type StreamDefinitions = typeof CORE_CATALOG_SKILL_HOST_STREAM_DEFINITIONS;
type InstructionDefinitions =
  typeof CORE_CATALOG_SKILL_HOST_INSTRUCTION_DEFINITIONS;
type RequestSink = Parameters<
  CanopyDispatcherStreamHandlerMap<StreamDefinitions>['core.catalog.skillHost.requests']
>[2];

export const SKILL_HOST_PEER_GRANT = 'core.catalog.skillHost.peer';
export const SKILL_HOST_DEFAULT_TIMEOUT_MS = 30_000;
/**
 * `approvePackagePublish` alone may wait longer: main rechecks the share
 * within a Collection import's 120 s check budget (CAN-9911). Its caller
 * passes a timeout derived from its own deadline; every other method keeps
 * the 30 s ceiling.
 */
export const SKILL_HOST_PUBLISH_APPROVAL_MAX_TIMEOUT_MS = 120_000;
export const SKILL_HOST_MAX_PENDING = 64;

/** Methods that only read main's state; every other method writes. */
const READ_METHODS: ReadonlySet<SkillHostMethod> = new Set([
  'skillResourceContextEnabled',
  'skillContextSnapshot',
  'assertSkillContextSnapshot',
  'assertStoredSkillContext',
  'getSharedSkillInstallIds',
  'prepareSkillUninstall',
  'hasSkillInstallReceipt',
  'planSkillInstallOriginCopy',
  'skillOriginBinding',
  'skillOriginSnapshot',
  'fetchRiskAssessment',
  'getSharedSkill',
  'getPublicSkillShareSnapshot',
  'getPublicCollectionShareSnapshot',
  'isInstalledSkillSourceId',
]);

export interface SkillHostSendOptions {
  /** The daemon operation the request serves; with the request id, its key. */
  readonly parentId: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface SkillHostChannel {
  readonly handlers: {
    readonly streams: CanopyDispatcherStreamHandlerMap<StreamDefinitions>;
    readonly instructions: CanopyDispatcherInstructionHandlerMap<InstructionDefinitions>;
  };
  send<M extends SkillHostMethod>(
    method: M,
    params: SkillHostParams<M>,
    options: SkillHostSendOptions,
  ): Promise<SkillHostOutcome<M>>;
  /** The transport ended this lease: a responder bound under it goes. */
  leaseEnded(leaseId: string): void;
  close(): void;
}

export interface SkillHostChannelOptions {
  readonly now?: () => number;
  readonly maxPending?: number;
}

interface Responder {
  readonly clientInstanceId: string;
  readonly leaseId: string;
  readonly sink: RequestSink;
}

interface Pending {
  readonly method: SkillHostMethod;
  readonly responder: Responder;
  readonly deadlineAtMs: number;
  readonly settle: (reply: SkillHostReply) => void;
  /** Settles a request whose reply will never arrive. */
  readonly lose: (cause: 'expired' | 'unavailable') => void;
}

/** Fixed text and no retry, as both definitions declare. */
function refused(kind: CanopyErrorKind): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'Skill host unavailable',
    code: 'core.catalog.skillHost.unavailable',
    retry: { kind: 'never' },
  });
}

/** True for the launching desktop's proven owner or proven leased desktop peer. */
export function isProvenSkillHostPeer(context: CanopyHandlerContext): boolean {
  const { caller } = context;
  const provenPrincipal =
    caller.principalId === CANOPY_DAEMON_OWNER_PRINCIPAL_ID ||
    (caller.principalId === CANOPY_DAEMON_LEASED_PRINCIPAL_ID &&
      caller.dispatchTagPrincipal === DESKTOP_DISPATCH_TAG_PRINCIPAL);
  return (
    provenPrincipal &&
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes(SKILL_HOST_PEER_GRANT)
  );
}

/** The launching desktop's proven main connection, under an admitted lease. */
function provenLeaseOf(context: CanopyHandlerContext): string {
  const { lease } = context;
  if (!lease || !isProvenSkillHostPeer(context))
    throw refused('permission_denied');
  return lease.leaseId;
}

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Every record in a reply is a plain object or array with no own key that
 * reaches a prototype. A JSON `__proto__` key that a parser turned into a
 * prototype shows up here as a foreign prototype.
 */
function plainTree(value: unknown, depth = 0): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (depth > 32) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype && proto !== Array.prototype)
    return false;
  return Reflect.ownKeys(value).every(
    (key) =>
      typeof key === 'string' &&
      !PROTOTYPE_KEYS.has(key) &&
      plainTree(Reflect.get(value, key), depth + 1),
  );
}

/** No string sent is `__proto__`, which a reply's record could not key. */
function noPrototypeName(value: unknown): boolean {
  if (typeof value === 'string') return value !== '__proto__';
  if (typeof value !== 'object' || value === null) return true;
  return Object.values(value).every(noPrototypeName);
}

/**
 * A reply as it arrives: plain records only, then the wire schema. Null when
 * either refuses it. Through the dispatcher, `respond` sees params its schema
 * already decoded, so a record's `__proto__` key is gone before this runs; a
 * raw pre-decode screen waits for the transport hook PR3c composes with the
 * channel. Until then `send` never asks for a `__proto__` name, so a dropped
 * key never stands for a requested entry.
 */
export function screenSkillHostReply(reply: unknown): SkillHostReply | null {
  if (!plainTree(reply)) return null;
  const decoded = SkillHostReplySchema.safeParse(reply);
  return decoded.success ? decoded.data : null;
}

function isSuccessFor<M extends SkillHostMethod>(
  reply: SkillHostReply,
  method: M,
): reply is Extract<SkillHostReply, { method: M; ok: true }> {
  return reply.ok && reply.method === method;
}

export function createSkillHostChannel(
  options: SkillHostChannelOptions = {},
): SkillHostChannel {
  const now = options.now ?? Date.now;
  const maxPending = options.maxPending ?? SKILL_HOST_MAX_PENDING;
  const pending = new Map<string, Pending>();
  let responder: Responder | null = null;
  let nextRequestId = 0;
  let closed = false;

  const keyOf = (parentId: number, requestId: number): string =>
    `${String(parentId)}:${String(requestId)}`;

  /** Unbinds `bound` and loses everything it was asked. */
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
    const reply = screenSkillHostReply(params.reply);
    if (!reply) throw refused('invalid_argument');
    const key = keyOf(reply.parentId, reply.requestId);
    const entry = pending.get(key);
    // Late, duplicate or unknown: nothing is waiting for it.
    if (!entry || entry.responder !== bound)
      throw refused('failed_precondition');
    // The method was pinned when the request went out.
    if (reply.method !== entry.method) throw refused('invalid_argument');
    pending.delete(key);
    // Past its deadline, a reply that beat the timer still settles nothing.
    if (now() >= entry.deadlineAtMs) {
      entry.lose('expired');
      throw refused('deadline_exceeded');
    }
    entry.settle(reply);
    return Promise.resolve({});
  };

  const send = <M extends SkillHostMethod>(
    method: M,
    params: SkillHostParams<M>,
    sendOptions: SkillHostSendOptions,
  ): Promise<SkillHostOutcome<M>> => {
    const bound = responder;
    const { signal } = sendOptions;
    if (closed || !bound || signal?.aborted || pending.size >= maxPending)
      return Promise.resolve({ ok: false, reason: 'unavailable' });
    if ((bound.sink.buffered?.() ?? 0) >= maxPending)
      return Promise.resolve({ ok: false, reason: 'unavailable' });
    const ceiling =
      method === 'approvePackagePublish'
        ? SKILL_HOST_PUBLISH_APPROVAL_MAX_TIMEOUT_MS
        : SKILL_HOST_DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.max(
      0,
      Math.min(sendOptions.timeoutMs ?? SKILL_HOST_DEFAULT_TIMEOUT_MS, ceiling),
    );
    const requestId = ++nextRequestId;
    const deadlineAtMs = now() + timeoutMs;
    const item = SkillHostRequestSchema.safeParse({
      parentId: sendOptions.parentId,
      requestId,
      deadlineAtMs,
      method,
      params,
    });
    // Nothing that fails the wire contract leaves the daemon, nor a name a
    // reply's record would key: zod drops a `__proto__` key silently.
    if (!item.success || !noPrototypeName(params))
      return Promise.resolve({ ok: false, reason: 'invalid' });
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
    return new Promise<SkillHostOutcome<M>>((resolve) => {
      let done = false;
      const finish = (outcome: SkillHostOutcome<M>): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        pending.delete(key);
        resolve(outcome);
      };
      // Once sent, a write's effect is unknown without its reply.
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
        settle: (reply) => {
          if (isSuccessFor(reply, method)) finish(reply);
          else
            finish({ ok: false, reason: reply.ok ? 'failed' : reply.reason });
        },
      });
      // Sent, but its responder went while the item was emitted.
      if (responder !== bound) lose('unavailable');
    });
  };

  return {
    handlers: {
      streams: { 'core.catalog.skillHost.requests': open },
      instructions: { 'core.catalog.skillHost.respond': respond },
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
