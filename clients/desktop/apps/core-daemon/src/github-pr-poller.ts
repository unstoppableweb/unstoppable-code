import {
  canopyCancelledError,
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type CanopyStreamSink,
  isDesktopPeerCaller,
  type RuntimeModule,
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
import { ACTIVE_CI_SWEEP_INTERVAL } from '@canopy/core-runtime/node/github/pr-poller-scheduler';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { w5WorktreesImagePath } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { readWorktreeList } from '@canopy/core-runtime/node/workspace/read-formats';
import type { InitiatedWorkAcceptance } from '@canopy/core-runtime/node/initiated-work';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';
import {
  CORE_PULL_REQUEST_POLLER_GRANTS,
  CORE_PULL_REQUEST_POLLER_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_POLLER_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_POLLER_STATE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_POLLER_STATE_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_POLLER_STREAM_DEFINITIONS,
  CoreHookActionSchema,
  PersistedPrSnapshotFileV1Schema,
  CorePullRequestPollerEventV2Schema as CorePullRequestPollerEventSchema,
  CorePullRequestRepoStatusSchema,
  CorePullRequestWorktreeStatusSchema,
  isHookKeyPaused,
  type CoreHookAction,
  type CorePullRequestPollerEventV2 as CorePullRequestPollerEvent,
  type CorePullRequestWorktreeStatus,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9912 S3f: the PR poller's daemon module. It composes the portable
 * scheduler (S3c), interactive read path (S3d) and prState advance (S3f)
 * over a host, and serves `core.pullRequest.poller.*` to the launching
 * desktop's proven peer. The host carries what core-daemon does not own
 * yet: W5 rows and listings, Git reads, hook resolution and the hook
 * source, the PR state store, the read identity and the batch sweep (S3e).
 * Foreground selection reads the W5 list independently until S4. It does
 * not run a sweep or advance a snapshot. Electron main stays the only
 * writer of `github_pr_state`.
 */

/** Only the launching desktop's proven peer gets it (`connectionCaller`). */
export const CORE_PULL_REQUEST_POLLER_CALLER_GRANTS = [
  CORE_PULL_REQUEST_POLLER_GRANTS.host,
] as const;

/** The operations the module serves, for the daemon's composition. */
export const CORE_PULL_REQUEST_POLLER_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_PULL_REQUEST_POLLER_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_POLLER_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_POLLER_STATE_QUERY_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_POLLER_STATE_INSTRUCTION_DEFINITIONS),
  ...Object.keys(CORE_PULL_REQUEST_POLLER_STREAM_DEFINITIONS),
];

/** Worktrees one `tracked.sync` may list across all its workspaces. */
export const MAX_TRACKED_SYNC_WORKTREES = 100_000;

type Status = PrPollerWorktreeStatus;
type Ids = [projectId: string, worktreeId: string];
interface PrStateTarget {
  projectId: string;
  worktreeId: string;
  repoStorageKey: string;
}

/** What the module owns itself; the host supplies everything else. */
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

/**
 * The poller's host (S4). `readIdentity` samples the credential lease once
 * per call, so every read of one refresh dispatches under the same lease
 * (#14584 M1).
 */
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
  /**
   * One coalesced batch sweep (S3e). It reads through `context`, the state
   * the interactive path shares, so cached reads, the recorder, the advance
   * and the scheduler's pause stay one poller.
   */
  sweep(
    entries: TrackedPrWorktree[],
    context: DaemonPrPollerSweepContext<I>,
  ): Promise<void>;
  /**
   * The daemon broker's throttle notices, shaped as Electron main builds
   * them (`ipc/github.ts`); returns the unsubscribe.
   */
  subscribeRateLimits?(
    listener: (notice: PrRateLimitNotice & { message: string }) => void,
  ): () => void;
  /**
   * Calls `listener` whenever something a guard reads outside the module
   * may have changed (the GitHub credential or Cloud account, a removal's
   * intent); reads in flight whose guard fell are aborted. Returns the
   * unsubscribe.
   */
  subscribeGuardChanges?(listener: () => void): () => void;
  /**
   * Monotonic per worktree: bumped whenever a removal of it starts (S4
   * backs it with main's removal intents). Every guard captures it when it
   * is sampled.
   */
  removalGeneration(projectId: string, worktreeId: string): number;
  /** `github_pr_state` reads and writes, over the bound PR state store. */
  readonly prState: {
    read(target: PrStateTarget): Promise<PersistedPrSnapshotFileV1 | null>;
    delete(target: PrStateTarget): Promise<void>;
    settle(target: PrStateTarget): Promise<void>;
  };
}

