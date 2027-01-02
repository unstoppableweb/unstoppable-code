import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  LEDGER_ENTRY_GET_SCHEMA_REVISION,
  LEDGER_ENTRY_TYPES,
  LEDGER_GRANTS,
  LEDGER_LIMITS,
  LEDGER_STATUSES,
  LedgerEntryTypeSchema,
  LedgerStatusSchema,
  LedgerUuidSchema,
  LedgerAddEntryParamsSchema,
  LedgerEntriesSearchParamsSchema,
  LedgerEntryGetParamsSchema,
  LedgerErrorDetailsSchema,
  LedgerOwnersListParamsSchema,
  LedgerRequestKeySchema,
  LedgerUpdateEntryParamsSchema,
  LedgerGlobalOwnerSchema,
  isSameLedgerGlobalOwner,
  type CanopyCallerDescriptor,
  type LedgerAuthorDetails,
  type LedgerContainer,
  type LedgerEntriesSearchParams,
  type LedgerEntriesSearchResult,
} from '@canopy/protocol/canopy-core';
import {
  LEDGER_FEED_AUDIENCES,
  LEDGER_FEED_PERIODS,
  isLedgerTaskViewScope,
  ledgerViewScopeKey,
  type LedgerFeedPage,
  type LedgerFeedWorkPage,
  type LedgerGlobalViewScope,
  type LedgerTaskViewScope,
  type LedgerViewChange,
  type LedgerViewChangedEvent,
  type LedgerViewEntry,
  type LedgerViewOwnerPage,
  type LedgerViewReceipt,
  type LedgerViewResult,
  type LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getFeatureFlagService } from '../feature-flags';
import { LEDGER_USER_ACTOR_DISPLAY_NAME } from '../ledger/actor-directory';
import {
  getLedgerCallerBindingRegistry,
  type LedgerCallerBindingRegistration,
} from '@canopy/core-runtime/node/ledger/caller-bindings';
import {
  onLedgerEntryChanged,
  onLedgerSyncChanged,
} from '@canopy/core-runtime/node/ledger/change-events';
import { readLedgerGlobalAccountId } from '../ledger/core-ledger-adapter';
import {
  getLedgerScopeOnDaemon,
  LEDGER_FEED_ON_DAEMON,
} from '../ledger/daemon-ledger-lifecycle-route';
import { ledgerDatabaseMayExist } from '../ledger/lifecycle';
import { resolveLedgerContainerCreatedAt } from '../ledger/scope-bindings';
import {
  ledgerContainerForViewScope,
  ledgerViewScopeForContainer,
} from '../ledger/view-scope';
import { isRecord } from '../lib/type-guards';
import { validateId } from '../lib/validation';
import { sendToAllWindows } from '../lib/window-send';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

const USER_BINDING_TTL_MS = 60_000;
export const LEDGER_CHANGE_BROADCAST_INTERVAL_MS = 100;

const USER_AUTHOR_DETAILS: LedgerAuthorDetails = {
  harness: null,
  model: null,
  thinkingEffort: null,
  mode: null,
  pipelineExecutionId: null,
  settingsRevision: null,
  unavailableReason: 'not_applicable',
};

const EMPTY_SEARCH_RESULT: LedgerEntriesSearchResult = {
  entries: [],
  nextCursor: null,
  hasMore: false,
  watermark: '0',
  actors: [],
};

function isLedgerFlagEnabled(): boolean {
  try {
    return getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key,
    );
  } catch {
    return false;
  }
}

async function archivedContainerCreatedAt(
  container: LedgerContainer,
): Promise<string | null> {
  if (!(await ledgerDatabaseMayExist())) return null;
  const scope = await getLedgerScopeOnDaemon({ kind: 'archived', container });
  return scope?.containerCreatedAt ?? null;
}

