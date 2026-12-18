import {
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
  CloudAccountRequest,
  CloudAccountRequestPort,
  CloudAccountRequestRefusal,
  CloudAccountResponse,
} from '@canopy/core-runtime/node/cloud-account/daemon';

/*
 * CAN-9199 L2 T1: `core.chat.transfer.list` on the daemon. Cloud only: one
 * request to the paired server's session exports with the daemon's own
 * account (CAN-6997 custody), pinned to the account the desktop names.
 * Nothing is read from or written to local storage. Every other transfer
 * operation stays in Electron main.
 */

const LIST = 'core.chat.transfer.list';
// The paired private server API, not the brand's desktop namespace.
const SESSION_EXPORTS_PATH = '/api/v1/canopy/session-exports';
// Main's Cloud GET: 15 seconds an attempt, two retries on a network failure
// or timeout or 502/503/504, Retry-After honoured up to 5 seconds.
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

function failure(
  kind: CanopyErrorKind,
  delayMs?: number,
): CanopyOperationError {
  const retry = kind === 'unavailable' || kind === 'resource_exhausted';
  return new CanopyOperationError({
    kind,
    message:
      MESSAGES[kind] ?? 'Chat sessions in the cloud could not be reached.',
    retry: retry
      ? {
          kind: 'same_request',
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

/** Failures main's Cloud GET retries: no reply, a timeout, or 502/503/504. */
const RETRYABLE = new WeakSet<CanopyOperationError>();
const retryable = (error: CanopyOperationError): CanopyOperationError => {
  RETRYABLE.add(error);
  return error;
};

/** One fenced GET for the account the caller names. */
async function get(
  requests: CloudAccountRequestPort,
  context: CanopyHandlerContext,
  input: Pick<CloudAccountRequest, 'path'>,
): Promise<CloudAccountResponse> {
  const expectedAccountId = context.metadata.expectedCloudAccountId;
  if (!expectedAccountId) throw failure('failed_precondition');
  const start = await requests.current();
  if (start.kind === 'refused')
    throw failure(REFUSALS[start.reason] ?? 'unavailable');
  if (start.accountId !== expectedAccountId)
    throw failure('failed_precondition');
  const reply = await requests.request({
    ...input,
    audience: { operation: LIST, key: context.requestId },
    signal: context.signal,
    expectedAccountId,
    expectedCredentialGeneration: start.credentialGeneration,
    timeoutMs: READ_TIMEOUT_MS,
    requireValidated401: true,
  });
  if (reply.kind === 'refused') {
    if (reply.reason === 'unreachable') throw retryable(failure('unavailable'));
    throw failure(REFUSALS[reply.reason] ?? 'unavailable');
  }
  // A reply for custody that moved meanwhile is not this account's answer.
  const now = await requests.current();
  if (
    now.kind !== 'ready' ||
    now.accountId !== expectedAccountId ||
    now.credentialGeneration !== start.credentialGeneration
  )
    throw failure('failed_precondition');
  const { status } = reply;
  if (status === 403) throw failure('permission_denied');
  if (status === 400) throw failure('invalid_argument');
  if (status === 502 || status === 503 || status === 504)
    throw retryable(failure('unavailable', reply.retryAfterMs));
  if (status === 429) throw failure('resource_exhausted', reply.retryAfterMs);
  return reply;
}

/** A GET with main's bounded retry; a caller that leaves stops it. */
async function read(
  ...args: Parameters<typeof get>
): Promise<CloudAccountResponse> {
  const signal = args[1].signal;
  for (const wait of READ_RETRY_MS) {
    try {
      return await get(...args);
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
  return get(...args);
}

export function createDaemonChatTransferModule(options: {
  readonly requests: CloudAccountRequestPort;
}): RuntimeModule {
  const { requests } = options;
  return defineRuntimeModule({
    name: 'core.chat.transfer',
    plane: 'core',
    definitions: {
      queries: CORE_CHAT_TRANSFER_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        [LIST]: async ({ query, cursor, limit }, context) => {
          const search = new URLSearchParams();
          if (limit !== undefined) search.set('limit', String(limit));
          if (cursor) search.set('cursor', cursor);
          if (query) search.set('q', query);
          const reply = await read(requests, context, {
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
      instructions: {},
      streams: {},
    },
  });
}
