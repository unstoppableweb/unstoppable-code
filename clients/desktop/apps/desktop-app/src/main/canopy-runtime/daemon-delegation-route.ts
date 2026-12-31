import type { z } from 'zod';
import {
  CanopyClientError,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
import {
  MANAGED_DELEGATION_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type DelegationActivityEventsItem,
  type DelegationLifetimeEventsItem,
  type DelegationRevisionParams,
  type DelegationScopeParams,
  type DelegationTranscriptGetParams,
  type DelegationTranscriptGetResult,
  type DelegationTranscriptPageParams,
  type CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  type ManagedDelegationGetParamsSchema,
  type ManagedDelegationLifetimeGetParamsSchema,
  type ManagedDelegationLifetimeGetResultSchema,
  type ManagedDelegationListParamsSchema,
  type ManagedDelegationListResultSchema,
  type ManagedDelegationModelsListParamsSchema,
  type ManagedDelegationModelsListResultSchema,
  type ManagedDelegationOutputReadParamsSchema,
} from '@canopy/protocol/canopy-core';
import type {
  ChatDelegationActivity,
  ManagedDelegationChangesResult,
  ManagedDelegationLifetimeChangedEvent,
  ManagedDelegationLifetimeStatus,
  ManagedDelegationPolicyCatalogResult,
  ManagedDelegationRootsResult,
  ManagedDelegationTranscriptPageResult,
  ManagedDelegationTranscriptResult,
  ManagedDelegationTreeResult,
  ManagedDelegationWorktreeSummaryResult,
} from '@canopy/desktop-shared/types';
import { managedDelegationLifetimeStatus } from '../agents/delegation/lifetime-status';
import { isAppManagedChatWorkspace } from '../lib/paths';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  peekElectronDaemonHost,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { openWhenStreamCapacityAvailable } from './daemon-stream-retry';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_DELEGATION_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_DELEGATION_WORKTREE_READ_PLATFORMS: Readonly<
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

function selectOn(
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    platforms[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

export function selectDaemonDelegationReads(): boolean {
  return selectOn(DAEMON_DELEGATION_READ_PLATFORMS);
}

function selectDaemonDelegationWorktreeReadHost(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_DELEGATION_WORKTREE_READ_PLATFORMS[platform] === true
  );
}

function selectDaemonDelegationReadHost(): boolean {
  const platform = hostPlatform();
  return platform !== null && DAEMON_DELEGATION_READ_PLATFORMS[platform];
}

function delegationReadUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.managedDelegation.daemonUnavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function managedDelegationQueryUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function assertDelegationDaemonNotLatched(
  unavailable: () => CanopyOperationError = delegationReadUnavailable,
): void {
  if (getElectronDaemonHealth().isLatched()) throw unavailable();
}

function isDaemonScope(scope: DelegationScopeParams): boolean {
  return !isAppManagedChatWorkspace(scope.projectId);
}

const owner = new AbortController();
let activeClient: ElectronDaemonClient | undefined;

async function getDelegationClient(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('delegation_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:delegation-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [MANAGED_DELEGATION_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  activeClient = session;
  attachStreamsToClient(session);
  return session;
}

async function onSession<T>(
  run: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  const session = await getDelegationClient();
  try {
    return await run(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function payloadOf(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

const DAEMON_LEASE_EXPIRED_MESSAGE = 'The client lease expired.';

function isLapsedLease(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    (payload.message === DAEMON_LEASE_REQUIRED_MESSAGE ||
      payload.message === DAEMON_LEASE_EXPIRED_MESSAGE)
  );
}

function fallsBackInProcess(error: unknown): boolean {
  return isCapabilityUnavailable(error) || isLapsedLease(error);
}

function isCapabilityUnavailable(error: unknown): boolean {
  return payloadOf(error)?.kind === 'capability_unavailable';
}

function failClosedOrInProcess(
  error: unknown,
  inProcess: null,
  unavailable?: () => CanopyOperationError,
): null;
function failClosedOrInProcess<T>(
  error: unknown,
  inProcess: () => Promise<T>,
  unavailable?: () => CanopyOperationError,
): Promise<T> | null;
function failClosedOrInProcess<T>(
  error: unknown,
  inProcess: (() => Promise<T>) | null,
  unavailable: () => CanopyOperationError = delegationReadUnavailable,
): Promise<T> | null {
  const reason = daemonUnreachableReason(error);
  if (reason !== null) {
    getElectronDaemonHealth().noteFallback('delegation_reads', reason);
    throw unavailable();
  }
  if (isCapabilityUnavailable(error)) return inProcess ? inProcess() : null;
  if (isLapsedLease(error)) throw unavailable();
  return null;
}

export async function readDelegationRootsInDaemon(
  scope: DelegationScopeParams,
  inProcess: () => Promise<ManagedDelegationRootsResult>,
): Promise<ManagedDelegationRootsResult> {
  if (!selectDaemonDelegationReadHost() || !isDaemonScope(scope)) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched();
  try {
    const result = await onSession((client) =>
      client.query('core.managedDelegation.roots.list', scope),
    );
    return result.entries;
  } catch (error) {
    const settled = failClosedOrInProcess(error, inProcess);
    if (settled) return settled;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function readDelegationTreeInDaemon(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  inProcess: () => Promise<ManagedDelegationTreeResult>,
): Promise<ManagedDelegationTreeResult> {
  if (!selectDaemonDelegationReadHost() || !isDaemonScope(target)) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched();
  try {
    const result = await onSession((client) =>
      client.query('core.managedDelegation.tree.get', target),
    );
    return { ok: true, entries: result.entries };
  } catch (error) {
    const settled = failClosedOrInProcess(error, inProcess);
    if (settled) return settled;
    return { ok: false, error: "Couldn't read the delegation tree." };
  }
}

export async function listDelegationActivityInDaemon(
  inProcess: () => ChatDelegationActivity[],
): Promise<ChatDelegationActivity[]> {
  const local = inProcess();
  if (!selectDaemonDelegationReads()) return local;
  if (
    (!activeClient || activeClient.signal.aborted) &&
    peekElectronDaemonHost() === undefined
  ) {
    return local;
  }
  try {
    const result = await onSession((client) =>
      client.query('core.managedDelegation.activity.list', {}),
    );
    return [...result.items];
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('delegation_reads', reason);
    }
    return local;
  }
}

export async function readHistoryDelegationItems(
  params: DelegationTranscriptGetParams,
): Promise<DelegationTranscriptGetResult['items']> {
  assertDelegationDaemonNotLatched();
  const result = await onSession((client) =>
    client.query('core.managedDelegation.transcript.get', {
      ...params,
      standaloneHistory: true,
    }),
  );
  return result.items;
}

export async function readDelegationTranscriptInDaemon(
  params: DelegationTranscriptGetParams,
  inProcess: () => Promise<ManagedDelegationTranscriptResult>,
): Promise<ManagedDelegationTranscriptResult> {
  if (params.standaloneHistory) {
    try {
      return { ok: true, items: await readHistoryDelegationItems(params) };
    } catch {
      return {
        ok: false,
        error: "Couldn't load the delegated task's transcript.",
      };
    }
  }
  const archived = params.archivedContainerId !== undefined;
  if (
    !selectDaemonDelegationReadHost() ||
    (!archived && !isDaemonScope(params))
  ) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched();
  try {
    const result = await onSession((client) =>
      client.query('core.managedDelegation.transcript.get', params),
    );
    return { ok: true, items: result.items };
  } catch (error) {
    const settled = failClosedOrInProcess(error, inProcess);
    if (settled) return settled;
    return {
      ok: false,
      error: "Couldn't load the delegated task's transcript.",
    };
  }
}

export async function readDelegationTranscriptPageInDaemon(
  params: DelegationTranscriptPageParams,
  inProcess: () => Promise<ManagedDelegationTranscriptPageResult>,
): Promise<ManagedDelegationTranscriptPageResult> {
  if (!selectDaemonDelegationReadHost() || !isDaemonScope(params)) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched();
  try {
    const page = await onSession((client) =>
      client.query('core.managedDelegation.transcript.page', params),
    );
    return { ok: true, ...page };
  } catch (error) {
    const settled = failClosedOrInProcess(error, inProcess);
    if (settled) return settled;
    const payload = payloadOf(error);
    if (payload?.code === 'core.managedDelegation.notFound') {
      return { ok: false, code: 'not_found', error: payload.message };
    }
    if (payload?.kind === 'invalid_argument') {
      return {
        ok: false,
        code: 'invalid_request',
        error: 'Invalid managed delegation request.',
      };
    }
    return {
      ok: false,
      code: 'failed',
      error: "Couldn't read the delegate's transcript.",
    };
  }
}

async function readDelegationWorktreeInDaemon<T>(
  params: DelegationRevisionParams,
  readLocal: () => Promise<T>,
  { failClosed = false }: { readonly failClosed?: boolean } = {},
  read: (client: ElectronDaemonClient) => Promise<T>,
  message: string,
): Promise<T | { ok: false; error: string }> {
  const failure = (): { ok: false; error: string } => ({
    ok: false,
    error: message,
  });
  const inProcess = (): Promise<T | { ok: false; error: string }> =>
    readLocal().catch(failure);
  if (!selectDaemonDelegationWorktreeReadHost() || !isDaemonScope(params)) {
    return inProcess();
  }
  if (failClosed) assertDelegationDaemonNotLatched();
  else if (getElectronDaemonHealth().isLatched()) return inProcess();
  try {
    return await onSession(read);
  } catch (error) {
    if (failClosed) {
      const settled = failClosedOrInProcess(error, inProcess);
      if (settled) return settled;
    } else {
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        getElectronDaemonHealth().noteFallback('delegation_reads', reason);
        return inProcess();
      }
      if (fallsBackInProcess(error)) return inProcess();
    }
    return failure();
  }
}

export function readDelegationWorktreeSummaryInDaemon(
  params: DelegationRevisionParams,
  inProcess: () => Promise<ManagedDelegationWorktreeSummaryResult>,
  options?: { readonly failClosed?: boolean },
): Promise<ManagedDelegationWorktreeSummaryResult> {
  return readDelegationWorktreeInDaemon<ManagedDelegationWorktreeSummaryResult>(
    params,
    inProcess,
    options,
    async (client) => {
      const { summary } = await client.query(
        'core.managedDelegation.worktree.summary',
        params,
      );
      return { ok: true, summary };
    },
    "Couldn't read the delegate's worktree summary.",
  );
}

export async function readDelegationLifetimeStatusInDaemon(
  scope: DelegationScopeParams,
  inProcess: () => Promise<ManagedDelegationLifetimeStatus>,
): Promise<ManagedDelegationLifetimeStatus> {
  if (!selectDaemonDelegationReadHost() || !isDaemonScope(scope)) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched();
  managedDelegationLifetimeStatus.track(scope);
  try {
    return await onSession((client) =>
      client.query('core.managedDelegation.lifetime.status', scope),
    );
  } catch (error) {
    const settled = failClosedOrInProcess(error, inProcess);
    if (settled) return settled;
    return { kind: 'error', reason: 'read_failed' };
  }
}

export async function readDelegationModelPolicyCatalogInDaemon(
  inProcess: () => Promise<ManagedDelegationPolicyCatalogResult>,
): Promise<ManagedDelegationPolicyCatalogResult> {
  if (!selectDaemonDelegationReadHost()) return inProcess();
  if (
    (!activeClient || activeClient.signal.aborted) &&
    peekElectronDaemonHost() === undefined
  ) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched();
  try {
    const result = await onSession((client) =>
      client.query('core.managedDelegation.modelPolicy.catalog', {}),
    );
    return { ok: true, catalog: result.catalog };
  } catch (error) {
    const settled = failClosedOrInProcess(error, inProcess);
    if (settled) return settled;
    return { ok: false, error: "Couldn't load the model catalog." };
  }
}

export function readDelegationChangesInDaemon(
  params: DelegationRevisionParams,
  inProcess: () => Promise<ManagedDelegationChangesResult>,
  options?: { readonly failClosed?: boolean },
): Promise<ManagedDelegationChangesResult> {
  return readDelegationWorktreeInDaemon<ManagedDelegationChangesResult>(
    params,
    inProcess,
    options,
    async (client) => {
      const { changes } = await client.query(
        'core.managedDelegation.changes.get',
        params,
      );
      return { ok: true, changes };
    },
    "Couldn't read the delegate's changes.",
  );
}

type ManagedDelegationSnapshotResult = z.output<
  (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
>;
type ManagedDelegationOutputReadResult = z.output<
  (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.output.read']['result']
>;

export async function readManagedDelegationGetInDaemon(
  params: z.input<typeof ManagedDelegationGetParamsSchema>,
  inProcess: () => Promise<ManagedDelegationSnapshotResult>,
): Promise<ManagedDelegationSnapshotResult> {
  const scope = {
    projectId: params.scope.workspaceId,
    worktreeId: params.scope.worktreeId,
  };
  if (!selectDaemonDelegationReadHost() || !isDaemonScope(scope)) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched(managedDelegationQueryUnavailable);
  try {
    return await onSession((client) =>
      client.query('core.managedDelegation.get', params),
    );
  } catch (error) {
    const settled = failClosedOrInProcess(
      error,
      inProcess,
      managedDelegationQueryUnavailable,
    );
    if (settled) return settled;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function readManagedDelegationListInDaemon(
  params: z.input<typeof ManagedDelegationListParamsSchema>,
  inProcess: () => Promise<z.output<typeof ManagedDelegationListResultSchema>>,
): Promise<z.output<typeof ManagedDelegationListResultSchema>> {
  const scope = {
    projectId: params.scope.workspaceId,
    worktreeId: params.scope.worktreeId,
  };
  if (!selectDaemonDelegationReadHost() || !isDaemonScope(scope)) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched(managedDelegationQueryUnavailable);
  try {
    return await onSession((client) =>
      client.query('core.managedDelegation.list', params),
    );
  } catch (error) {
    const settled = failClosedOrInProcess(
      error,
      inProcess,
      managedDelegationQueryUnavailable,
    );
    if (settled) return settled;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function readManagedDelegationLifetimeGetInDaemon(
  params: z.input<typeof ManagedDelegationLifetimeGetParamsSchema>,
  inProcess: () => Promise<
    z.output<typeof ManagedDelegationLifetimeGetResultSchema>
  >,
): Promise<z.output<typeof ManagedDelegationLifetimeGetResultSchema>> {
  const scope = {
    projectId: params.scope.workspaceId,
    worktreeId: params.scope.worktreeId,
  };
  if (!selectDaemonDelegationReadHost() || !isDaemonScope(scope)) {
    return inProcess();
  }
  assertDelegationDaemonNotLatched(managedDelegationQueryUnavailable);
  managedDelegationLifetimeStatus.track(scope);
  try {
    return await onSession((client) =>
      client.query('core.managedDelegation.lifetime.get', params),
    );
  } catch (error) {
    const settled = failClosedOrInProcess(
      error,
      inProcess,
      managedDelegationQueryUnavailable,
    );
    if (settled) return settled;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function readDelegationModelsListInDaemon(
  params: z.input<typeof ManagedDelegationModelsListParamsSchema>,
  inProcess: () => Promise<
    z.output<typeof ManagedDelegationModelsListResultSchema>
  >,
): Promise<z.output<typeof ManagedDelegationModelsListResultSchema>> {
  if (!selectDaemonDelegationReadHost()) return inProcess();
  assertDelegationDaemonNotLatched(managedDelegationQueryUnavailable);
  try {
    return await onSession((client) =>
      client.query('core.managedDelegation.models.list', params),
    );
  } catch (error) {
    failClosedOrInProcess(error, null, managedDelegationQueryUnavailable);
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

export async function readDelegationOutputInDaemon(
  params: z.input<typeof ManagedDelegationOutputReadParamsSchema>,
  inProcess: () => Promise<ManagedDelegationOutputReadResult>,
): Promise<ManagedDelegationOutputReadResult> {
  if (!selectDaemonDelegationReadHost()) return inProcess();
  assertDelegationDaemonNotLatched(managedDelegationQueryUnavailable);
  try {
    return await onSession((client) =>
      client.query('core.managedDelegation.output.read', params),
    );
  } catch (error) {
    failClosedOrInProcess(error, null, managedDelegationQueryUnavailable);
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

const activityListeners = new Set<(activity: ChatDelegationActivity) => void>();
const lifetimeListeners = new Set<
  (event: ManagedDelegationLifetimeChangedEvent) => void
>();

interface AttachedStream {
  readonly client: ElectronDaemonClient;
  close(): void;
}

let activityStream: AttachedStream | null = null;
let lifetimeStream: AttachedStream | null = null;
const settledActivity = new WeakSet<ElectronDaemonClient>();
const settledLifetime = new WeakSet<ElectronDaemonClient>();

function attachActivityStream(client: ElectronDaemonClient): void {
  if (
    activityListeners.size === 0 ||
    client.signal.aborted ||
    settledActivity.has(client) ||
    activityStream?.client === client
  ) {
    return;
  }
  activityStream?.close();
  activityStream = null;
  const controller = new AbortController();
  let handle: CanopyClientStreamHandle<
    DelegationActivityEventsItem,
    unknown
  > | null = null;
  let unsubscribe = (): void => undefined;
  const cleanup = (): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    unsubscribe();
    handle?.close();
    if (activityStream?.client === client) activityStream = null;
  };
  activityStream = { client, close: cleanup };
  void openWhenStreamCapacityAvailable(
    AbortSignal.any([controller.signal, client.signal]),
    () => client.openStream('core.managedDelegation.activity.events', {}),
  ).then(
    (opened) => {
      if (controller.signal.aborted || client.signal.aborted) {
        opened.close();
        return;
      }
      handle = opened;
      unsubscribe = opened.onFrame((frame) => {
        if (frame.kind === 'item') {
          for (const listener of Array.from(activityListeners)) {
            try {
              listener(frame.item.activity);
            } catch {}
          }
          return;
        }
        settledActivity.add(client);
        cleanup();
      });
    },
    (error) => {
      if (
        !controller.signal.aborted &&
        !client.signal.aborted &&
        payloadOf(error)?.kind === 'capability_unavailable'
      ) {
        settledActivity.add(client);
      }
      cleanup();
    },
  );
}

function attachLifetimeStream(client: ElectronDaemonClient): void {
  if (
    lifetimeListeners.size === 0 ||
    client.signal.aborted ||
    settledLifetime.has(client) ||
    lifetimeStream?.client === client
  ) {
    return;
  }
  lifetimeStream?.close();
  lifetimeStream = null;
  const controller = new AbortController();
  let handle: CanopyClientStreamHandle<
    DelegationLifetimeEventsItem,
    unknown
  > | null = null;
  let unsubscribe = (): void => undefined;
  const cleanup = (): void => {
    if (controller.signal.aborted) return;
    controller.abort();
    unsubscribe();
    handle?.close();
    if (lifetimeStream?.client === client) lifetimeStream = null;
  };
  lifetimeStream = { client, close: cleanup };
  void openWhenStreamCapacityAvailable(
    AbortSignal.any([controller.signal, client.signal]),
    () => client.openStream('core.managedDelegation.lifetime.events', {}),
  ).then(
    (opened) => {
      if (controller.signal.aborted || client.signal.aborted) {
        opened.close();
        return;
      }
      handle = opened;
      unsubscribe = opened.onFrame((frame) => {
        if (frame.kind === 'item') {
          for (const listener of Array.from(lifetimeListeners)) {
            try {
              listener({
                projectId: frame.item.projectId,
                worktreeId: frame.item.worktreeId,
              });
            } catch {}
          }
          return;
        }
        settledLifetime.add(client);
        cleanup();
      });
    },
    (error) => {
      if (
        !controller.signal.aborted &&
        !client.signal.aborted &&
        payloadOf(error)?.kind === 'capability_unavailable'
      ) {
        settledLifetime.add(client);
      }
      cleanup();
    },
  );
}

function attachStreamsToClient(client: ElectronDaemonClient): void {
  attachActivityStream(client);
  attachLifetimeStream(client);
}

export function subscribeDaemonDelegationActivity(
  listener: (activity: ChatDelegationActivity) => void,
): () => void {
  activityListeners.add(listener);
  if (selectDaemonDelegationReads()) {
    if (activeClient && !activeClient.signal.aborted) {
      attachActivityStream(activeClient);
    } else if (peekElectronDaemonHost() !== undefined) {
      void getDelegationClient().catch(() => undefined);
    }
  }
  return (): void => {
    activityListeners.delete(listener);
    if (activityListeners.size === 0) {
      activityStream?.close();
      activityStream = null;
    }
  };
}

export function subscribeDaemonDelegationLifetime(
  listener: (event: ManagedDelegationLifetimeChangedEvent) => void,
): () => void {
  lifetimeListeners.add(listener);
  if (selectDaemonDelegationReads()) {
    if (activeClient && !activeClient.signal.aborted) {
      attachLifetimeStream(activeClient);
    } else if (peekElectronDaemonHost() !== undefined) {
      void getDelegationClient().catch(() => undefined);
    }
  }
  return (): void => {
    lifetimeListeners.delete(listener);
    if (lifetimeListeners.size === 0) {
      lifetimeStream?.close();
      lifetimeStream = null;
    }
  };
}
