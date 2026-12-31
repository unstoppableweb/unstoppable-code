import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_CONFIG_TELEMETRY_SYNC_GRANTS,
  type CanopyCallerDescriptor,
  type CoreConfigTelemetrySyncIngestEventParams,
  type CoreConfigTelemetrySyncIngestSessionResult,
  type CoreConfigTelemetrySyncShareEligibilityResult,
  type CoreConfigTelemetrySyncStatusSnapshot,
} from '@canopy/protocol/canopy-core';
import type {
  PrStateValue,
  TelemetryAttentionReason,
  TelemetryAttentionState,
  TelemetryPullRequestPayload,
} from '@canopy/protocol';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  peekElectronDaemonHost,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's daemon route for `telemetry-sync:*` via
 * `core.config.telemetrySync.*` (CAN-9905).
 *
 * Selected on macOS, Linux, and Windows (`win32: true`) over main's proven
 * launching desktop peer. Core-daemon is the sole writer of `sync-map.json`
 * and `queue.jsonl`; there is no in-process fallback writer. Any daemon
 * outage, data-root mismatch, or refusal fails closed.
 */
export const DAEMON_TELEMETRY_SYNC_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_STATUS_GET = 'core.config.telemetrySync.status.get' as const;
const OP_SYNC_NOW = 'core.config.telemetrySync.syncNow' as const;
const OP_ACTIVITY_RECORD = 'core.config.telemetrySync.activity.record' as const;
const OP_WORKTREE_FLUSH = 'core.config.telemetrySync.worktree.flush' as const;
const OP_WORKTREE_REFRESH =
  'core.config.telemetrySync.worktree.refreshMetadata' as const;
const OP_WORKTREE_DRAIN =
  'core.config.telemetrySync.worktree.drainForDeletion' as const;
const OP_ATTENTION_RECORD =
  'core.config.telemetrySync.attention.record' as const;
const OP_PREFS_REFRESH =
  'core.config.telemetrySync.preferences.refresh' as const;
const OP_SESSION_INGEST_SHARE =
  'core.config.telemetrySync.session.ingestForShare' as const;
const OP_SESSION_SHARE_ELIGIBILITY =
  'core.config.telemetrySync.session.shareEligibility' as const;
const OP_INGEST_EVENT = 'core.config.telemetrySync.ingest.event' as const;
const OP_RECONCILE_GET_STATE =
  'core.config.telemetrySync.reconcile.getState' as const;
const OP_RECONCILE_ENQUEUE =
  'core.config.telemetrySync.reconcile.enqueue' as const;
const OP_STATUS_EVENTS = 'core.config.telemetrySync.status.events' as const;

export interface TelemetryHostContextPayload {
  readonly relayDeviceId: string | null;
  readonly notificationProducerId: string | null;
}

let owner = new AbortController();
let refreshedHandoverDaemonKey: string | null = null;
let inFlightAcquire: Promise<ElectronDaemonClient | null> | null = null;
let lastAcquiredClientKey: string | null = null;
let lastAcquiredClient: ElectronDaemonClient | null = null;
let clientGeneration = 0;
const clientGenerations = new WeakMap<ElectronDaemonClient, number>();
let hostContextProvider: (() => Promise<TelemetryHostContextPayload>) | null =
  null;
const syncedHostContextByClient = new WeakMap<ElectronDaemonClient, string>();
const hostContextSyncChainByClient = new WeakMap<
  ElectronDaemonClient,
  Promise<void>
>();

/**
 * Register a volatile host-context provider so dependent daemon RPCs
 * (`ingest.event`, `attention.record`, `syncNow`, `worktree.flush`,
 * `worktree.refreshMetadata`) guarantee `hostContext` is acknowledged on the
 * EXACT `ElectronDaemonClient` instance before sending the dependent RPC.
 */
export function setTelemetryHostContextProvider(
  provider: (() => Promise<TelemetryHostContextPayload>) | null,
): void {
  hostContextProvider = provider;
}

