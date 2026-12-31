import { AsyncLocalStorage } from 'node:async_hooks';
import { access } from 'node:fs/promises';
import { join, sep } from 'node:path';
import {
  CanopyClientError,
  type CanopyClientInstructionOptions,
  type CanopyClientStreamFrame,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  canopyCancelledError,
  canopyDeadlineExceededError,
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyHandlerContext,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CORE_WORKSPACE_CONTEXT_CALLER_GRANTS } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import { CoworkFolderMissingError } from '@canopy/core-runtime/node/workspace/cowork-folder';
import { resolveCoworkWorkspaceRoot } from '@canopy/core-runtime/node/workspace/cowork-attachments';
import { readCoworkMigrationWorkspaceId } from '@canopy/core-runtime/node/workspace/cowork-migration-lookup';
import { DAEMON_WORKSPACE_ITEMS_PEER_GRANT } from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import {
  decodeWorkspaceItemId,
  type CoreWorkspaceItemScope,
} from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import {
  admitWorkspaceItemScope,
  readWorkspaceItemListCursor,
  workspaceItemListCursorDigest,
  type CoreWorkspaceItemHandlers,
  type CoreWorkspaceItemScopeHost,
} from '@canopy/core-runtime/node/workspace/workspace-items';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  CanopyErrorPayloadSchema,
  CORE_WORKSPACE_CONTEXT_ACCOUNT_REVISION,
  CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
  CORE_WORKSPACE_ITEM_GRANTS,
  CORE_WORKSPACE_ITEM_KINDS,
  CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
  CORE_WORKSPACE_PROMPT_FILE_GRANTS,
  CoworkFolderMissingSchema,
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
  type CoreWorkspaceItemKind,
  type CoreWorkspaceItemListParams,
  type CoreWorkspaceItemListResult,
  type CoreWorkspaceItemRollbackPromotedParams,
  type CoreWorkspaceItemRollbackPromotedResult,
  type CoreWorkspaceItemUpsertParams,
  type CoreWorkspacePromptFileReadParams,
  type CoreWorkspacePromptFileReadResult,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isOrgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX } from '@canopy/desktop-shared/lib/chat-draft-attachment-scope';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { otherProjectRefusal } from '../lib/other-project-refusal';
import { getDataDir, isAppManagedChatWorkspace } from '../lib/paths';
import { isWorkflowAssistantChatScope } from '../lib/resolve-worktree';
import { runWithResolvedCoworkWorkspaceOverride } from '../lib/standalone-workspace-files';
import { untilAborted } from '../lib/until-aborted';
import {
  getWorkspaceExternalPath,
  getWorkspaceType,
  isWorkEntryWorkspace,
} from '../lib/workspace-registry';
import type {
  WorkspaceContextDaemonBridge,
  WorkspaceContextDaemonSyncProvider,
  WorkspaceContextErrorCode,
} from '../lib/workspace-context-service';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX,
  remoteBridgeOfCaller,
} from './desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { openWhenStreamCapacityAvailable } from './daemon-stream-retry';
import { getElectronDaemonHealth } from './electron-daemon-health';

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

export function selectDaemonWorkspaceItems(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_WORKSPACE_ITEMS_PLATFORMS[platform];
}

export function isDaemonRoutableAttachmentScope(
  scope: CoreWorkspaceItemScope,
): boolean {
  if (scope.worktreeId === null) return false;
  if (scope.worktreeId.startsWith(CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX))
    return false;
  if (scope.workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID) return false;
  if (isBotProjectId(scope.workspaceId)) return false;
  if (isWorkEntryWorkspace(scope.workspaceId)) return false;
  if (isAppManagedChatWorkspace(scope.workspaceId)) return false;
  if (isWorkflowAssistantChatScope(scope.workspaceId, scope.worktreeId))
    return false;
  return true;
}

export function isCoworkAttachmentScope(
  scope: CoreWorkspaceItemScope,
): boolean {
  if (scope.worktreeId !== null) return false;
  const { workspaceId } = scope;
  if (
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
    workspaceId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(workspaceId) ||
    isAppManagedChatWorkspace(workspaceId)
  ) {
    return false;
  }
  const resolvedId = resolveCoworkWorkspaceId(workspaceId);
  if (
    resolvedId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
    resolvedId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(resolvedId) ||
    isAppManagedChatWorkspace(resolvedId)
  ) {
    return false;
  }
  const type = getWorkspaceType(resolvedId);
  return (
    type === 'cowork' ||
    (type === null && isOrgDefaultCoworkWorkspaceId(resolvedId))
  );
}

export interface ResolvedCoworkAttachmentScope {
  readonly workspaceId: string;
  readonly externalRoot: string | null;
}

