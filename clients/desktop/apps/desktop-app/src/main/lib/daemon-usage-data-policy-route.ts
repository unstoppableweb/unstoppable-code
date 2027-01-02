import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CORE_CONFIG_USAGE_DATA_POLICY_GRANTS } from '@canopy/protocol/canopy-core';
import {
  ORG_PROHIBITABLE_USAGE_DATA_KEYS,
  USAGE_DATA_KEYS,
  type UsageDataPolicySnapshot,
  type UsageDataPreferences,
  type UsageDataProhibitionSource,
} from '@canopy/protocol/usage-data';
import {
  isDaemonCloudAccountSignedOutConfirmed,
  subscribeDaemonCloudAccountReconciled,
} from '../canopy-cloud/daemon-account-provisioning';
import {
  isDaemonUsageDataPolicyInvalidationStreamUnavailable,
  subscribeDaemonUsageDataPolicyInvalidated,
  subscribeDaemonUsageDataPolicyInvalidationStreamState,
} from '../canopy-runtime/daemon-preferences-route';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonConnectionsDisposed,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from './paths';
import {
  readHostAuthority,
  restrictionsOf,
  subscribeHostAuthority,
  usageDataTargetOf,
  type HostAuthority,
} from './preference-host-authority';
import { getUsageDataPolicy } from './usage-data-policy';
import { getWorkspaceContextService } from './workspace-context-service';

export const DAEMON_USAGE_DATA_POLICY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const OP_GET = 'core.config.usageDataPolicy.get' as const;
const MAX_GENERATION_RETRIES = 2;

let routeSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
let policyGeneration = 0;
let lossGeneration = 0;
let publishSequence = 0;
let hostAuthorityUnsubscribe: (() => void) | null = null;
let healthLossUnsubscribe: (() => void) | null = null;
let connectionsDisposedUnsubscribe: (() => void) | null = null;
let daemonInvalidatedFenceUnsubscribe: (() => void) | null = null;
let invalidationStreamLossUnsubscribe: (() => void) | null = null;
let latestMainPushSnapshot: UsageDataPolicySnapshot | null = null;
let lastDaemonBackedSnapshot: UsageDataPolicySnapshot | null = null;
let lastPublishedSnapshot: UsageDataPolicySnapshot | null = null;
let lastPublishedGeneration = 0;
let lastPublishedKind: 'daemon' | 'narrowed' | 'outage' | null = null;
let watchedSession: ElectronDaemonClient | null = null;
let unwatchSession: (() => void) | null = null;
const rendererSubscribers = new Set<
  (snapshot: UsageDataPolicySnapshot) => void
>();

class SupersededReadError extends Error {
  constructor() {
    super('Usage-data policy read was superseded by a newer generation.');
  }
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonUsageDataPolicy(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_USAGE_DATA_POLICY_PLATFORMS[platform] === true
  );
}

function usageDataPolicyUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function clearWatchedSession(): void {
  unwatchSession?.();
  unwatchSession = null;
  watchedSession = null;
}

function ensureRouteLifecycleWatchers(): void {
  if (hostAuthorityUnsubscribe === null) {
    hostAuthorityUnsubscribe = subscribeHostAuthority(() => {
      policyGeneration += 1;
    });
  }
  if (healthLossUnsubscribe === null) {
    healthLossUnsubscribe =
      getElectronDaemonHealth().onStatusChanged?.((status) => {
        if (status.state !== 'ok') {
          handleDaemonConnectionLost();
        }
      }) ?? null;
  }
  if (connectionsDisposedUnsubscribe === null) {
    connectionsDisposedUnsubscribe = onElectronDaemonConnectionsDisposed(() => {
      clearWatchedSession();
      handleDaemonConnectionLost();
    });
  }
  if (daemonInvalidatedFenceUnsubscribe === null) {
    daemonInvalidatedFenceUnsubscribe =
      subscribeDaemonUsageDataPolicyInvalidated(() => {
        policyGeneration += 1;
      });
  }
  if (invalidationStreamLossUnsubscribe === null) {
    invalidationStreamLossUnsubscribe =
      subscribeDaemonUsageDataPolicyInvalidationStreamState((state) => {
        if (state === 'unavailable') {
          handleDaemonConnectionLost();
        }
      });
  }
}