export function clearTelemetryHostContextProvider(
  provider: () => Promise<TelemetryHostContextPayload>,
): void {
  if (hostContextProvider === provider) {
    hostContextProvider = null;
  }
}

async function ensureHostContextForClient(
  client: ElectronDaemonClient,
): Promise<void> {
  const provider = hostContextProvider;
  if (provider === null) {
    // No same-client ACK is possible without a provider; the dependent
    // operation must not upload without host context, so refuse it.
    throw new Error('Telemetry host context is not available yet');
  }
  const previous =
    hostContextSyncChainByClient.get(client) ?? Promise.resolve();
  const run = previous.then(async () => {
    if (owner.signal.aborted || client.signal.aborted) return;
    const payload = await provider();
    const digest = JSON.stringify([
      payload.relayDeviceId,
      payload.notificationProducerId,
    ]);
    if (syncedHostContextByClient.get(client) === digest) return;
    const result = await client.instruction(
      OP_INGEST_EVENT,
      {
        kind: 'hostContext',
        relayDeviceId: payload.relayDeviceId,
        notificationProducerId: payload.notificationProducerId,
      },
      { signal: owner.signal },
    );
    if (!result.accepted) {
      // The dependent operation must not upload without this client's host
      // context (relay and notification provenance), so refuse it instead.
      throw new Error('Telemetry host context was not accepted by core-daemon');
    }
    syncedHostContextByClient.set(client, digest);
  });
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  hostContextSyncChainByClient.set(client, settled);
  await run;
}

function noteAcquiredClient(client: ElectronDaemonClient): number {
  const key = daemonIdentityKey(client);
  if (client !== lastAcquiredClient || key !== lastAcquiredClientKey) {
    lastAcquiredClient = client;
    lastAcquiredClientKey = key;
    clientGeneration += 1;
  }
  clientGenerations.set(client, clientGeneration);
  return clientGeneration;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function isVerifiedLaunchingPeer(): boolean {
  return peekElectronDaemonHost()?.owner.hasSpawned() === true;
}

async function claimDaemonOwnership(): Promise<void> {
  try {
    const { getDaemonPipelineOwnerClient } =
      await import('../canopy-runtime/electron-daemon-owner');
    await getDaemonPipelineOwnerClient();
  } catch {
    // Caller rechecks `isVerifiedLaunchingPeer()` and fails closed when unproven.
  }
}

function daemonIdentityKey(client: ElectronDaemonClient): string {
  const identity: ElectronDaemonClient['identity'] | undefined =
    client.identity;
  return identity
    ? `${identity.runtimeId}\0${identity.daemonEpoch}`
    : 'default';
}

async function connectSession(caller: CanopyCallerDescriptor): Promise<{
  readonly session: ElectronDaemonSession<ElectronDaemonClient>;
  readonly client: ElectronDaemonClient;
}> {
  try {
    const session = await getElectronDaemonConnections().get(
      caller,
      owner.signal,
    );
    return { session, client: session.client };
  } catch (error) {
    throw owner.signal.aborted || daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'connection_lost');
  }
}

async function acquireSessionOnce(): Promise<ElectronDaemonClient | null> {
  const platform = hostPlatform();
  if (platform === null || DAEMON_TELEMETRY_SYNC_PLATFORMS[platform] !== true) {
    return null;
  }
  const health = getElectronDaemonHealth();
  if (health.isLatched() || owner.signal.aborted) {
    return null;
  }
  // Never enable the `preferences` consumer here: the preferences store
  // enables it once its first daemon attempt settles (CAN-5541). This runs
  // at startup, before the W5 handoff, so enabling it early turns the
  // store's expected pre-handoff disk fallback into a health latch that
  // refuses the handoff and blocks launch (CAN-9905).

  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    logMainProcessWarn('Telemetry sync unavailable', {
      operation: OP_STATUS_GET,
      code: 'data_root_mismatch',
    });
    return null;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:telemetry-sync',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access],
  };

  let connected = await connectSession(caller);
  if (!connected.client.manifest.has('operations', OP_STATUS_GET)) {
    const daemonKey = daemonIdentityKey(connected.client);
    if (refreshedHandoverDaemonKey === daemonKey) {
      return null;
    }
    if (!isVerifiedLaunchingPeer()) {
      await claimDaemonOwnership();
    }
    if (!isVerifiedLaunchingPeer()) {
      return null;
    }
    const previousKey = refreshedHandoverDaemonKey;
    refreshedHandoverDaemonKey = daemonKey;
    await connected.session.close().catch(() => undefined);
    try {
      connected = await connectSession(caller);
    } catch (error) {
      refreshedHandoverDaemonKey = previousKey;
      throw error;
    }
    refreshedHandoverDaemonKey = daemonIdentityKey(connected.client);
    if (!connected.client.manifest.has('operations', OP_STATUS_GET)) {
      return null;
    }
  }
  return connected.client;
}

