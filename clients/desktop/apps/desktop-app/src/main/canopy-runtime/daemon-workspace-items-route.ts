import {
  CanopyClientError,
  type CanopyClientInstructionOptions,
  type CanopyClientStreamFrame,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import { CORE_WORKSPACE_CONTEXT_CALLER_GRANTS } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { DAEMON_WORKSPACE_ITEMS_PEER_GRANT } from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import {
  decodeWorkspaceItemId,
  type CoreWorkspaceItemScope,
} from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import type { CoreWorkspaceItemHandlers } from '@canopy/core-runtime/node/workspace/workspace-items';
import {
  CanopyErrorPayloadSchema,
  CORE_WORKSPACE_ITEM_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorkspaceContextEvent,
  type CoreWorkspaceContextSetParams,
  type CoreWorkspaceContextSnapshot,
  type CoreWorkspaceContextSyncAccountParams,
  type CoreWorkspaceItem,
  type CoreWorkspaceItemDeleteParams,
  type CoreWorkspaceItemDeleteResult,
  type CoreWorkspaceItemGetParams,
  type CoreWorkspaceItemImportParams,
  type CoreWorkspaceItemImportResult,
  type CoreWorkspaceItemListParams,
  type CoreWorkspaceItemListResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isAppManagedChatWorkspace } from '../lib/paths';
import { isWorkflowAssistantChatScope } from '../lib/resolve-worktree';
import { isWorkEntryWorkspace } from '../lib/workspace-registry';
import type {
  WorkspaceContextDaemonBridge,
  WorkspaceContextDaemonSyncProvider,
  WorkspaceContextErrorCode,
} from '../lib/workspace-context-service';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';

/**
 * Electron main's daemon route for code-workspace attachment items
 * (`core.workspace.item.{get,list,import,delete}`) and workspace navigation
 * context (`core.workspace.context.{get,set,syncAccount,events}`) (CAN-9912).
 *
 * Notes and prompts (`workspace_notes`, `workspace_prompts`) always stay in
 * process (CAN-4735). Cowork, Bot, Workflow Assistant, app-managed, and
 * shared-container viewer scopes also stay in process. Unselected platforms,
 * attached non-peers and unadvertised operations keep their local paths.
 * For eligible window writes, a latch, unreachable daemon or missing lease
 * before dispatch means `unavailable` (CAN-9913). Eligible window attachment
 * reads refuse the same way, and also when the session drops under the read
 * (CAN-9913 L7 C1). Attachment imports
 * never fall back after dispatch: a lost response throws a typed
 * `same_idempotency_key` unavailable error so local fallback cannot duplicate
 * already-committed attachments.
 */

/**
 * Which hosts route workspace attachment items and workspace context to the daemon.
 * The context ops and the item write marker (DAEMON_WORKSPACE_ITEMS_PEER_GRANT)
 * reach only the spawned daemon's proven peer, which Windows main is since
 * CAN-5771 D19 mints its owner credential on every OS (CAN-9905). A desktop
 * that only attached keeps them in process before the send (see
 * `lacksPeerItemWrite`).
 */
export const DAEMON_WORKSPACE_ITEMS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/**
 * The IPC importer uses this to choose inline sources. A latch must still
 * reach the write route, or main would silently import via host handles.
 */
export function selectDaemonWorkspaceItems(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_WORKSPACE_ITEMS_PLATFORMS[platform];
}

/**
 * Whether an attachment scope is a plain code-workspace worktree store that
 * the daemon serves directly under `<dataRoot>/workspaces/<workspaceId>/attachments/`.
 */
export function isDaemonRoutableAttachmentScope(
  scope: CoreWorkspaceItemScope,
): boolean {
  if (scope.worktreeId === null) return false;
  if (scope.workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return false;
  if (isBotProjectId(scope.workspaceId)) return false;
  if (isWorkEntryWorkspace(scope.workspaceId)) return false;
  if (isAppManagedChatWorkspace(scope.workspaceId)) return false;
  if (isWorkflowAssistantChatScope(scope.workspaceId, scope.worktreeId))
    return false;
  return true;
}

function isDaemonRoutableAttachmentId(itemId: string): boolean {
  const decoded = decodeWorkspaceItemId(itemId);
  return (
    decoded?.kind === 'attachment' && isDaemonRoutableAttachmentScope(decoded)
  );
}

type FullElectronDaemonSession = Awaited<
  ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
>;
type FullElectronDaemonClient = FullElectronDaemonSession['client'];

export interface DaemonWorkspaceItemsStreamHandle {
  readonly frames: AsyncIterable<
    CanopyClientStreamFrame<CoreWorkspaceContextEvent, unknown>
  >;
  close(): void;
}

export interface DaemonWorkspaceItemsClient {
  readonly signal: AbortSignal;
  readonly identity?: object;
  readonly manifest?: Pick<FullElectronDaemonClient['manifest'], 'has'>;
  query(
    name: 'core.workspace.item.get',
    params: CoreWorkspaceItemGetParams,
  ): Promise<CoreWorkspaceItem>;
  query(
    name: 'core.workspace.item.list',
    params: CoreWorkspaceItemListParams,
  ): Promise<CoreWorkspaceItemListResult>;
  query(
    name: 'core.workspace.context.get',
    params: Record<string, never>,
  ): Promise<CoreWorkspaceContextSnapshot>;
  instruction(
    name: 'core.workspace.item.import',
    params: CoreWorkspaceItemImportParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreWorkspaceItemImportResult>;
  instruction(
    name: 'core.workspace.item.delete',
    params: CoreWorkspaceItemDeleteParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreWorkspaceItemDeleteResult>;
  instruction(
    name: 'core.workspace.context.set',
    params: CoreWorkspaceContextSetParams,
  ): Promise<CoreWorkspaceContextSnapshot>;
  instruction(
    name: 'core.workspace.context.syncAccount',
    params: CoreWorkspaceContextSyncAccountParams,
  ): Promise<CoreWorkspaceContextSnapshot>;
  openStream(
    name: 'core.workspace.context.events',
    params: Record<string, never>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DaemonWorkspaceItemsStreamHandle>;
}

export interface DaemonWorkspaceItemsSession {
  readonly signal: AbortSignal;
  readonly client: DaemonWorkspaceItemsClient;
  readonly lease: {
    register(
      key: string,
      issue: (
        lease: { readonly leaseId: string },
        connected: DaemonWorkspaceItemsClient,
      ) => void | Promise<void>,
    ): () => void;
  };
}

export interface DaemonWorkspaceItemsRouteDependencies {
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly isLatched?: () => boolean;
  readonly noteFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly setConsumerEnabled?: (enabled: boolean) => void;
  readonly getFilesContext?: () => Promise<{ readonly authorityId: string }>;
  readonly getSession?: (
    caller: CanopyCallerDescriptor,
    signal: AbortSignal,
  ) => Promise<DaemonWorkspaceItemsSession>;
  readonly onLeaseActive?: (listener: () => void) => () => void;
  /**
   * When true (production, CAN-9913 PR 7.11x), an attachment import or delete
   * whose daemon is latched, unreachable before the send, or whose lease
   * lapsed before dispatch refuses as `unavailable` instead of running in
   * process. Attachment get and list refuse likewise, and also on a session
   * lost after the send (CAN-9913 L7 C1). Defaults to false.
   */
  readonly failClosed?: boolean;
}

export interface DaemonWorkspaceItemsRoute {
  select(): boolean;
  getWorkspaceItem(
    params: CoreWorkspaceItemGetParams,
    inProcess: () => Promise<CoreWorkspaceItem>,
  ): Promise<CoreWorkspaceItem>;
  listWorkspaceItems(
    params: CoreWorkspaceItemListParams,
    inProcess: () => Promise<CoreWorkspaceItemListResult>,
  ): Promise<CoreWorkspaceItemListResult>;
  importWorkspaceItems(
    params: CoreWorkspaceItemImportParams,
    idempotencyKey: string | undefined,
    inProcess: () => Promise<CoreWorkspaceItemImportResult>,
  ): Promise<CoreWorkspaceItemImportResult>;
  deleteWorkspaceItem(
    params: CoreWorkspaceItemDeleteParams,
    idempotencyKey: string | undefined,
    inProcess: () => Promise<CoreWorkspaceItemDeleteResult>,
  ): Promise<CoreWorkspaceItemDeleteResult>;
  getWorkspaceContext(
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ): Promise<CoreWorkspaceContextSnapshot>;
  setWorkspaceContext(
    params: CoreWorkspaceContextSetParams,
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ): Promise<CoreWorkspaceContextSnapshot>;
  syncWorkspaceContextAccount(
    params: CoreWorkspaceContextSyncAccountParams,
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ): Promise<CoreWorkspaceContextSnapshot>;
  subscribeWorkspaceContextEvents(
    onEvent: (event: CoreWorkspaceContextEvent) => void,
  ): () => void;
  registerWorkspaceContextSyncProvider(
    provider: WorkspaceContextDaemonSyncProvider,
  ): () => void;
  readonly workspaceContextBridge: WorkspaceContextDaemonBridge;
}

const ITEM_GET = 'core.workspace.item.get';
const CONTEXT_SYNC_ACCOUNT = 'core.workspace.context.syncAccount';
const ITEM_LIST = 'core.workspace.item.list';
const ITEM_IMPORT = 'core.workspace.item.import';
const ITEM_DELETE = 'core.workspace.item.delete';
const SAME_IDEMPOTENCY_KEY = 'same_idempotency_key';
const UNAVAILABLE = 'unavailable';
const CONNECTION_LOST = 'connection_lost';
const NOT_FOUND = 'not_found';
const WORKSPACE_CONTEXT_BOOTSTRAP_KEY = 'workspace-context:bootstrap';
// Exact pre-dispatch / lease-fencing messages produced by
// packages/core-runtime/src/node/daemon/control-plane.ts and
// apps/desktop-app/src/main/canopy-runtime/electron-daemon-connection.ts.
const LEASE_EXPIRED_MESSAGE = 'The client lease expired.';
const TRANSPORT_DISABLED_MESSAGE = 'Desktop daemon transport is disabled.';

/**
 * Item import and delete are advertised to any `core.workspace.write` holder,
 * but the daemon checks the peer-only DAEMON_WORKSPACE_ITEMS_PEER_GRANT marker
 * after the send. `core.workspace.context.get` is offered only with that marker
 * (the same `peer && window === null` grant set), so its absence means a
 * desktop that only attached: the write stays in process before the send
 * instead of being refused with permission_denied after it (CAN-9905).
 */
const PEER_ONLY_OPERATION = 'core.workspace.context.get';

function lacksPeerItemWrite(client: DaemonWorkspaceItemsClient): boolean {
  return (
    client.manifest !== undefined &&
    !client.manifest.has('operations', PEER_ONLY_OPERATION)
  );
}

interface FallbackRefusalContext {
  readonly operations: readonly string[];
  readonly client?: DaemonWorkspaceItemsClient;
  readonly allowEvictedLease: boolean;
}

function errorPayloadOf(error: unknown): CanopyErrorPayload | undefined {
  if (
    !(error instanceof CanopyClientError) &&
    !(error instanceof CanopyOperationError)
  ) {
    return undefined;
  }
  const parsed = CanopyErrorPayloadSchema.safeParse(error.payload);
  return parsed.success ? parsed.data : undefined;
}

function isFallbackRefusal(
  payload: CanopyErrorPayload | undefined,
  context: FallbackRefusalContext,
): boolean {
  if (
    payload === undefined ||
    payload.code !== undefined ||
    payload.details !== undefined ||
    payload.retry.kind !== 'never'
  ) {
    return false;
  }
  // A missing lease answers `not_found` with no code/details and the exact
  // control-plane refusal message; an expired lease only falls back on reads,
  // never on writes that may already have been admitted.
  if (payload.kind === NOT_FOUND) {
    if (payload.message === DAEMON_LEASE_REQUIRED_MESSAGE) return true;
    if (
      context.allowEvictedLease &&
      payload.message === LEASE_EXPIRED_MESSAGE
    ) {
      return true;
    }
    return false;
  }
  // An older daemon that does not advertise the operation, or a disabled
  // daemon transport, refuses pre-dispatch with `capability_unavailable`,
  // no code/details, and the exact client/connection refusal message. If the
  // daemon's manifest advertises the operation, fail closed.
  if (payload.kind === 'capability_unavailable') {
    if (payload.message === TRANSPORT_DISABLED_MESSAGE) return true;
    return context.operations.some(
      (operation) =>
        payload.message ===
          `${operation} is not available on this connection.` &&
        (context.client?.manifest === undefined ||
          !context.client.manifest.has('operations', operation)),
    );
  }
  return false;
}

function classifyWorkspaceContextError(
  error: unknown,
): WorkspaceContextErrorCode | null {
  if (!(error instanceof CanopyOperationError)) return null;
  if (error.payload.code === 'core.workspace.context.staleRevision') {
    return 'stale-revision';
  }
  if (error.payload.code === 'core.workspace.context.unknownOrganization') {
    return 'unknown-organization';
  }
  return null;
}

function mayHaveCompletedImport(
  idempotencyKey: string | undefined,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: UNAVAILABLE,
    message:
      'The attachment import may have completed. Check the worktree attachments before trying again.',
    ...(idempotencyKey !== undefined ? { details: { idempotencyKey } } : {}),
    retry: { kind: SAME_IDEMPOTENCY_KEY },
  });
}

/** Only pre-dispatch failures are safe to describe as retryable outages. */
function itemWriteUnavailable(
  reason: BackgroundServiceUnreachableReason | 'latched' | 'lease_lapsed',
  idempotencyKey: string | undefined,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: UNAVAILABLE,
    message: 'The background service is unavailable. Try again.',
    details:
      idempotencyKey === undefined ? { reason } : { idempotencyKey, reason },
    retry: {
      kind:
        idempotencyKey === undefined ? 'same_request' : SAME_IDEMPOTENCY_KEY,
    },
  });
}

function writeOptions(
  idempotencyKey: string | undefined,
): CanopyClientInstructionOptions {
  return idempotencyKey === undefined ? {} : { metadata: { idempotencyKey } };
}

function clientSyncKey(client: DaemonWorkspaceItemsClient): object {
  // The fenced session proxy passes through the underlying connection's
  // `identity` object unchanged, so lease registrations and session reads
  // share the same key per daemon connection epoch.
  return client.identity ?? client;
}

export function createDaemonWorkspaceItemsRoute(
  deps: DaemonWorkspaceItemsRouteDependencies = {},
): DaemonWorkspaceItemsRoute {
  const owner = new AbortController();
  const observedSessions = new WeakSet<DaemonWorkspaceItemsSession>();
  const syncedClients = new WeakMap<
    object,
    { readonly fallbackGeneration: number; readonly promise: Promise<void> }
  >();
  const standaloneEventListeners = new Set<
    (event: CoreWorkspaceContextEvent) => void
  >();
  let syncProvider: WorkspaceContextDaemonSyncProvider | null = null;
  let activeStreamKey: object | null = null;
  let activeStreamController: AbortController | null = null;

  const currentPlatform = (): PlatformOperatingSystem | null =>
    deps.platform ? deps.platform() : hostPlatform();
  const isLatched = (): boolean =>
    deps.isLatched ? deps.isLatched() : getElectronDaemonHealth().isLatched();
  const noteFallback = (reason: BackgroundServiceUnreachableReason): void => {
    if (deps.noteFallback) deps.noteFallback(reason);
    else getElectronDaemonHealth().noteFallback('workspace_items', reason);
  };
  const setConsumerEnabled = (enabled: boolean): void => {
    if (deps.setConsumerEnabled) deps.setConsumerEnabled(enabled);
    else
      getElectronDaemonHealth().setConsumerEnabled('workspace_items', enabled);
  };
  const getFilesContext = (): Promise<{ readonly authorityId: string }> =>
    deps.getFilesContext
      ? deps.getFilesContext()
      : getElectronDaemonFilesContext();
  const getSession = (
    caller: CanopyCallerDescriptor,
    signal: AbortSignal,
  ): Promise<DaemonWorkspaceItemsSession> =>
    deps.getSession
      ? deps.getSession(caller, signal)
      : getElectronDaemonConnections().get(caller, signal);
  const onLeaseActive = (listener: () => void): (() => void) =>
    deps.onLeaseActive
      ? deps.onLeaseActive(listener)
      : onElectronDaemonLeaseActive(listener);

  function select(): boolean {
    return selectDaemonWorkspaceItems(currentPlatform()) && !isLatched();
  }

  function hasEventConsumers(): boolean {
    return syncProvider !== null || standaloneEventListeners.size > 0;
  }

  function dispatchEvent(event: CoreWorkspaceContextEvent): void {
    if (syncProvider !== null) {
      try {
        syncProvider.onEvent(event);
      } catch {
        // A faulty listener must not break event delivery.
      }
    }
    for (const listener of Array.from(standaloneEventListeners)) {
      try {
        listener(event);
      } catch {
        // A faulty listener must not break event delivery for others.
      }
    }
  }

  function stopEventStream(): void {
    activeStreamKey = null;
    activeStreamController?.abort();
    activeStreamController = null;
  }

  function startEventStreamOnClient(client: DaemonWorkspaceItemsClient): void {
    if (!hasEventConsumers() || client.signal.aborted) return;
    const key = clientSyncKey(client);
    if (
      activeStreamKey === key &&
      activeStreamController !== null &&
      !activeStreamController.signal.aborted
    ) {
      return;
    }
    stopEventStream();
    const controller = new AbortController();
    activeStreamKey = key;
    activeStreamController = controller;
    void (async (): Promise<void> => {
      try {
        const stream = await client.openStream(
          'core.workspace.context.events',
          {},
          { signal: controller.signal },
        );
        controller.signal.addEventListener(
          'abort',
          () => {
            stream.close();
          },
          { once: true },
        );
        for await (const frame of stream.frames) {
          if (controller.signal.aborted) break;
          if (frame.kind === 'item') dispatchEvent(frame.item);
        }
      } catch {
        // Unreachable, disconnected, or unsupported daemon: lease reconnect
        // opens a fresh stream against the replacement client.
      } finally {
        if (activeStreamController === controller) {
          activeStreamKey = null;
          activeStreamController = null;
        }
      }
    })();
  }

  function ensureWorkspaceContextSynced(
    client: DaemonWorkspaceItemsClient,
  ): Promise<void> {
    const provider = syncProvider;
    if (provider === null) return Promise.resolve();
    const key = clientSyncKey(client);
    const fallbackGeneration = provider.getFallbackGeneration();
    const existing = syncedClients.get(key);
    if (
      existing !== undefined &&
      existing.fallbackGeneration === fallbackGeneration
    ) {
      return existing.promise;
    }
    const pending = (async (): Promise<void> => {
      const snapshot = await client.instruction(
        CONTEXT_SYNC_ACCOUNT,
        provider.getSyncParams(),
      );
      if (syncProvider === provider) {
        provider.onDaemonSynced(snapshot, fallbackGeneration);
      }
    })();
    const record = { fallbackGeneration, promise: pending };
    syncedClients.set(key, record);
    void pending.catch(() => {
      if (syncedClients.get(key) === record) {
        syncedClients.delete(key);
      }
    });
    return pending;
  }

  function reconcileSessionInBackground(
    client: DaemonWorkspaceItemsClient,
  ): void {
    const provider = syncProvider;
    if (provider !== null) {
      // Serialize background reconnect reconciliation with service mutations so
      // an in-flight switch or account change can never race bootstrap sync.
      void provider
        .runSerialized(() => ensureWorkspaceContextSynced(client))
        .catch(() => undefined);
    }
    startEventStreamOnClient(client);
  }

  function observeSession(session: DaemonWorkspaceItemsSession): void {
    if (observedSessions.has(session)) return;
    observedSessions.add(session);
    session.lease.register(
      WORKSPACE_CONTEXT_BOOTSTRAP_KEY,
      (_lease, connected) => {
        reconcileSessionInBackground(connected);
      },
    );
  }

  async function openSession(): Promise<DaemonWorkspaceItemsSession> {
    setConsumerEnabled(true);
    let authorityId: string;
    try {
      ({ authorityId } = await getFilesContext());
    } catch (error) {
      throw markUnreachable(error, 'host_unavailable');
    }
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:workspace-items',
      authorityId,
      interfaceKind: 'desktop',
      grants: [
        CORE_WORKSPACE_ITEM_GRANTS.read,
        CORE_WORKSPACE_ITEM_GRANTS.write,
        DAEMON_WORKSPACE_ITEMS_PEER_GRANT,
        ...CORE_WORKSPACE_CONTEXT_CALLER_GRANTS,
      ],
    };
    return getSession(caller, owner.signal);
  }

  async function runOnDaemon<Result>(
    send: (
      client: DaemonWorkspaceItemsClient,
      session: DaemonWorkspaceItemsSession,
    ) => Promise<Result>,
    inProcess: () => Promise<Result>,
    options: {
      readonly operations: readonly [string, ...string[]];
      readonly allowEvictedLease: boolean;
      readonly observeContextLifecycle?: boolean;
      readonly itemWrite?: { readonly idempotencyKey: string | undefined };
      readonly itemRead?: true;
    },
  ): Promise<Result> {
    if (!selectDaemonWorkspaceItems(currentPlatform())) return inProcess();
    const { itemWrite } = options;
    const failClosed = (itemWrite || options.itemRead) && deps.failClosed;
    function outage(
      reason: BackgroundServiceUnreachableReason | 'latched' | 'lease_lapsed',
    ): Promise<Result> {
      if (failClosed)
        throw itemWriteUnavailable(reason, itemWrite?.idempotencyKey);
      return inProcess();
    }
    if (isLatched()) return outage('latched');
    let client: DaemonWorkspaceItemsClient | undefined;
    let sent = false;
    const operation = options.operations[0];
    try {
      const session = await openSession();
      client = session.client;
      if (options.observeContextLifecycle !== false) {
        observeSession(session);
      }
      const localOnly =
        itemWrite &&
        (lacksPeerItemWrite(client) ||
          (operation === ITEM_IMPORT &&
            client.manifest &&
            !client.manifest.has('operations', operation)));
      if (!localOnly) {
        if (failClosed && (session.signal.aborted || client.signal.aborted))
          throw markUnreachable(new Error('Session closed'), CONNECTION_LOST);
        sent = true;
        return await send(client, session);
      }
    } catch (error) {
      const payload = errorPayloadOf(error);
      const refusal = isFallbackRefusal(payload, { ...options, client });
      // A missing lease is a definitive refusal before handler admission,
      // even if the connection also closed while delivering it.
      if (failClosed && refusal && payload?.kind === NOT_FOUND)
        return outage('lease_lapsed');
      if (operation === ITEM_IMPORT && sent) {
        // Only a proven pre-handler refusal can rule out a committed import.
        // Replaying an ambiguous result locally could create duplicates.
        if (
          !refusal &&
          (client?.signal.aborted ||
            daemonUnreachableReason(error) !== null ||
            (payload?.kind === NOT_FOUND &&
              payload.code === undefined &&
              payload.details === undefined &&
              payload.message === LEASE_EXPIRED_MESSAGE) ||
            payload?.kind === UNAVAILABLE ||
            payload?.kind === 'deadline_exceeded' ||
            payload?.retry.kind === SAME_IDEMPOTENCY_KEY)
        )
          throw mayHaveCompletedImport(itemWrite?.idempotencyKey);
      } else {
        const reason = daemonUnreachableReason(
          client?.signal.aborted && !owner.signal.aborted
            ? markUnreachable(error, CONNECTION_LOST)
            : error,
        );
        if (reason !== null) {
          noteFallback(reason);
          // A read is safe to refuse after the send; a write keeps its recovery.
          return sent && itemWrite ? inProcess() : outage(reason);
        }
      }
      if (refusal) return inProcess();
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    // A local failure must never enter the daemon's recovery path.
    return inProcess();
  }

  async function getWorkspaceItem(
    params: CoreWorkspaceItemGetParams,
    inProcess: () => Promise<CoreWorkspaceItem>,
  ): Promise<CoreWorkspaceItem> {
    if (!isDaemonRoutableAttachmentId(params.itemId)) return inProcess();
    return runOnDaemon((client) => client.query(ITEM_GET, params), inProcess, {
      operations: [ITEM_GET],
      allowEvictedLease: true,
      itemRead: true,
    });
  }

  async function listWorkspaceItems(
    params: CoreWorkspaceItemListParams,
    inProcess: () => Promise<CoreWorkspaceItemListResult>,
  ): Promise<CoreWorkspaceItemListResult> {
    if (
      params.kinds.length !== 1 ||
      params.kinds[0] !== 'attachment' ||
      !isDaemonRoutableAttachmentScope(params)
    )
      return inProcess();
    return runOnDaemon((client) => client.query(ITEM_LIST, params), inProcess, {
      operations: [ITEM_LIST],
      allowEvictedLease: true,
      itemRead: true,
    });
  }

  async function importWorkspaceItems(
    params: CoreWorkspaceItemImportParams,
    idempotencyKey: string | undefined,
    inProcess: () => Promise<CoreWorkspaceItemImportResult>,
  ): Promise<CoreWorkspaceItemImportResult> {
    if (
      !isDaemonRoutableAttachmentScope(params) ||
      params.sources.some((source) => source.kind === 'host')
    )
      return inProcess();
    return runOnDaemon(
      (client) =>
        client.instruction(ITEM_IMPORT, params, writeOptions(idempotencyKey)),
      inProcess,
      {
        operations: [ITEM_IMPORT],
        allowEvictedLease: false,
        itemWrite: { idempotencyKey },
      },
    );
  }

  async function deleteWorkspaceItem(
    params: CoreWorkspaceItemDeleteParams,
    idempotencyKey: string | undefined,
    inProcess: () => Promise<CoreWorkspaceItemDeleteResult>,
  ): Promise<CoreWorkspaceItemDeleteResult> {
    if (!isDaemonRoutableAttachmentId(params.itemId)) return inProcess();
    return runOnDaemon(
      (client) =>
        client.instruction(ITEM_DELETE, params, writeOptions(idempotencyKey)),
      inProcess,
      {
        operations: [ITEM_DELETE],
        allowEvictedLease: false,
        itemWrite: { idempotencyKey },
      },
    );
  }

  function getWorkspaceContext(
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ): Promise<CoreWorkspaceContextSnapshot> {
    return runOnDaemon(
      async (client) => {
        await ensureWorkspaceContextSynced(client);
        return client.query('core.workspace.context.get', {});
      },
      inProcess,
      {
        operations: [CONTEXT_SYNC_ACCOUNT, 'core.workspace.context.get'],
        allowEvictedLease: true,
      },
    );
  }

  function setWorkspaceContext(
    params: CoreWorkspaceContextSetParams,
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ): Promise<CoreWorkspaceContextSnapshot> {
    return runOnDaemon(
      async (client) => {
        await ensureWorkspaceContextSynced(client);
        // Every set is checked against a revision, so one that was sent and
        // then lost can never land after a later one (CAN-10139). A caller
        // with none switches from what is current now, which after the sync
        // is main's revision: main is the daemon context's only writer.
        const expectedRevision =
          params.expectedRevision ?? syncProvider?.getRevision();
        return client.instruction(
          'core.workspace.context.set',
          expectedRevision === undefined
            ? params
            : { ...params, expectedRevision },
        );
      },
      inProcess,
      {
        operations: [CONTEXT_SYNC_ACCOUNT, 'core.workspace.context.set'],
        allowEvictedLease: false,
      },
    );
  }

  function syncWorkspaceContextAccount(
    params: CoreWorkspaceContextSyncAccountParams,
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ): Promise<CoreWorkspaceContextSnapshot> {
    return runOnDaemon(
      async (client, session) => {
        const key = clientSyncKey(client);
        const fallbackGeneration = syncProvider?.getFallbackGeneration() ?? 0;
        const run = client.instruction(CONTEXT_SYNC_ACCOUNT, params);
        const tracked = run.then(() => undefined);
        const record = { fallbackGeneration, promise: tracked };
        syncedClients.set(key, record);
        void tracked.catch(() => {
          if (syncedClients.get(key) === record) {
            syncedClients.delete(key);
          }
        });
        // Register lifecycle after marking this client as syncing so an
        // already-active lease opens the event stream without issuing a
        // duplicate syncAccount for the same connection epoch.
        observeSession(session);
        return run;
      },
      inProcess,
      {
        operations: [CONTEXT_SYNC_ACCOUNT],
        allowEvictedLease: false,
        observeContextLifecycle: false,
      },
    );
  }

  function bootstrapSessionInBackground(): void {
    if (!select()) return;
    void openSession()
      .then((session) => {
        if (!hasEventConsumers()) return;
        observeSession(session);
        reconcileSessionInBackground(session.client);
      })
      .catch(() => {
        // Unreachable or unsupported daemon: in-process broadcasts stay active
        // until a later lease activation or request attaches.
      });
  }

  function subscribeWorkspaceContextEvents(
    onEvent: (event: CoreWorkspaceContextEvent) => void,
  ): () => void {
    standaloneEventListeners.add(onEvent);
    const unsubscribeLease = onLeaseActive(() => {
      if (standaloneEventListeners.has(onEvent)) {
        bootstrapSessionInBackground();
      }
    });
    bootstrapSessionInBackground();
    return () => {
      standaloneEventListeners.delete(onEvent);
      unsubscribeLease();
      if (!hasEventConsumers()) {
        stopEventStream();
      }
    };
  }

  function registerWorkspaceContextSyncProvider(
    provider: WorkspaceContextDaemonSyncProvider,
  ): () => void {
    syncProvider = provider;
    const unsubscribeLease = onLeaseActive(() => {
      if (syncProvider === provider) {
        bootstrapSessionInBackground();
      }
    });
    return () => {
      unsubscribeLease();
      if (syncProvider === provider) {
        syncProvider = null;
        if (!hasEventConsumers()) {
          stopEventStream();
        }
      }
    };
  }

  const workspaceContextBridge: WorkspaceContextDaemonBridge = {
    setContext: setWorkspaceContext,
    syncAccount: syncWorkspaceContextAccount,
    registerSyncProvider: registerWorkspaceContextSyncProvider,
    classifyError: classifyWorkspaceContextError,
  };

  return {
    select,
    getWorkspaceItem,
    listWorkspaceItems,
    importWorkspaceItems,
    deleteWorkspaceItem,
    getWorkspaceContext,
    setWorkspaceContext,
    syncWorkspaceContextAccount,
    subscribeWorkspaceContextEvents,
    registerWorkspaceContextSyncProvider,
    workspaceContextBridge,
  };
}

// Production: main's own windows' attachment writes fail closed (CAN-9913).
const defaultRoute = createDaemonWorkspaceItemsRoute({ failClosed: true });

/** Route an attachment `core.workspace.item.get` to the daemon when eligible. */
export function getWorkspaceItemInDaemon(
  params: CoreWorkspaceItemGetParams,
  inProcess: () => Promise<CoreWorkspaceItem>,
): Promise<CoreWorkspaceItem> {
  return defaultRoute.getWorkspaceItem(params, inProcess);
}

/** Route an attachment-only `core.workspace.item.list` to the daemon when eligible. */
export function listWorkspaceItemsInDaemon(
  params: CoreWorkspaceItemListParams,
  inProcess: () => Promise<CoreWorkspaceItemListResult>,
): Promise<CoreWorkspaceItemListResult> {
  return defaultRoute.listWorkspaceItems(params, inProcess);
}

/** Route a portable (`inline` / `item`) attachment `core.workspace.item.import` to the daemon. */
export function importWorkspaceItemsInDaemon(
  params: CoreWorkspaceItemImportParams,
  idempotencyKey: string | undefined,
  inProcess: () => Promise<CoreWorkspaceItemImportResult>,
): Promise<CoreWorkspaceItemImportResult> {
  return defaultRoute.importWorkspaceItems(params, idempotencyKey, inProcess);
}

/** Route an attachment `core.workspace.item.delete` to the daemon when eligible. */
export function deleteWorkspaceItemInDaemon(
  params: CoreWorkspaceItemDeleteParams,
  idempotencyKey: string | undefined,
  inProcess: () => Promise<CoreWorkspaceItemDeleteResult>,
): Promise<CoreWorkspaceItemDeleteResult> {
  return defaultRoute.deleteWorkspaceItem(params, idempotencyKey, inProcess);
}

/**
 * Wrap the desktop `core.workspace.item.*` handlers so eligible local desktop
 * attachment operations route to the daemon while notes and prompts remain in
 * process (CAN-4735).
 */
export function withDaemonWorkspaceItems(
  handlers: CoreWorkspaceItemHandlers,
): CoreWorkspaceItemHandlers {
  const inProcessGet = handlers.queries[ITEM_GET];
  const inProcessList = handlers.queries[ITEM_LIST];
  const inProcessImport = handlers.instructions[ITEM_IMPORT];
  const inProcessDelete = handlers.instructions[ITEM_DELETE];
  return {
    queries: {
      [ITEM_GET]: (params, context) =>
        isDaemonRoutableCaller(context?.caller)
          ? getWorkspaceItemInDaemon(params, async () =>
              inProcessGet(params, context),
            )
          : inProcessGet(params, context),
      [ITEM_LIST]: (params, context) =>
        isDaemonRoutableCaller(context?.caller)
          ? listWorkspaceItemsInDaemon(params, async () =>
              inProcessList(params, context),
            )
          : inProcessList(params, context),
    },
    instructions: {
      [ITEM_IMPORT]: (params, context) => {
        if (!isDaemonRoutableCaller(context?.caller)) {
          if (params.sources.some((source) => source.kind === 'inline')) {
            return Promise.reject(
              new CanopyOperationError({
                kind: 'permission_denied',
                message:
                  'Inline attachment imports are restricted to local desktop callers.',
                retry: { kind: 'never' },
              }),
            );
          }
          return inProcessImport(params, context);
        }
        return importWorkspaceItemsInDaemon(
          params,
          context?.metadata.idempotencyKey,
          async () => inProcessImport(params, context),
        );
      },
      'core.workspace.item.upsert':
        handlers.instructions['core.workspace.item.upsert'],
      [ITEM_DELETE]: (params, context) =>
        isDaemonRoutableCaller(context?.caller)
          ? deleteWorkspaceItemInDaemon(
              params,
              context?.metadata.idempotencyKey,
              async () => inProcessDelete(params, context),
            )
          : inProcessDelete(params, context),
    },
  };
}

/** Read the current workspace context snapshot from the daemon when selected. */
export function getWorkspaceContextInDaemon(
  inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
): Promise<CoreWorkspaceContextSnapshot> {
  return defaultRoute.getWorkspaceContext(inProcess);
}

/** Switch workspace context on the daemon when selected. */
export function setWorkspaceContextInDaemon(
  params: CoreWorkspaceContextSetParams,
  inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
): Promise<CoreWorkspaceContextSnapshot> {
  return defaultRoute.setWorkspaceContext(params, inProcess);
}

/** Synchronize account and organization memberships into the daemon context authority. */
export function syncWorkspaceContextAccountInDaemon(
  params: CoreWorkspaceContextSyncAccountParams,
  inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
): Promise<CoreWorkspaceContextSnapshot> {
  return defaultRoute.syncWorkspaceContextAccount(params, inProcess);
}

/**
 * Subscribe to `core.workspace.context.events` on the daemon when selected.
 * Automatically re-subscribes across daemon lease reconnects.
 */
export function subscribeWorkspaceContextEventsInDaemon(
  onEvent: (event: CoreWorkspaceContextEvent) => void,
): () => void {
  return defaultRoute.subscribeWorkspaceContextEvents(onEvent);
}

/** Lazy-loaded daemon bridge used by `workspace-context-service.ts`. */
export const workspaceContextDaemonBridge: WorkspaceContextDaemonBridge =
  defaultRoute.workspaceContextBridge;
