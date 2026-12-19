import {
  CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TRANSFER_QUERY_DEFINITIONS,
  CoreChatTransferListResultSchema,
  type CanopyErrorKind,
} from '@canopy/protocol/canopy-core';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  CloudAccountAccessRead,
  CloudAccountRequest,
  CloudAccountRequestPort,
  CloudAccountRequestRefusal,
  CloudAccountResponse,
} from '@canopy/core-runtime/node/cloud-account/daemon';

/*
 * CAN-9908 / CAN-9199 L2 T1: `core.chat.transfer.list` and `.delete` on the
 * daemon. Cloud only: one request to the paired server's session exports with
 * the daemon's own account (CAN-6997 custody), pinned to the account the
 * desktop names; a guest is refused before any request. Nothing is read from
 * or written to local storage. Every other transfer operation stays in main.
 */

const LIST = 'core.chat.transfer.list';
const DELETE = 'core.chat.transfer.delete';
// The paired private server API, not the brand's desktop namespace.
const SESSION_EXPORTS_PATH = '/api/v1/canopy/session-exports';
// Exact 404 error text returned by DELETE /api/v1/canopy/session-exports/[id].
const SESSION_EXPORT_NOT_FOUND_ERROR = 'Session export not found';
// The server capability main checked before a delete (canopy-server-client).
const SESSION_EXPORTS_CAPABILITY = 'session-exports-v1';
// Delete keys kept in memory; the oldest settled ones are dropped first.
const MAX_DELETE_KEYS = 512;
// Main's Cloud GET: 15 seconds an attempt, two retries on a network failure
// or timeout or 502/503/504, Retry-After honoured up to 5 seconds. Its
// DELETE: 15 seconds, never retried.
const READ_TIMEOUT_MS = 15_000;
const READ_RETRY_MS = [400, 1500];
const MAX_RETRY_AFTER_MS = 5000;

const clip = (value: unknown, max: number): unknown =>
  typeof value === 'string' ? value.slice(0, max) : value;
const isRow = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Caps a Cloud record's texts; the protocol schema refuses any other shape. */
function summary(record: unknown): unknown {
  if (!isRow(record)) return record;
  const repos: unknown = record['repos'];
  return {
    transferId: record['id'],
    title: clip(record['title'], 4096),
    workspaceName: clip(record['workspaceName'], 1024),
    workspaceType: clip(record['workspaceType'], 64),
    repos: !Array.isArray(repos)
      ? repos
      : repos.map((repo: unknown) =>
          !isRow(repo)
            ? repo
            : {
                name: clip(repo['name'], 1024),
                branchName: clip(repo['branchName'], 1024),
                ...(repo['remoteUrl'] != null && {
                  remoteUrl: clip(repo['remoteUrl'], 4096),
                }),
              },
        ),
    sizeBytes: record['sizeBytes'],
    createdAt: clip(record['createdAt'], 64),
    updatedAt: clip(record['updatedAt'], 64),
  };
}

const MESSAGES: Partial<Record<CanopyErrorKind, string>> = {
  unauthenticated: 'Sign in to transfer chat sessions.',
  failed_precondition: 'The signed-in account changed. Try again.',
  permission_denied: 'This account cannot transfer chat sessions.',
  not_found: 'This shared chat session no longer exists.',
  capability_unavailable: 'This cloud does not support chat session transfer.',
};

/** `keyed`: a delete, retried only with its own key. */
function failure(
  kind: CanopyErrorKind,
  delayMs?: number,
  keyed = false,
): CanopyOperationError {
  const retry = kind === 'unavailable' || kind === 'resource_exhausted';
  return new CanopyOperationError({
    kind,
    message:
      MESSAGES[kind] ?? 'Chat sessions in the cloud could not be reached.',
    retry: retry
      ? {
          kind: keyed ? 'same_idempotency_key' : 'same_request',
          ...(delayMs !== undefined && { delayMs: Math.min(delayMs, 60_000) }),
        }
      : { kind: 'never' },
  });
}