/** What the module lends a batch sweep. */
export interface DaemonPrPollerSweepContext<I extends PrReadIdentity> {
  /** The swept-target cache, `prepareRepoRefreshes`, `recordedRefresh`. */
  readonly refresh: PrPollerRefresh<Status, I>;
  readonly advance: PrPollerAdvance<I>;
  /**
   * The poller runs, the scheduler still tracks this very entry as the same
   * worktree (`createdAt` as the sweep sampled it when it started; a re-sync
   * can replace the worktree under the same ids) and no removal is pending.
   * A sweep checks it before each read, each write and each emitted event.
   */
  isCurrent(entry: TrackedPrWorktree, createdAt: string | undefined): boolean;
  /**
   * The poller's one guard for `entry`, sampled now: what `isCurrent`
   * answers for the `createdAt` it holds at this moment. A sweep samples it
   * per worktree before that worktree's first await.
   */
  sampleGuard(entry: TrackedPrWorktree): PrPollerGuard;
  /** Pauses the sweep cadence on a rate limit. */
  pauseSweep: PrPollerScheduler['pauseSweep'];
  /** Aborts the sweep's GitHub reads in flight once their guard falls. */
  readonly guardSignals: PrPollerGuardSignals;
  emitSwept(
    event: Extract<CorePullRequestPollerEvent, { type: 'pr_swept' }>,
  ): void;
}

export type DaemonPrPollerOptions<I extends PrReadIdentity> = {
  /** Null until the full sweep and snapshot host moves. */
  readonly host: DaemonPrPollerHost<I> | null;
  /** Enables just the foreground control on the daemon's canonical root. */
  readonly foregroundDataRoot?: string;
  readonly now?: () => number;
} & (
  | { readonly setTimer?: never; readonly clearTimer?: never }
  | Readonly<Pick<PrPollerSchedulerPorts, 'setTimer' | 'clearTimer'>>
);

export interface DaemonPrPoller {
  readonly module: RuntimeModule;
  /**
   * Clears the scheduler's timers, drops tracked worktrees, ends event
   * delivery and makes every sweep guard false.
   */
  stop(): void;
}