function currentMainRestrictionsSnapshot(): UsageDataPolicySnapshot | null {
  if (latestMainPushSnapshot !== null) {
    return latestMainPushSnapshot;
  }
  try {
    return getUsageDataPolicy().getUsageDataPolicySnapshot();
  } catch {
    return null;
  }
}

const sessions = (): ElectronDaemonRouteSessions<ElectronDaemonClient> =>
  (routeSessions ??= createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations: [OP_GET],
    clientInstanceId: 'electron-main:config-reads',
    grants: [CORE_CONFIG_USAGE_DATA_POLICY_GRANTS.read],
    selected: selectDaemonUsageDataPolicy,
    unavailable: usageDataPolicyUnavailable,
    notOffered: usageDataPolicyUnavailable,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('preferences', true),
      noteFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('preferences', reason),
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  }));

function buildFailClosedUnavailableSnapshot(
  authority: HostAuthority | null,
  mainSnapshot: UsageDataPolicySnapshot | null,
  priorSnapshot: UsageDataPolicySnapshot | null = null,
): UsageDataPolicySnapshot {
  const basePreferences: UsageDataPreferences = authority?.served.usageData
    ? { ...authority.served.usageData }
    : priorSnapshot
      ? { ...priorSnapshot.preferences }
      : mainSnapshot
        ? { ...mainSnapshot.preferences }
        : {
            productAnalytics: false,
            sessionReplay: false,
            errorReports: false,
            activeUseSignal: false,
            featureFlagIdentity: false,
            skillSafetyCheck: false,
          };
  const consentPending =
    mainSnapshot?.consentPending === true ||
    priorSnapshot?.consentPending === true ||
    authority?.pending.consentWithdrawn === true ||
    (authority?.kind === 'confirmed' &&
      !usageDataTargetOf(authority).consent.accepted);
  const prohibitedBy: UsageDataPolicySnapshot['prohibitedBy'] = {};
  for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
    const merged = mergeProhibitionSource(
      priorSnapshot?.prohibitedBy[key],
      mainSnapshot?.prohibitedBy[key],
      consentPending,
    );
    if (consentPending) {
      if (merged && merged.organizationName !== null) {
        prohibitedBy[key] = { organizationName: merged.organizationName };
      }
    } else {
      prohibitedBy[key] = merged ?? { organizationName: null };
    }
  }
  const effective: UsageDataPreferences = {
    productAnalytics: false,
    sessionReplay: false,
    errorReports: false,
    activeUseSignal: false,
    featureFlagIdentity: false,
    skillSafetyCheck: false,
  };
  return {
    preferences: basePreferences,
    effective,
    prohibitedBy,
    ...(consentPending ? { consentPending: true as const } : {}),
  };
}

function mergeProhibitionSource(
  left: UsageDataProhibitionSource | undefined,
  right: UsageDataProhibitionSource | undefined,
  consentPending: boolean,
): UsageDataProhibitionSource | undefined {
  const effectiveLeft =
    consentPending && left?.preferencesUnreadable === true
      ? left.organizationName !== null
        ? { organizationName: left.organizationName }
        : undefined
      : left;
  const effectiveRight =
    consentPending && right?.preferencesUnreadable === true
      ? right.organizationName !== null
        ? { organizationName: right.organizationName }
        : undefined
      : right;
  if (effectiveLeft === undefined) {
    return effectiveRight ? { ...effectiveRight } : undefined;
  }
  if (effectiveRight === undefined) {
    return { ...effectiveLeft };
  }
  const organizationName =
    effectiveLeft.organizationName ?? effectiveRight.organizationName;
  const preferencesUnreadable =
    !consentPending &&
    (effectiveLeft.preferencesUnreadable === true ||
      effectiveRight.preferencesUnreadable === true);
  return {
    organizationName,
    ...(preferencesUnreadable ? { preferencesUnreadable: true as const } : {}),
  };
}