const REFUSALS: Partial<
  Record<CloudAccountRequestRefusal['reason'], CanopyErrorKind>
> = {
  signed_out: 'unauthenticated',
  session_expired: 'unauthenticated',
  rejected: 'unauthenticated',
  inactive: 'capability_unavailable',
  no_cloud: 'capability_unavailable',
  stale: 'failed_precondition',
  account_mismatch: 'failed_precondition',
  audience: 'internal',
  path: 'internal',
  invalid_request: 'internal',
  invalid_response: 'internal',
};

/**
 * No reply, a timeout, or 502/503/504: main's Cloud GET retries them, and a
 * delete may have landed.
 */
const RETRYABLE = new WeakSet<CanopyOperationError>();
const retryable = (error: CanopyOperationError): CanopyOperationError => {
  RETRYABLE.add(error);
  return error;
};

type Access = () => Promise<CloudAccountAccessRead>;
type Pinned = { accountId: string; credentialGeneration: number };

/**
 * Custody now, pinned to the account the caller names: a guest, another
 * account or a moved generation refuses before anything is sent.
 */
async function pin(
  requests: CloudAccountRequestPort,
  access: Access,
  context: CanopyHandlerContext,
  keyed: boolean,
): Promise<Pinned> {
  const expectedAccountId = context.metadata.expectedCloudAccountId;
  if (!expectedAccountId)
    throw failure('failed_precondition', undefined, keyed);
  // A guest cannot transfer chat sessions, as in main's session transfer:
  // refused whatever account it names.
  const read = await access().catch(() => null);
  if (read?.kind !== 'ok') throw failure('unavailable', undefined, keyed);
  if (read.guest || !read.hasCredential || read.sessionExpired)
    throw failure('unauthenticated', undefined, keyed);
  const start = await requests.current();
  if (start.kind === 'refused')
    throw failure(REFUSALS[start.reason] ?? 'unavailable', undefined, keyed);
  if (
    start.accountId !== expectedAccountId ||
    read.accountId !== expectedAccountId ||
    read.credentialGeneration !== start.credentialGeneration
  )
    throw failure('failed_precondition', undefined, keyed);
  return {
    accountId: expectedAccountId,
    credentialGeneration: start.credentialGeneration,
  };
}

/** One fenced request for the account the caller names. */
async function send(
  requests: CloudAccountRequestPort,
  access: Access,
  context: CanopyHandlerContext,
  input: Pick<CloudAccountRequest, 'path' | 'method' | 'idempotencyKey'>,
  /** A delete's custody, pinned when its capability was checked. */
  pinned?: Pinned,
): Promise<CloudAccountResponse> {
  const keyed = input.idempotencyKey !== undefined;
  const start = pinned ?? (await pin(requests, access, context, keyed));
  const reply = await requests.request({
    ...input,
    audience: { operation: keyed ? DELETE : LIST, key: context.requestId },
    // A delete runs to its answer, bounded by the timeout: a caller who
    // leaves never turns an unsent DELETE into a doubtful one.
    ...(!keyed && { signal: context.signal }),
    expectedAccountId: start.accountId,
    expectedCredentialGeneration: start.credentialGeneration,
    timeoutMs: READ_TIMEOUT_MS,
    requireValidated401: true,
    ...(keyed && { keepRefusalStatusOnBodyError: true }),
  });
  if (reply.kind === 'refused') {
    // No reply: a write may have reached Cloud (a timeout too).
    if (reply.reason === 'unreachable')
      throw retryable(failure('unavailable', undefined, keyed));
    throw failure(REFUSALS[reply.reason] ?? 'unavailable', undefined, keyed);
  }
  // A read for custody that moved meanwhile is not this account's answer; a
  // write's reply is, since it was sent with the pinned credential.
  const now = await requests.current();
  if (
    !keyed &&
    (now.kind !== 'ready' ||
      now.accountId !== start.accountId ||
      now.credentialGeneration !== start.credentialGeneration)
  )
    throw failure('failed_precondition');
  const { status } = reply;
  if (status === 403) throw failure('permission_denied', undefined, keyed);
  if (status === 400) throw failure('invalid_argument', undefined, keyed);
  if (status === 502 || status === 503 || status === 504)
    throw retryable(failure('unavailable', reply.retryAfterMs, keyed));
  if (status === 429)
    throw failure('resource_exhausted', reply.retryAfterMs, keyed);
  return reply;
}