export async function resolveCoworkAttachmentScopeDetailsAsync(
  scope: CoreWorkspaceItemScope,
): Promise<ResolvedCoworkAttachmentScope | null> {
  if (scope.worktreeId !== null) return null;
  const { workspaceId } = scope;
  if (
    workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
    workspaceId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(workspaceId) ||
    isAppManagedChatWorkspace(workspaceId)
  ) {
    return null;
  }
  const dataRoot = getDataDir();
  const mappedId = await readCoworkMigrationWorkspaceId(dataRoot, workspaceId);
  if (
    mappedId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
    mappedId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(mappedId) ||
    isAppManagedChatWorkspace(mappedId)
  ) {
    return null;
  }

  const indexPath = join(dataRoot, 'workspaces', 'index.json');
  let hasIndex = false;
  try {
    await access(indexPath);
    hasIndex = true;
  } catch {
    hasIndex = false;
  }
  if (hasIndex) {
    const resolved = await resolveCoworkWorkspaceRoot(
      dataRoot,
      workspaceId,
      hostPlatform() ?? 'darwin',
    );
    if (resolved.kind === 'cowork') {
      return {
        workspaceId: resolved.workspaceId,
        externalRoot: resolved.externalRoot,
      };
    }
  }

  const cachedType = getWorkspaceType(mappedId);
  if (cachedType === 'cowork') {
    return {
      workspaceId: mappedId,
      externalRoot: getWorkspaceExternalPath(mappedId) ?? null,
    };
  }
  if (cachedType === 'single-repo' || cachedType === 'multi-repo') return null;
  if (
    isOrgDefaultCoworkWorkspaceId(mappedId) ||
    isCoworkAttachmentScope(scope)
  ) {
    const resolvedId = resolveCoworkWorkspaceId(mappedId);
    return {
      workspaceId: resolvedId,
      externalRoot: getWorkspaceExternalPath(resolvedId) ?? null,
    };
  }
  return null;
}

export async function resolveCoworkAttachmentScopeAsync(
  scope: CoreWorkspaceItemScope,
): Promise<boolean> {
  return (await resolveCoworkAttachmentScopeDetailsAsync(scope)) !== null;
}

export async function assertNotCoworkWorktreeAttachmentScope(
  scope: CoreWorkspaceItemScope,
): Promise<void> {
  if (
    scope.worktreeId === null ||
    scope.worktreeId.startsWith(CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX)
  )
    return;
  const workspaceLevel = { workspaceId: scope.workspaceId, worktreeId: null };
  if ((await resolveCoworkAttachmentScopeDetailsAsync(workspaceLevel)) === null)
    return;
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.workspace.item.unsupportedScope',
    message: 'Cowork attachments are scoped to the workspace; omit worktreeId.',
    retry: { kind: 'never' },
  });
}

function isRemoteBridgeCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  return (
    caller !== undefined &&
    caller.interfaceKind === 'desktop' &&
    caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID &&
    caller.clientInstanceId.startsWith(REMOTE_BRIDGE_CLIENT_INSTANCE_PREFIX) &&
    typeof remoteBridgeOfCaller(caller)?.bridgeId === 'number'
  );
}

export function isCoworkAttachmentWriteCaller(
  caller: CanopyCallerDescriptor | undefined,
): caller is CanopyCallerDescriptor {
  return isDaemonRoutableCaller(caller) || isRemoteBridgeCaller(caller);
}

export function coworkAttachmentWriteDenied(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message:
      'Cowork attachment writes are restricted to the desktop host and paired remote bridges.',
    retry: { kind: 'never' },
  });
}

const activeEphemeralCoworkStages = new AsyncLocalStorage<string>();

