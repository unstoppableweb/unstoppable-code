import { CanopyOperationError } from '@canopy/core-runtime';
import type { CloudAccountAuthority } from '@canopy/core-runtime/node/cloud-account/authority';
import type { GitRepositoryWritePort } from '@canopy/core-runtime/node/git';
import { applyPullRequestStatus } from '@canopy/core-runtime/node/github/pr-poller-records';
import {
  COMMENT_COLLECTION_HOOK_TRIGGERS,
  type PreparedRepoRefresh,
  type RepoRefreshTarget,
} from '@canopy/core-runtime/node/github/pr-poller-refresh';
import type {
  PrPollerWorktreeStatus,
  TrackedPrWorktree,
} from '@canopy/core-runtime/node/github/pr-poller-scheduler';
import { createPrPollerSweep } from '@canopy/core-runtime/node/github/pr-poller-sweep';
import { gitHubRateLimitMessage } from '@canopy/core-runtime/node/github/rate-limit-message';
import { createPrPollerSweepRead } from '@canopy/core-runtime/node/github/pr-poller-sweep-read';
import {
  advancePrTrackingState,
  deletePrTrackingState,
  PR_ADVANCE_SOURCE,
  readCurrentPrTrackingSnapshot,
  settlePrTrackingState,
  type PrAdvanceObservation,
} from '@canopy/core-runtime/node/github/pr-state/hook-state';
import type { CoreHookSourceHost } from '@canopy/core-runtime/node/initiated-work/hook-sources';
import type { WatcherStore } from '@canopy/core-runtime/node/initiated-work/watcher-store';
import {
  committedCanonicalRows,
  isPersistedWatcher,
  isVisibleWatcher,
  loadCachedWatcher,
  parseLegacyWatcherFile,
} from '@canopy/core-runtime/node/initiated-work/watcher-store-codec';
import type { HookAction } from '@canopy/core-runtime/node/workspace/workspace-config-types';
import type { WorkspaceConfigNormalizerPort } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { CorePullRequestPollerMergedUsageEventSchema } from '@canopy/protocol/canopy-core';
import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';
import type {
  DaemonPrObservation,
  DaemonPrPollerHost,
  DaemonPrPollerHostEvent,
  DaemonPrPollerSweepContext,
} from './github-pr-poller';
import { createDaemonPrPollerHookActions } from './github-pr-poller-hook-actions';
import {
  createDaemonPrPollerIdentity,
  type DaemonPrPollerGitHubReads,
  type DaemonPrReadIdentity,
} from './github-pr-poller-identity';
import {
  createDaemonPrPollerReads,
  type DaemonPrPollerReadsOptions,
} from './github-pr-poller-reads';
import { createDaemonPrPollerRemovals } from './github-pr-poller-removals';
import {
  createDaemonPrPollerRetarget,
  type DaemonPrPollerRecords,
} from './github-pr-poller-retarget';
import { openDaemonPrState } from './github-pr-poller-state';
import { createDaemonGitHubWorktreeStatusHost } from './github-worktree-status';
import type { MutationFenceRegistry } from './mutation-fence';

const NO_CREDENTIAL = 'core-daemon has no GitHub credential that works.';
const NO_HOOK_STARTS =
  'The app starts the hooks of its pull requests, not core-daemon.';
const LEDGER_RETRY_DELAYS_MS = [250, 1_000, 4_000] as const;

export interface DaemonPrPollerHandover {
  hookFiring: DaemonPrPollerHost['hookFiring'];
  armArchiveOnMerge: DaemonPrPollerHost['armArchiveOnMerge'];
  ownsHookStarts(): Promise<boolean>;
}

