import {
  canopyCancelledError,
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type CanopyStreamSink,
  isDesktopPeerCaller,
  type RuntimeModule,
  untilCallAborted,
} from '@canopy/core-runtime';
import {
  compareTriggerNames,
  createPrPollerAdvance,
  prHookRef,
  type PrHookDispatch,
  type PrPollerAdvance,
  type PrPollerAdvancePorts,
  createPrPollerGuardSignals,
  type PrPollerGuard,
  type PrPollerGuardSignals,
  type PrPollerGuardSource,
  prPollerGuardFor,
  samplePrPollerGuard,
  createPrPollerRefresh,
  type PrPollerRefresh,
  type PrPollerRefreshPorts,
  type PrReadIdentity,
  createPrPollerScheduler,
  getSteadyRefreshInterval,
  type PrPollerScheduler,
  type PrPollerSchedulerPorts,
  type PrPollerTimer,
  type PrPollerWorktreeStatus,
  type TrackedPrWorktree,
  type PrRateLimitNotice,
} from '@canopy/core-runtime/node/github';
import { join } from 'node:path';
import {
  ACTIVE_CI_SWEEP_INTERVAL,
  worktreeKey,
} from '@canopy/core-runtime/node/github/pr-poller-scheduler';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { w5WorktreesImagePath } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import type { InitiatedWorkAcceptance } from '@canopy/core-runtime/node/initiated-work';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';
import {
  CORE_PULL_REQUEST_POLLER_GRANTS,
  CORE_PULL_REQUEST_POLLER_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_POLLER_OWNER_REVISION,
  CORE_PULL_REQUEST_POLLER_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_POLLER_STATE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_POLLER_STATE_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_POLLER_STREAM_DEFINITIONS,
  CoreHookActionSchema,
  PersistedPrSnapshotFileV1Schema,
  CorePullRequestPollerOwnerEventSchema as CorePullRequestPollerEventSchema,
  CorePullRequestRepoStatusSchema,
  CorePullRequestWorktreeStatusSchema,
  isHookKeyPaused,
  type CoreHookAction,
  type CorePullRequestPollerOwnerEvent as CorePullRequestPollerEvent,
  type CorePullRequestWorktreeStatus,
} from '@canopy/protocol/canopy-core';

export const CORE_PULL_REQUEST_POLLER_CALLER_GRANTS = [
  CORE_PULL_REQUEST_POLLER_GRANTS.host,
] as const;

export const CORE_PULL_REQUEST_POLLER_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_PULL_REQUEST_POLLER_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_POLLER_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_POLLER_STATE_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_POLLER_STATE_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_POLLER_STREAM_DEFINITIONS),
];

export const MAX_TRACKED_SYNC_WORKTREES = 100_000;

type Status = PrPollerWorktreeStatus;
type Ids = [projectId: string, worktreeId: string];
interface PrStateTarget {
  projectId: string;
  worktreeId: string;
  repoStorageKey: string;
}

type Owned =
  | 'ensureTracked'
  | 'trackedEntry'
  | 'stopTracking'
  | 'applyEmpty'
  | 'apply'
  | 'steadyRefreshInterval'
  | 'equivalentStatuses'
  | 'emitRateLimit'
  | 'dispatchHooks'
  | 'emit'
  | 'now'
  | 'trackDetachedWork';

export interface DaemonPrPollerHost<I extends PrReadIdentity = PrReadIdentity>
  extends
    Omit<PrPollerRefreshPorts<Status, I>, Owned>,
    Omit<PrPollerAdvancePorts<I>, Owned>,
    Pick<
      PrPollerSchedulerPorts,
      | 'isForegroundFocused'
      | 'automaticPollAllowed'
      | 'whenRemovalSettled'
      | 'readRefreshLedgerEntry'
      | 'removeRefreshLedgerEntry'
      | 'readLastKnownPrStatus'
    > {
  sweep(
    entries: TrackedPrWorktree[],
    context: DaemonPrPollerSweepContext<I>,
  ): Promise<void>;
  subscribeRateLimits?(
    listener: (notice: PrRateLimitNotice & { message: string }) => void,
  ): () => void;
  subscribeGuardChanges?(listener: () => void): () => void;
  openState?(): void;
  pollingRefusal?(): Promise<string | null>;
  subscribePollingLost?(listener: (reason: string) => void): () => void;
  connect?(
    emit: (event: DaemonPrPollerHostEvent) => void,
    observe: (event: DaemonPrObservation) => Promise<void>,
  ): () => void;
  readonly pollsOnlyForOwner?: true;
  removalGeneration(projectId: string, worktreeId: string): number;
  readonly prState: {
    read(target: PrStateTarget): Promise<PersistedPrSnapshotFileV1 | null>;
    delete(target: PrStateTarget): Promise<void>;
    settle(target: PrStateTarget): Promise<void>;
  };
}

