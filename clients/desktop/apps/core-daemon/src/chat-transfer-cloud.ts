import { inferDaemonLegacyExecutionHarness } from './chat-host-ports';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import type { SessionExportUploadMetadata } from '@canopy/protocol/session-exports';
import type { DaemonSessionTransfers } from './chat-transfer-sessions';
import { packSession } from './chat-transfer-history';
import {
  archiveHash,
  openTransfer,
  transferRefusal,
} from './chat-transfer-archive';
import {
  CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TRANSFER_QUERY_DEFINITIONS,
  CoreChatTransferListResultSchema,
  CoreChatTransferExportResultSchema,
  CoreChatTransferImportResultSchema,
  CoreChatTransferImportInspectResultSchema,
  CoreChatTransferImportDiscardResultSchema,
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

const LIST = 'core.chat.transfer.list';
const DELETE = 'core.chat.transfer.delete';
const SESSION_EXPORTS_PATH = '/api/v1/canopy/session-exports';
const SESSION_EXPORT_NOT_FOUND_ERROR = 'Session export not found';
const SESSION_EXPORTS_CAPABILITY = 'session-exports-v1';
const MAX_DELETE_KEYS = 512;
const READ_TIMEOUT_MS = 15_000;
const READ_RETRY_MS = [400, 1500];
const MAX_RETRY_AFTER_MS = 5000;

const clip = (value: unknown, max: number): unknown =>
  typeof value === 'string' ? value.slice(0, max) : value;
const TITLE_MAX = 4096;
const NAME_MAX = 1024;
const isRow = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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

export function bundleError(
  error: unknown,
  keyed: boolean,
): CanopyOperationError {
  if (!(error instanceof CanopyOperationError))
    return transferRefusal(
      'The session could not be transferred. Check the project and try again.',
    );
  const { kind, retry, code, message } = error.payload;
  if (
    code === 'core.chat.scopeReadOnly' ||
    code === 'core.chat.transfer.failed'
  )
    return error;
  const nested = code !== undefined;
  const retryable =
    retry.kind === 'same_idempotency_key' || retry.kind === 'same_request';
  if (!nested && !retryable) return error;
  if (!nested && !keyed) return failure(kind);
  return new CanopyOperationError({
    kind,
    ...(nested && { code: 'core.chat.transfer.failed' }),
    message: nested
      ? 'The session could not be transferred. Check the project and try again.'
      : message,
    details: {
      ...(nested && { cause: code }),
      ...(retryable && keyed && { retryWith: 'new_idempotency_key' }),
    },
    retry:
      retry.kind === 'after_refresh'
        ? retry
        : retryable && !keyed
          ? { kind: 'same_request' }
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

const RETRYABLE = new WeakSet<CanopyOperationError>();
const retryable = (error: CanopyOperationError): CanopyOperationError => {
  RETRYABLE.add(error);
  return error;
};

type Access = () => Promise<CloudAccountAccessRead>;
type Pinned = { accountId: string; credentialGeneration: number };

async function pin(
  requests: CloudAccountRequestPort,
  access: Access,
  context: CanopyHandlerContext,
  keyed: boolean,
): Promise<Pinned> {
  const expectedAccountId = context.metadata.expectedCloudAccountId;
  if (!expectedAccountId)
    throw failure('failed_precondition', undefined, keyed);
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

async function send(
  requests: CloudAccountRequestPort,
  access: Access,
  context: CanopyHandlerContext,
  input: Pick<CloudAccountRequest, 'path' | 'method' | 'idempotencyKey'>,
  pinned?: Pinned,
): Promise<CloudAccountResponse> {
  const keyed = input.idempotencyKey !== undefined;
  const start = pinned ?? (await pin(requests, access, context, keyed));
  const reply = await requests.request({
    ...input,
    audience: { operation: keyed ? DELETE : LIST, key: context.requestId },
    ...(!keyed && { signal: context.signal }),
    expectedAccountId: start.accountId,
    expectedCredentialGeneration: start.credentialGeneration,
    timeoutMs: READ_TIMEOUT_MS,
    requireValidated401: true,
    ...(keyed && { keepRefusalStatusOnBodyError: true }),
  });
  if (reply.kind === 'refused') {
    if (reply.reason === 'unreachable')
      throw retryable(failure('unavailable', undefined, keyed));
    throw failure(REFUSALS[reply.reason] ?? 'unavailable', undefined, keyed);
  }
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

function isSessionExportNotFoundBody(body: unknown): boolean {
  if (!isRow(body)) return false;
  const keys = Reflect.ownKeys(body);
  return (
    keys.length === 1 &&
    keys[0] === 'error' &&
    body['error'] === SESSION_EXPORT_NOT_FOUND_ERROR
  );
}

export type ChatTransferCapabilityRefreshResult =
  | { readonly kind: 'confirmed' }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'unavailable' };

export interface ChatTransferCapabilities {
  read(): Promise<{
    readonly accountId: string | null;
    readonly credentialGeneration: number;
    readonly capabilities: readonly string[] | null;
  } | null>;
  refresh(pinned: {
    readonly accountId: string;
    readonly credentialGeneration: number;
  }): Promise<ChatTransferCapabilityRefreshResult>;
}

interface DeleteRecord {
  readonly binding: string;
  issued: boolean;
  sent: boolean;
  done: boolean;
  pending: Promise<{ deleted: true }> | undefined;
  calls: number;
}

export function createDaemonChatTransferModule(options: {
  readonly sessions?: DaemonSessionTransfers;
  readonly requests: CloudAccountRequestPort;
  readonly access: Access;
  readonly capabilities: ChatTransferCapabilities;
}): RuntimeModule {
  const { requests, access, capabilities } = options;
  const records = new Map<string, DeleteRecord>();
  const trim = (): void => {
    for (const [old, entry] of records) {
      if (records.size <= MAX_DELETE_KEYS) return;
      if (entry.calls === 0) records.delete(old);
    }
  };
  const keep = (id: string, record: DeleteRecord): void => {
    records.delete(id);
    records.set(id, record);
    trim();
  };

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
      .catch((): ChatTransferCapabilityRefreshResult => ({
        kind: 'unavailable',
      }));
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
      if (!(error instanceof CanopyOperationError) || RETRYABLE.has(error))
        record.sent = true;
      throw error;
    });
    const { status } = reply;
    if (status === 404) {
      if (!record.sent) throw failure('not_found', undefined, true);
      if (isSessionExportNotFoundBody(reply.body)) return { deleted: true };
      throw failure('unavailable', undefined, true);
    }
    if (status >= 500) {
      record.sent = true;
      throw failure('unavailable', undefined, true);
    }
    if (status === 401) throw failure('unauthenticated', undefined, true);
    if (status < 200 || status >= 300)
      throw failure('internal', undefined, true);
    return { deleted: true };
  }
  let staged:
    | { account: string; transferId: string; bytes: Buffer }
    | undefined;
  const keyed = new KeyedOutcomes<unknown>({ reusedError: reused });
  let tail = Promise.resolve();
  function serialized<T>(run: () => Promise<T>): Promise<T> {
    const outcome = tail.then(run);
    tail = outcome.then(
      () => undefined,
      () => undefined,
    );
    return outcome;
  }
  async function runBundle<T>(
    context: CanopyHandlerContext,
    operation: string,
    params: object & { _meta?: object },
    result: { parse(value: unknown): T },
    run: (owner: Pinned) => Promise<T>,
  ): Promise<T> {
    const { _meta, ...input } = params;
    const key =
      _meta &&
      'idempotencyKey' in _meta &&
      typeof _meta.idempotencyKey === 'string'
        ? _meta.idempotencyKey
        : undefined;
    const owner = await pin(requests, access, context, key !== undefined);
    const start = (): Promise<T> =>
      serialized(async () => {
        context.signal.throwIfAborted();
        await confirm(owner, context);
        try {
          return result.parse(await run(owner));
        } catch (error) {
          throw bundleError(error, key !== undefined);
        }
      });
    if (!key) return start();
    return result.parse(
      await keyed.run(
        { ...context, metadata: { ...context.metadata, idempotencyKey: key } },
        { operation, account: owner.accountId, input },
        start,
      ),
    );
  }
  async function confirm(
    owner: Pinned,
    context: CanopyHandlerContext,
  ): Promise<void> {
    const now = await pin(
      requests,
      access,
      context,
      context.metadata.idempotencyKey !== undefined,
    );
    if (
      now.accountId !== owner.accountId ||
      now.credentialGeneration !== owner.credentialGeneration
    )
      throw failure('failed_precondition');
  }
  function sessions(): DaemonSessionTransfers {
    if (!options.sessions) throw failure('capability_unavailable');
    return options.sessions;
  }
  async function requestArchive(
    context: CanopyHandlerContext,
    owner: Pinned,
    input: Pick<
      CloudAccountRequest,
      'method' | 'path' | 'sessionArchive' | 'idempotencyKey'
    >,
  ): Promise<unknown> {
    const write = input.method === 'POST';
    const response = await requests.request({
      ...input,
      audience: {
        operation: write
          ? 'core.chat.transfer.export'
          : 'core.chat.transfer.import.inspect',
        key: context.requestId,
      },
      expectedAccountId: owner.accountId,
      expectedCredentialGeneration: owner.credentialGeneration,
      requireValidated401: true,
      timeoutMs: 120_000,
      ...(!write && { signal: context.signal }),
    });
    if (response.kind === 'refused')
      throw failure(
        REFUSALS[response.reason] ?? 'unavailable',
        undefined,
        write,
      );
    await confirm(owner, context);
    if (response.status === 404) throw failure('not_found');
    if (response.status === 403) throw failure('permission_denied');
    if (response.status === 401) throw failure('unauthenticated');
    if (response.status < 200 || response.status >= 300)
      throw failure('unavailable', undefined, write);
    return response.body;
  }
  return defineRuntimeModule({
    name: 'core.chat.transfer',
    plane: 'core',
    definitions: {
      queries: CORE_CHAT_TRANSFER_QUERY_DEFINITIONS,
      instructions: CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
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
          if (reply.status === 404) throw failure('capability_unavailable');
          if (reply.status !== 200) throw failure('unavailable');
          const body = reply.body;
          if (!isRow(body)) throw failure('internal');
          const rows: unknown = body['data'];
          const parsed = CoreChatTransferListResultSchema.safeParse({
            transfers: Array.isArray(rows) ? rows.map(summary) : rows,
            nextCursor: body['nextCursor'] || null,
          });
          if (!parsed.success) throw failure('internal');
          return parsed.data;
        },
      },
      instructions: {
        'core.chat.transfer.export': (params, context) =>
          runBundle(
            context,
            'export',
            params,
            CoreChatTransferExportResultSchema,
            async (owner) => {
              await assertSessionExports(owner);
              const { bundle, warnings } = await sessions().capture(
                params,
                context,
              );
              const { manifest } = bundle;
              const bytes = await packSession(
                bundle,
                warnings,
                inferDaemonLegacyExecutionHarness,
              );
              const title = manifest.tab.title.slice(0, TITLE_MAX);
              const metadata: SessionExportUploadMetadata = {
                title,
                workspaceName: manifest.source.workspaceName.slice(0, NAME_MAX),
                workspaceType: manifest.workspaceType,
                manifestVersion: 1,
                appVersion: manifest.appVersion,
                sourceChatId: manifest.source.chatId,
                repos: manifest.repos.map(
                  ({ name, branchName, remoteUrl }) => ({
                    name: name.slice(0, NAME_MAX),
                    branchName: branchName.slice(0, NAME_MAX),
                    ...(remoteUrl && {
                      remoteUrl: remoteUrl.slice(0, TITLE_MAX),
                    }),
                  }),
                ),
                ...(manifest.claudeSession && {
                  claudeSessionId: manifest.claudeSession.sessionId,
                }),
                ...(manifest.codexThread && {
                  codexThreadId: manifest.codexThread.threadId,
                }),
                contentHash: archiveHash(bytes),
              };
              const body = await requestArchive(context, owner, {
                path: SESSION_EXPORTS_PATH,
                method: 'POST',
                idempotencyKey: params._meta.idempotencyKey,
                sessionArchive: { metadata: JSON.stringify(metadata), bytes },
              });
              if (
                !isRow(body) ||
                !isValidId(body.id) ||
                body.sizeBytes !== bytes.length
              )
                throw failure('internal');
              return {
                transferId: body.id,
                title,
                sizeBytes: bytes.length,
                warnings,
              };
            },
          ),
        'core.chat.transfer.import.inspect': (params, context) =>
          runBundle(
            context,
            'inspect',
            params,
            CoreChatTransferImportInspectResultSchema,
            async (owner) => {
              await assertSessionExports(owner);
              const { transferId, workspaceId } = params;
              if (!isValidId(transferId)) throw failure('invalid_argument');
              const path = SESSION_EXPORTS_PATH + '/' + transferId;
              const detail = await requestArchive(context, owner, {
                method: 'GET',
                path,
              });
              if (
                !isRow(detail) ||
                detail.id !== transferId ||
                typeof detail.contentHash !== 'string' ||
                typeof detail.sizeBytes !== 'number' ||
                detail.sizeBytes <= 0 ||
                detail.sizeBytes > 32 * 1024 * 1024
              )
                throw transferRefusal('Invalid session export metadata.');
              const bytes = await requestArchive(context, owner, {
                method: 'GET',
                path: path + '/bundle',
                sessionArchive: 'download',
              });
              if (
                !Buffer.isBuffer(bytes) ||
                bytes.length !== detail.sizeBytes ||
                archiveHash(bytes) !== detail.contentHash
              )
                throw transferRefusal(
                  'The session archive failed its integrity check.',
                );
              const bundle = await openTransfer(
                bytes,
                inferDaemonLegacyExecutionHarness,
              );
              const inspected = CoreChatTransferImportInspectResultSchema.parse(
                await sessions().inspect(
                  bundle,
                  workspaceId,
                  transferId,
                  context,
                ),
              );
              await confirm(owner, context);
              staged = { account: owner.accountId, transferId, bytes };
              return inspected;
            },
          ),
        'core.chat.transfer.import': (params, context) =>
          runBundle(
            context,
            'import',
            params,
            CoreChatTransferImportResultSchema,
            async (owner) => {
              const held = staged;
              if (
                !held ||
                held.transferId !== params.transferId ||
                held.account !== owner.accountId
              )
                throw transferRefusal(
                  'Choose this session again before importing it.',
                );
              const bundle = await openTransfer(
                held.bytes,
                inferDaemonLegacyExecutionHarness,
              );
              const imported = await sessions().install(
                bundle,
                params,
                context,
                () => confirm(owner, context),
              );
              if (!imported.stagingRetained) staged = undefined;
              return imported;
            },
          ),
        'core.chat.transfer.import.discard': (params, context) =>
          runBundle(
            context,
            'discard',
            params,
            CoreChatTransferImportDiscardResultSchema,
            (owner) => {
              if (
                staged?.account === owner.accountId &&
                staged.transferId === params.transferId
              )
                staged = undefined;
              return Promise.resolve({ discarded: true as const });
            },
          ),
        [DELETE]: async ({ transferId, _meta }, context) => {
          const id = `${context.caller.principalId}\0${_meta.idempotencyKey}`;
          const named = context.metadata.expectedCloudAccountId;
          if (!named) throw failure('failed_precondition', undefined, true);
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
            const pinned = await pin(requests, access, context, true);
            if (record.done) return { deleted: true as const };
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