export function narrowUsageDataPolicySnapshotWithPendingRestrictions(
  snapshot: UsageDataPolicySnapshot,
  authority: HostAuthority | null,
): UsageDataPolicySnapshot {
  if (authority === null) return snapshot;
  const { revokedFlows, consentWithdrawn: pendingConsentWithdrawn } =
    restrictionsOf(authority);
  const confirmedConsentUnaccepted =
    authority.kind === 'confirmed' &&
    !usageDataTargetOf(authority).consent.accepted;
  const consentWithdrawn =
    pendingConsentWithdrawn || confirmedConsentUnaccepted;
  if (revokedFlows.length === 0 && !consentWithdrawn) {
    return snapshot;
  }
  const preferences: UsageDataPreferences = { ...snapshot.preferences };
  const effective: UsageDataPreferences = { ...snapshot.effective };
  for (const key of USAGE_DATA_KEYS) {
    if (revokedFlows.includes(key)) {
      preferences[key] = false;
      effective[key] = false;
    }
  }
  const prohibitedBy: UsageDataPolicySnapshot['prohibitedBy'] = {
    ...snapshot.prohibitedBy,
  };
  const consentPending = snapshot.consentPending === true || consentWithdrawn;
  if (consentWithdrawn) {
    for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
      const current = prohibitedBy[key];
      if (current?.preferencesUnreadable === true) {
        if (current.organizationName !== null) {
          prohibitedBy[key] = { organizationName: current.organizationName };
        } else {
          delete prohibitedBy[key];
        }
      }
    }
  }
  if (consentPending) {
    for (const key of USAGE_DATA_KEYS) {
      effective[key] = false;
    }
  }
  return {
    preferences,
    effective,
    prohibitedBy,
    ...(consentPending ? { consentPending: true as const } : {}),
  };
}

function intersectWithStricterSnapshot(
  baseSnapshot: UsageDataPolicySnapshot,
  stricterSnapshot: UsageDataPolicySnapshot | null,
): UsageDataPolicySnapshot {
  if (stricterSnapshot === null) return baseSnapshot;
  const preferences: UsageDataPreferences = { ...baseSnapshot.preferences };
  const effective: UsageDataPreferences = { ...baseSnapshot.effective };
  const consentPending =
    baseSnapshot.consentPending === true ||
    stricterSnapshot.consentPending === true;
  const prohibitedBy: UsageDataPolicySnapshot['prohibitedBy'] = {};
  for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
    const merged = mergeProhibitionSource(
      baseSnapshot.prohibitedBy[key],
      stricterSnapshot.prohibitedBy[key],
      consentPending,
    );
    if (merged !== undefined) {
      prohibitedBy[key] = merged;
      effective[key] = false;
    }
  }
  for (const key of USAGE_DATA_KEYS) {
    if (!stricterSnapshot.preferences[key]) {
      preferences[key] = false;
      effective[key] = false;
    }
    if (!stricterSnapshot.effective[key]) {
      effective[key] = false;
    }
  }
  if (consentPending) {
    for (const key of USAGE_DATA_KEYS) {
      effective[key] = false;
    }
  }
  return {
    preferences,
    effective,
    prohibitedBy,
    ...(consentPending ? { consentPending: true as const } : {}),
  };
}

function isStrictlyMoreRestrictive(
  candidate: UsageDataPolicySnapshot,
  current: UsageDataPolicySnapshot,
): boolean {
  if (candidate.consentPending === true && current.consentPending !== true) {
    return true;
  }
  for (const key of USAGE_DATA_KEYS) {
    if (current.effective[key] && !candidate.effective[key]) {
      return true;
    }
    if (current.preferences[key] && !candidate.preferences[key]) {
      return true;
    }
  }
  for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
    const cur = current.prohibitedBy[key];
    const next = candidate.prohibitedBy[key];
    if (!cur && next) {
      return true;
    }
    if (
      cur &&
      next &&
      cur.organizationName === null &&
      next.organizationName !== null
    ) {
      return true;
    }
  }
  return false;
}

function publishToRenderers(
  generation: number,
  kind: 'daemon' | 'narrowed' | 'outage',
  snapshot: UsageDataPolicySnapshot,
): void {
  publishSequence += 1;
  lastPublishedGeneration = generation;
  lastPublishedKind = kind;
  lastPublishedSnapshot = snapshot;
  for (const listener of Array.from(rendererSubscribers)) {
    try {
      listener(snapshot);
    } catch {}
  }
}

function priorRestrictionsForOutage(): UsageDataPolicySnapshot | null {
  if (lastDaemonBackedSnapshot === null) return lastPublishedSnapshot;
  if (lastPublishedSnapshot === null) return lastDaemonBackedSnapshot;
  return intersectWithStricterSnapshot(
    lastDaemonBackedSnapshot,
    lastPublishedSnapshot,
  );
}