/** A GET with main's bounded retry; a caller that leaves stops it. */
async function read(
  ...args: Parameters<typeof send>
): Promise<CloudAccountResponse> {
  const signal = args[2].signal;
  for (const wait of READ_RETRY_MS) {
    try {
      return await send(...args);
    } catch (error) {
      if (
        !(error instanceof CanopyOperationError) ||
        !RETRYABLE.has(error) ||
        signal.aborted
      )
        throw error;
      const after = error.payload.retry;
      const ms =
        after.kind !== 'never' && after.delayMs !== undefined
          ? Math.min(after.delayMs, MAX_RETRY_AFTER_MS)
          : wait;
      // A caller that leaves mid-wait gets the attempt's own failure.
      await delay(ms, undefined, { signal }).catch(() => {
        throw error;
      });
    }
  }
  return send(...args);
}

const reused = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'conflict',
    code: 'core.chat.transfer.idempotencyKeyReused',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });

/**
 * Only the session-exports endpoint's own 404, exactly
 * `{"error":"Session export not found"}` with no other field, settles an
 * in-doubt delete; a gateway/proxy 404 (other text, extra fields, HTML or an
 * unreadable body) leaves the first attempt's outcome unknown.
 */
function isSessionExportNotFoundBody(body: unknown): boolean {
  if (!isRow(body)) return false;
  const keys = Reflect.ownKeys(body);
  return (
    keys.length === 1 &&
    keys[0] === 'error' &&
    body['error'] === SESSION_EXPORT_NOT_FOUND_ERROR
  );
}

/**
 * Typed outcome of a custody-fenced capability re-probe:
 * - `confirmed`: an explicit capability list from Cloud was persisted.
 * - `unauthenticated` / `forbidden`: conclusive Cloud auth refusal (no retry).
 * - `stale`: custody moved before or during the probe (failed_precondition).
 * - `unavailable`: offline, storage error, or inconclusive discovery (retry).
 */
export type ChatTransferCapabilityRefreshResult =
  | { readonly kind: 'confirmed' }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'unavailable' };

/** What custody holds for this account, read without a request. */
export interface ChatTransferCapabilities {
  /** The stored account, generation and capabilities; null if unreadable. */
  read(): Promise<{
    readonly accountId: string | null;
    readonly credentialGeneration: number;
    readonly capabilities: readonly string[] | null;
  } | null>;
  /**
   * One live re-probe fenced to the pinned account and credential generation.
   * Refuses `stale` without probing when current custody differs.
   */
  refresh(pinned: {
    readonly accountId: string;
    readonly credentialGeneration: number;
  }): Promise<ChatTransferCapabilityRefreshResult>;
}

/**
 * One key's delete, kept in one bounded record so its binding, doubt and
 * outcome are dropped together. In memory only: Cloud keeps no idempotency
 * record, so a daemon restart forgets a key's doubt (a retry then answers a
 * definite 404 as not_found) and its replay (a retry sends the DELETE again,
 * which Cloud answers 404, as not_found).
 */
interface DeleteRecord {
  /** The named account and transfer the key was first used for. */
  readonly binding: string;
  /** A DELETE was issued under the key: any answer keeps its binding. */
  issued: boolean;
  /** A DELETE under the key may have reached Cloud: a 404 settles it. */
  sent: boolean;
  /** The delete completed: replayed. */
  done: boolean;
  /** The running attempt, joined by a concurrent call. */
  pending: Promise<{ deleted: true }> | undefined;
  /** Calls under the key still running. */
  calls: number;
}