async function acquireClient(): Promise<ElectronDaemonClient> {
  if (inFlightAcquire === null) {
    const attempt = acquireSessionOnce();
    inFlightAcquire = attempt;
    try {
      const client = await attempt;
      if (client === null) {
        throw new Error('Core daemon telemetry sync is unavailable.');
      }
      noteAcquiredClient(client);
      return client;
    } catch (error) {
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        getElectronDaemonHealth().noteFallback('preferences', reason);
      }
      throw error;
    } finally {
      if (inFlightAcquire === attempt) {
        inFlightAcquire = null;
      }
    }
  }
  const client = await inFlightAcquire;
  if (client === null) {
    throw new Error('Core daemon telemetry sync is unavailable.');
  }
  return client;
}

async function runWithClient<T>(
  op: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  const client = await acquireClient();
  try {
    return await op(client);
  } catch (error) {
    const wrapped =
      client.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('preferences', reason);
    }
    throw wrapped;
  }
}

export function getTelemetrySyncStatusInDaemon(): Promise<CoreConfigTelemetrySyncStatusSnapshot> {
  return runWithClient((client) =>
    client.query(OP_STATUS_GET, {}, { signal: owner.signal }),
  );
}

export function syncTelemetryNowInDaemon(
  options: { readonly userInitiated?: boolean } = {},
): Promise<CoreConfigTelemetrySyncStatusSnapshot> {
  return runWithClient(async (client) => {
    await ensureHostContextForClient(client);
    return client.instruction(
      OP_SYNC_NOW,
      {
        ...(options.userInitiated !== undefined
          ? { userInitiated: options.userInitiated }
          : {}),
      },
      { signal: owner.signal },
    );
  });
}

export async function recordTelemetryUserActivityInDaemon(
  projectId: string,
  worktreeId: string,
  at?: string,
): Promise<boolean> {
  const result = await runWithClient((client) =>
    client.instruction(
      OP_ACTIVITY_RECORD,
      {
        projectId,
        worktreeId,
        ...(at !== undefined ? { at } : {}),
      },
      { signal: owner.signal },
    ),
  );
  return result.recorded;
}

export async function flushTelemetryWorktreeNowInDaemon(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  // A flush only skips core-daemon's debounce for events this process already
  // sent, which needed a client. Session removal calls this on every chat
  // close, so never connect to (or launch) core-daemon just to flush: with no
  // live client, the daemon's own debounce still uploads its durable queue.
  if (
    inFlightAcquire === null &&
    (lastAcquiredClient === null || lastAcquiredClient.signal.aborted)
  ) {
    return;
  }
  await runWithClient(async (client) => {
    await ensureHostContextForClient(client);
    return client.instruction(
      OP_WORKTREE_FLUSH,
      { projectId, worktreeId },
      { signal: owner.signal },
    );
  });
}

export async function refreshTelemetryWorktreeMetadataInDaemon(
  projectId: string,
  worktreeId: string,
  targetOrganizationId?: string | null,
): Promise<boolean> {
  const result = await runWithClient(async (client) => {
    await ensureHostContextForClient(client);
    return client.instruction(
      OP_WORKTREE_REFRESH,
      {
        projectId,
        worktreeId,
        ...(targetOrganizationId !== undefined ? { targetOrganizationId } : {}),
      },
      { signal: owner.signal },
    );
  });
  return result.queued;
}