export interface DaemonPrPollerHostOptions extends DaemonPrPollerReadsOptions {
  readonly handover: DaemonPrPollerHandover | null;
  readonly platform: string | null;
  readonly github: () => DaemonPrPollerGitHubReads | undefined;
  readonly cloudAccount: () => Pick<CloudAccountAuthority, 'read'> | undefined;
  readonly records: () => DaemonPrPollerRecords | undefined;
  readonly watchers: () => Pick<WatcherStore, 'read'> | undefined;
  readonly sourceHead: (
    source: string,
    subject: string,
  ) => Promise<string | null>;
  readonly writeGit: () => GitRepositoryWritePort | undefined;
  readonly hookSources: Pick<CoreHookSourceHost<HookAction>, 'readLayers'>;
  readonly normalizeHookInputMap: WorkspaceConfigNormalizerPort['normalizeHookInputMap'];
  readonly organizationProjectsAvailable: () => boolean;
  readonly scriptTimeoutMinutes: () => Promise<number>;
  readonly automaticPollAllowed: () => boolean;
  readonly fences: Pick<
    MutationFenceRegistry,
    'removalTargets' | 'onRemovalTargetsChanged'
  >;
  readonly warn: (message: string, error?: unknown) => void;
  readonly wait?: (ms: number) => Promise<void>;
}

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is unavailable.`);
  return value;
}

export async function watchesPrCommentCollections(
  store: Pick<WatcherStore, 'read'>,
  query: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly target: RepoRefreshTarget;
  },
): Promise<boolean> {
  const { legacy, canonical } = await store.read(
    'both',
    AbortSignal.timeout(30_000),
  );
  const saved =
    legacy === undefined || legacy.raw === null
      ? []
      : parseLegacyWatcherFile(legacy.raw)
          .watchers.filter(isPersistedWatcher)
          .map(loadCachedWatcher);
  return [
    ...saved,
    ...committedCanonicalRows(canonical?.rows ?? [], saved).filter(
      isPersistedWatcher,
    ),
  ].some((watcher) => {
    const { target } = watcher;
    return (
      isVisibleWatcher(watcher) &&
      watcher.trigger === 'worktree_hook_triggered' &&
      target.kind === 'worktree_hook' &&
      target.projectId === query.projectId &&
      target.worktreeId === query.worktreeId &&
      COMMENT_COLLECTION_HOOK_TRIGGERS.has(target.triggerName) &&
      (!target.scope || target.scope === query.target.target) &&
      (!target.repoId || target.repoId === query.target.repoId)
    );
  });
}

function withoutConversation(
  snapshot: PersistedPrSnapshotFileV1,
): PersistedPrSnapshotFileV1 {
  return {
    ...snapshot,
    pr: { ...snapshot.pr, body: '' },
    includesComments: false,
    includesReviews: false,
    includesReviewComments: false,
    issueComments: [],
    reviews: [],
    reviewComments: [],
  };
}

export function prObservedEvent(
  projectId: string,
  worktreeId: string,
  advance: PrAdvanceObservation,
): DaemonPrObservation | null {
  const { triggers, previousSnapshot, previousCapturedAt, currentSnapshot } =
    advance;
  const before = new Set(
    previousSnapshot?.pr.requestedReviewers.map(({ login }) => login),
  );
  const reviewerAdded = currentSnapshot.pr.requestedReviewers.some(
    ({ login }) => !before.has(login),
  );
  if (triggers.length === 0 && !reviewerAdded) return null;
  return {
    type: 'pr_observed',
    projectId,
    worktreeId,
    triggers: [...triggers],
    previousCapturedAt,
    previousSnapshot: previousSnapshot && withoutConversation(previousSnapshot),
    currentSnapshot: withoutConversation(currentSnapshot),
  };
}

export function createDaemonPrPollerHost(
  options: DaemonPrPollerHostOptions,
): DaemonPrPollerHost<DaemonPrReadIdentity> | null {
  const { handover, warn } = options;
  if (!handover) return null;

  const records = (): DaemonPrPollerRecords =>
    required(options.records(), 'The project store');
  let onRateLimit:
    | Parameters<NonNullable<DaemonPrPollerHost['subscribeRateLimits']>>[0]
    | undefined;
  let limited: DaemonPrPollerGitHubReads | undefined;
  let stopRateLimits: (() => void) | undefined;
  const github = (): DaemonPrPollerGitHubReads => {
    const reads = required(options.github(), 'GitHub');
    if (onRateLimit && reads !== limited) {
      stopRateLimits?.();
      limited = reads;
      stopRateLimits = reads.broker.subscribeRateLimits((state) =>
        onRateLimit?.({
          kind: state.kind,
          message: gitHubRateLimitMessage(state),
          retryAt: state.retryAt,
          retryAfterSeconds: state.retryAfterSeconds,
          ...(state.resource !== undefined && { resource: state.resource }),
        }),
      );
    }
    return reads;
  };
  const wait =
    options.wait ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms).unref();
      }));
  const committedHead = (subject: string): Promise<string | null> =>
    options.sourceHead(PR_ADVANCE_SOURCE, subject);
  const identity = createDaemonPrPollerIdentity({
    reads: github,
    cloudAccount: options.cloudAccount,
  });
  const watchedReader: DaemonPrPollerGitHubReads['reader'] = {
    fetchRepoPrTrackingDataForRemote: (remote, branchName, read) =>
      identity.watchRejection(read?.dispatchScope, () =>
        github().reader.fetchRepoPrTrackingDataForRemote(
          remote,
          branchName,
          read,
        ),
      ),
    fetchTrackedPullRequestData: (read) =>
      identity.watchRejection(read.options?.dispatchScope, () =>
        github().reader.fetchTrackedPullRequestData(read),
      ),
  };
  const git = createDaemonGitHubWorktreeStatusHost({
    dataRoot: options.dataRoot,
    normalizer: options.normalizer,
    listRepoEntries: options.listRepoEntries,
    readGit: options.readGit,
    prTrackingReader: () => undefined,
  });

  const reads = createDaemonPrPollerReads(options);
  const removals = createDaemonPrPollerRemovals(options.fences);

  let emit: ((event: DaemonPrPollerHostEvent) => void) | undefined;
  let observe: ((event: DaemonPrObservation) => Promise<void>) | undefined;
  let losePolling: ((reason: string) => void) | undefined;
  let closeState: (() => void) | undefined;
  const hookFiring: ReturnType<DaemonPrPollerHost['hookFiring']> = {
    acceptOccurrence: async (input) => {
      if (await handover.ownsHookStarts())
        return handover.hookFiring().acceptOccurrence(input);
      losePolling?.(NO_HOOK_STARTS);
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        message: NO_HOOK_STARTS,
        retry: { kind: 'never' },
      });
    },
  };

  async function sweep(
    entries: TrackedPrWorktree[],
    context: DaemonPrPollerSweepContext<DaemonPrReadIdentity>,
  ): Promise<void> {
    const { refresh, advance } = context;
    const { broker } = github();
    const swept = createPrPollerSweepRead<
      PreparedRepoRefresh<DaemonPrReadIdentity>
    >({
      reader: watchedReader,
      sweptTarget: (key, repoStorageKey) =>
        refresh.sweptTargets.get(`${key}\0${repoStorageKey}`),
      rememberRead: (...args) => refresh.rememberRead(...args),
      notifyCommentFetchSkipped: (...args) =>
        refresh.notifyCommentFetchSkipped(...args),
      verifyIdentity: async (read) => {
        await identity.verifyIdentity(read);
      },
      isIdentityCurrent: (read) => identity.identityCurrent(read),
      emitSwept: (event) => context.emitSwept({ type: 'pr_swept', ...event }),
      pauseSweep: (error) => context.pauseSweep(error),
      now: Date.now,
    });
    await createPrPollerSweep<
      TrackedPrWorktree,
      DaemonPrReadIdentity,
      PreparedRepoRefresh<DaemonPrReadIdentity>,
      RepoRefreshTarget,
      PrPollerWorktreeStatus
    >({
      broker: {
        current: () => broker.current(),
        dispatch: (operation, run, scope) =>
          identity.watchRejection(scope, () =>
            broker.dispatch(operation, run, scope),
          ),
      },
      swept,
      sampleGuard: (entry) => context.sampleGuard(entry),
      guardSignals: context.guardSignals,
      isStopped: () => context.isStopped(),
      resolveRefreshTargets: (...ids) => reads.resolveTargets(...ids),
      prepareRepoRefreshes: (...args) => refresh.prepareRepoRefreshes(...args),
      readScriptTimeoutMinutes: options.scriptTimeoutMinutes,
      readIdentity: () => identity.readIdentity(),
      unavailableIdentity: () => identity.unavailableIdentity(),
      isIdentityCurrent: (read) => identity.identityCurrent(read),
      recordedRefresh: (...args) => refresh.recordedRefresh(...args),
      applyRepoRefreshes: (...args) => advance.applyRepoRefreshes(...args),
      applyEmptyRefresh: (...args) => advance.applyEmptyRefresh(...args),
      commitSweptTargets: (staged) => refresh.commitSweptTargets(staged),
      now: Date.now,
    }).sweep(entries);
  }

  return {
    ...reads,
    ...removals,
    ...identity,
    pollsOnlyForOwner: true,
    reader: watchedReader,
    sweep,
    hookActions: createDaemonPrPollerHookActions({
      sources: options.hookSources,
      normalizeHookInputMap: options.normalizeHookInputMap,
      organizationProjectsAvailable: options.organizationProjectsAvailable,
      bindSourceHooks: (request) =>
        records().bindOrganizationSourceHooks(request),
      warn,
    }),
    watchesCommentCollections: (projectId, worktreeId, target) =>
      watchesPrCommentCollections(
        required(options.watchers(), 'The watcher store'),
        { projectId, worktreeId, target },
      ),
    scriptTimeoutMinutes: options.scriptTimeoutMinutes,
    advance: advancePrTrackingState,
    hookFiring: () => hookFiring,
    armArchiveOnMerge: handover.armArchiveOnMerge,
    committedHead,
    deliver: async (write) => {
      for (const delay of LEDGER_RETRY_DELAYS_MS) {
        try {
          return await write();
        } catch (error) {
          if (
            !(error instanceof CanopyOperationError) ||
            error.payload.retry.kind !== 'same_idempotency_key'
          )
            throw error;
        }
        await wait(delay);
      }
      return write();
    },
    observeAdvance: async (projectId, worktreeId, advance, stands) => {
      const event = stands()
        ? prObservedEvent(projectId, worktreeId, advance)
        : null;
      if (event) await observe?.(event);
    },
    retargetDependents: createDaemonPrPollerRetarget({
      records,
      normalizer: options.normalizer,
      readGit: options.readGit,
      readOriginUrl: (repoPath, signal) => git.readOriginUrl(repoPath, signal),
      writeGit: options.writeGit,
      warn,
    }),
    persistStatus: async (
      projectId,
      worktreeId,
      _previous,
      status,
      guard,
      partial,
    ) => {
      const { retry, pullRequestRows } = records();
      const { found, row } = await retry.run('w5.worktree.savePrStatus', () =>
        pullRequestRows.update(
          projectId,
          worktreeId,
          'w5.worktree.savePrStatus',
          (current) =>
            guard() ? applyPullRequestStatus(current, status, partial) : null,
        ),
      );
      return found && row !== null;
    },
    warn: (message, error) => warn(message, error),
    isForegroundFocused: () => true,
    subscribeRateLimits: (listener) => {
      onRateLimit = listener;
      return () => {
        onRateLimit = undefined;
        limited = undefined;
        stopRateLimits?.();
      };
    },
    automaticPollAllowed: options.automaticPollAllowed,
    pollingRefusal: async () => {
      if (!(await identity.credentialUsable())) return NO_CREDENTIAL;
      return (await handover.ownsHookStarts()) ? null : NO_HOOK_STARTS;
    },
    subscribePollingLost: (listener) => {
      losePolling = listener;
      const stop = identity.subscribeCredentialLost(() =>
        listener(NO_CREDENTIAL),
      );
      return () => {
        losePolling = undefined;
        stop();
      };
    },
    openState: () => {
      closeState ??= openDaemonPrState(
        {
          dataRoot: options.dataRoot,
          recordUsage: (event) => {
            const usage = CorePullRequestPollerMergedUsageEventSchema.safeParse(
              { type: 'pr_merged_usage', event },
            );
            if (usage.success) emit?.(usage.data);
            else warn('[github-poller] a usage event was not valid');
          },
          warn: (message, ...rest) => warn(message, rest[0]),
        },
        options.platform,
      );
    },
    connect: (nextEmit, nextObserve) => {
      emit = nextEmit;
      observe = nextObserve;
      return () => {
        emit = undefined;
        observe = undefined;
        closeState?.();
        closeState = (): void => undefined;
      };
    },
    prState: {
      read: async (target) =>
        (await readCurrentPrTrackingSnapshot(target)).snapshot,
      delete: deletePrTrackingState,
      settle: (target) => settlePrTrackingState(target, committedHead),
    },
  };
}
