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

export type SkillHostMethod = SkillHostRequest['method'];
export type SkillHostParams<M extends SkillHostMethod> = Extract<
  SkillHostRequest,
  { method: M }
>['params'];
export type SkillHostRefusalReason = Extract<
  SkillHostReply,
  { ok: false }
>['reason'];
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
export const SKILL_HOST_PUBLISH_APPROVAL_MAX_TIMEOUT_MS = 120_000;
export const SKILL_HOST_MAX_PENDING = 64;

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
  readonly lose: (cause: 'expired' | 'unavailable') => void;
}

function refused(kind: CanopyErrorKind): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'Skill host unavailable',
    code: 'core.catalog.skillHost.unavailable',
    retry: { kind: 'never' },
  });
}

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

function noPrototypeName(value: unknown): boolean {
  if (typeof value === 'string') return value !== '__proto__';
  if (typeof value !== 'object' || value === null) return true;
  return Object.values(value).every(noPrototypeName);
}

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
    if (!entry || entry.responder !== bound)
      throw refused('failed_precondition');
    if (reply.method !== entry.method) throw refused('invalid_argument');
    pending.delete(key);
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