export type DaemonPrPollerHostEvent = Extract<
  CorePullRequestPollerEvent,
  { type: 'pr_merged_usage' }
>;

export type DaemonPrObservation = Extract<
  CorePullRequestPollerEvent,
  { type: 'pr_observed' }
>;

export interface DaemonPrPollerSweepContext<I extends PrReadIdentity> {
  isStopped(): boolean;
  readonly refresh: PrPollerRefresh<Status, I>;
  readonly advance: PrPollerAdvance<I>;
  isCurrent(entry: TrackedPrWorktree, createdAt: string | undefined): boolean;
  sampleGuard(entry: TrackedPrWorktree): PrPollerGuard;
  pauseSweep: PrPollerScheduler['pauseSweep'];
  readonly guardSignals: PrPollerGuardSignals;
  emitSwept(
    event: Extract<CorePullRequestPollerEvent, { type: 'pr_swept' }>,
  ): void;
}

export type DaemonPrPollerOptions<I extends PrReadIdentity> = {
  readonly host: DaemonPrPollerHost<I> | null;
  readonly foregroundDataRoot?: string;
  readonly now?: () => number;
} & (
  | { readonly setTimer?: never; readonly clearTimer?: never }
  | Readonly<Pick<PrPollerSchedulerPorts, 'setTimer' | 'clearTimer'>>
);

export interface DaemonPrPoller {
  readonly module: RuntimeModule;
  openState(): void;
  stop(): void;
}

const NOT_HANDLED = 'The app did not handle a pull request event.';

export const OBSERVATION_LIMIT_MS = 30_000;

function unavailable(
  cause?: unknown,
  retry: 'same_request' | 'never' = 'same_request',
  message = 'The pull request poller is unavailable.',
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.pullRequest.poller.unavailable',
      message,
      retry: { kind: retry },
    },
    cause,
  );
}

function prStateUnavailable(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.pullRequest.poller.prState.unavailable',
      message: 'The pull request state is unavailable.',
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function invalid(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function refuseUnlessDesktopPeer(
  caller: Parameters<typeof isDesktopPeerCaller>[0],
): void {
  if (!isDesktopPeerCaller(caller))
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop drives its pull request poller.',
      retry: { kind: 'never' },
    });
}

const WINDOWS_DEVICE_NAME =
  /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

function isSafeSegment(value: string): boolean {
  const stem = value.split('.')[0].replace(/ +$/, '');
  return (
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f<>:"/\\|?*]/.test(value) &&
    !/[. ]$/.test(value) &&
    !WINDOWS_DEVICE_NAME.test(stem)
  );
}

function admitIds(projectId: string, worktreeId: string): void {
  for (const id of [projectId, worktreeId])
    if (!isSafeSegment(id))
      throw invalid(
        'A workspace or worktree id must be one safe path segment.',
      );
}

function admitStorageKey(storageKey: string): void {
  if (!isSafeSegment(storageKey))
    throw invalid('A worktree storage key must be one safe path segment.');
}

function admitLink(link: string | null | undefined): void {
  if (!link) return;
  let protocol: string;
  try {
    protocol = new URL(link).protocol;
  } catch {
    throw invalid('A pull request link is not a URL.');
  }
  if (protocol !== 'https:' && protocol !== 'http:')
    throw invalid('A pull request link must use http or https.');
}

function admitStatus(
  status: CorePullRequestWorktreeStatus | null | undefined,
): void {
  for (const repo of status?.repos ?? []) {
    admitLink(repo.status?.prUrl);
    for (const check of repo.status?.checkDetails ?? [])
      admitLink(check.detailsUrl);
  }
}

function areEquivalentPrStatuses(
  stored: Status | null | undefined,
  status: Status | null,
): boolean {
  if (stored === undefined) return false;
  return (
    JSON.stringify(sortedKeys(stored?.repos ?? null)) ===
    JSON.stringify(sortedKeys(status?.repos ?? null))
  );
}

function isKeyedObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!isKeyedObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortedKeys(value[key])]),
  );
}

const CoreHookActionListSchema = CoreHookActionSchema.array().max(64);

export const MAX_PR_ADVANCED_ACTION_BYTES = 1_048_576;

export const MAX_POLLER_EVENT_BYTES = 4 * 1024 * 1024;