function handleDaemonConnectionLost(): void {
  const shouldBroadcast =
    lastDaemonBackedSnapshot !== null || lastPublishedKind !== 'outage';
  const priorSnapshot = priorRestrictionsForOutage();
  lastDaemonBackedSnapshot = null;
  policyGeneration += 1;
  lossGeneration += 1;
  if (!shouldBroadcast) {
    lastPublishedGeneration = policyGeneration;
    return;
  }
  const allOff = buildFailClosedUnavailableSnapshot(
    readHostAuthority(),
    currentMainRestrictionsSnapshot(),
    priorSnapshot,
  );
  publishToRenderers(policyGeneration, 'outage', allOff);
}

function watchLiveSession(session: ElectronDaemonClient): void {
  if (watchedSession === session) return;
  clearWatchedSession();
  watchedSession = session;
  const onAbort = (): void => {
    if (watchedSession !== session) return;
    clearWatchedSession();
    handleDaemonConnectionLost();
  };
  const onLeaseEvicted = (): void => {
    if (watchedSession !== session) return;
    handleDaemonConnectionLost();
  };
  if (session.signal.aborted) {
    onAbort();
    return;
  }
  session.signal.addEventListener('abort', onAbort, { once: true });
  let offLeaseEvicted: (() => void) | undefined;
  try {
    offLeaseEvicted = session.onLeaseEvicted?.(onLeaseEvicted);
  } catch {
    session.signal.removeEventListener('abort', onAbort);
    onAbort();
    return;
  }
  unwatchSession = (): void => {
    session.signal.removeEventListener('abort', onAbort);
    offLeaseEvicted?.();
  };
}

function narrowSynchronouslyIfRestrictive(generation: number): void {
  const authority = readHostAuthority();
  const mainRestrictions = currentMainRestrictionsSnapshot();
  if (lastDaemonBackedSnapshot !== null) {
    const narrowed = intersectWithStricterSnapshot(
      narrowUsageDataPolicySnapshotWithPendingRestrictions(
        lastDaemonBackedSnapshot,
        authority,
      ),
      mainRestrictions,
    );
    const immediate =
      lastPublishedSnapshot !== null
        ? intersectWithStricterSnapshot(narrowed, lastPublishedSnapshot)
        : narrowed;
    if (
      lastPublishedSnapshot !== null &&
      isStrictlyMoreRestrictive(immediate, lastPublishedSnapshot)
    ) {
      publishToRenderers(generation, 'narrowed', immediate);
    }
    return;
  }
  if (lastPublishedSnapshot !== null) {
    const allOff = buildFailClosedUnavailableSnapshot(
      authority,
      mainRestrictions,
      lastPublishedSnapshot,
    );
    if (
      allOff.consentPending === true &&
      lastPublishedSnapshot.consentPending !== true
    ) {
      publishToRenderers(generation, 'outage', allOff);
    }
  }
}