export async function drainTelemetryWorktreeForDeletionInDaemon(
  projectId: string,
  worktreeId: string,
  options: { readonly fenceOnly?: boolean } = {},
): Promise<void> {
  await runWithClient(async (client) => {
    // A full drain uploads immediately, so it needs this client's host
    // context first; a fence-only drain never uploads.
    if (options.fenceOnly !== true) {
      await ensureHostContextForClient(client);
    }
    return client.instruction(
      OP_WORKTREE_DRAIN,
      {
        projectId,
        worktreeId,
        ...(options.fenceOnly === true ? { fenceOnly: true } : {}),
      },
      { signal: owner.signal },
    );
  });
}

export async function recordTelemetryAttentionInDaemon(input: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly state: TelemetryAttentionState;
  readonly reason: TelemetryAttentionReason;
  readonly since?: string;
  readonly detail?: string;
}): Promise<boolean> {
  const result = await runWithClient(async (client) => {
    await ensureHostContextForClient(client);
    return client.instruction(
      OP_ATTENTION_RECORD,
      {
        projectId: input.projectId,
        worktreeId: input.worktreeId,
        chatId: input.chatId,
        state: input.state,
        reason: input.reason,
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
      },
      { signal: owner.signal },
    );
  });
  return result.queued;
}

export function refreshTelemetryPreferencesInDaemon(): Promise<CoreConfigTelemetrySyncStatusSnapshot> {
  return runWithClient((client) =>
    client.instruction(OP_PREFS_REFRESH, {}, { signal: owner.signal }),
  );
}

export function ingestTelemetrySessionForShareInDaemon(input: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly useSelectedContext?: boolean;
  readonly selectedOrganizationId?: string | null;
}): Promise<CoreConfigTelemetrySyncIngestSessionResult> {
  return runWithClient(async (client) => {
    await ensureHostContextForClient(client);
    return client.instruction(
      OP_SESSION_INGEST_SHARE,
      {
        projectId: input.projectId,
        worktreeId: input.worktreeId,
        chatId: input.chatId,
        ...(input.useSelectedContext !== undefined
          ? { useSelectedContext: input.useSelectedContext }
          : {}),
        ...(input.selectedOrganizationId !== undefined
          ? { selectedOrganizationId: input.selectedOrganizationId }
          : {}),
      },
      { signal: owner.signal },
    );
  });
}

/**
 * `runs:share-eligibility` on core-daemon (CAN-9910): whether a chat's run can
 * be shared, judged by the daemon's org policy and audit history. A read, so
 * it needs no host context. `selectedOrganizationId` is main's selected
 * workspace context (null for Personal), always sent so the daemon judges the
 * owner the share itself will be judged by. A daemon main cannot reach, or a
 * refusal, rejects: there is no in-process answer.
 */
export function getShareRunEligibilityInDaemon(input: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly selectedOrganizationId: string | null;
}): Promise<CoreConfigTelemetrySyncShareEligibilityResult> {
  return runWithClient((client) =>
    client.query(
      OP_SESSION_SHARE_ELIGIBILITY,
      {
        projectId: input.projectId,
        worktreeId: input.worktreeId,
        chatId: input.chatId,
        useSelectedContext: true,
        selectedOrganizationId: input.selectedOrganizationId,
      },
      { signal: owner.signal },
    ),
  );
}

export async function ingestTelemetryEventInDaemon(
  params: CoreConfigTelemetrySyncIngestEventParams,
): Promise<boolean> {
  const result = await runWithClient(async (client) => {
    if (params.kind !== 'hostContext') {
      await ensureHostContextForClient(client);
    }
    return client.instruction(OP_INGEST_EVENT, params, {
      signal: owner.signal,
    });
  });
  return result.accepted;
}

export async function ensureTelemetryHostContextInDaemon(): Promise<void> {
  await runWithClient(async (client) => {
    await ensureHostContextForClient(client);
  });
}