function fitsBudget(value: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(value)) <= MAX_POLLER_EVENT_BYTES;
}

export function wireStatus(
  status: Status | null,
): CorePullRequestWorktreeStatus | null {
  if (!status) return null;
  const parsed = CorePullRequestWorktreeStatusSchema.safeParse(status);
  if (parsed.success && fitsBudget(parsed.data)) return parsed.data;
  const degraded = CorePullRequestWorktreeStatusSchema.safeParse({
    ...status,
    repos: status.repos.map((repo) =>
      CorePullRequestRepoStatusSchema.safeParse(repo).success
        ? repo
        : { ...repo, status: null, prLookupAvailable: false },
    ),
  });
  return degraded.success && fitsBudget(degraded.data) ? degraded.data : null;
}

function fitsWire(event: CorePullRequestPollerEvent): boolean {
  return (
    CorePullRequestPollerEventSchema.safeParse(event).success &&
    fitsBudget(event)
  );
}

export function wirePollerEvent(
  event: CorePullRequestPollerEvent,
): CorePullRequestPollerEvent | null {
  if (fitsWire(event)) return event;
  if (event.type === 'pr_status' || event.type === 'pr_status_persisted') {
    const degraded: CorePullRequestPollerEvent = {
      ...event,
      status: wireStatus(event.status),
    };
    return fitsWire(degraded) ? degraded : null;
  }
  if (event.type === 'pr_swept' && event.status) {
    const withoutStatus: CorePullRequestPollerEvent = {
      type: 'pr_swept',
      owner: event.owner,
      repo: event.repo,
      number: event.number,
      fingerprint: event.fingerprint,
    };
    return fitsWire(withoutStatus) ? withoutStatus : null;
  }
  return null;
}

function isOwnerEvent(
  event: CorePullRequestPollerEvent,
): event is DaemonPrPollerHostEvent | DaemonPrObservation {
  return event.type === 'pr_observed' || event.type === 'pr_merged_usage';
}

function wireActions(
  triggers: readonly string[],
  actionsByTrigger: PrHookDispatch['hookActionsByTrigger'],
): Record<string, CoreHookAction[]> {
  const wired: Record<string, CoreHookAction[]> = {};
  let bytes = 0;
  for (const triggerName of triggers) {
    const parsed = CoreHookActionListSchema.safeParse(
      actionsByTrigger[triggerName],
    );
    if (!parsed.success || parsed.data.length === 0) continue;
    const size = Buffer.byteLength(JSON.stringify(parsed.data));
    if (bytes + size > MAX_PR_ADVANCED_ACTION_BYTES) continue;
    bytes += size;
    wired[triggerName] = parsed.data;
  }
  return wired;
}

function wireAcceptance(
  triggerName: string,
  acceptance: InitiatedWorkAcceptance,
): Extract<
  CorePullRequestPollerEvent,
  { type: 'pr_advanced' }
>['acceptances'][number] {
  switch (acceptance.status) {
    case 'accepted':
      return {
        triggerName,
        status: 'accepted',
        operationId: acceptance.operationId,
      };
    case 'duplicate':
      return {
        triggerName,
        status: 'duplicate',
        operationId: acceptance.operation.operationId,
      };
    case 'stopped':
      return {
        triggerName,
        status: 'stopped',
        operationId: acceptance.operationId,
        ...(acceptance.code !== undefined && { code: acceptance.code }),
      };
    case 'keyReused':
      return { triggerName, status: 'keyReused' };
  }
}

function prAdvancedEvent(
  dispatch: PrHookDispatch,
): CorePullRequestPollerEvent | null {
  const { target } = dispatch;
  if (!dispatch.notifyWatchers) {
    const operationIds = Array.from(dispatch.acceptances.values()).flatMap(
      (acceptance) =>
        acceptance.status === 'accepted' ? [acceptance.operationId] : [],
    );
    return operationIds.length > 0
      ? {
          type: 'pr_hooks_accepted',
          projectId: dispatch.projectId,
          worktreeId: dispatch.worktreeId,
          operationIds,
        }
      : null;
  }
  const triggers = [...dispatch.triggerNames].sort(compareTriggerNames);
  return {
    type: 'pr_advanced',
    projectId: dispatch.projectId,
    worktreeId: dispatch.worktreeId,
    target: target.target,
    ...(target.repoId !== undefined && { repoId: target.repoId }),
    repoName: target.repoName,
    repoStorageKey: target.repoStorageKey,
    triggers,
    actionsByTrigger: wireActions(triggers, dispatch.hookActionsByTrigger),
    pausedHookKeys: triggers
      .map((triggerName) => prHookRef(target, triggerName).hookKey)
      .filter((hookKey) => isHookKeyPaused(dispatch.pausedHookKeys, hookKey)),
    timeoutSeconds: dispatch.timeoutSeconds,
    acceptances: triggers.flatMap((triggerName) => {
      const acceptance = dispatch.acceptances.get(triggerName);
      return acceptance ? [wireAcceptance(triggerName, acceptance)] : [];
    }),
    snapshot: {
      capturedAt: dispatch.currentSnapshot.capturedAt,
      repository: dispatch.currentSnapshot.repository.fullName,
      number: dispatch.currentSnapshot.pr.number,
      headSha: dispatch.currentSnapshot.branch.headSha,
      state: dispatch.currentSnapshot.pr.state,
    },
  };
}