async function readUsageDataPolicySnapshotOnDaemonInternal(
  expectedGeneration?: number,
): Promise<{
  readonly raw: UsageDataPolicySnapshot;
  readonly result: UsageDataPolicySnapshot;
}> {
  ensureRouteLifecycleWatchers();
  if (
    expectedGeneration !== undefined &&
    policyGeneration !== expectedGeneration
  ) {
    throw new SupersededReadError();
  }
  for (let attempt = 0; attempt <= MAX_GENERATION_RETRIES; attempt += 1) {
    if (
      expectedGeneration !== undefined &&
      policyGeneration !== expectedGeneration
    ) {
      throw new SupersededReadError();
    }
    const startGeneration = policyGeneration;
    const startLossGeneration = lossGeneration;
    const startPublishSequence = publishSequence;
    if (isDaemonUsageDataPolicyInvalidationStreamUnavailable()) {
      if (
        lossGeneration === startLossGeneration &&
        (expectedGeneration === undefined ||
          policyGeneration === expectedGeneration)
      ) {
        handleDaemonConnectionLost();
      }
      throw usageDataPolicyUnavailable();
    }
    let queryResult:
      | { readonly kind: 'superseded' }
      | { readonly kind: 'aborted' }
      | {
          readonly kind: 'ok';
          readonly snapshot: UsageDataPolicySnapshot;
          readonly aborted: boolean;
        };
    try {
      queryResult = await sessions().run(OP_GET, async (session, options) => {
        if (
          expectedGeneration !== undefined &&
          policyGeneration !== expectedGeneration
        ) {
          return { kind: 'superseded' as const };
        }
        watchLiveSession(session);
        if (session.signal.aborted) {
          return { kind: 'aborted' as const };
        }
        const custodySignedOutConfirmed =
          isDaemonCloudAccountSignedOutConfirmed(session);
        const snapshot = await session.query(
          OP_GET,
          custodySignedOutConfirmed ? { custodySignedOutConfirmed: true } : {},
          options,
        );
        return {
          kind: 'ok' as const,
          snapshot,
          aborted: session.signal.aborted,
        };
      });
    } catch {
      if (
        expectedGeneration !== undefined &&
        (policyGeneration !== expectedGeneration ||
          publishSequence !== startPublishSequence)
      ) {
        throw new SupersededReadError();
      }
      if (lossGeneration === startLossGeneration) {
        handleDaemonConnectionLost();
      }
      throw usageDataPolicyUnavailable();
    }
    if (queryResult.kind === 'superseded') {
      throw new SupersededReadError();
    }
    if (queryResult.kind === 'aborted' || queryResult.aborted) {
      if (
        expectedGeneration !== undefined &&
        (policyGeneration !== expectedGeneration ||
          publishSequence !== startPublishSequence)
      ) {
        throw new SupersededReadError();
      }
      if (
        lossGeneration === startLossGeneration &&
        (expectedGeneration === undefined ||
          policyGeneration === expectedGeneration)
      ) {
        handleDaemonConnectionLost();
      }
      throw usageDataPolicyUnavailable();
    }
    if (
      lossGeneration !== startLossGeneration ||
      isDaemonUsageDataPolicyInvalidationStreamUnavailable()
    ) {
      if (
        isDaemonUsageDataPolicyInvalidationStreamUnavailable() &&
        lossGeneration === startLossGeneration &&
        (expectedGeneration === undefined ||
          policyGeneration === expectedGeneration)
      ) {
        handleDaemonConnectionLost();
      }
      throw usageDataPolicyUnavailable();
    }
    if (expectedGeneration !== undefined) {
      if (
        policyGeneration !== expectedGeneration ||
        publishSequence !== startPublishSequence
      ) {
        throw new SupersededReadError();
      }
    } else if (
      policyGeneration !== startGeneration ||
      publishSequence !== startPublishSequence
    ) {
      if (attempt < MAX_GENERATION_RETRIES) {
        continue;
      }
      throw usageDataPolicyUnavailable();
    }
    const narrowed = narrowUsageDataPolicySnapshotWithPendingRestrictions(
      queryResult.snapshot,
      readHostAuthority(),
    );
    const withMain = intersectWithStricterSnapshot(
      narrowed,
      currentMainRestrictionsSnapshot(),
    );
    const result =
      (lastPublishedKind === 'narrowed' || lastPublishedKind === 'daemon') &&
      lastPublishedGeneration === startGeneration &&
      lastPublishedSnapshot !== null
        ? intersectWithStricterSnapshot(withMain, lastPublishedSnapshot)
        : withMain;
    if (expectedGeneration === undefined) {
      lastDaemonBackedSnapshot = queryResult.snapshot;
      if (lastPublishedKind === 'outage' && rendererSubscribers.size > 0) {
        publishToRenderers(startGeneration, 'daemon', result);
      } else if (
        lastPublishedSnapshot === null ||
        lastPublishedKind === 'outage' ||
        startGeneration > lastPublishedGeneration
      ) {
        lastPublishedSnapshot = result;
        lastPublishedGeneration = startGeneration;
        lastPublishedKind = 'daemon';
      }
    }
    return { raw: queryResult.snapshot, result };
  }
  throw usageDataPolicyUnavailable();
}

export async function readUsageDataPolicySnapshotOnDaemon(): Promise<UsageDataPolicySnapshot> {
  const { result } = await readUsageDataPolicySnapshotOnDaemonInternal();
  return result;
}