export function runWithEphemeralCoworkStage<Result>(
  draftScopeId: string,
  operation: () => Promise<Result>,
): Promise<Result> {
  return activeEphemeralCoworkStages.run(draftScopeId, operation);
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
  readonly manifest?: Pick<
    FullElectronDaemonClient['manifest'],
    'has' | 'schemaRevisions'
  >;
  query(
    name: 'core.workspace.item.get',
    params: CoreWorkspaceItemGetParams,
  ): Promise<CoreWorkspaceItem>;
  query(
    name: 'core.workspace.item.list',
    params: CoreWorkspaceItemListParams,
  ): Promise<CoreWorkspaceItemListResult>;
  query(
    name: 'core.workspace.promptFile.read',
    params: CoreWorkspacePromptFileReadParams,
  ): Promise<CoreWorkspacePromptFileReadResult>;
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
    name: 'core.workspace.item.upsert',
    params: CoreWorkspaceItemUpsertParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreWorkspaceItem>;
  instruction(
    name: 'core.workspace.item.delete',
    params: CoreWorkspaceItemDeleteParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreWorkspaceItemDeleteResult>;
  instruction(
    name: 'core.workspace.item.rollbackPromoted',
    params: CoreWorkspaceItemRollbackPromotedParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreWorkspaceItemRollbackPromotedResult>;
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
  readonly getFilesContext?: () => Promise<{
    readonly authorityId: string;
    readonly canonicalDataRoot?: string;
  }>;
  readonly getSession?: (
    caller: CanopyCallerDescriptor,
    signal: AbortSignal,
  ) => Promise<DaemonWorkspaceItemsSession>;
  readonly onLeaseActive?: (listener: () => void) => () => void;
}

type TextItemWriteContext = Pick<
  CanopyHandlerContext,
  'metadata' | 'signal' | 'markDispatched'
>;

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
  getTextItem(params: CoreWorkspaceItemGetParams): Promise<CoreWorkspaceItem>;
  listTextItems(
    params: CoreWorkspaceItemListParams,
  ): Promise<CoreWorkspaceItemListResult>;
  upsertTextItem(
    params: CoreWorkspaceItemUpsertParams,
    context: TextItemWriteContext,
  ): Promise<CoreWorkspaceItem>;
  deleteTextItem(
    params: CoreWorkspaceItemDeleteParams,
    context: TextItemWriteContext,
  ): Promise<CoreWorkspaceItemDeleteResult>;
  getCoworkAttachment(
    params: CoreWorkspaceItemGetParams,
  ): Promise<CoreWorkspaceItem>;
  listCoworkAttachments(
    params: CoreWorkspaceItemListParams,
  ): Promise<CoreWorkspaceItemListResult>;
  importCoworkAttachments(
    params: CoreWorkspaceItemImportParams,
    context: TextItemWriteContext,
  ): Promise<CoreWorkspaceItemImportResult>;
  deleteCoworkAttachment(
    params: CoreWorkspaceItemDeleteParams,
    context: TextItemWriteContext,
  ): Promise<CoreWorkspaceItemDeleteResult>;
  rollbackPromotedAttachments(
    params: CoreWorkspaceItemRollbackPromotedParams,
  ): Promise<CoreWorkspaceItemRollbackPromotedResult>;
  readPromptFile(
    params: CoreWorkspacePromptFileReadParams,
  ): Promise<CoreWorkspacePromptFileReadResult>;
  getWorkspaceContext(
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ): Promise<CoreWorkspaceContextSnapshot>;
  setWorkspaceContext(
    params: CoreWorkspaceContextSetParams,
  ): Promise<CoreWorkspaceContextSnapshot>;
  readonly workspaceContextBridge: WorkspaceContextDaemonBridge;
}

const ITEM_GET = 'core.workspace.item.get';
const CONTEXT_SYNC_ACCOUNT = 'core.workspace.context.syncAccount';
const ITEM_LIST = 'core.workspace.item.list';
const ITEM_IMPORT = 'core.workspace.item.import';
const ITEM_UPSERT = 'core.workspace.item.upsert';
const ITEM_DELETE = 'core.workspace.item.delete';
const ITEM_ROLLBACK_PROMOTED = 'core.workspace.item.rollbackPromoted';
const PROMPT_FILE_READ = 'core.workspace.promptFile.read';
export const COWORK_ATTACHMENTS_CAPABILITY_OPERATION = ITEM_ROLLBACK_PROMOTED;
const SAME_IDEMPOTENCY_KEY = 'same_idempotency_key';
const UNAVAILABLE = 'unavailable';
const CONNECTION_LOST = 'connection_lost';
const NOT_FOUND = 'not_found';
const WORKSPACE_CONTEXT_BOOTSTRAP_KEY = 'workspace-context:bootstrap';
const LEASE_EXPIRED_MESSAGE = 'The client lease expired.';
const TRANSPORT_DISABLED_MESSAGE = 'Desktop daemon transport is disabled.';

const PEER_ONLY_OPERATION = 'core.workspace.context.get';

function lacksPeerItemWrite(client: DaemonWorkspaceItemsClient): boolean {
  return (
    client.manifest !== undefined &&
    !client.manifest.has('operations', PEER_ONLY_OPERATION)
  );
}

export function hasCoworkRollbackPromotedCapability(
  client: Pick<DaemonWorkspaceItemsClient, 'manifest'>,
): boolean {
  return (
    client.manifest !== undefined &&
    client.manifest.has('operations', COWORK_ATTACHMENTS_CAPABILITY_OPERATION)
  );
}

export function hasCoworkAttachmentIoCapability(
  client: Pick<DaemonWorkspaceItemsClient, 'manifest'>,
  operation:
    | 'core.workspace.item.get'
    | 'core.workspace.item.list'
    | 'core.workspace.item.import'
    | 'core.workspace.item.delete',
): boolean {
  return (
    hasCoworkRollbackPromotedCapability(client) &&
    client.manifest !== undefined &&
    client.manifest.has('operations', operation) &&
    (client.manifest.schemaRevisions?.get(operation) ?? 1) >=
      CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION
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

function workspaceContextUnavailable(cause?: unknown): CanopyOperationError {
  return classifyError(
    new CanopyOperationError(
      {
        kind: UNAVAILABLE,
        message:
          "Couldn't switch context because the background service is unavailable. Try again in a moment.",
        retry: { kind: 'same_request' },
      },
      cause,
    ),
    'external.service_unavailable',
  );
}

function isWorkspaceContextOutage(error: unknown): boolean {
  const payload = errorPayloadOf(error);
  return (
    payload?.kind === UNAVAILABLE ||
    payload?.kind === 'deadline_exceeded' ||
    (payload?.kind === NOT_FOUND &&
      payload.code === undefined &&
      (payload.message === DAEMON_LEASE_REQUIRED_MESSAGE ||
        payload.message === LEASE_EXPIRED_MESSAGE))
  );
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

function textItemUnavailable(
  idempotencyKey: string | undefined,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: UNAVAILABLE,
    message: 'The background service is unavailable. Try again.',
    ...(idempotencyKey !== undefined ? { details: { idempotencyKey } } : {}),
    retry: {
      kind:
        idempotencyKey === undefined ? 'same_request' : SAME_IDEMPOTENCY_KEY,
    },
  });
}

function coworkAttachmentUnavailable(
  idempotencyKey: string | undefined,
): CanopyOperationError {
  return new CanopyOperationError({
    kind: UNAVAILABLE,
    message:
      'The background service is unavailable or does not support Cowork attachments. Try again.',
    details:
      idempotencyKey === undefined
        ? { reason: 'capability_unavailable' }
        : { idempotencyKey, reason: 'capability_unavailable' },
    retry: {
      kind:
        idempotencyKey === undefined ? 'same_request' : SAME_IDEMPOTENCY_KEY,
    },
  });
}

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

function wrapDaemonClientError(error: unknown): unknown {
  if (!(error instanceof CanopyClientError)) return error;
  if (error.payload.code === 'core.workspace.item.coworkFolderMissing') {
    const parsed = CoworkFolderMissingSchema.safeParse(error.payload.details);
    if (parsed.success) {
      return new CanopyOperationError(
        error.payload,
        CoworkFolderMissingError.fromPayload(parsed.data),
      );
    }
  }
  return new CanopyOperationError(error.payload, error);
}

function writeOptions(
  idempotencyKey: string | undefined,
): CanopyClientInstructionOptions {
  return idempotencyKey === undefined ? {} : { metadata: { idempotencyKey } };
}

function syncParamsFor(
  client: DaemonWorkspaceItemsClient,
  params: CoreWorkspaceContextSyncAccountParams,
): CoreWorkspaceContextSyncAccountParams {
  const revision =
    client.manifest?.schemaRevisions?.get(CONTEXT_SYNC_ACCOUNT) ?? 1;
  if (revision >= CORE_WORKSPACE_CONTEXT_ACCOUNT_REVISION) return params;
  const legacy = { ...params };
  delete legacy.accountUnavailable;
  return legacy;
}

function daemonSpelledPath(
  path: string,
  canonicalDataRoot: string | undefined,
): string {
  const prefix = `${getDataDir()}${sep}`;
  return canonicalDataRoot !== undefined && path.startsWith(prefix)
    ? join(canonicalDataRoot, sep) + path.slice(prefix.length)
    : path;
}

function clientSyncKey(client: DaemonWorkspaceItemsClient): object {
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
  const getFilesContext = (): Promise<{
    readonly authorityId: string;
    readonly canonicalDataRoot?: string;
  }> =>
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

  function dispatchEvent(event: CoreWorkspaceContextEvent): void {
    if (syncProvider !== null) {
      try {
        syncProvider.onEvent(event);
      } catch {}
    }
  }

  function stopEventStream(): void {
    activeStreamKey = null;
    activeStreamController?.abort();
    activeStreamController = null;
  }

  function startEventStreamOnClient(client: DaemonWorkspaceItemsClient): void {
    if (syncProvider === null || client.signal.aborted) return;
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
        const signal = AbortSignal.any([controller.signal, client.signal]);
        const stream = await openWhenStreamCapacityAvailable(signal, () =>
          client.openStream('core.workspace.context.events', {}, { signal }),
        );
        if (signal.aborted) {
          stream.close();
          return;
        }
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
        syncParamsFor(client, provider.getSyncParams()),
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
        CORE_WORKSPACE_PROMPT_FILE_GRANTS.read,
        ...CORE_WORKSPACE_CONTEXT_CALLER_GRANTS,
      ],
    };
    return getSession(caller, owner.signal);
  }

  async function runOnDaemon<Result>(
    send: (
      client: DaemonWorkspaceItemsClient,
      session: DaemonWorkspaceItemsSession,
      writeOpts?: CanopyClientInstructionOptions,
    ) => Promise<Result>,
    inProcess: () => Promise<Result>,
    options: {
      readonly operations: readonly [string, ...string[]];
      readonly allowEvictedLease: boolean;
      readonly observeContextLifecycle?: boolean;
      readonly itemWrite?: { readonly idempotencyKey: string | undefined };
      readonly writeContext?: TextItemWriteContext;
      readonly itemRead?: true;
      readonly requireCoworkRollbackCapability?: true;
      readonly requireCoworkIoCapability?:
        | 'core.workspace.item.get'
        | 'core.workspace.item.list'
        | 'core.workspace.item.import'
        | 'core.workspace.item.delete';
    },
  ): Promise<Result> {
    if (!selectDaemonWorkspaceItems(currentPlatform())) return inProcess();
    const { itemWrite, writeContext } = options;
    const failClosed = itemWrite !== undefined || options.itemRead === true;
    function outage(
      reason: BackgroundServiceUnreachableReason | 'latched' | 'lease_lapsed',
    ): Promise<Result> {
      if (failClosed)
        throw itemWriteUnavailable(reason, itemWrite?.idempotencyKey);
      return inProcess();
    }
    if (writeContext !== undefined) {
      textWriteOptions(writeContext);
    }
    if (isLatched()) return outage('latched');
    let client: DaemonWorkspaceItemsClient | undefined;
    let sent = false;
    const operation = options.operations[0];
    try {
      const session = await (writeContext === undefined
        ? openSession()
        : untilAborted(openSession(), writeContext.signal));
      client = session.client;
      if (options.observeContextLifecycle !== false) {
        observeSession(session);
      }
      const localOnly =
        (options.requireCoworkRollbackCapability === true &&
          !hasCoworkRollbackPromotedCapability(client)) ||
        (options.requireCoworkIoCapability !== undefined &&
          !hasCoworkAttachmentIoCapability(
            client,
            options.requireCoworkIoCapability,
          )) ||
        (itemWrite &&
          (lacksPeerItemWrite(client) ||
            (operation === ITEM_IMPORT &&
              client.manifest &&
              !client.manifest.has('operations', operation))));
      if (!localOnly) {
        const writeOpts =
          writeContext !== undefined
            ? textWriteOptions(writeContext)
            : undefined;
        if (failClosed && (session.signal.aborted || client.signal.aborted))
          throw markUnreachable(new Error('Session closed'), CONNECTION_LOST);
        sent = true;
        return await send(client, session, writeOpts);
      }
    } catch (error) {
      if (!sent && writeContext !== undefined) {
        if (writeContext.signal.aborted) throw canopyCancelledError();
        if (
          error instanceof CanopyOperationError &&
          (error.payload.kind === 'cancelled' ||
            error.payload.kind === 'deadline_exceeded')
        ) {
          throw error;
        }
      }
      const payload = errorPayloadOf(error);
      const refusal = isFallbackRefusal(payload, { ...options, client });
      if (failClosed && refusal && payload?.kind === NOT_FOUND)
        return outage('lease_lapsed');
      if (operation === ITEM_IMPORT && sent) {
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
          return sent && itemWrite ? inProcess() : outage(reason);
        }
      }
      if (refusal) return inProcess();
      throw error instanceof CanopyClientError
        ? wrapDaemonClientError(error)
        : error;
    }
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
    const uniqueKinds = Array.from(new Set(params.kinds));
    if (
      uniqueKinds.length !== 1 ||
      uniqueKinds[0] !== 'attachment' ||
      !isDaemonRoutableAttachmentScope(params)
    )
      return inProcess();
    return runOnDaemon(
      (client) => client.query(ITEM_LIST, { ...params, kinds: ['attachment'] }),
      inProcess,
      {
        operations: [ITEM_LIST],
        allowEvictedLease: true,
        itemRead: true,
      },
    );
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

  function runTextItem<Result>(
    send: (client: DaemonWorkspaceItemsClient) => Promise<Result>,
    operation: string,
    idempotencyKey: string | undefined,
    write: boolean,
  ): Promise<Result> {
    const refuse = (): Promise<Result> =>
      Promise.reject(textItemUnavailable(idempotencyKey));
    return runOnDaemon(send, refuse, {
      operations: [operation],
      allowEvictedLease: !write,
      ...(write ? { itemWrite: { idempotencyKey } } : { itemRead: true }),
    });
  }

  function getTextItem(
    params: CoreWorkspaceItemGetParams,
  ): Promise<CoreWorkspaceItem> {
    return runTextItem(
      (client) => client.query(ITEM_GET, params),
      ITEM_GET,
      undefined,
      false,
    );
  }

  function listTextItems(
    params: CoreWorkspaceItemListParams,
  ): Promise<CoreWorkspaceItemListResult> {
    return runTextItem(
      (client) => client.query(ITEM_LIST, params),
      ITEM_LIST,
      undefined,
      false,
    );
  }

  function textWriteOptions(
    context: TextItemWriteContext,
  ): CanopyClientInstructionOptions {
    const { idempotencyKey, deadlineAt } = context.metadata;
    if (context.signal.aborted) throw canopyCancelledError();
    if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
      throw canopyDeadlineExceededError();
    return {
      signal: context.signal,
      markDispatched: context.markDispatched,
      ...(deadlineAt === undefined
        ? writeOptions(idempotencyKey)
        : { metadata: { idempotencyKey, deadlineAt } }),
    };
  }

  function upsertTextItem(
    params: CoreWorkspaceItemUpsertParams,
    context: TextItemWriteContext,
  ): Promise<CoreWorkspaceItem> {
    return runTextItem(
      (client) =>
        client.instruction(ITEM_UPSERT, params, textWriteOptions(context)),
      ITEM_UPSERT,
      context.metadata.idempotencyKey,
      true,
    );
  }

  function deleteTextItem(
    params: CoreWorkspaceItemDeleteParams,
    context: TextItemWriteContext,
  ): Promise<CoreWorkspaceItemDeleteResult> {
    return runTextItem(
      (client) =>
        client.instruction(ITEM_DELETE, params, textWriteOptions(context)),
      ITEM_DELETE,
      context.metadata.idempotencyKey,
      true,
    );
  }

  function runCoworkAttachment<Result>(
    send: (
      client: DaemonWorkspaceItemsClient,
      writeOpts?: CanopyClientInstructionOptions,
    ) => Promise<Result>,
    operation:
      | 'core.workspace.item.get'
      | 'core.workspace.item.list'
      | 'core.workspace.item.import'
      | 'core.workspace.item.delete',
    writeContext: TextItemWriteContext | undefined,
  ): Promise<Result> {
    const idempotencyKey = writeContext?.metadata.idempotencyKey;
    const refuse = (): Promise<Result> =>
      Promise.reject(coworkAttachmentUnavailable(idempotencyKey));
    return runOnDaemon(
      (client, _session, writeOpts) => send(client, writeOpts),
      refuse,
      {
        operations: [operation],
        allowEvictedLease: writeContext === undefined,
        ...(writeContext !== undefined
          ? { itemWrite: { idempotencyKey }, writeContext }
          : { itemRead: true }),
        requireCoworkIoCapability: operation,
      },
    );
  }

  function getCoworkAttachment(
    params: CoreWorkspaceItemGetParams,
  ): Promise<CoreWorkspaceItem> {
    return runCoworkAttachment(
      (client) => client.query(ITEM_GET, params),
      ITEM_GET,
      undefined,
    );
  }

  function listCoworkAttachments(
    params: CoreWorkspaceItemListParams,
  ): Promise<CoreWorkspaceItemListResult> {
    return runCoworkAttachment(
      (client) => client.query(ITEM_LIST, params),
      ITEM_LIST,
      undefined,
    );
  }

  function importCoworkAttachments(
    params: CoreWorkspaceItemImportParams,
    context: TextItemWriteContext,
  ): Promise<CoreWorkspaceItemImportResult> {
    return runCoworkAttachment(
      (client, writeOpts) =>
        client.instruction(
          ITEM_IMPORT,
          params,
          writeOpts ?? textWriteOptions(context),
        ),
      ITEM_IMPORT,
      context,
    );
  }

  function deleteCoworkAttachment(
    params: CoreWorkspaceItemDeleteParams,
    context: TextItemWriteContext,
  ): Promise<CoreWorkspaceItemDeleteResult> {
    return runCoworkAttachment(
      (client, writeOpts) =>
        client.instruction(
          ITEM_DELETE,
          params,
          writeOpts ?? textWriteOptions(context),
        ),
      ITEM_DELETE,
      context,
    );
  }

  function rollbackPromotedAttachments(
    params: CoreWorkspaceItemRollbackPromotedParams,
  ): Promise<CoreWorkspaceItemRollbackPromotedResult> {
    const refuse = (): Promise<CoreWorkspaceItemRollbackPromotedResult> =>
      Promise.reject(textItemUnavailable(undefined));
    return runOnDaemon(
      (client) => client.instruction(ITEM_ROLLBACK_PROMOTED, params),
      refuse,
      {
        operations: [ITEM_ROLLBACK_PROMOTED],
        allowEvictedLease: false,
        itemWrite: { idempotencyKey: undefined },
        requireCoworkRollbackCapability: true,
      },
    );
  }

  function readPromptFile(
    params: CoreWorkspacePromptFileReadParams,
  ): Promise<CoreWorkspacePromptFileReadResult> {
    return runTextItem(
      async (client) => {
        const { canonicalDataRoot } = await getFilesContext();
        return client.query(PROMPT_FILE_READ, {
          ...params,
          path: daemonSpelledPath(params.path, canonicalDataRoot),
        });
      },
      PROMPT_FILE_READ,
      undefined,
      false,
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

  async function setWorkspaceContext(
    params: CoreWorkspaceContextSetParams,
  ): Promise<CoreWorkspaceContextSnapshot> {
    try {
      return await runOnDaemon(
        async (client) => {
          await ensureWorkspaceContextSynced(client);
          const expectedRevision =
            params.expectedRevision ?? syncProvider?.getRevision();
          return client.instruction(
            'core.workspace.context.set',
            expectedRevision === undefined
              ? params
              : { ...params, expectedRevision },
          );
        },
        () => Promise.reject(workspaceContextUnavailable()),
        {
          operations: [CONTEXT_SYNC_ACCOUNT, 'core.workspace.context.set'],
          allowEvictedLease: false,
        },
      );
    } catch (error) {
      throw isWorkspaceContextOutage(error)
        ? workspaceContextUnavailable(error)
        : error;
    }
  }

  function syncWorkspaceContextAccount(
    params: CoreWorkspaceContextSyncAccountParams,
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ): Promise<CoreWorkspaceContextSnapshot> {
    return runOnDaemon(
      async (client, session) => {
        const key = clientSyncKey(client);
        const fallbackGeneration = syncProvider?.getFallbackGeneration() ?? 0;
        const run = client.instruction(
          CONTEXT_SYNC_ACCOUNT,
          syncParamsFor(client, params),
        );
        const tracked = run.then(() => undefined);
        const record = { fallbackGeneration, promise: tracked };
        syncedClients.set(key, record);
        void tracked.catch(() => {
          if (syncedClients.get(key) === record) {
            syncedClients.delete(key);
          }
        });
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
        if (syncProvider === null) return;
        observeSession(session);
        reconcileSessionInBackground(session.client);
      })
      .catch(() => {});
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
        stopEventStream();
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
    getTextItem,
    listTextItems,
    upsertTextItem,
    deleteTextItem,
    getCoworkAttachment,
    listCoworkAttachments,
    importCoworkAttachments,
    deleteCoworkAttachment,
    rollbackPromotedAttachments,
    readPromptFile,
    getWorkspaceContext,
    setWorkspaceContext,
    workspaceContextBridge,
  };
}

const defaultRoute = createDaemonWorkspaceItemsRoute();

function isTextItemKind(kind: string): kind is 'note' | 'prompt' {
  return kind === 'note' || kind === 'prompt';
}

function isCodeTextItemScope(
  scopes: CoreWorkspaceItemScopeHost,
  scope: CoreWorkspaceItemScope,
): boolean {
  if (scope.worktreeId !== null) return false;
  try {
    return scopes.classify(scope) === 'code';
  } catch {
    return false;
  }
}

async function listMixedCoworkItems(
  params: CoreWorkspaceItemListParams,
  uniqueKinds: readonly CoreWorkspaceItemKind[],
  scopes: CoreWorkspaceItemScopeHost,
  route: DaemonWorkspaceItemsRoute,
  resolvedCowork: ResolvedCoworkAttachmentScope,
  listTextInProcess: (
    textParams: CoreWorkspaceItemListParams,
  ) => Promise<CoreWorkspaceItemListResult>,
): Promise<CoreWorkspaceItemListResult> {
  const ordered = CORE_WORKSPACE_ITEM_KINDS.filter((kind) =>
    uniqueKinds.includes(kind),
  );
  const requested = {
    workspaceId: params.workspaceId,
    worktreeId: params.worktreeId,
  };
  const digest = workspaceItemListCursorDigest(requested, ordered);
  const offset = readWorkspaceItemListCursor(params.cursor, digest);
  admitWorkspaceItemScope(scopes, requested, 'attachment', 'read');

  const attachmentItems: CoreWorkspaceItem[] = [];
  const seenAttachments = new Set<string>();
  let attachmentCursor: string | null = null;
  do {
    const page = await route.listCoworkAttachments({
      workspaceId: params.workspaceId,
      worktreeId: null,
      kinds: ['attachment'],
      cursor: attachmentCursor,
      limit: CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
    });
    for (const item of page.items) {
      if (seenAttachments.has(item.itemId)) continue;
      seenAttachments.add(item.itemId);
      attachmentItems.push(item);
    }
    attachmentCursor = page.nextCursor;
  } while (attachmentCursor !== null);

  const textKinds = ordered.filter(isTextItemKind);
  const textItems: CoreWorkspaceItem[] = [];
  if (textKinds.length > 0) {
    const seenText = new Set<string>();
    let textCursor: string | null = null;
    do {
      const page = await runWithResolvedCoworkWorkspaceOverride(
        {
          requestedId: params.workspaceId,
          workspaceId: resolvedCowork.workspaceId,
          externalRoot: resolvedCowork.externalRoot,
        },
        () =>
          listTextInProcess({
            workspaceId: params.workspaceId,
            worktreeId: params.worktreeId,
            kinds: textKinds,
            cursor: textCursor,
            limit: CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
          }),
      );
      for (const item of page.items) {
        if (seenText.has(item.itemId)) continue;
        seenText.add(item.itemId);
        textItems.push(item);
      }
      textCursor = page.nextCursor;
    } while (textCursor !== null);
  }

  const combined = [...textItems, ...attachmentItems];
  const end = offset + params.limit;
  return {
    items: combined.slice(offset, end),
    nextCursor: end < combined.length ? `c1.${digest}.${end}` : null,
  };
}

function refuseItemOfOtherProject(scope: CoreWorkspaceItemScope | null): void {
  const refusal =
    scope?.worktreeId === null && otherProjectRefusal(scope.workspaceId);
  if (!refusal) return;
  throw new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.workspace.item.readOnlyScope',
      message: refusal.message,
      retry: { kind: 'never' },
    },
    refusal,
  );
}