function unavailable(
  cause?: unknown,
  retry: 'same_request' | 'never' = 'same_request',
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.pullRequest.poller.unavailable',
      message: 'The pull request poller is unavailable.',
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

/**
 * One path segment on every host: no separator, NUL, control or
 * Windows-reserved character, no trailing dot or space (so no `.`/`..`, and no
 * Windows alias of another name), and no Windows device name. Windows trims
 * spaces before an extension, so the stem is judged without them (`NUL .txt`).
 */
function isSafeSegment(value: string): boolean {
  const stem = value.split('.')[0].replace(/ +$/, '');
  return (
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f<>:"/\\|?*]/.test(value) &&
    !/[. ]$/.test(value) &&
    !WINDOWS_DEVICE_NAME.test(stem)
  );
}

/**
 * Worktree keys join ids with `/` and swept keys with NUL, so an id holding
 * either could alias another worktree (#14584 M2); hosts also join ids into
 * paths, so each id must be one safe path segment.
 */
function admitIds(projectId: string, worktreeId: string): void {
  for (const id of [projectId, worktreeId])
    if (!isSafeSegment(id))
      throw invalid(
        'A workspace or worktree id must be one safe path segment.',
      );
}

/** A legacy storage name is joined into a path: one safe segment only. */
function admitStorageKey(storageKey: string): void {
  if (!isSafeSegment(storageKey))
    throw invalid('A worktree storage key must be one safe path segment.');
}

/** Links from a persisted row are shown as links: http(s) only. */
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

/** Desktop `areEquivalentPrStatuses`: an unknown stored status never matches. */
function areEquivalentPrStatuses(
  stored: Status | null | undefined,
  status: Status | null,
): boolean {
  if (stored === undefined) return false;
  // Key order differs between a wire-parsed row and a fresh read, so keys
  // are compared sorted; array order still counts.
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

/** Encoded action bytes one `pr_advanced` may carry, far below a frame. */
export const MAX_PR_ADVANCED_ACTION_BYTES = 1_048_576;

/** Encoded bytes of one event: half the transport's 8 MiB frame. */
export const MAX_POLLER_EVENT_BYTES = 4 * 1024 * 1024;

function fitsBudget(value: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(value)) <= MAX_POLLER_EVENT_BYTES;
}

/**
 * A worktree status as the wire may carry it. GitHub supplies most of it
 * (titles, links, check details), so a repository whose status the schema
 * refuses is sent as having no lookup; a status that still does not fit is
 * sent as none.
 */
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
        : // Its ids stay; the schema strips anything it does not name.
          { ...repo, status: null, prLookupAvailable: false },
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

/**
 * The event as the stream may carry it: a status through {@link wireStatus},
 * a `pr_swept` without a status the wire refuses; any other event that still
 * does not fit is dropped. One oversized value never ends the subscription.
 */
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

/**
 * Each configured fired trigger's actions as the wire carries them. A list
 * the hook action schema refuses, or one past the byte budget, is left out:
 * main resolves it again rather than the stream ending on an oversized item.
 */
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

/**
 * A hook dispatch as main receives it: ids, the ledger outcomes, no host path.
 * The firings are durable in the operation ledger before this live event is
 * sent; a route that missed it (a reconnect) recovers the accepted runs from
 * the ledger, as main's hook recovery does after a restart (S4 route contract).
 */
function prAdvancedEvent(
  dispatch: PrHookDispatch,
): CorePullRequestPollerEvent | null {
  const { target } = dispatch;
  if (!dispatch.notifyWatchers) {
    // The read stopped standing: no PR data crosses, only the runs the
    // ledger already accepted, for main to start from their records.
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
  // Desktop dispatches in hook catalog order, whatever order the diff found.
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
    // Only the fired triggers' own hooks: the worktree's whole pause set can
    // outgrow the event, and the watchers are told about these alone.
    pausedHookKeys: triggers
      .map((triggerName) => prHookRef(target, triggerName).hookKey)
      .filter((hookKey) => isHookKeyPaused(dispatch.pausedHookKeys, hookKey)),
    timeoutSeconds: dispatch.timeoutSeconds,
    // Only configured triggers have a ledger outcome; the rest still reach
    // the hook watchers through `triggers`.
    acceptances: triggers.flatMap((triggerName) => {
      const acceptance = dispatch.acceptances.get(triggerName);
      return acceptance ? [wireAcceptance(triggerName, acceptance)] : [];
    }),
    // By reference: the snapshot itself can outgrow one stream frame.
    snapshot: {
      capturedAt: dispatch.currentSnapshot.capturedAt,
      repository: dispatch.currentSnapshot.repository.fullName,
      number: dispatch.currentSnapshot.pr.number,
      headSha: dispatch.currentSnapshot.branch.headSha,
      state: dispatch.currentSnapshot.pr.state,
    },
  };
}

interface ComposedPoller<I extends PrReadIdentity> {
  readonly scheduler: PrPollerScheduler;
  readonly refresh: PrPollerRefresh<Status, I>;
  readonly advance: PrPollerAdvance<I>;
  readonly listeners: Set<(event: CorePullRequestPollerEvent) => void>;
  /** Ends each open events stream. */
  readonly openStreams: Set<() => void>;
  /** An interactive refresh, its guard sampled before its first await. */
  readonly refreshNow: (
    projectId: string,
    worktreeId: string,
  ) => Promise<Status | null>;
  /** {@link refreshNow}, with the reads' guard to recheck at the reply. */
  readonly refreshReading: (
    projectId: string,
    worktreeId: string,
  ) => Promise<{ status: Status | null; stands: PrPollerGuard }>;
  readonly isStopped: () => boolean;
  /** Aborts reads in flight whose guard fell (after a membership change). */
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
  const guardSignals = createPrPollerGuardSignals();
  const fanOut = (raw: CorePullRequestPollerEvent): void => {
    // Work still in flight when the poller stops publishes nothing.
    if (stopped || listeners.size === 0) return;
    const event = wirePollerEvent(raw);
    if (!event) {
      host.warn(
        '[github-poller] an event did not fit the wire and was dropped',
        raw.type,
      );
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A failing subscriber never stops the others or the poller.
      }
    }
  };
  const detached = new Set<Promise<unknown>>();
  const trackDetachedWork = (start: () => PromiseLike<unknown>): void => {
    const work = Promise.resolve()
      .then(start)
      .catch(() => undefined);
    detached.add(work);
    void work.finally(() => detached.delete(work));
  };

  // The default timers: the scheduler holds an opaque handle for each.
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
    automaticPollAllowed: () => host.automaticPollAllowed(),
    isRemovalPending: (...ids) => host.isRemovalPending(...ids),
    whenRemovalSettled: (...ids) => host.whenRemovalSettled(...ids),
    readRefreshLedgerEntry: (...args) => host.readRefreshLedgerEntry(...args),
    removeRefreshLedgerEntry: (...args) =>
      host.removeRefreshLedgerEntry(...args),
    readLastKnownPrStatus: (...ids) => host.readLastKnownPrStatus(...ids),
    trackDetachedWork,
    onTrackedKeyRemoved: (key) => refresh.forgetSweptTargets(key),
  });
  // `track` without a row never creates or changes an entry; a stopped
  // poller tracks nothing, so every in-flight guard fails.
  const lookup = (...ids: Ids): TrackedPrWorktree | undefined =>
    stopped ? undefined : scheduler.track(...ids);
  // The one guard source: interactive refreshes and sweeps sample their
  // guards from it, so the two paths cannot drift apart.
  const guardSource: PrPollerGuardSource = {
    isStopped: () => stopped,
    trackedEntry: lookup,
    isRemovalPending: (...ids) => host.isRemovalPending(...ids),
    removalGeneration: (...ids) => host.removalGeneration(...ids),
  };
  // Sampled when the refresh is asked for, before its first await: a re-sync
  // can replace the worktree under the same ids while GitHub answers.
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
    // The removal generation is captured here, when the sweep samples.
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
    persistStatus: async (projectId, worktreeId, previous, status, guard) => {
      // Rechecked before the row write: a fallen guard writes nothing.
      if (!guard()) return false;
      // Desktop keeps the fresh status when the row write fails: the
      // refresh still succeeds and the persisted value stays as it was.
      const persisted = await host
        .persistStatus(projectId, worktreeId, previous, status, guard)
        .catch(() => false);
      // Rechecked once the write settled: an old read's completion tells
      // no subscriber about a status the replacement never had.
      if (!guard()) return false;
      // Subscribers decide whether a null status is relevant.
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

  // The daemon broker's primary and secondary throttle notices.
  const unsubscribeRateLimits = host.subscribeRateLimits?.((notice) =>
    fanOut({ type: 'rate_limit', ...notice }),
  );
  const unsubscribeGuardChanges = host.subscribeGuardChanges?.(() =>
    guardSignals.recheck(),
  );

  return {
    scheduler,
    refresh,
    advance,
    listeners,
    openStreams,
    refreshNow,
    refreshReading,
    isStopped: () => stopped,
    recheckGuards: () => guardSignals.recheck(),
    stop: (): void => {
      stopped = true;
      // Every guard falls: reads in flight abort.
      guardSignals.recheck();
      unsubscribeGuardChanges?.();
      unsubscribeRateLimits?.();
      scheduler.stop();
      listeners.clear();
      for (const end of [...openStreams]) end();
      openStreams.clear();
    },
  };
}