/**
 * Push volatile host context and return the exact daemon client generation
 * that acknowledged the RPC (CAN-9905), rather than sampling a global counter.
 */
export async function ingestTelemetryHostContextInDaemon(params: {
  readonly relayDeviceId?: string | null;
  readonly notificationProducerId?: string | null;
}): Promise<{ readonly accepted: boolean; readonly generation: number }> {
  return runWithClient(async (client) => {
    const generation =
      clientGenerations.get(client) ?? noteAcquiredClient(client);
    const result = await client.instruction(
      OP_INGEST_EVENT,
      {
        kind: 'hostContext',
        ...(params.relayDeviceId !== undefined
          ? { relayDeviceId: params.relayDeviceId }
          : {}),
        ...(params.notificationProducerId !== undefined
          ? { notificationProducerId: params.notificationProducerId }
          : {}),
      },
      { signal: owner.signal },
    );
    if (
      result.accepted &&
      params.relayDeviceId !== undefined &&
      params.notificationProducerId !== undefined
    ) {
      syncedHostContextByClient.set(
        client,
        JSON.stringify([params.relayDeviceId, params.notificationProducerId]),
      );
    }
    return { accepted: result.accepted, generation };
  });
}

export function getTelemetryReconcileStateInDaemon(
  projectId?: string,
): Promise<{
  readonly syncedKeysByProject: Readonly<Record<string, readonly string[]>>;
  readonly syncedUrls: readonly string[];
  readonly syncedStates: ReadonlyArray<{
    readonly url: string;
    readonly state: PrStateValue | null;
  }>;
}> {
  return runWithClient((client) =>
    client.query(
      OP_RECONCILE_GET_STATE,
      { ...(projectId !== undefined ? { projectId } : {}) },
      { signal: owner.signal },
    ),
  );
}

export async function enqueueReconciledPullRequestsInDaemon(
  projectId: string,
  payloads: TelemetryPullRequestPayload[],
  options: { readonly stateUpdate?: boolean } = {},
): Promise<{ readonly enqueued: number; readonly acceptedUrls: string[] }> {
  const result = await runWithClient(async (client) => {
    await ensureHostContextForClient(client);
    return client.instruction(
      OP_RECONCILE_ENQUEUE,
      {
        projectId,
        payloads,
        ...(options.stateUpdate === true ? { stateUpdate: true } : {}),
      },
      { signal: owner.signal },
    );
  });
  return {
    enqueued: result.enqueued,
    acceptedUrls: [...result.acceptedUrls],
  };
}

const STREAM_RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 5_000] as const;
const PRE_TEARDOWN_FLUSH_TIMEOUT_MS = 2_000;

const snapshotListeners = new Set<
  (snapshot: CoreConfigTelemetrySyncStatusSnapshot) => void
>();
const reconnectListeners = new Set<(generation: number) => void>();
const beforeTeardownFlushHooks = new Set<() => Promise<void>>();

let connectionGeneration = 0;
let streamAttemptSeq = 0;
let activeStreamAttemptId = 0;
let sharedStreamClose: (() => void) | null = null;
let sharedStreamConnecting = false;
let sharedStreamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let sharedStreamBackoffIndex = 0;

function clearSharedStreamTimer(): void {
  if (sharedStreamReconnectTimer !== null) {
    clearTimeout(sharedStreamReconnectTimer);
    sharedStreamReconnectTimer = null;
  }
}

function closeSharedStream(): void {
  clearSharedStreamTimer();
  activeStreamAttemptId = 0;
  const close = sharedStreamClose;
  sharedStreamClose = null;
  close?.();
}