export function createDaemonChatTransferModule(options: {
  readonly requests: CloudAccountRequestPort;
  /** Custody's nonsecret read: the guest refusal. */
  readonly access: Access;
  /** The session-exports capability gate a delete passes before sending. */
  readonly capabilities: ChatTransferCapabilities;
}): RuntimeModule {
  const { requests, access, capabilities } = options;
  // Each key, reserved for the account and transfer it was first used for:
  // a call for anything else conflicts. `sent`: a DELETE under it may have
  // reached Cloud, so a 404 on a retry is that attempt's delete (Cloud keeps
  // no idempotency record); a definite refusal or a 429 never was.
  const records = new Map<string, DeleteRecord>();
  const trim = (): void => {
    for (const [old, entry] of records) {
      if (records.size <= MAX_DELETE_KEYS) return;
      // A running call keeps its key, or a concurrent call could rebind it.
      if (entry.calls === 0) records.delete(old);
    }
  };
  const keep = (id: string, record: DeleteRecord): void => {
    records.delete(id);
    records.set(id, record);
    trim();
  };

  /*
   * CAN-9908: main's delete checked session-exports-v1 first, discovering it
   * live when its cached list lacked it. Here: the list custody holds for
   * this account and generation, else one custody-fenced re-probe; only a
   * probe that confirmed an explicit list without it answers
   * capability_unavailable. Conclusive auth refusals answer unauthenticated /
   * permission_denied (no retry), moved custody answers failed_precondition,
   * and an offline or inconclusive probe answers unavailable (same-key retry).
   * Nothing is sent otherwise.
   */
  async function assertSessionExports(pinned: Pinned): Promise<void> {
    const held = async (): Promise<
      'supported' | 'missing' | 'stale' | 'unavailable'
    > => {
      const read = await capabilities.read().catch(() => null);
      if (!read) return 'unavailable';
      if (
        read.accountId !== pinned.accountId ||
        read.credentialGeneration !== pinned.credentialGeneration
      )
        return 'stale';
      return read.capabilities?.includes(SESSION_EXPORTS_CAPABILITY) === true
        ? 'supported'
        : 'missing';
    };
    const before = await held();
    if (before === 'supported') return;
    if (before === 'stale')
      throw failure('failed_precondition', undefined, true);
    if (before === 'unavailable') throw failure('unavailable', undefined, true);
    const refreshed = await capabilities
      .refresh(pinned)
      .catch(
        (): ChatTransferCapabilityRefreshResult => ({ kind: 'unavailable' }),
      );
    if (refreshed.kind === 'unauthenticated')
      throw failure('unauthenticated', undefined, true);
    if (refreshed.kind === 'forbidden')
      throw failure('permission_denied', undefined, true);
    if (refreshed.kind === 'stale')
      throw failure('failed_precondition', undefined, true);
    const after = await held();
    if (after === 'supported') return;
    if (after === 'stale')
      throw failure('failed_precondition', undefined, true);
    if (after === 'unavailable') throw failure('unavailable', undefined, true);
    throw failure(
      refreshed.kind === 'confirmed' ? 'capability_unavailable' : 'unavailable',
      undefined,
      true,
    );
  }

  async function attempt(
    record: DeleteRecord,
    pinned: Pinned,
    context: CanopyHandlerContext,
    transferId: string,
    idempotencyKey: string,
  ): Promise<{ deleted: true }> {
    await assertSessionExports(pinned);
    record.issued = true;
    const reply = await send(
      requests,
      access,
      context,
      {
        method: 'DELETE',
        path: `${SESSION_EXPORTS_PATH}/${encodeURIComponent(transferId)}`,
        idempotencyKey,
      },
      pinned,
    ).catch((error: unknown) => {
      // No reply, 502/503/504 or a thrown port: it may have landed.
      if (!(error instanceof CanopyOperationError) || RETRYABLE.has(error))
        record.sent = true;
      throw error;
    });
    const { status } = reply;
    if (status === 404) {
      if (!record.sent) throw failure('not_found', undefined, true);
      // Only Cloud's own session-export not-found settles a doubt; a proxy
      // or gateway 404, or one whose body never arrived, leaves it unknown.
      if (isSessionExportNotFoundBody(reply.body)) return { deleted: true };
      throw failure('unavailable', undefined, true);
    }
    // A server error may have deleted it; any other status is a definite
    // refusal and never makes a later 404 a delete.
    if (status >= 500) {
      record.sent = true;
      throw failure('unavailable', undefined, true);
    }
    if (status === 401) throw failure('unauthenticated', undefined, true);
    if (status < 200 || status >= 300)
      throw failure('internal', undefined, true);
    return { deleted: true };
  }
  return defineRuntimeModule({
    name: 'core.chat.transfer',
    plane: 'core',
    definitions: {
      queries: CORE_CHAT_TRANSFER_QUERY_DEFINITIONS,
      instructions: {
        [DELETE]: CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS[DELETE],
      },
      streams: {},
    },
    handlers: {
      queries: {
        [LIST]: async ({ query, cursor, limit }, context) => {
          const search = new URLSearchParams();
          if (limit !== undefined) search.set('limit', String(limit));
          if (cursor) search.set('cursor', cursor);
          if (query) search.set('q', query);
          const reply = await read(requests, access, context, {
            path: search.size
              ? `${SESSION_EXPORTS_PATH}?${search}`
              : SESSION_EXPORTS_PATH,
          });
          // A server without session exports has no such route.
          if (reply.status === 404) throw failure('capability_unavailable');
          if (reply.status !== 200) throw failure('unavailable');
          const body = reply.body;
          if (!isRow(body)) throw failure('internal');
          const rows: unknown = body['data'];
          // The protocol schema bounds ids, counts and sizes.
          const parsed = CoreChatTransferListResultSchema.safeParse({
            transfers: Array.isArray(rows) ? rows.map(summary) : rows,
            nextCursor: body['nextCursor'] || null,
          });
          if (!parsed.success) throw failure('internal');
          return parsed.data;
        },
      },
      instructions: {
        [DELETE]: async ({ transferId, _meta }, context) => {
          const id = `${context.caller.principalId}\0${_meta.idempotencyKey}`;
          const named = context.metadata.expectedCloudAccountId;
          if (!named) throw failure('failed_precondition', undefined, true);
          // The key is reserved for the named account and transfer before
          // any await, so a concurrent or later call under it for anything
          // else conflicts; pin() refuses any other custody.
          const binding = `${named}\0${transferId}`;
          const held = records.get(id);
          if (held && held.binding !== binding) throw reused();
          const record: DeleteRecord = held ?? {
            binding,
            issued: false,
            sent: false,
            done: false,
            pending: undefined,
            calls: 0,
          };
          record.calls += 1;
          keep(id, record);
          try {
            // Custody is pinned before a replay too: another account, or a
            // guest, never reads a delete it did not make.
            const pinned = await pin(requests, access, context, true);
            if (record.done) return { deleted: true as const };
            // A concurrent call under the key joins the running delete.
            record.pending ??= attempt(
              record,
              pinned,
              context,
              transferId,
              _meta.idempotencyKey,
            )
              .then((result) => {
                record.done = true;
                return result;
              })
              .finally(() => {
                record.pending = undefined;
              });
            return await record.pending;
          } catch (error) {
            // Refused before any DELETE went out, with no other call under
            // the key: it is free again (an unsent key binds nothing).
            if (
              record.calls === 1 &&
              !record.issued &&
              !record.done &&
              records.get(id) === record
            )
              records.delete(id);
            throw error;
          } finally {
            record.calls -= 1;
            if (record.calls === 0 && records.size > MAX_DELETE_KEYS) trim();
          }
        },
      },
      streams: {},
    },
  });
}