interface ObservationRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly repository: string;
  readonly number: number;
  readonly capturedAt: string;
}

const observationKey = (observation: ObservationRef): string =>
  JSON.stringify([
    observation.projectId,
    observation.worktreeId,
    observation.repository,
    observation.number,
    observation.capturedAt,
  ]);

interface TrackedList {
  readonly keys: ReadonlySet<string>;
  readonly preserved: ReadonlySet<string>;
}

interface Owner {
  readonly streams: Set<(reason: string) => void>;
  list: TrackedList | undefined;
}

interface ComposedPoller<I extends PrReadIdentity> {
  readonly scheduler: PrPollerScheduler;
  readonly refresh: PrPollerRefresh<Status, I>;
  readonly advance: PrPollerAdvance<I>;
  readonly listeners: Set<(event: CorePullRequestPollerEvent) => void>;
  readonly openStreams: Set<() => void>;
  readonly own: (app: string, giveBack: (reason: string) => void) => () => void;
  readonly syncList: (
    app: string,
    signal: AbortSignal,
    ...list: Parameters<PrPollerScheduler['syncTrackedWorktrees']>
  ) => Promise<void>;
  readonly confirmObserved: (observation: ObservationRef) => boolean;
  readonly isUnowned: () => boolean;
  readonly isPolling: () => boolean;
  readonly refreshNow: (
    projectId: string,
    worktreeId: string,
  ) => Promise<Status | null>;
  readonly refreshReading: (
    projectId: string,
    worktreeId: string,
  ) => Promise<{ status: Status | null; stands: PrPollerGuard }>;
  readonly isStopped: () => boolean;
  readonly recheckGuards: () => void;
  readonly stop: () => void;
}