function notifySnapshotListeners(
  snapshot: CoreConfigTelemetrySyncStatusSnapshot,
): void {
  for (const listener of Array.from(snapshotListeners)) {
    try {
      listener(snapshot);
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function notifyReconnectListeners(generation: number): void {
  for (const listener of Array.from(reconnectListeners)) {
    try {
      listener(generation);
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function scheduleSharedStreamReconnect(sessionOwner: AbortController): void {
  if (
    sessionOwner !== owner ||
    sessionOwner.signal.aborted ||
    snapshotListeners.size === 0 ||
    sharedStreamReconnectTimer !== null
  ) {
    return;
  }
  const delay =
    STREAM_RECONNECT_DELAYS_MS[
      Math.min(sharedStreamBackoffIndex, STREAM_RECONNECT_DELAYS_MS.length - 1)
    ] ?? 5_000;
  sharedStreamBackoffIndex += 1;
  sharedStreamReconnectTimer = setTimeout(() => {
    sharedStreamReconnectTimer = null;
    ensureSharedSnapshotStream(sessionOwner);
  }, delay);
  sharedStreamReconnectTimer.unref?.();
}

function ensureSharedSnapshotStream(sessionOwner: AbortController): void {
  if (
    sessionOwner !== owner ||
    sessionOwner.signal.aborted ||
    snapshotListeners.size === 0 ||
    sharedStreamConnecting ||
    sharedStreamClose !== null
  ) {
    return;
  }
  clearSharedStreamTimer();
  sharedStreamConnecting = true;
  const attemptId = ++streamAttemptSeq;

  void (async (): Promise<void> => {
    let endedEarly = false;
    let receivedLiveItem = false;
    let attemptClose: (() => void) | null = null;
    let detachClientAbort: (() => void) | null = null;
    const attemptAbort = new AbortController();

    const terminateAttempt = (scheduleRetry: boolean): void => {
      endedEarly = true;
      if (!attemptAbort.signal.aborted) {
        attemptAbort.abort();
      }
      detachClientAbort?.();
      detachClientAbort = null;
      const close = attemptClose;
      attemptClose = null;
      if (activeStreamAttemptId === attemptId) {
        activeStreamAttemptId = 0;
        sharedStreamClose = null;
      }
      close?.();
      if (scheduleRetry) {
        scheduleSharedStreamReconnect(sessionOwner);
      }
    };

    try {
      const client = await acquireClient();
      if (
        sessionOwner !== owner ||
        sessionOwner.signal.aborted ||
        snapshotListeners.size === 0
      ) {
        return;
      }

      const onClientAbort = (): void => {
        terminateAttempt(true);
      };
      if (client.signal.aborted) {
        scheduleSharedStreamReconnect(sessionOwner);
        return;
      }
      client.signal.addEventListener('abort', onClientAbort, { once: true });
      detachClientAbort = (): void => {
        client.signal.removeEventListener('abort', onClientAbort);
      };

      const handle = await client.openStream(
        OP_STATUS_EVENTS,
        {},
        {
          signal: sessionOwner.signal,
          onFrame: (frame): void => {
            if (sessionOwner !== owner || sessionOwner.signal.aborted) return;
            if (frame.kind === 'item') {
              receivedLiveItem = true;
              sharedStreamBackoffIndex = 0;
              notifySnapshotListeners(frame.item);
              return;
            }
            if (frame.kind === 'end') {
              terminateAttempt(true);
            }
          },
        },
      );

      // If the stream delivered an early terminal `end` or client aborted
      // before `openStream()` resolved, close this handle immediately and do
      // NOT install it as the active shared stream.
      if (
        endedEarly ||
        client.signal.aborted ||
        sessionOwner !== owner ||
        sessionOwner.signal.aborted ||
        snapshotListeners.size === 0
      ) {
        detachClientAbort?.();
        detachClientAbort = null;
        handle.close();
        if (endedEarly) {
          scheduleSharedStreamReconnect(sessionOwner);
        }
        return;
      }

      sharedStreamBackoffIndex = 0;
      attemptClose = (): void => handle.close();
      activeStreamAttemptId = attemptId;
      sharedStreamClose = (): void => terminateAttempt(false);
      // Clear `sharedStreamConnecting` as soon as the stream handle is
      // installed so an independent catch-up query can never consume a
      // reconnect timer if the stream ends immediately afterward.
      sharedStreamConnecting = false;
      connectionGeneration += 1;
      notifyReconnectListeners(connectionGeneration);

      // Run catch-up independently with attempt-scoped cancellation and
      // discard its snapshot if any live frame has already arrived on this
      // attempt so a slow query can never regress status.
      if (!receivedLiveItem) {
        const catchUpSignal = AbortSignal.any([
          sessionOwner.signal,
          attemptAbort.signal,
        ]);
        void client
          .query(OP_STATUS_GET, {}, { signal: catchUpSignal })
          .then((snapshot) => {
            if (
              !receivedLiveItem &&
              !endedEarly &&
              activeStreamAttemptId === attemptId &&
              sessionOwner === owner &&
              !sessionOwner.signal.aborted
            ) {
              notifySnapshotListeners(snapshot);
            }
          })
          .catch(() => undefined);
      }
    } catch {
      detachClientAbort?.();
      detachClientAbort = null;
      scheduleSharedStreamReconnect(sessionOwner);
    } finally {
      sharedStreamConnecting = false;
    }
  })();
}

/** Current daemon client generation (increments whenever a new daemon client/epoch connects). */
export function getDaemonTelemetrySyncConnectionGeneration(): number {
  return clientGeneration;
}

/**
 * Subscribe to daemon stream connect/reconnect notifications so callers can
 * re-sync volatile host context and replay in-memory retry buffers.
 */
export function subscribeDaemonTelemetrySyncReconnected(
  onReconnect: (generation: number) => void,
): () => void {
  reconnectListeners.add(onReconnect);
  return (): void => {
    reconnectListeners.delete(onReconnect);
  };
}

/**
 * Register a pre-teardown flush hook invoked by `disposeElectronDaemonFiles()`
 * BEFORE daemon connections are torn down on desktop quit (CAN-9905).
 */
export function registerTelemetrySyncBeforeTeardownFlush(
  flush: () => Promise<void>,
): () => void {
  beforeTeardownFlushHooks.add(flush);
  return (): void => {
    beforeTeardownFlushHooks.delete(flush);
  };
}

/**
 * Run registered telemetry-sync pre-teardown flushes while daemon connections
 * are still open, bounded by `PRE_TEARDOWN_FLUSH_TIMEOUT_MS`.
 */
export async function flushTelemetrySyncBeforeDaemonTeardown(): Promise<void> {
  if (beforeTeardownFlushHooks.size === 0) return;
  const hooks = Array.from(beforeTeardownFlushHooks);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.allSettled(hooks.map((hook) => hook())),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PRE_TEARDOWN_FLUSH_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Subscribe to the daemon's `core.config.telemetrySync.status.events` stream
 * over one shared reconnectable subscription. Automatically reopens with
 * bounded backoff after terminal `end` frames or daemon restarts and queries a
 * fresh snapshot upon each connection.
 */
export function subscribeTelemetrySyncSnapshotsInDaemon(
  onSnapshot: (snapshot: CoreConfigTelemetrySyncStatusSnapshot) => void,
): () => void {
  snapshotListeners.add(onSnapshot);
  ensureSharedSnapshotStream(owner);
  return (): void => {
    snapshotListeners.delete(onSnapshot);
    if (snapshotListeners.size === 0) {
      closeSharedStream();
    }
  };
}

/** Tests only: abort and reset the shared main-process telemetry-sync session. */
export function resetDaemonTelemetrySyncSessionForTests(): void {
  closeSharedStream();
  snapshotListeners.clear();
  reconnectListeners.clear();
  beforeTeardownFlushHooks.clear();
  sharedStreamConnecting = false;
  sharedStreamBackoffIndex = 0;
  connectionGeneration = 0;
  streamAttemptSeq = 0;
  activeStreamAttemptId = 0;
  lastAcquiredClient = null;
  lastAcquiredClientKey = null;
  clientGeneration = 0;
  hostContextProvider = null;
  owner.abort();
  owner = new AbortController();
  refreshedHandoverDaemonKey = null;
  inFlightAcquire = null;
}