export function withDaemonWorkspaceItems(
  handlers: CoreWorkspaceItemHandlers,
  scopes: CoreWorkspaceItemScopeHost,
): CoreWorkspaceItemHandlers {
  const route = defaultRoute;
  const inProcessGet = handlers.queries[ITEM_GET];
  const inProcessList = handlers.queries[ITEM_LIST];
  const inProcessImport = handlers.instructions[ITEM_IMPORT];
  const inProcessUpsert = handlers.instructions[ITEM_UPSERT];
  const inProcessDelete = handlers.instructions[ITEM_DELETE];
  const textItemId = (itemId: string): boolean => {
    const decoded = decodeWorkspaceItemId(itemId);
    return (
      decoded !== null &&
      isTextItemKind(decoded.kind) &&
      isCodeTextItemScope(scopes, decoded)
    );
  };
  return {
    queries: {
      [ITEM_GET]: async (params, context) => {
        if (textItemId(params.itemId)) return route.getTextItem(params);
        const decoded = decodeWorkspaceItemId(params.itemId);
        if (decoded?.kind === 'attachment') {
          await assertNotCoworkWorktreeAttachmentScope(decoded);
          if (await resolveCoworkAttachmentScopeAsync(decoded))
            return route.getCoworkAttachment(params);
        }
        return isDaemonRoutableCaller(context?.caller)
          ? route.getWorkspaceItem(params, async () =>
              inProcessGet(params, context),
            )
          : inProcessGet(params, context);
      },
      [ITEM_LIST]: async (params, context) => {
        if (params.kinds.includes('attachment')) {
          await assertNotCoworkWorktreeAttachmentScope(params);
          const resolvedCowork =
            await resolveCoworkAttachmentScopeDetailsAsync(params);
          if (resolvedCowork !== null) {
            const uniqueKinds = Array.from(new Set(params.kinds));
            if (uniqueKinds.length === 1) {
              return route.listCoworkAttachments({
                ...params,
                kinds: ['attachment'],
              });
            }
            return listMixedCoworkItems(
              params,
              uniqueKinds,
              scopes,
              route,
              resolvedCowork,
              async (textParams) => inProcessList(textParams, context),
            );
          }
        }
        if (
          params.kinds.some(isTextItemKind) &&
          isCodeTextItemScope(scopes, params)
        )
          return route.listTextItems(params);
        return isDaemonRoutableCaller(context?.caller)
          ? route.listWorkspaceItems(params, async () =>
              inProcessList(params, context),
            )
          : inProcessList(params, context);
      },
    },
    instructions: {
      [ITEM_IMPORT]: async (params, context) => {
        await assertNotCoworkWorktreeAttachmentScope(params);
        if (await resolveCoworkAttachmentScopeAsync(params)) {
          if (!isCoworkAttachmentWriteCaller(context?.caller)) {
            throw coworkAttachmentWriteDenied();
          }
          if (!isDaemonRoutableCaller(context?.caller)) {
            const ephemeralStage = activeEphemeralCoworkStages.getStore();
            for (const source of params.sources) {
              if (source.kind !== 'item') continue;
              const decoded = decodeWorkspaceItemId(source.itemId);
              if (
                decoded?.worktreeId !== null &&
                decoded?.worktreeId.startsWith(
                  CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX,
                ) &&
                decoded.worktreeId !== ephemeralStage
              ) {
                throw coworkAttachmentWriteDenied();
              }
            }
          }
          if (params.sources.some((source) => source.kind === 'host')) {
            throw new CanopyOperationError({
              kind: 'failed_precondition',
              code: 'core.workspace.item.unsupportedScope',
              message:
                'Cowork attachments must be imported through the background service.',
              retry: { kind: 'never' },
            });
          }
          return route.importCoworkAttachments(params, context);
        }
        if (!isDaemonRoutableCaller(context?.caller)) {
          if (params.sources.some((source) => source.kind === 'inline')) {
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message:
                'Inline attachment imports are restricted to local desktop callers.',
              retry: { kind: 'never' },
            });
          }
          return inProcessImport(params, context);
        }
        return route.importWorkspaceItems(
          params,
          context?.metadata.idempotencyKey,
          async () => inProcessImport(params, context),
        );
      },
      [ITEM_UPSERT]: async (params, context) => {
        if (params.itemId !== null) refuseItemOfOtherProject(params);
        return isTextItemKind(params.kind) &&
          isCodeTextItemScope(scopes, params)
          ? route.upsertTextItem(params, context)
          : inProcessUpsert(params, context);
      },
      [ITEM_DELETE]: async (params, context) => {
        const decoded = decodeWorkspaceItemId(params.itemId);
        refuseItemOfOtherProject(decoded);
        if (textItemId(params.itemId))
          return route.deleteTextItem(params, context);
        if (decoded?.kind === 'attachment') {
          await assertNotCoworkWorktreeAttachmentScope(decoded);
          if (await resolveCoworkAttachmentScopeAsync(decoded)) {
            if (!isCoworkAttachmentWriteCaller(context?.caller)) {
              throw coworkAttachmentWriteDenied();
            }
            return route.deleteCoworkAttachment(params, context);
          }
        }
        return isDaemonRoutableCaller(context?.caller)
          ? route.deleteWorkspaceItem(
              params,
              context?.metadata.idempotencyKey,
              async () => inProcessDelete(params, context),
            )
          : inProcessDelete(params, context);
      },
    },
  };
}

export function listCoworkAttachmentsInDaemon(
  params: CoreWorkspaceItemListParams,
): Promise<CoreWorkspaceItemListResult> {
  return defaultRoute.listCoworkAttachments(params);
}

export function getWorkspaceContextInDaemon(
  inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
): Promise<CoreWorkspaceContextSnapshot> {
  return defaultRoute.getWorkspaceContext(inProcess);
}

export const workspaceContextDaemonBridge: WorkspaceContextDaemonBridge =
  defaultRoute.workspaceContextBridge;

export function rollbackPromotedAttachmentsInDaemon(
  params: CoreWorkspaceItemRollbackPromotedParams,
): Promise<CoreWorkspaceItemRollbackPromotedResult> {
  return defaultRoute.rollbackPromotedAttachments(params);
}

export function readPromptFileInDaemon(
  params: CoreWorkspacePromptFileReadParams,
): Promise<CoreWorkspacePromptFileReadResult> {
  return defaultRoute.readPromptFile(params);
}