function composePoller<I extends PrReadIdentity>(
  host: DaemonPrPollerHost<I>,
  options: DaemonPrPollerOptions<I>,
): ComposedPoller<I> {
  const now = options.now ?? Date.now;
  const listeners = new Set<(event: CorePullRequestPollerEvent) => void>();
  const openStreams = new Set<() => void>();
  let stopped = false;
  const owners = new Map<string, Owner>();
  let handovers = 0;
  const isUnowned = (): boolean =>
    host.pollsOnlyForOwner === true && owners.size === 0;
  const isPolling = (): boolean =>
    host.pollsOnlyForOwner !== true ||
    Array.from(owners.values()).some(({ list }) => list);
  const isIdle = (): boolean => stopped || !isPolling();
  const guardSignals = createPrPollerGuardSignals();
  const changeOwners = (change: () => void): void => {
    const polled = isPolling();
    change();
    if (polled === isPolling()) return;
    if (polled) {
      handovers += 1;
      for (const settle of [...observations.values()]) settle();
    } else refresh.forgetSweptTargets();
    guardSignals.recheck();
  };
  const giveBackAll = (reason: string): void => {
    for (const { streams } of [...owners.values()])
      for (const giveBack of [...streams]) giveBack(reason);
  };
  const observations = new Map<string, () => void>();
  const fanOut = (raw: CorePullRequestPollerEvent): boolean => {
    if (stopped || listeners.size === 0) return false;
    const event = wirePollerEvent(raw);
    if (!event) {
      host.warn(
        raw.type === 'pr_observed'
          ? '[github-poller] an event did not fit the wire, so the app polls again and saves it'
          : '[github-poller] an event did not fit the wire and was dropped',
        raw.type,
      );
      return false;
    }
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {}
    }
    return true;
  };
  const observe = (event: DaemonPrObservation): Promise<void> =>
    new Promise((resolve) => {
      if (!isPolling()) return resolve();
      const { projectId, worktreeId, currentSnapshot } = event;
      const key = observationKey({
        projectId,
        worktreeId,
        repository: currentSnapshot.repository.fullName,
        number: currentSnapshot.pr.number,
        capturedAt: currentSnapshot.capturedAt,
      });
      const settle = (): void => {
        clearTimeout(timer);
        observations.delete(key);
        resolve();
      };
      const unhandled = (): void => {
        giveBackAll(NOT_HANDLED);
        settle();
      };
      const timer = setTimeout(unhandled, OBSERVATION_LIMIT_MS);
      timer.unref();
      observations.set(key, settle);
      if (!fanOut(event)) unhandled();
    });
  const detached = new Set<Promise<unknown>>();
  const trackDetachedWork = (start: () => PromiseLike<unknown>): void => {
    const work = Promise.resolve()
      .then(start)
      .catch(() => undefined);
    detached.add(work);
    void work.finally(() => detached.delete(work));
  };

  const nodeTimers = new WeakMap<object, NodeJS.Timeout>();
  const scheduler = createPrPollerScheduler({
    refreshOne: (entry) =>
      refreshNow(entry.projectId, entry.worktreeId).then(() => undefined),
    sweep: (entries) => host.sweep(entries, sweepContext()),
    now,
    setTimer:
      options.setTimer ??
      ((callback, delayMs): PrPollerTimer => {
        const handle = {};
        nodeTimers.set(
          handle,
          setTimeout(() => void callback(), delayMs),
        );
        return handle;
      }),
    clearTimer:
      options.clearTimer ??
      ((timer): void => {
        if (typeof timer !== 'object') return;
        clearTimeout(nodeTimers.get(timer));
        nodeTimers.delete(timer);
      }),
    isForegroundFocused: () => host.isForegroundFocused(),
    automaticPollAllowed: () => isPolling() && host.automaticPollAllowed(),
    isRemovalPending: (...ids) => host.isRemovalPending(...ids),
    whenRemovalSettled: (...ids) => host.whenRemovalSettled(...ids),
    readRefreshLedgerEntry: (...args) => host.readRefreshLedgerEntry(...args),
    removeRefreshLedgerEntry: (...args) =>
      host.removeRefreshLedgerEntry(...args),
    readLastKnownPrStatus: (...ids) => host.readLastKnownPrStatus(...ids),
    trackDetachedWork,
    onTrackedKeyRemoved: (key) => refresh.forgetSweptTargets(key),
  });
  const lookup = (...ids: Ids): TrackedPrWorktree | undefined =>
    stopped ? undefined : scheduler.track(...ids);
  const guardSource: PrPollerGuardSource = {
    isStopped: isIdle,
    trackedEntry: lookup,
    isRemovalPending: (...ids) => host.isRemovalPending(...ids),
    removalGeneration: (...ids) => host.removalGeneration(...ids) + handovers,
  };
  const refreshNow = (
    projectId: string,
    worktreeId: string,
  ): Promise<Status | null> =>
    refresh.refreshNow(
      projectId,
      worktreeId,
      samplePrPollerGuard(guardSource, projectId, worktreeId),
    );
  const refreshReading = (
    projectId: string,
    worktreeId: string,
  ): Promise<{ status: Status | null; stands: PrPollerGuard }> =>
    refresh.refreshNowReading(
      projectId,
      worktreeId,
      samplePrPollerGuard(guardSource, projectId, worktreeId),
    );
  const sweepContext = (): DaemonPrPollerSweepContext<I> => ({
    isStopped: isIdle,
    refresh,
    advance,
    isCurrent: (entry, createdAt) =>
      prPollerGuardFor(
        guardSource,
        entry.projectId,
        entry.worktreeId,
        entry,
        createdAt,
        guardSource.removalGeneration(entry.projectId, entry.worktreeId),
      )(),
    sampleGuard: (entry) =>
      refresh.beginObservation(
        entry,
        prPollerGuardFor(
          guardSource,
          entry.projectId,
          entry.worktreeId,
          entry,
          entry.createdAt,
          guardSource.removalGeneration(entry.projectId, entry.worktreeId),
        ),
      ),
    pauseSweep: (error) => scheduler.pauseSweep(error),
    guardSignals,
    emitSwept: fanOut,
  });

  const advance = createPrPollerAdvance<I>({
    ...host,
    identityCurrent: (identity) => !stopped && host.identityCurrent(identity),
    ensureTracked: lookup,
    trackedEntry: lookup,
    persistStatus: async (
      projectId,
      worktreeId,
      previous,
      status,
      guard,
      partial,
    ) => {
      if (!guard()) return false;
      const persisted = await host
        .persistStatus(projectId, worktreeId, previous, status, guard, partial)
        .catch(() => false);
      if (!guard()) return false;
      if (persisted && !areEquivalentPrStatuses(previous, status))
        fanOut({
          type: 'pr_status_persisted',
          projectId,
          worktreeId,
          status,
        });
      return persisted;
    },
    dispatchHooks: (dispatch) => {
      const event = prAdvancedEvent(dispatch);
      if (event) fanOut(event);
    },
    emit: (event) => fanOut(event),
    trackDetachedWork,
    now,
  });

  const refresh = createPrPollerRefresh<Status, I>({
    ...host,
    ensureTracked: lookup,
    trackedEntry: lookup,
    identityCurrent: (identity) => !stopped && host.identityCurrent(identity),
    stopTracking: (...ids) => scheduler.stopTracking(...ids),
    applyEmpty: (...args) => advance.applyEmptyRefresh(...args),
    apply: (...args) => advance.applyRepoRefreshes(...args),
    steadyRefreshInterval: getSteadyRefreshInterval,
    equivalentStatuses: areEquivalentPrStatuses,
    emitRateLimit: (event) => fanOut({ type: 'rate_limit', ...event }),
    now,
    guardSignals,
  });

  const unsubscribeRateLimits = host.subscribeRateLimits?.((notice) =>
    fanOut({ type: 'rate_limit', ...notice }),
  );
  const unsubscribeGuardChanges = host.subscribeGuardChanges?.(() =>
    guardSignals.recheck(),
  );
  const unsubscribePollingLost = host.subscribePollingLost?.(giveBackAll);
  const disconnect = host.connect?.(fanOut, observe);

  return {
    scheduler,
    refresh,
    advance,
    listeners,
    openStreams,
    own: (app, giveBack): (() => void) => {
      const owner = owners.get(app) ?? {
        streams: new Set(),
        list: undefined,
      };
      changeOwners(() => {
        owner.streams.add(giveBack);
        owner.list = undefined;
        owners.set(app, owner);
      });
      scheduler.scheduleNext();
      return () => {
        if (!owner.streams.delete(giveBack) || owner.streams.size > 0) return;
        changeOwners(() => owners.delete(app));
      };
    },
    syncList: async (app, signal, items, preserved = new Set()) => {
      if (host.pollsOnlyForOwner !== true) {
        scheduler.syncTrackedWorktrees(items, preserved);
        return;
      }
      const owner = owners.get(app);
      if (!owner) throw unavailable();
      if (!owner.list) {
        const refusal = await untilCallAborted(
          Promise.resolve(host.pollingRefusal?.()),
          signal,
        );
        if (refusal) throw unavailable(undefined, 'same_request', refusal);
        if (stopped || owners.get(app) !== owner) throw unavailable();
      }
      changeOwners(() => {
        owner.list = {
          keys: new Set(
            items.flatMap((item) =>
              item.type === 'cowork'
                ? []
                : item.worktrees.map(({ uuid }) => worktreeKey(item.id, uuid)),
            ),
          ),
          preserved,
        };
      });
      const others = Array.from(owners.values()).filter(
        (other) => other !== owner,
      );
      scheduler.syncTrackedWorktrees(
        items,
        preserved,
        ({ projectId, worktreeId }) =>
          others.some(
            ({ list }) =>
              list?.preserved.has(projectId) ||
              list?.keys.has(worktreeKey(projectId, worktreeId)),
          ),
      );
    },
    confirmObserved: (observation) => {
      const settle = observations.get(observationKey(observation));
      settle?.();
      return settle !== undefined;
    },
    isUnowned,
    isPolling,
    refreshNow,
    refreshReading,
    isStopped: () => stopped,
    recheckGuards: () => guardSignals.recheck(),
    stop: (): void => {
      stopped = true;
      guardSignals.recheck();
      disconnect?.();
      unsubscribeGuardChanges?.();
      unsubscribePollingLost?.();
      unsubscribeRateLimits?.();
      scheduler.stop();
      listeners.clear();
      for (const end of [...openStreams]) end();
      openStreams.clear();
      for (const settle of [...observations.values()]) settle();
    },
  };
}