export function subscribeDaemonUsageDataPolicyForRenderer(
  broadcast: (snapshot: UsageDataPolicySnapshot) => void,
): () => void {
  ensureRouteLifecycleWatchers();
  let disposed = false;
  rendererSubscribers.add(broadcast);

  const refresh = (mainSnapshot?: UsageDataPolicySnapshot): void => {
    if (disposed) return;
    if (mainSnapshot !== undefined) {
      latestMainPushSnapshot = mainSnapshot;
    }
    policyGeneration += 1;
    const generation = policyGeneration;
    narrowSynchronouslyIfRestrictive(generation);
    const expectedPublishSequence = publishSequence;
    void readUsageDataPolicySnapshotOnDaemonInternal(generation).then(
      ({ raw, result }) => {
        if (
          disposed ||
          generation !== policyGeneration ||
          publishSequence !== expectedPublishSequence
        ) {
          return;
        }
        lastDaemonBackedSnapshot = raw;
        publishToRenderers(generation, 'daemon', result);
      },
      (error: unknown) => {
        if (
          disposed ||
          generation !== policyGeneration ||
          publishSequence !== expectedPublishSequence ||
          error instanceof SupersededReadError
        ) {
          return;
        }
        handleDaemonConnectionLost();
      },
    );
  };

  const failClosedAndRefresh = (): void => {
    if (disposed) return;
    const priorSnapshot = priorRestrictionsForOutage();
    lastDaemonBackedSnapshot = null;
    policyGeneration += 1;
    const generation = policyGeneration;
    const allOff = buildFailClosedUnavailableSnapshot(
      readHostAuthority(),
      currentMainRestrictionsSnapshot(),
      priorSnapshot,
    );
    publishToRenderers(generation, 'outage', allOff);
    if (isDaemonUsageDataPolicyInvalidationStreamUnavailable()) {
      return;
    }
    const expectedPublishSequence = publishSequence;
    void readUsageDataPolicySnapshotOnDaemonInternal(generation).then(
      ({ raw, result }) => {
        if (
          disposed ||
          generation !== policyGeneration ||
          publishSequence !== expectedPublishSequence
        ) {
          return;
        }
        lastDaemonBackedSnapshot = raw;
        publishToRenderers(generation, 'daemon', result);
      },
      (error: unknown) => {
        if (
          disposed ||
          generation !== policyGeneration ||
          publishSequence !== expectedPublishSequence ||
          error instanceof SupersededReadError
        ) {
          return;
        }
        handleDaemonConnectionLost();
      },
    );
  };

  const health = getElectronDaemonHealth();
  if (selectDaemonUsageDataPolicy()) {
    health.setConsumerEnabled('preferences', true);
  }
  const unsubscribeMain = getUsageDataPolicy().subscribe((snapshot) => {
    refresh(snapshot);
  });
  const unsubscribeHostAuthority = subscribeHostAuthority(() => {
    refresh();
  });
  const unsubscribeWorkspaceContext = getWorkspaceContextService().subscribe(
    () => {
      refresh();
    },
  );
  const unsubscribeAccountReconciled = subscribeDaemonCloudAccountReconciled(
    () => {
      refresh();
    },
  );
  const unsubscribeDaemonInvalidated =
    subscribeDaemonUsageDataPolicyInvalidated(() => {
      failClosedAndRefresh();
    });
  const unsubscribeInvalidationStreamState =
    subscribeDaemonUsageDataPolicyInvalidationStreamState((state) => {
      if (disposed) return;
      if (state === 'available') {
        refresh();
      }
    });
  const unsubscribeOwnerAdopted = sessions().onOwnerAdopted(() => {
    refresh();
  });
  const unsubscribeHealth =
    health.onStatusChanged?.((status) => {
      if (disposed) return;
      if (
        status.state === 'ok' &&
        (lastPublishedKind === 'outage' || lastDaemonBackedSnapshot === null)
      ) {
        refresh();
      }
    }) ?? ((): void => undefined);
  const unsubscribeLeaseActive = onElectronDaemonLeaseActive(() => {
    if (disposed) return;
    if (lastPublishedKind === 'outage' || lastDaemonBackedSnapshot === null) {
      refresh();
    }
  });

  return () => {
    disposed = true;
    rendererSubscribers.delete(broadcast);
    if (rendererSubscribers.size === 0) {
      latestMainPushSnapshot = null;
    }
    unsubscribeMain();
    unsubscribeHostAuthority();
    unsubscribeWorkspaceContext();
    unsubscribeAccountReconciled();
    unsubscribeDaemonInvalidated();
    unsubscribeInvalidationStreamState();
    unsubscribeOwnerAdopted();
    unsubscribeHealth();
    unsubscribeLeaseActive();
  };
}