type ScopeResolution =
  | {
      readonly kind: 'ready';
      readonly scope: LedgerViewScope;
      readonly container: LedgerContainer;
      readonly containerCreatedAt: string;
    }
  | { readonly kind: 'empty' }
  | { readonly kind: 'done'; readonly result: LedgerViewResult<never> };

function invalidRequest(message: string): LedgerViewResult<never> {
  return { status: 'error', reason: 'INVALID_INPUT', message };
}

const LedgerGlobalViewScopeSchema = z.strictObject({
  kind: z.literal('global'),
  owner: LedgerGlobalOwnerSchema,
  ledgerId: LedgerUuidSchema,
});

function readViewScope(value: unknown): LedgerViewScope | null {
  if (!isRecord(value)) return null;
  if ('kind' in value) {
    const global = LedgerGlobalViewScopeSchema.safeParse(value);
    return global.success ? global.data : null;
  }
  const { projectId, worktreeId } = value;
  try {
    validateId(projectId, 'project ID');
    validateId(worktreeId, 'worktree ID');
  } catch {
    return null;
  }
  return { projectId, worktreeId };
}

async function resolveScope(
  value: unknown,
  options: { readonly creates: boolean } = { creates: false },
): Promise<ScopeResolution> {
  const scope = readViewScope(value);
  if (scope === null) {
    return { kind: 'done', result: invalidRequest('Unknown Feed scope.') };
  }
  if (!isLedgerFlagEnabled()) {
    return {
      kind: 'done',
      result: { status: 'unavailable', reason: 'disabled' },
    };
  }
  if (!isLedgerTaskViewScope(scope)) return resolveGlobalScope(scope);
  const container = ledgerContainerForViewScope(scope);
  const liveCreatedAt =
    container === null
      ? null
      : await resolveLedgerContainerCreatedAt(container);
  const containerCreatedAt =
    container !== null && liveCreatedAt === null && !options.creates
      ? await archivedContainerCreatedAt(container)
      : liveCreatedAt;
  if (container === null || containerCreatedAt === null) {
    return {
      kind: 'done',
      result: { status: 'unavailable', reason: 'no_scope' },
    };
  }
  if (!options.creates && !(await ledgerDatabaseMayExist())) {
    return { kind: 'empty' };
  }
  return { kind: 'ready', scope, container, containerCreatedAt };
}

async function resolveGlobalScope(
  scope: LedgerGlobalViewScope,
): Promise<ScopeResolution> {
  const noScope: ScopeResolution = {
    kind: 'done',
    result: { status: 'unavailable', reason: 'no_scope' },
  };
  if (!(await ledgerDatabaseMayExist())) return noScope;
  const stored = await getLedgerScopeOnDaemon({
    kind: 'ledger',
    ledgerId: scope.ledgerId,
  });
  const accountId = await readLedgerGlobalAccountId().catch(
    (): undefined => undefined,
  );
  if (
    stored === null ||
    stored.container.kind !== 'global' ||
    !isSameLedgerGlobalOwner(stored.container.owner, scope.owner) ||
    stored.accountId !== accountId
  ) {
    return noScope;
  }
  return {
    kind: 'ready',
    scope,
    container: stored.container,
    containerCreatedAt: stored.containerCreatedAt,
  };
}

interface LedgerCallActor {
  readonly actor: LedgerCallerBindingRegistration['actor'];
  readonly role: LedgerCallerBindingRegistration['role'];
  readonly authorDetails: LedgerAuthorDetails;
  readonly clientInstanceId: string;
  readonly interfaceKind: CanopyCallerDescriptor['interfaceKind'];
}

function localUserActor(ipcCaller: CanopyCallerDescriptor): LedgerCallActor {
  return {
    actor: {
      kind: 'user',
      originKey: 'local',
      displayName: LEDGER_USER_ACTOR_DISPLAY_NAME,
    },
    role: 'user',
    authorDetails: USER_AUTHOR_DETAILS,
    clientInstanceId: ipcCaller.clientInstanceId,
    interfaceKind: 'desktop',
  };
}