/**
 * `core.pullRequest.poller.*` (CAN-9912 S3f). Grants and the peer check
 * admit only the launching desktop's proven peer. Without either host
 * every operation refuses as unavailable.
 */
export function createDaemonGitHubPrPoller<I extends PrReadIdentity>(
  options: DaemonPrPollerOptions<I>,
): DaemonPrPoller {
  const { host } = options;
  const poller = host ? composePoller(host, options) : null;
  let stopped = false;
  /** Peer first, then an ended call, then the host: nothing starts work before. */
  const admit = (context: CanopyHandlerContext): void => {
    refuseUnlessDesktopPeer(context.caller);
    if (context.signal.aborted) throw canopyCancelledError();
  };
  const ready = (context: CanopyHandlerContext): ComposedPoller<I> => {
    admit(context);
    // Until S4 composes a host, and after the daemon stopped the poller.
    if (!poller || poller.isStopped()) throw unavailable();
    return poller;
  };
  const prState = async <T>(
    context: CanopyHandlerContext,
    target: PrStateTarget,
    run: (store: DaemonPrPollerHost<I>['prState']) => Promise<T>,
  ): Promise<T> => {
    admit(context);
    // The PR state operations declare only their own unavailable code.
    if (!host || poller?.isStopped()) throw prStateUnavailable();
    admitIds(target.projectId, target.worktreeId);
    admitStorageKey(target.repoStorageKey);
    try {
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
  ): Promise<() => void> {
    // A stream's caller carries no dispatch principal (the control
    // plane stamps it on queries and instructions only), so the grant
    // alone admits: only the launching desktop's proven peer holds it.
    if (signal.aborted) throw canopyCancelledError();
    if (!poller || poller.isStopped()) throw unavailable();
    const { listeners, openStreams } = poller;
    // Ended with the poller: a subscriber learns it stopped.
    const end = (): void =>
      sink.end('error', unavailable(undefined, 'never').payload);
    openStreams.add(end);
    // Live events only: a reopened stream replays nothing.
    const listener = (event: CorePullRequestPollerEvent): void => {
      // The sink refuses items once the stream ended, including when a
      // slow client overflows its buffer.
      if (!emit(event)) listeners.delete(listener);
    };
    listeners.add(listener);
    return Promise.resolve(() => {
      listeners.delete(listener);
      openStreams.delete(end);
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
          const { refreshReading } = ready(context);
          admitIds(params.projectId, params.worktreeId);
          try {
            const { status, stands } = await refreshReading(
              params.projectId,
              params.worktreeId,
            );
            // Rechecked where the reply is made, and projected as the
            // events are: an old read's status never answers the caller.
            return { status: stands() ? wireStatus(status) : null };
          } catch (error) {
            // The refresh ledger already counted this failure: a replay
            // would count it again and lengthen the backoff.
            throw unavailable(error, 'never');
          }
        },
        'core.pullRequest.poller.foreground.set': async (params, context) => {
          admit(context);
          if (stopped || (!poller && !options.foregroundDataRoot))
            throw unavailable();
          if ((params.projectId === null) !== (params.worktreeId === null))
            throw invalid('Set both ids, or clear both.');
          if (params.projectId !== null && params.worktreeId !== null)
            admitIds(params.projectId, params.worktreeId);
          if (poller) {
            poller.scheduler.setForegroundWorktree(
              params.projectId,
              params.worktreeId,
            );
            return {
              tracked: poller.scheduler.getForegroundWorktreeKey() !== null,
            };
          }

          // The timer is still in main. Only a canonical W5 row can grant
          // its focused cadence, never a renderer-supplied path or timestamp.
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
        'core.pullRequest.poller.tracked.sync': (params, context) => {
          const { scheduler, recheckGuards } = ready(context);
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
          scheduler.syncTrackedWorktrees(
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
          // A replaced or removed worktree's reads in flight stop now.
          recheckGuards();
          return Promise.resolve({
            tracked: scheduler.getTrackedPrSnapshotLocations().length,
          });
        },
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
              sink.emit(event) !== null,
          ),
        'core.pullRequest.poller.eventsV2': (_params, context, sink) =>
          subscribe(context.signal, sink, (event) => sink.emit(event) !== null),
      },
    },
  });

  return {
    module,
    stop: () => {
      stopped = true;
      poller?.stop();
    },
  };
}