export function createDaemonGitHubPrPoller<I extends PrReadIdentity>(
  options: DaemonPrPollerOptions<I>,
): DaemonPrPoller {
  const { host } = options;
  const poller = host ? composePoller(host, options) : null;
  let stopped = false;
  const admit = (context: CanopyHandlerContext): void => {
    refuseUnlessDesktopPeer(context.caller);
    if (context.signal.aborted) throw canopyCancelledError();
  };
  const ready = (context: CanopyHandlerContext): ComposedPoller<I> => {
    admit(context);
    if (!poller || poller.isStopped()) throw unavailable();
    return poller;
  };
  const readyForOwner = (context: CanopyHandlerContext): ComposedPoller<I> => {
    const current = ready(context);
    if (current.isUnowned()) throw unavailable();
    return current;
  };
  const prState = async <T>(
    context: CanopyHandlerContext,
    target: PrStateTarget,
    run: (store: DaemonPrPollerHost<I>['prState']) => Promise<T>,
  ): Promise<T> => {
    admit(context);
    if (!host || poller?.isStopped()) throw prStateUnavailable();
    admitIds(target.projectId, target.worktreeId);
    admitStorageKey(target.repoStorageKey);
    try {
      host.openState?.();
      return await run(host.prState);
    } catch (error) {
      throw prStateUnavailable(error);
    }
  };
  const target = ({
    projectId,
    worktreeId,
    repoStorageKey,
  }: PrStateTarget): PrStateTarget => ({
    projectId,
    worktreeId,
    repoStorageKey,
  });

  function subscribe(
    signal: AbortSignal,
    sink: Pick<CanopyStreamSink<CorePullRequestPollerEvent>, 'end'>,
    emit: (event: CorePullRequestPollerEvent) => boolean,
    owner?: string,
  ): Promise<() => void> {
    if (signal.aborted) throw canopyCancelledError();
    if (!poller || poller.isStopped()) throw unavailable();
    if (owner !== undefined) host?.openState?.();
    const { listeners, openStreams } = poller;
    const end = (): void =>
      sink.end('error', unavailable(undefined, 'never').payload);
    openStreams.add(end);
    const release: (() => void) | undefined =
      owner === undefined
        ? undefined
        : poller.own(owner, (reason) => {
            sink.end(
              'error',
              unavailable(undefined, 'same_request', reason).payload,
            );
            release?.();
          });
    const listener = (event: CorePullRequestPollerEvent): void => {
      if (emit(event)) return;
      listeners.delete(listener);
      release?.();
    };
    listeners.add(listener);
    return Promise.resolve(() => {
      listeners.delete(listener);
      openStreams.delete(end);
      release?.();
    });
  }

  const module = defineRuntimeModule({
    name: 'core.pullRequest.poller',
    plane: 'core',
    definitions: {
      queries: {
        ...CORE_PULL_REQUEST_POLLER_QUERY_DEFINITIONS,
        ...CORE_PULL_REQUEST_POLLER_STATE_QUERY_DEFINITIONS,
      },
      instructions: {
        ...CORE_PULL_REQUEST_POLLER_INSTRUCTION_DEFINITIONS,
        ...CORE_PULL_REQUEST_POLLER_STATE_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_PULL_REQUEST_POLLER_STREAM_DEFINITIONS,
    },
    ...(poller && {
      schemaRevisions: {
        'core.pullRequest.poller.eventsV2':
          CORE_PULL_REQUEST_POLLER_OWNER_REVISION,
      },
    }),
    handlers: {
      queries: {
        'core.pullRequest.poller.hookActive.get': async (params, context) => {
          const { advance } = ready(context);
          admitIds(params.projectId, params.worktreeId);
          try {
            return {
              active: await advance.isPrHookActiveForRepo({
                projectId: params.projectId,
                worktreeId: params.worktreeId,
                ...(params.repoId !== undefined && { repoId: params.repoId }),
                triggerName: params.triggerName,
              }),
            };
          } catch (error) {
            throw unavailable(error);
          }
        },
        'core.pullRequest.poller.prState.read': (params, context) =>
          prState(context, params, async (store) => {
            const snapshot = PersistedPrSnapshotFileV1Schema.safeParse(
              await store.read(target(params)),
            );
            return { snapshot: snapshot.success ? snapshot.data : null };
          }),
      },
      instructions: {
        'core.pullRequest.poller.refresh': async (params, context) => {
          const { refreshReading, isPolling } = ready(context);
          admitIds(params.projectId, params.worktreeId);
          const { status, stands } = await refreshReading(
            params.projectId,
            params.worktreeId,
          ).catch((error: unknown) => {
            throw unavailable(error, 'never');
          });
          if (stands()) return { status: wireStatus(status) };
          if (!isPolling()) throw unavailable();
          return { status: null };
        },
        'core.pullRequest.poller.foreground.set': async (params, context) => {
          admit(context);
          const owned = poller?.isPolling() ? poller : null;
          if (stopped || (!owned && !options.foregroundDataRoot))
            throw unavailable();
          if ((params.projectId === null) !== (params.worktreeId === null))
            throw invalid('Set both ids, or clear both.');
          if (params.projectId !== null && params.worktreeId !== null)
            admitIds(params.projectId, params.worktreeId);
          if (owned) {
            owned.scheduler.setForegroundWorktree(
              params.projectId,
              params.worktreeId,
            );
            return {
              tracked: owned.scheduler.getForegroundWorktreeKey() !== null,
            };
          }

          const { projectId, worktreeId } = params;
          if (projectId === null || worktreeId === null)
            return { tracked: false };
          const root = options.foregroundDataRoot;
          if (!root) throw unavailable();
          let list: ReturnType<typeof readWorktreeList>;
          try {
            const file = w5WorktreesImagePath(
              join(root, 'workspaces'),
              projectId,
            );
            list = readWorktreeList(await readNodeW5File(file), projectId);
          } catch (error) {
            throw unavailable(error);
          }
          if (context.signal.aborted) throw canopyCancelledError();
          if (stopped || list.authority === 'unreadable') throw unavailable();
          if (list.authority === 'absent') return { tracked: false };
          const row = list.worktrees.find((item) => item.uuid === worktreeId);
          if (!row) {
            if (!list.complete) throw unavailable();
            return { tracked: false };
          }
          return {
            tracked: true,
            foreground: {
              projectId,
              worktreeId,
              createdAt: row.createdAt,
              focusedIntervalMs: ACTIVE_CI_SWEEP_INTERVAL,
            },
          };
        },
        'core.pullRequest.poller.tracked.sync': async (params, context) => {
          const { scheduler, recheckGuards, syncList } = readyForOwner(context);
          let total = 0;
          for (const workspace of params.workspaces) {
            total += workspace.worktrees.length;
            if (total > MAX_TRACKED_SYNC_WORKTREES)
              throw invalid(
                `A sync may list at most ${MAX_TRACKED_SYNC_WORKTREES} worktrees.`,
              );
            for (const worktree of workspace.worktrees) {
              admitIds(workspace.projectId, worktree.worktreeId);
              if (worktree.storageKey !== undefined)
                admitStorageKey(worktree.storageKey);
              admitStatus(worktree.lastKnownPrStatus);
            }
          }
          await syncList(
            context.caller.clientInstanceId,
            context.signal,
            params.workspaces.map((workspace) => ({
              type: 'single-repo' as const,
              id: workspace.projectId,
              worktrees: workspace.worktrees.map((worktree) => ({
                uuid: worktree.worktreeId,
                ...(worktree.createdAt !== undefined && {
                  createdAt: worktree.createdAt,
                }),
                ...(worktree.storageKey !== undefined && {
                  storageKey: worktree.storageKey,
                }),
                ...(worktree.lastKnownPrStatus !== undefined && {
                  lastKnownPrStatus: worktree.lastKnownPrStatus,
                }),
              })),
            })),
            params.preserveProjectIds
              ? new Set(params.preserveProjectIds)
              : undefined,
          );
          recheckGuards();
          return { tracked: scheduler.getTrackedPrSnapshotLocations().length };
        },
        'core.pullRequest.poller.observed.confirm': (params, context) =>
          Promise.resolve({
            confirmed: ready(context).confirmObserved(params),
          }),
        'core.pullRequest.poller.prState.delete': (params, context) =>
          prState(context, params, async (store) => {
            await store.delete(target(params));
            return { deleted: true as const };
          }),
        'core.pullRequest.poller.prState.settle': (params, context) =>
          prState(context, params, async (store) => {
            await store.settle(target(params));
            return { settled: true as const };
          }),
      },
      streams: {
        'core.pullRequest.poller.events': (_params, context, sink) =>
          subscribe(
            context.signal,
            sink,
            (event) =>
              event.type === 'pr_advanced' ||
              event.type === 'pr_hooks_accepted' ||
              isOwnerEvent(event) ||
              sink.emit(event) !== null,
          ),
        'core.pullRequest.poller.eventsV2': (params, context, sink) => {
          const owns =
            (params.revision ?? 1) >= CORE_PULL_REQUEST_POLLER_OWNER_REVISION;
          return subscribe(
            context.signal,
            sink,
            (event) =>
              (!owns && isOwnerEvent(event)) || sink.emit(event) !== null,
            owns ? context.caller.clientInstanceId : undefined,
          );
        },
      },
    },
  });

  return {
    module,
    openState: () => host?.openState?.(),
    stop: () => {
      stopped = true;
      poller?.stop();
    },
  };
}