async function asBoundActor<Result>(
  resolution: Extract<ScopeResolution, { kind: 'ready' }>,
  actor: LedgerCallActor,
  grant: CanopyCallerDescriptor['grants'][number],
  call: (caller: CanopyCallerDescriptor) => Promise<Result>,
): Promise<Result> {
  const registry = getLedgerCallerBindingRegistry();
  const bindingId = registry.register({
    container: resolution.container,
    containerCreatedAt: resolution.containerCreatedAt,
    actor: actor.actor,
    role: actor.role,
    authorDetails: actor.authorDetails,
    runtimeGeneration: 0,
    ttlMs: USER_BINDING_TTL_MS,
  });
  try {
    return await call({
      principalId: bindingId,
      clientInstanceId: actor.clientInstanceId,
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: actor.interfaceKind,
      grants: [grant],
    });
  } finally {
    registry.revoke(bindingId);
  }
}

async function asLocalUser<Result>(
  resolution: Extract<ScopeResolution, { kind: 'ready' }>,
  ipcCaller: CanopyCallerDescriptor,
  grant: CanopyCallerDescriptor['grants'][number],
  call: (caller: CanopyCallerDescriptor) => Promise<Result>,
): Promise<Result> {
  return asBoundActor(resolution, localUserActor(ipcCaller), grant, call);
}

function errorResult(error: unknown): LedgerViewResult<never> {
  if (error instanceof CanopyOperationError) {
    const details = LedgerErrorDetailsSchema.safeParse(error.payload.details);
    return {
      status: 'error',
      reason: details.success ? details.data.reason : 'UNKNOWN',
      message: error.payload.message,
    };
  }
  return {
    status: 'error',
    reason: 'UNKNOWN',
    message: 'The Feed could not be read.',
  };
}

export async function searchLedgerEntriesForView(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  ipcCaller: CanopyCallerDescriptor,
  request: unknown,
): Promise<LedgerViewResult<LedgerEntriesSearchResult>> {
  if (!isRecord(request)) return invalidRequest('Missing Feed request.');
  const params = LedgerEntriesSearchParamsSchema.safeParse(request.params);
  if (!params.success) return invalidRequest('Invalid Feed search.');
  try {
    const resolution = await resolveScope(request.scope);
    if (resolution.kind === 'done') return resolution.result;
    if (resolution.kind === 'empty') {
      return { status: 'ok', value: EMPTY_SEARCH_RESULT };
    }
    const value = await asLocalUser(
      resolution,
      ipcCaller,
      LEDGER_GRANTS.read,
      (caller) =>
        dispatcher.query('core.ledger.entries.search', params.data, { caller }),
    );
    return { status: 'ok', value };
  } catch (error) {
    return errorResult(error);
  }
}

export async function getLedgerEntryForView(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  ipcCaller: CanopyCallerDescriptor,
  request: unknown,
): Promise<LedgerViewResult<LedgerViewEntry>> {
  if (!isRecord(request)) return invalidRequest('Missing Feed request.');
  const params = LedgerEntryGetParamsSchema.safeParse({
    entryId: request.entryId,
    revision: LEDGER_ENTRY_GET_SCHEMA_REVISION,
    includeHistory: true,
    ...(request.historyCursor === undefined
      ? {}
      : { historyCursor: request.historyCursor }),
  });
  if (!params.success) return invalidRequest('Invalid Feed entry.');
  try {
    const resolution = await resolveScope(request.scope);
    if (resolution.kind === 'done') return resolution.result;
    if (resolution.kind === 'empty') {
      return {
        status: 'error',
        reason: 'NOT_FOUND',
        message: 'This entry no longer exists.',
      };
    }
    const { source = null, ...entry } = await asLocalUser(
      resolution,
      ipcCaller,
      LEDGER_GRANTS.read,
      (caller) =>
        dispatcher.query('core.ledger.entry.get', params.data, { caller }),
    );
    return { status: 'ok', value: { entry, source } };
  } catch (error) {
    return errorResult(error);
  }
}

function readRequestKey(value: unknown): string | null {
  const parsed = LedgerRequestKeySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function addLedgerEntryForView(
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>,
  ipcCaller: CanopyCallerDescriptor,
  request: unknown,
): Promise<LedgerViewResult<LedgerViewReceipt>> {
  if (!isRecord(request)) return invalidRequest('Missing Feed request.');
  const requestKey = readRequestKey(request.requestKey);
  if (requestKey === null) return invalidRequest('Missing request key.');
  const params = LedgerAddEntryParamsSchema.safeParse(request.params);
  if (!params.success) return invalidRequest('Invalid Feed entry.');
  try {
    const resolution = await resolveScope(request.scope, {
      creates: true,
    });
    if (resolution.kind !== 'ready') {
      return resolution.kind === 'done'
        ? resolution.result
        : invalidRequest('Unknown Feed scope.');
    }
    if (
      !isLedgerTaskViewScope(resolution.scope) &&
      params.data.supersedesEntryId === undefined
    ) {
      return invalidRequest('Workflow entries can only be corrected.');
    }
    const value = await asLocalUser(
      resolution,
      ipcCaller,
      LEDGER_GRANTS.write,
      (caller) =>
        dispatcher.instruction(
          'core.ledger.entry.add',
          { ...params.data, _meta: { idempotencyKey: requestKey } },
          { caller, metadata: { idempotencyKey: requestKey } },
        ),
    );
    return { status: 'ok', value };
  } catch (error) {
    return errorResult(error);
  }
}

export interface LedgerChatCaller {
  readonly chatId: string;
  readonly displayName: string;
  readonly authorDetails: LedgerAuthorDetails;
}

function chatActor(chat: LedgerChatCaller): LedgerCallActor {
  return {
    actor: {
      kind: 'chat',
      originKey: chat.chatId,
      displayName: chat.displayName,
    },
    role: 'interactive_chat',
    authorDetails: chat.authorDetails,
    clientInstanceId: `agent-action:${chat.chatId}`,
    interfaceKind: 'mcp',
  };
}

export async function searchLedgerEntriesAsChat(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  chat: LedgerChatCaller,
  scope: LedgerTaskViewScope,
  params: LedgerEntriesSearchParams,
): Promise<LedgerViewResult<LedgerEntriesSearchResult>> {
  try {
    const resolution = await resolveScope(scope);
    if (resolution.kind === 'done') return resolution.result;
    if (resolution.kind === 'empty') {
      return { status: 'ok', value: EMPTY_SEARCH_RESULT };
    }
    const value = await asBoundActor(
      resolution,
      chatActor(chat),
      LEDGER_GRANTS.read,
      (caller) =>
        dispatcher.query('core.ledger.entries.search', params, { caller }),
    );
    return { status: 'ok', value };
  } catch (error) {
    return errorResult(error);
  }
}

export async function addLedgerEntryAsChat(
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>,
  chat: LedgerChatCaller,
  scope: LedgerTaskViewScope,
  requestKey: string,
  params: z.input<typeof LedgerAddEntryParamsSchema>,
): Promise<LedgerViewResult<LedgerViewReceipt>> {
  const parsed = LedgerAddEntryParamsSchema.safeParse(params);
  if (!parsed.success) return invalidRequest('Invalid Feed entry.');
  try {
    const resolution = await resolveScope(scope, { creates: true });
    if (resolution.kind !== 'ready') {
      return resolution.kind === 'done'
        ? resolution.result
        : invalidRequest('Unknown Feed scope.');
    }
    const value = await asBoundActor(
      resolution,
      chatActor(chat),
      LEDGER_GRANTS.write,
      (caller) =>
        dispatcher.instruction(
          'core.ledger.entry.add',
          { ...parsed.data, _meta: { idempotencyKey: requestKey } },
          { caller, metadata: { idempotencyKey: requestKey } },
        ),
    );
    return { status: 'ok', value };
  } catch (error) {
    return errorResult(error);
  }
}

export async function updateLedgerEntryForView(
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>,
  ipcCaller: CanopyCallerDescriptor,
  request: unknown,
): Promise<LedgerViewResult<LedgerViewReceipt>> {
  if (!isRecord(request)) return invalidRequest('Missing Feed request.');
  const requestKey = readRequestKey(request.requestKey);
  if (requestKey === null) return invalidRequest('Missing request key.');
  const params = LedgerUpdateEntryParamsSchema.safeParse(request.params);
  if (!params.success) return invalidRequest('Invalid Feed change.');
  try {
    const resolution = await resolveScope(request.scope, {
      creates: true,
    });
    if (resolution.kind !== 'ready') {
      return resolution.kind === 'done'
        ? resolution.result
        : invalidRequest('Unknown Feed scope.');
    }
    const value = await asLocalUser(
      resolution,
      ipcCaller,
      LEDGER_GRANTS.write,
      (caller) =>
        dispatcher.instruction(
          'core.ledger.entry.update',
          { ...params.data, _meta: { idempotencyKey: requestKey } },
          { caller, metadata: { idempotencyKey: requestKey } },
        ),
    );
    return { status: 'ok', value };
  } catch (error) {
    return errorResult(error);
  }
}

export async function listLedgerOwnersForView(
  dispatcher: Pick<DesktopCanopyDispatcher, 'query'>,
  ipcCaller: CanopyCallerDescriptor,
  request: unknown,
): Promise<LedgerViewResult<LedgerViewOwnerPage>> {
  if (!isRecord(request)) return invalidRequest('Missing Feed request.');
  const params = LedgerOwnersListParamsSchema.safeParse({
    limit: LEDGER_LIMITS.ownersPageMax,
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
  });
  if (!params.success) return invalidRequest('Invalid owner request.');
  try {
    const resolution = await resolveScope(request.scope, {
      creates: true,
    });
    if (resolution.kind !== 'ready') {
      return resolution.kind === 'done'
        ? resolution.result
        : invalidRequest('Unknown Feed scope.');
    }
    const value = await asLocalUser(
      resolution,
      ipcCaller,
      LEDGER_GRANTS.read,
      (caller) =>
        dispatcher.query('core.ledger.owners.list', params.data, { caller }),
    );
    return { status: 'ok', value };
  } catch (error) {
    return errorResult(error);
  }
}

const ACTOR_FILTER = z.enum(['anyone', 'you']);
const LedgerViewScopeSchema = z
  .strictObject({ projectId: z.string(), worktreeId: z.string() })
  .refine((scope) => readViewScope(scope) !== null);

const LedgerFeedRequestSchema = z.strictObject({
  scope: LedgerViewScopeSchema.optional(),
  audience: z.enum(LEDGER_FEED_AUDIENCES),
  query: z.string().max(4 * LEDGER_LIMITS.searchQueryMaxCodePoints),
  filters: z.strictObject({
    types: z.array(LedgerEntryTypeSchema).max(LEDGER_ENTRY_TYPES.length),
    statuses: z.array(LedgerStatusSchema).max(LEDGER_STATUSES.length),
    owner: ACTOR_FILTER,
    author: ACTOR_FILTER,
    period: z.enum(LEDGER_FEED_PERIODS),
    includeArchived: z.boolean(),
  }),
  cursor: z.string().min(1).max(128).optional(),
  refresh: z.boolean().optional(),
  peek: z.boolean().optional(),
  ledgerIds: z.array(LedgerUuidSchema).optional(),
});

const LedgerFeedWorkRequestSchema = z.strictObject({
  scope: LedgerViewScopeSchema.optional(),
  includeOlder: z.boolean(),
  refresh: z.boolean().optional(),
});

const LedgerFeedEntryRequestSchema = z.strictObject({
  entryId: LedgerUuidSchema,
  historyCursor: z.string().min(1).max(16).optional(),
});

async function onDaemonFeed<Value>(
  read: () => Promise<{ readonly result: LedgerViewResult<Value> }>,
  message: string,
): Promise<LedgerViewResult<Value>> {
  try {
    return (await read()).result;
  } catch {
    return { status: 'error', reason: 'UNKNOWN', message };
  }
}

export function searchLedgerFeedForView(
  ipcCaller: CanopyCallerDescriptor,
  request: unknown,
): Promise<LedgerViewResult<LedgerFeedPage>> {
  if (!isLedgerFlagEnabled())
    return Promise.resolve({ status: 'unavailable', reason: 'disabled' });
  const parsed = LedgerFeedRequestSchema.safeParse(request);
  if (!parsed.success)
    return Promise.resolve(invalidRequest('Invalid Feed search.'));
  return onDaemonFeed(
    () =>
      LEDGER_FEED_ON_DAEMON.search({
        request: parsed.data,
        clientInstanceId: ipcCaller.clientInstanceId,
      }),
    "Couldn't load the Feed.",
  );
}

export function listLedgerFeedWorkForView(
  ipcCaller: CanopyCallerDescriptor,
  request: unknown,
): Promise<LedgerViewResult<LedgerFeedWorkPage>> {
  if (!isLedgerFlagEnabled())
    return Promise.resolve({ status: 'unavailable', reason: 'disabled' });
  const parsed = LedgerFeedWorkRequestSchema.safeParse(request);
  if (!parsed.success)
    return Promise.resolve(invalidRequest('Invalid Feed work request.'));
  return onDaemonFeed(
    () =>
      LEDGER_FEED_ON_DAEMON.work({
        request: parsed.data,
        clientInstanceId: ipcCaller.clientInstanceId,
      }),
    'The Feed could not be read.',
  );
}

export function getLedgerFeedEntryForView(
  request: unknown,
): Promise<LedgerViewResult<LedgerViewEntry>> {
  if (!isLedgerFlagEnabled())
    return Promise.resolve({ status: 'unavailable', reason: 'disabled' });
  const parsed = LedgerFeedEntryRequestSchema.safeParse(request);
  if (!parsed.success)
    return Promise.resolve(invalidRequest('Invalid Feed entry.'));
  return onDaemonFeed(
    () => LEDGER_FEED_ON_DAEMON.getEntry(parsed.data),
    "Couldn't load this entry.",
  );
}

export interface LedgerChangeBroadcaster {
  push(change: LedgerViewChange): void;
  pushSyncChange(scope: LedgerViewScope | 'all'): void;
  dispose(): void;
}

export function createLedgerChangeBroadcaster(
  send: (event: LedgerViewChangedEvent) => void,
): LedgerChangeBroadcaster {
  const pending = new Map<string, LedgerViewChange>();
  const syncChanged = new Map<string, LedgerViewScope>();
  let allSyncChanged = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = (): void => {
    timer = undefined;
    if (pending.size === 0 && syncChanged.size === 0 && !allSyncChanged) {
      return;
    }
    const changes = Array.from(pending.values());
    const sync: readonly LedgerViewScope[] | 'all' | undefined = allSyncChanged
      ? 'all'
      : syncChanged.size > 0
        ? Array.from(syncChanged.values())
        : undefined;
    pending.clear();
    syncChanged.clear();
    allSyncChanged = false;
    send(sync === undefined ? { changes } : { changes, syncChanged: sync });
  };
  return {
    push(change): void {
      const key = JSON.stringify([
        ledgerViewScopeKey(change.scope),
        change.entryId,
      ]);
      const previous = pending.get(key);
      const latest =
        previous === undefined || previous.revision < change.revision
          ? change
          : previous;
      const titleResolved =
        previous?.titleResolved === true || change.titleResolved === true;
      pending.set(
        key,
        titleResolved ? { ...latest, titleResolved: true } : latest,
      );
      timer ??= setTimeout(flush, LEDGER_CHANGE_BROADCAST_INTERVAL_MS);
    },
    pushSyncChange(scope): void {
      if (scope === 'all') allSyncChanged = true;
      else syncChanged.set(ledgerViewScopeKey(scope), scope);
      timer ??= setTimeout(flush, LEDGER_CHANGE_BROADCAST_INTERVAL_MS);
    },
    dispose(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      pending.clear();
      syncChanged.clear();
      allSyncChanged = false;
    },
  };
}

let disposeChangeBroadcast: (() => void) | undefined;

export function registerLedgerHandlers(
  dispatcher: DesktopCanopyDispatcher,
  resolveCaller: DesktopIpcCallerResolver,
): void {
  registerIpcHandler<[unknown], LedgerViewResult<LedgerEntriesSearchResult>>(
    IPC_CHANNELS.ledgerSearchEntries,
    (event: IpcMainInvokeEvent, request) =>
      searchLedgerEntriesForView(dispatcher, resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], LedgerViewResult<LedgerViewEntry>>(
    IPC_CHANNELS.ledgerGetEntry,
    (event: IpcMainInvokeEvent, request) =>
      getLedgerEntryForView(dispatcher, resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], LedgerViewResult<LedgerViewReceipt>>(
    IPC_CHANNELS.ledgerAddEntry,
    (event: IpcMainInvokeEvent, request) =>
      addLedgerEntryForView(dispatcher, resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], LedgerViewResult<LedgerViewReceipt>>(
    IPC_CHANNELS.ledgerUpdateEntry,
    (event: IpcMainInvokeEvent, request) =>
      updateLedgerEntryForView(dispatcher, resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], LedgerViewResult<LedgerViewOwnerPage>>(
    IPC_CHANNELS.ledgerListOwners,
    (event: IpcMainInvokeEvent, request) =>
      listLedgerOwnersForView(dispatcher, resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], LedgerViewResult<LedgerFeedPage>>(
    IPC_CHANNELS.ledgerFeedSearch,
    (event: IpcMainInvokeEvent, request) =>
      searchLedgerFeedForView(resolveCaller(event), request),
  );
  registerIpcHandler<[unknown], LedgerViewResult<LedgerViewEntry>>(
    IPC_CHANNELS.ledgerFeedGetEntry,
    (_event: IpcMainInvokeEvent, request) => getLedgerFeedEntryForView(request),
  );
  registerIpcHandler<[unknown], LedgerViewResult<LedgerFeedWorkPage>>(
    IPC_CHANNELS.ledgerFeedWork,
    (event: IpcMainInvokeEvent, request) =>
      listLedgerFeedWorkForView(resolveCaller(event), request),
  );
  disposeChangeBroadcast?.();
  const broadcaster = createLedgerChangeBroadcaster((event): void =>
    sendToAllWindows(IPC_CHANNELS.ledgerEntriesChanged, event),
  );
  const unsubscribe = onLedgerEntryChanged((change): void =>
    broadcaster.push({
      scope: ledgerViewScopeForContainer(change.container, change.ledgerId),
      entryId: change.entryId,
      revision: change.revision,
      ...(change.titleResolved === true ? { titleResolved: true } : {}),
    }),
  );
  const unsubscribeSync = onLedgerSyncChanged((change): void =>
    broadcaster.pushSyncChange(
      change.kind === 'scope'
        ? ledgerViewScopeForContainer(change.container, change.ledgerId)
        : 'all',
    ),
  );
  disposeChangeBroadcast = (): void => {
    unsubscribe();
    unsubscribeSync();
    broadcaster.dispose();
  };
}
