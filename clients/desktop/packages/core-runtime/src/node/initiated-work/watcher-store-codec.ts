import { stat } from 'node:fs/promises';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  isCanonicalChatWatcherTrigger,
  type CanonicalChatEvent,
  type CanonicalChatTerminalEvent,
  type CanonicalChatWatcherEntry,
  type ChatObservationCursor,
  type ChatWatcherEvidence,
} from '@canopy/protocol/app-advisor-watchers/chat-watchers';
import type {
  GitHubPullRequestNotificationSelection,
  GitHubPullRequestSnapshot,
  GitHubPullRequestWatchProgress,
  GitHubPullRequestWatcherEvent,
  GitHubWorkflowRunTransition,
  GitHubWorkflowRunWatchProgress,
  GitHubWorkflowWatcherEvent,
} from '@canopy/protocol/app-advisor-watchers/github';
import {
  isPersistedGitHubPullRequestTarget,
  normalizeWatchGitHubItemsRequest,
} from '@canopy/protocol/app-advisor-watchers/github-requests';
import {
  LOCAL_WATCHER_LIMITS,
  type LocalWatcherEvent,
} from '@canopy/protocol/app-advisor-watchers/local-watchers';
import {
  isPrMergeQueuePhase,
  PR_MERGE_QUEUE_KNOWN_PHASES,
  type PrMergeQueueCursor,
  type PrMergeQueuePendingExit,
} from '@canopy/protocol/app-advisor-watchers/merge-queue';
import type {
  AppAdvisorAutomationRunRuntimeState,
  AppAdvisorGitHubPullRequestWatcherRuntimeState,
  AppAdvisorGitHubWatcherRuntimeState,
  AppAdvisorPipelineTerminalStatus,
  AppAdvisorWatcher,
  AppAdvisorWatcherDestination,
  AppAdvisorWatcherOwnerDelegate,
  AppAdvisorWatcherSummary,
  AppAdvisorWatcherTarget,
  AppAdvisorWatcherTriggerType,
} from '@canopy/protocol/app-advisor-watchers/watchers';
import {
  GITHUB_WORKFLOW_JOB_CONCLUSIONS,
  MAX_GITHUB_WORKFLOW_GRAPH_JOBS,
  MAX_GITHUB_WORKFLOW_GRAPH_NAMES,
  type GitHubWorkflowDefinitionGraph,
  type GitHubWorkflowDefinitionSource,
  type GitHubWorkflowJobSnapshot,
  type GitHubWorkflowRunSnapshot,
  type GitHubWorkflowRunState,
} from '@canopy/protocol/github-workflows';
import { normalizeGitHubRepositoryReference } from '@canopy/protocol/portable-tasks/pull-request-reference';

/*
 * The App Advisor watcher store codec: validation and normalization of the
 * rows persisted in the watcher store files, retention of completed and
 * receipt rows, dedupe keys, and the renderer summary projection. Its only
 * I/O is the file signature stat; retention reads the clock and load
 * normalization edits the parsed rows in place. Electron main and the core
 * daemon can share this one codec. Moved verbatim from the desktop watcher
 * service.
 */

interface ChatWatcherRecord extends AppAdvisorWatcher {
  canonical?: CanonicalChatWatcherEntry;
  observation?: ChatObservationCursor;
  pendingChatEvent?: CanonicalChatEvent;
  inlineReservationId?: string;
  inlineDeferredTerminal?: CanonicalChatTerminalEvent;
  inlineDeferredStop?: true;
  /** Retained authority receipt survives outbox acknowledgement for queued drain. */
  chatDeliveryId?: string;
  deniedChatEventsThrough?: string;
  setupAuthority?: ChatWatcherEvidence;
  /** Additive v1 witness; frozen readers preserve it verbatim. */
  chatWatcherBatchId?: string;
  chatWatcherBatch?: { state: 'staged'; batchId: string };
}

const VISIBLE_STATUSES = new Set(['active']);

const COMPLETED_STATUSES = new Set(['fired', 'delivery_failed']);

/**
 * Cap on the completed-fire history returned to the renderer, so history
 * surfaces stay "recent".
 */
const COMPLETED_WATCHER_SUMMARY_LIMIT = 50;

/**
 * Completed watchers kept on disk: four times the history surfaces show.
 * Every read and write processes the whole store, so older completed
 * watchers are dropped when the store is next written.
 */
const COMPLETED_WATCHER_RETENTION_LIMIT = 200;

// Queued inputs need their authority receipt until they drain, even after ACK.
const CHAT_AUTHORITY_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const CHAT_AUTHORITY_RECEIPT_LIMIT = 500;

/**
 * A completed watcher a tool call created is that call's replay receipt: a
 * retried call returns it, and changed arguments are rejected against it. It
 * is kept this long after completion beyond the limit above, which covers a
 * retry within the calling turn.
 */
const TOOL_CALL_RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;

const PIPELINE_TERMINAL_STATUSES: AppAdvisorPipelineTerminalStatus[] = [
  'success',
  'failure',
  'cancelled',
];

const MAX_GITHUB_EVENTS_PER_DELIVERY = 20;

const MAX_GITHUB_QUEUED_EVENTS = 500;

function githubTargetKey(target: {
  repository: string;
  runId: string;
  requestedAttempt?: number;
}): string {
  return `${target.repository}/${target.runId}/${target.requestedAttempt ?? ''}`;
}

/** Runtime item key for a watched pull request: `owner/repository#number`. */
function githubPullRequestKey(target: {
  repository: string;
  number: number;
}): string {
  return `${target.repository}#${target.number}`;
}

/**
 * The persisted selection in canonical form (phases in lifecycle order), or
 * undefined for the default of merge, close, and queue removal only.
 */
function normalizedGitHubPullRequestNotifyOn(
  notifyOn: GitHubPullRequestNotificationSelection | undefined,
): GitHubPullRequestNotificationSelection | undefined {
  if (!notifyOn) return undefined;
  const queuePhases = PR_MERGE_QUEUE_KNOWN_PHASES.filter((phase) =>
    notifyOn.queuePhases.includes(phase),
  );
  return notifyOn.queueEntered || queuePhases.length > 0
    ? { queueEntered: notifyOn.queueEntered, queuePhases }
    : undefined;
}

/** The store as last read or written, keyed by its file's identity. */
interface WatchersFileSnapshot {
  path: string;
  signature: string;
  updatedAt: string;
  /**
   * Validated rows with legacy fields normalized once on load. The cache is
   * filled only from disk, so these rows are never edited after that.
   */
  watchers: AppAdvisorWatcher[];
  /** Opaque upgrade evidence, excluded from active reads and retention. */
  legacyDelegateRows: unknown[];
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

/**
 * Inode, size, and modification and change times. The service replaces the
 * file through a rename, which always changes them; another writer is noticed
 * unless it rewrites the file in place with the same size within one
 * timestamp tick.
 */
async function watchersFileSignature(filePath: string): Promise<string | null> {
  try {
    const stats = await stat(filePath, { bigint: true });
    return `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function parseLegacyWatcherFile(raw: string): {
  updatedAt: unknown;
  watchers: unknown[];
} {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.watchers)
  ) {
    throw new Error('Legacy watcher store has an unsupported format.');
  }
  return { updatedAt: parsed.updatedAt, watchers: parsed.watchers };
}

function decodeCanonicalRow(raw: unknown): unknown {
  if (
    isRecord(raw) &&
    raw.kind === 'inline_chat_pending_watcher' &&
    isPersistedWatcher(raw.watcher) &&
    'inlineReservationId' in raw.watcher &&
    typeof raw.watcher.inlineReservationId === 'string'
  )
    return raw.watcher;
  return raw;
}

/**
 * One-time format normalization for legacy persisted rows loaded from disk, so
 * cached snapshot rows stay immutable on subsequent reads.
 */
function normalizeLoadedWatcherFields(
  watcher: AppAdvisorWatcher,
): AppAdvisorWatcher {
  if (COMPLETED_STATUSES.has(watcher.status))
    delete watcher.pendingLocalDelivery;
  if (
    watcher.target.kind === 'github_workflow_runs' &&
    watcher.runtimeState?.kind === 'github_workflow_runs'
  ) {
    watcher.target.notifyOn.jobConclusions ??= [];
    watcher.dedupeKey = buildDedupeKey(
      watcher.trigger,
      watcher.target,
      watcher.destination,
    );
    const targetByLegacyKey = new Map(
      watcher.target.items.map((item) => [
        `${item.repository}/${item.runId}`,
        item,
      ]),
    );
    for (const runtimeItem of watcher.runtimeState.items) {
      const legacyTarget = targetByLegacyKey.get(runtimeItem.key);
      if (legacyTarget && legacyTarget.requestedAttempt === undefined) {
        runtimeItem.key = githubTargetKey(legacyTarget);
      }
    }
    for (const sample of watcher.target.display.sample) {
      if (sample.runAttempt !== undefined) continue;
      const runtimeItem = watcher.runtimeState.items.find((item) =>
        item.key.startsWith(`${sample.repository}/${sample.runId}/`),
      );
      sample.runAttempt = runtimeItem?.runAttempt ?? 1;
    }
    const pending = watcher.runtimeState.pendingDelivery;
    if (pending && 'transitions' in pending && pending.transitions) {
      watcher.runtimeState.pendingDelivery = {
        eventId: pending.eventId,
        observedAt: pending.observedAt,
        events: pending.transitions.map((transition) => ({
          kind: 'workflow_run_transition',
          ...transition,
        })),
        consumeAfterDelivery: pending.consumeAfterDelivery,
        attempts: pending.attempts,
        nextAttemptAt: pending.nextAttemptAt,
      };
    }
  }
  return watcher;
}

/**
 * Normalize a loaded row once, then, in tests, freeze it: the cache shares
 * these rows with every reader, so a write through one must fail where it
 * happens instead of silently changing later reads. A row whose legacy GitHub
 * fields lack the expected shape loads as stored rather than failing the
 * whole store.
 */
function loadCachedWatcher(watcher: AppAdvisorWatcher): AppAdvisorWatcher {
  try {
    normalizeLoadedWatcherFields(watcher);
  } catch {
    // Kept as stored; the row's own readers meet the malformed field.
  }
  if (process.env.NODE_ENV === 'test') deepFreeze(watcher);
  return watcher;
}

function deepFreeze(value: object): void {
  if (Object.isFrozen(value)) return;
  Object.freeze(value);
  const children: unknown[] = Object.values(value);
  for (const child of children)
    if (typeof child === 'object' && child !== null) deepFreeze(child);
}

function parseWatchersSnapshot(
  filePath: string,
  signature: string,
  raw: string,
): WatchersFileSnapshot {
  const { updatedAt, watchers } = parseLegacyWatcherFile(raw);
  return {
    path: filePath,
    signature,
    updatedAt:
      typeof updatedAt === 'string' ? updatedAt : new Date().toISOString(),
    legacyDelegateRows: watchers.filter(
      (raw) => decodeLegacyDelegateWatcher(raw) !== undefined,
    ),
    // A store written before retention existed is bounded from its first
    // read; the next write persists the same rows.
    watchers: retainRecentCompletedWatchers(
      watchers.filter(isPersistedWatcher).map(loadCachedWatcher),
    ),
  };
}

function newestCompletedFirst(
  a: AppAdvisorWatcher,
  b: AppAdvisorWatcher,
): number {
  return (
    (Date.parse(b.firedAt ?? b.updatedAt) || 0) -
    (Date.parse(a.firedAt ?? a.updatedAt) || 0)
  );
}

/** The same bounded fire history for local readers and Portal notifications. */
function recentCompletedWatcherRows(
  watchers: AppAdvisorWatcher[],
): AppAdvisorWatcher[] {
  const finished = watchers
    .filter((watcher) => COMPLETED_STATUSES.has(watcher.status))
    .sort(newestCompletedFirst)
    .slice(0, COMPLETED_WATCHER_SUMMARY_LIMIT);
  const pending = watchers
    .filter((watcher) => watcher.status === 'firing')
    .sort(newestCompletedFirst)
    .slice(0, COMPLETED_WATCHER_SUMMARY_LIMIT);
  return [...finished, ...pending].sort(newestCompletedFirst);
}

/**
 * Drops all but the newest {@link COMPLETED_WATCHER_RETENTION_LIMIT} completed
 * watchers, except tool-call receipts younger than
 * {@link TOOL_CALL_RECEIPT_RETENTION_MS}.
 */
function retainRecentCompletedWatchers(
  watchers: AppAdvisorWatcher[],
): AppAdvisorWatcher[] {
  const completed = watchers.filter((watcher) =>
    COMPLETED_STATUSES.has(watcher.status),
  );
  if (completed.length <= COMPLETED_WATCHER_RETENTION_LIMIT) return watchers;
  const retained = new Set(
    completed
      .sort(newestCompletedFirst)
      .slice(0, COMPLETED_WATCHER_RETENTION_LIMIT),
  );
  const receiptCutoff = Date.now() - TOOL_CALL_RECEIPT_RETENTION_MS;
  return watchers.filter(
    (watcher) =>
      !COMPLETED_STATUSES.has(watcher.status) ||
      retained.has(watcher) ||
      (nonBlank(watcher.createdByToolUseId) &&
        (Date.parse(watcher.firedAt ?? watcher.updatedAt) || 0) >=
          receiptCutoff),
  );
}

/** A mixed setup commits at the v1 rename; an unwitnessed sidecar row is inert. */
function committedCanonicalRows(
  rows: readonly unknown[],
  legacy: readonly ChatWatcherRecord[],
): unknown[] {
  const committed = new Set(legacy.map((row) => row.chatWatcherBatchId));
  return rows.flatMap((raw) => {
    if (!isRecord(raw) || !('chatWatcherBatch' in raw)) return [raw];
    const batch = raw.chatWatcherBatch;
    if (
      !isRecord(batch) ||
      batch.state !== 'staged' ||
      typeof batch.batchId !== 'string' ||
      !committed.has(batch.batchId)
    )
      return [];
    const row = { ...raw };
    delete row.chatWatcherBatch;
    return [row];
  });
}

/** Shared release transition for queue consumption and provably unqueued terminal paths. */
function releaseChatAuthorityReceipts(
  rows: readonly unknown[],
  deliveryIds: ReadonlySet<string>,
): unknown[] {
  const releasedAt = new Date().toISOString();
  return rows.map((raw) => {
    if (
      !isRecord(raw) ||
      raw.kind !== 'chat_delivery_authority' ||
      !isPersistedWatcher(raw.watcher) ||
      raw.released === true
    )
      return raw;
    const watcher: ChatWatcherRecord = raw.watcher;
    return watcher.chatDeliveryId && deliveryIds.has(watcher.chatDeliveryId)
      ? { ...raw, released: true, releasedAt }
      : raw;
  });
}

/** Unreleased receipts track inputs still queued, which bounds their growth. */
function retainChatAuthorityReceipts(rows: readonly unknown[]): unknown[] {
  const cutoff = Date.now() - CHAT_AUTHORITY_RECEIPT_RETENTION_MS;
  const receipts = rows
    .flatMap((raw) => {
      if (
        !isRecord(raw) ||
        raw.kind !== 'chat_delivery_authority' ||
        raw.released !== true ||
        typeof raw.releasedAt !== 'string'
      )
        return [];
      const stamp = Date.parse(raw.releasedAt);
      if (!Number.isFinite(stamp) || stamp < cutoff) return [];
      return [{ raw, stamp }];
    })
    .sort((a, b) => b.stamp - a.stamp)
    .slice(0, CHAT_AUTHORITY_RECEIPT_LIMIT);
  const retained = new Set(receipts.map(({ raw }) => raw));
  return rows.filter((raw) => {
    // Legacy receipts without release metadata are still queued authority.
    // Malformed release timestamps also retain authority rather than fail open.
    if (
      !isRecord(raw) ||
      raw.kind !== 'chat_delivery_authority' ||
      raw.released !== true ||
      typeof raw.releasedAt !== 'string' ||
      !Number.isFinite(Date.parse(raw.releasedAt))
    )
      return true;
    return retained.has(raw);
  });
}

function isVisibleWatcher(watcher: AppAdvisorWatcher): boolean {
  return (
    VISIBLE_STATUSES.has(watcher.status) &&
    !(
      watcher.runtimeState?.kind === 'local_watcher' &&
      watcher.runtimeState.cancellationPending !== undefined
    )
  );
}

/**
 * The delegate that created the watcher, named for the user's watcher list.
 * Its description and depth are display-only and absent on older rows.
 */
function ownerDelegate(
  watcher: AppAdvisorWatcher,
): AppAdvisorWatcherOwnerDelegate | undefined {
  const recorded: {
    delegationId: string;
    description?: string;
    depth?: number;
  } | null = watcher.destination.delegationId
    ? {
        delegationId: watcher.destination.delegationId,
        description: watcher.destination.delegationDescription,
        depth: watcher.destination.delegationDepth,
      }
    : null;
  if (!recorded) return undefined;
  const description = optionalTrimmed(recorded.description);
  const depth = isIntegerInRange(recorded.depth, 1, Number.MAX_SAFE_INTEGER)
    ? recorded.depth
    : undefined;
  return {
    delegationId: recorded.delegationId,
    ...(description ? { description } : {}),
    ...(depth !== undefined ? { depth } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isIntegerInRange(
  value: unknown,
  minimum: number,
  maximum: number,
): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}

function isKnownWatcherStatus(
  value: unknown,
): value is AppAdvisorWatcher['status'] {
  return (
    value === 'active' ||
    value === 'firing' ||
    value === 'fired' ||
    value === 'delivery_failed'
  );
}

function isKnownWatcherTrigger(
  value: unknown,
): value is AppAdvisorWatcher['trigger'] {
  return (
    isCanonicalChatWatcherTrigger(value) ||
    value === 'worktree_chat_completion' ||
    value === 'standalone_chat_completion' ||
    value === 'worktree_new_chat_started' ||
    value === 'standalone_new_chat_started' ||
    value === 'worktree_pipeline_completion' ||
    value === 'worktree_hook_triggered' ||
    value === 'automation_run' ||
    value === 'github_workflow_runs_changed' ||
    value === 'github_pull_requests_changed' ||
    value === 'scheduled_wakeup' ||
    value === 'command_watch_resolved'
  );
}

function isGitHubWorkflowRunState(
  value: unknown,
): value is GitHubWorkflowRunState {
  if (!isRecord(value)) return false;
  if (value.kind === 'intermediate') {
    return (
      value.status === 'requested' ||
      value.status === 'queued' ||
      value.status === 'pending' ||
      value.status === 'waiting' ||
      value.status === 'in_progress'
    );
  }
  if (value.kind === 'terminal') {
    return (
      value.conclusion === 'action_required' ||
      value.conclusion === 'cancelled' ||
      value.conclusion === 'failure' ||
      value.conclusion === 'neutral' ||
      value.conclusion === 'skipped' ||
      value.conclusion === 'stale' ||
      value.conclusion === 'startup_failure' ||
      value.conclusion === 'success' ||
      value.conclusion === 'timed_out'
    );
  }
  return (
    value.kind === 'unsupported' &&
    (typeof value.status === 'string' || value.status === null) &&
    (typeof value.conclusion === 'string' || value.conclusion === null) &&
    typeof value.terminal === 'boolean'
  );
}

function isGitHubWorkflowRunSnapshot(
  value: unknown,
): value is GitHubWorkflowRunSnapshot {
  if (!isRecord(value) || !isGitHubWorkflowRunState(value.state)) return false;
  if (
    typeof value.runAttempt !== 'number' ||
    !Number.isInteger(value.runAttempt) ||
    value.runAttempt <= 0 ||
    typeof value.htmlUrl !== 'string' ||
    typeof value.observedAt !== 'string'
  ) {
    return false;
  }
  return (
    (value.workflowName === undefined ||
      typeof value.workflowName === 'string') &&
    (value.runNumber === undefined ||
      (typeof value.runNumber === 'number' &&
        Number.isInteger(value.runNumber) &&
        value.runNumber > 0)) &&
    (value.startedAt === undefined || typeof value.startedAt === 'string') &&
    (value.definitionSource === undefined ||
      isGitHubWorkflowDefinitionSource(value.definitionSource))
  );
}

function isGitHubWorkflowDefinitionSource(
  value: unknown,
): value is GitHubWorkflowDefinitionSource {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    typeof value.sha === 'string' &&
    Array.isArray(value.referenced) &&
    value.referenced.length <= 20 &&
    value.referenced.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.repository === 'string' &&
        typeof entry.path === 'string' &&
        typeof entry.sha === 'string',
    )
  );
}

function isGitHubWorkflowDefinitionGraph(
  value: unknown,
): value is GitHubWorkflowDefinitionGraph {
  if (
    !isRecord(value) ||
    typeof value.sha !== 'string' ||
    typeof value.observedAt !== 'string' ||
    !Array.isArray(value.jobs) ||
    value.jobs.length > MAX_GITHUB_WORKFLOW_GRAPH_JOBS
  ) {
    return false;
  }
  let names = 0;
  for (const job of value.jobs) {
    if (
      !isRecord(job) ||
      typeof job.id !== 'string' ||
      typeof job.template !== 'string' ||
      typeof job.dynamic !== 'boolean' ||
      !Array.isArray(job.names) ||
      !job.names.every((name) => typeof name === 'string') ||
      !Array.isArray(job.needs) ||
      !job.needs.every((need) => typeof need === 'string')
    ) {
      return false;
    }
    names += job.names.length;
  }
  return names <= MAX_GITHUB_WORKFLOW_GRAPH_NAMES;
}

function isGitHubWorkflowRunTransition(
  value: unknown,
): value is GitHubWorkflowRunTransition {
  if (!isRecord(value)) return false;
  return (
    typeof value.repository === 'string' &&
    typeof value.runId === 'string' &&
    typeof value.runAttempt === 'number' &&
    Number.isInteger(value.runAttempt) &&
    value.runAttempt > 0 &&
    typeof value.url === 'string' &&
    isGitHubWorkflowRunState(value.previous) &&
    isGitHubWorkflowRunState(value.current) &&
    (value.workflowName === undefined ||
      typeof value.workflowName === 'string') &&
    (value.runNumber === undefined ||
      (typeof value.runNumber === 'number' &&
        Number.isInteger(value.runNumber)))
  );
}

function isGitHubWorkflowJobSnapshot(
  value: unknown,
): value is GitHubWorkflowJobSnapshot {
  return (
    isRecord(value) &&
    typeof value.jobId === 'string' &&
    /^[1-9]\d*$/.test(value.jobId) &&
    typeof value.name === 'string' &&
    typeof value.status === 'string' &&
    (value.conclusion === null ||
      GITHUB_WORKFLOW_JOB_CONCLUSIONS.some(
        (conclusion) => conclusion === value.conclusion,
      )) &&
    typeof value.htmlUrl === 'string' &&
    (value.createdAt === undefined || typeof value.createdAt === 'string') &&
    (value.startedAt === undefined || typeof value.startedAt === 'string') &&
    (value.completedAt === undefined ||
      typeof value.completedAt === 'string') &&
    typeof value.observedAt === 'string'
  );
}

function isGitHubWorkflowWatcherEvent(
  value: unknown,
): value is GitHubWorkflowWatcherEvent {
  if (!isRecord(value)) return false;
  if (value.kind === 'workflow_run_transition') {
    return isGitHubWorkflowRunTransition(value);
  }
  if (value.kind !== 'workflow_job_completed' || !isRecord(value.job)) {
    return false;
  }
  const job = value.job;
  return (
    typeof value.repository === 'string' &&
    typeof value.runId === 'string' &&
    typeof value.runAttempt === 'number' &&
    Number.isSafeInteger(value.runAttempt) &&
    value.runAttempt > 0 &&
    typeof job.id === 'string' &&
    /^[1-9]\d*$/.test(job.id) &&
    typeof job.name === 'string' &&
    GITHUB_WORKFLOW_JOB_CONCLUSIONS.some(
      (conclusion) => conclusion === job.conclusion,
    ) &&
    typeof job.url === 'string' &&
    (value.workflowName === undefined ||
      typeof value.workflowName === 'string') &&
    (value.runNumber === undefined ||
      (typeof value.runNumber === 'number' &&
        Number.isSafeInteger(value.runNumber) &&
        value.runNumber > 0))
  );
}

function isGitHubRuntimeState(
  value: unknown,
): value is AppAdvisorGitHubWatcherRuntimeState {
  if (!isRecord(value) || value.kind !== 'github_workflow_runs') return false;
  if (
    !Array.isArray(value.items) ||
    value.items.length < 1 ||
    value.items.length > 20
  ) {
    return false;
  }
  if (
    !value.items.every(
      (item) =>
        isRecord(item) &&
        typeof item.key === 'string' &&
        typeof item.runAttempt === 'number' &&
        Number.isInteger(item.runAttempt) &&
        item.runAttempt > 0 &&
        isGitHubWorkflowRunSnapshot(item.last) &&
        (item.jobs === undefined ||
          (Array.isArray(item.jobs) &&
            item.jobs.length <= 500 &&
            item.jobs.every(isGitHubWorkflowJobSnapshot))) &&
        (item.definition === undefined ||
          isGitHubWorkflowDefinitionGraph(item.definition)) &&
        (item.settledAt === undefined || typeof item.settledAt === 'string'),
    )
  ) {
    return false;
  }
  if (
    value.queuedEvents !== undefined &&
    (!Array.isArray(value.queuedEvents) ||
      value.queuedEvents.length > MAX_GITHUB_QUEUED_EVENTS ||
      !value.queuedEvents.every(isGitHubWorkflowWatcherEvent))
  ) {
    return false;
  }
  if (
    value.consumeAfterQueuedDeliveries !== undefined &&
    typeof value.consumeAfterQueuedDeliveries !== 'boolean'
  ) {
    return false;
  }
  if (value.pendingDelivery === undefined) return true;
  if (!isRecord(value.pendingDelivery)) return false;
  const pending = value.pendingDelivery;
  const events = Array.isArray(pending.events) ? pending.events : null;
  const transitions = Array.isArray(pending.transitions)
    ? pending.transitions
    : null;
  return (
    typeof pending.eventId === 'string' &&
    typeof pending.observedAt === 'string' &&
    (events === null) !== (transitions === null) &&
    (events
      ? events.length > 0 &&
        events.length <= MAX_GITHUB_EVENTS_PER_DELIVERY &&
        events.every(isGitHubWorkflowWatcherEvent)
      : transitions !== null &&
        transitions.length > 0 &&
        transitions.length <= MAX_GITHUB_EVENTS_PER_DELIVERY &&
        transitions.every(isGitHubWorkflowRunTransition)) &&
    typeof pending.consumeAfterDelivery === 'boolean' &&
    typeof pending.attempts === 'number' &&
    Number.isInteger(pending.attempts) &&
    pending.attempts >= 0 &&
    typeof pending.nextAttemptAt === 'string'
  );
}

function isGitHubPullRequestSnapshot(
  value: unknown,
): value is GitHubPullRequestSnapshot {
  if (!isRecord(value)) return false;
  const queue = value.queue;
  return (
    (value.state === 'open' ||
      value.state === 'closed' ||
      value.state === 'merged') &&
    typeof value.url === 'string' &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.additions === undefined ||
      (typeof value.additions === 'number' &&
        Number.isSafeInteger(value.additions) &&
        value.additions >= 0)) &&
    (value.deletions === undefined ||
      (typeof value.deletions === 'number' &&
        Number.isSafeInteger(value.deletions) &&
        value.deletions >= 0)) &&
    typeof value.baseRefName === 'string' &&
    typeof value.headSha === 'string' &&
    (value.mergedAt === null || typeof value.mergedAt === 'string') &&
    (value.mergeCommitSha === null ||
      typeof value.mergeCommitSha === 'string') &&
    (value.closedAt === null || typeof value.closedAt === 'string') &&
    typeof value.observedAt === 'string' &&
    (queue === null ||
      (isRecord(queue) &&
        (queue.entryId === null || typeof queue.entryId === 'string') &&
        (queue.enqueuedAt === null || typeof queue.enqueuedAt === 'string') &&
        isPrMergeQueuePhase(queue.phase) &&
        (queue.position === null ||
          (typeof queue.position === 'number' &&
            Number.isSafeInteger(queue.position)))))
  );
}

function isGitHubPullRequestWatcherEvent(
  value: unknown,
): value is GitHubPullRequestWatcherEvent {
  if (
    !isRecord(value) ||
    typeof value.repository !== 'string' ||
    typeof value.number !== 'number' ||
    !Number.isSafeInteger(value.number) ||
    typeof value.url !== 'string' ||
    typeof value.baseBranch !== 'string' ||
    typeof value.headSha !== 'string'
  ) {
    return false;
  }
  switch (value.kind) {
    case 'pull_request_merged':
      return (
        typeof value.mergedAt === 'string' &&
        isNullableString(value.mergeCommitSha)
      );
    case 'pull_request_closed':
      return typeof value.closedAt === 'string';
    case 'pull_request_queue_removed':
      return (
        isNullableString(value.removedAt) &&
        isNullableString(value.reason) &&
        (value.evidence === 'timeline' ||
          value.evidence === 'entry_changed' ||
          value.evidence === 'membership') &&
        typeof value.requeued === 'boolean' &&
        (value.removals === undefined ||
          isIntegerInRange(value.removals, 2, Number.MAX_SAFE_INTEGER))
      );
    case 'pull_request_queue_entered':
      return (
        isNullableString(value.enqueuedAt) &&
        isPrMergeQueuePhase(value.phase) &&
        isNullableQueuePosition(value.position) &&
        typeof value.reentry === 'boolean'
      );
    case 'pull_request_queue_phase_changed':
      return (
        isPrMergeQueuePhase(value.previousPhase) &&
        isPrMergeQueuePhase(value.phase) &&
        isNullableQueuePosition(value.position)
      );
    case 'pull_request_queue_history_incomplete':
      return (
        typeof value.since === 'string' && typeof value.observedAt === 'string'
      );
    default:
      return false;
  }
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isNullableQueuePosition(value: unknown): value is number | null {
  return value === null || isIntegerInRange(value, 0, Number.MAX_SAFE_INTEGER);
}

function isPrMergeQueueCursor(value: unknown): value is PrMergeQueueCursor {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    isIntegerInRange(value.count, 0, Number.MAX_SAFE_INTEGER) &&
    isNullableString(value.lastEventId)
  );
}

function isPrMergeQueuePendingExit(
  value: unknown,
): value is PrMergeQueuePendingExit {
  return (
    isRecord(value) &&
    (value.heldFor === 'merged_reason' || value.heldFor === 'confirm') &&
    isNullableString(value.entryId) &&
    typeof value.observedAt === 'string' &&
    isIntegerInRange(value.samples, 0, Number.MAX_SAFE_INTEGER) &&
    isNullableString(value.removedAt) &&
    isNullableString(value.reason) &&
    (value.removals === undefined ||
      isIntegerInRange(value.removals, 2, Number.MAX_SAFE_INTEGER))
  );
}

/**
 * Drop a malformed merge queue field from a freshly parsed runtime item
 * instead of the whole watcher: without a cursor the next read re-baselines
 * the timeline, at worst missing queue changes from that one window.
 */
function dropInvalidGitHubPullRequestQueueFields(
  item: Record<string, unknown>,
): void {
  if (item.queueCursor !== undefined && !isPrMergeQueueCursor(item.queueCursor))
    delete item.queueCursor;
  if (
    item.queuePendingExit !== undefined &&
    !isPrMergeQueuePendingExit(item.queuePendingExit)
  )
    delete item.queuePendingExit;
  if (
    item.queueHistoryGapSince !== undefined &&
    typeof item.queueHistoryGapSince !== 'string'
  )
    delete item.queueHistoryGapSince;
}

function isGitHubPullRequestRuntimeState(
  value: unknown,
  target: Extract<AppAdvisorWatcherTarget, { kind: 'github_pull_requests' }>,
): value is AppAdvisorGitHubPullRequestWatcherRuntimeState {
  if (
    !isRecord(value) ||
    value.kind !== 'github_pull_requests' ||
    !Array.isArray(value.items) ||
    value.items.length !== target.items.length
  ) {
    return false;
  }
  const targetKeys = new Set(target.items.map(githubPullRequestKey));
  if (
    !value.items.every((item) => {
      if (
        !isRecord(item) ||
        typeof item.key !== 'string' ||
        !targetKeys.delete(item.key) ||
        !isGitHubPullRequestSnapshot(item.last) ||
        (item.settledAt !== undefined && typeof item.settledAt !== 'string') ||
        (item.settledAs !== undefined &&
          item.settledAs !== 'merged' &&
          item.settledAs !== 'closed')
      ) {
        return false;
      }
      dropInvalidGitHubPullRequestQueueFields(item);
      return true;
    }) ||
    (value.queuedEvents !== undefined &&
      (!Array.isArray(value.queuedEvents) ||
        value.queuedEvents.length > MAX_GITHUB_QUEUED_EVENTS ||
        !value.queuedEvents.every(isGitHubPullRequestWatcherEvent))) ||
    (value.consumeAfterQueuedDeliveries !== undefined &&
      typeof value.consumeAfterQueuedDeliveries !== 'boolean') ||
    (value.sourceFailure !== undefined &&
      typeof value.sourceFailure !== 'string')
  ) {
    return false;
  }
  const pending = value.pendingDelivery;
  return (
    pending === undefined ||
    (isRecord(pending) &&
      typeof pending.eventId === 'string' &&
      typeof pending.observedAt === 'string' &&
      Array.isArray(pending.events) &&
      pending.events.length > 0 &&
      pending.events.length <= MAX_GITHUB_EVENTS_PER_DELIVERY &&
      pending.events.every(isGitHubPullRequestWatcherEvent) &&
      typeof pending.consumeAfterDelivery === 'boolean' &&
      isIntegerInRange(pending.attempts, 0, Number.MAX_SAFE_INTEGER) &&
      typeof pending.nextAttemptAt === 'string')
  );
}

function isWatcherCommandOutput(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !isIntegerInRange(value.byteSize, 0, LOCAL_WATCHER_LIMITS.maxBytes) ||
    !isIntegerInRange(value.lineCount, 0, Number.MAX_SAFE_INTEGER) ||
    typeof value.complete !== 'boolean'
  ) {
    return false;
  }
  return value.kind === 'inline'
    ? typeof value.text === 'string'
    : value.kind === 'file' &&
        typeof value.path === 'string' &&
        (value.scriptId === undefined || typeof value.scriptId === 'string');
}

function isLocalWatcherEvent(value: unknown): value is LocalWatcherEvent {
  return (
    isRecord(value) &&
    value.type === 'local_watcher_resolved' &&
    (value.outcome === 'success' || value.outcome === 'failure') &&
    typeof value.reason === 'string' &&
    isIntegerInRange(value.attempts, 0, LOCAL_WATCHER_LIMITS.maxAttempts) &&
    typeof value.completedAt === 'string' &&
    Number.isFinite(Date.parse(value.completedAt)) &&
    (value.exitCode === undefined ||
      value.exitCode === null ||
      (typeof value.exitCode === 'number' &&
        Number.isInteger(value.exitCode))) &&
    (value.signal === undefined ||
      value.signal === null ||
      typeof value.signal === 'string') &&
    (value.output === undefined || isWatcherCommandOutput(value.output))
  );
}

interface PersistedGitHubWorkflowRunItem {
  kind: 'workflow_run';
  repository: string;
  runId: string;
  requestedAttempt?: number;
}

const PERSISTED_GITHUB_ITEM_KEYS = new Set([
  'kind',
  'repository',
  'runId',
  'requestedAttempt',
]);

function isCanonicalGitHubRunId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 20 || !/^\d+$/.test(value)) {
    return false;
  }
  try {
    const numeric = BigInt(value);
    return numeric > BigInt(0) && numeric.toString() === value;
  } catch {
    return false;
  }
}

function isPersistedGitHubWorkflowRunItem(
  value: unknown,
): value is PersistedGitHubWorkflowRunItem {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !PERSISTED_GITHUB_ITEM_KEYS.has(key)) ||
    value.kind !== 'workflow_run' ||
    typeof value.repository !== 'string' ||
    normalizeGitHubRepositoryReference(value.repository) !== value.repository ||
    !isCanonicalGitHubRunId(value.runId)
  ) {
    return false;
  }
  return (
    value.requestedAttempt === undefined ||
    (typeof value.requestedAttempt === 'number' &&
      Number.isSafeInteger(value.requestedAttempt) &&
      value.requestedAttempt > 0)
  );
}

function isPersistedGitHubTarget(value: unknown): boolean {
  if (!isRecord(value) || value.kind !== 'github_workflow_runs') return false;
  const notifyOn = isRecord(value.notifyOn) ? value.notifyOn : null;
  if (!notifyOn) return false;
  const statuses = Array.isArray(notifyOn.statuses) ? notifyOn.statuses : null;
  const conclusions = Array.isArray(notifyOn.conclusions)
    ? notifyOn.conclusions
    : null;
  const jobConclusions = Array.isArray(notifyOn.jobConclusions)
    ? notifyOn.jobConclusions
    : [];
  if (
    !statuses ||
    !conclusions ||
    statuses.length + conclusions.length + jobConclusions.length === 0
  ) {
    return false;
  }
  const items = Array.isArray(value.items) ? value.items : null;
  if (
    !items ||
    items.length === 0 ||
    items.length > 20 ||
    !items.every(isPersistedGitHubWorkflowRunItem) ||
    new Set(
      items.map(
        (item) =>
          `${item.repository}/${item.runId}/${item.requestedAttempt ?? ''}`,
      ),
    ).size !== items.length
  ) {
    return false;
  }
  const normalized = normalizeWatchGitHubItemsRequest({
    items: items.map((item) => ({
      kind: item.kind,
      repository: item.repository,
      runId: item.runId,
      ...(item.requestedAttempt !== undefined
        ? { runAttempt: item.requestedAttempt }
        : {}),
    })),
    notifyOn: {
      ...(statuses.length > 0 ? { statuses } : {}),
      ...(conclusions.length > 0 ? { conclusions } : {}),
      ...(jobConclusions.length > 0
        ? { jobs: { conclusions: jobConclusions } }
        : {}),
    },
  });
  if (!normalized.ok || !isRecord(value.display)) return false;
  return (
    Array.isArray(value.display.repositories) &&
    value.display.repositories.length <= 20 &&
    value.display.repositories.every((entry) => typeof entry === 'string') &&
    Array.isArray(value.display.sample) &&
    value.display.sample.length <= 5 &&
    value.display.sample.every(
      (sample) =>
        isRecord(sample) &&
        typeof sample.repository === 'string' &&
        typeof sample.runId === 'string' &&
        (sample.runAttempt === undefined ||
          (typeof sample.runAttempt === 'number' &&
            Number.isSafeInteger(sample.runAttempt) &&
            sample.runAttempt > 0)) &&
        (sample.workflowName === undefined ||
          typeof sample.workflowName === 'string') &&
        (sample.runNumber === undefined ||
          (typeof sample.runNumber === 'number' &&
            Number.isInteger(sample.runNumber))),
    )
  );
}

function isPersistedWatcher(value: unknown): value is AppAdvisorWatcher {
  if (!isRecord(value)) return false;
  if (
    value.executionContext !== undefined &&
    typeof value.executionContext !== 'string'
  )
    return false;
  if (value.version !== 1) return false;
  if (typeof value.id !== 'string') return false;
  if (!isKnownWatcherTrigger(value.trigger)) return false;
  if (!isKnownWatcherStatus(value.status)) return false;
  if (typeof value.label !== 'string') return false;
  if (!isRecord(value.target) || typeof value.target.kind !== 'string') {
    return false;
  }
  if (
    !isRecord(value.destination) ||
    typeof value.destination.projectId !== 'string' ||
    typeof value.destination.worktreeId !== 'string' ||
    typeof value.destination.chatId !== 'string' ||
    (value.destination.delegationId !== undefined &&
      (!nonBlank(value.destination.delegationId) ||
        isBotProjectId(value.destination.projectId)))
  ) {
    return false;
  }
  if (typeof value.createdAt !== 'string') return false;
  if (typeof value.updatedAt !== 'string') return false;
  if (typeof value.dedupeKey !== 'string') return false;
  if (
    value.executionScope !== undefined &&
    (!isRecord(value.executionScope) ||
      !nonBlank(value.executionScope.projectId) ||
      !nonBlank(value.executionScope.worktreeId) ||
      !nonBlank(value.executionScope.createdAt))
  ) {
    return false;
  }
  if (
    value.failureKind !== undefined &&
    value.failureKind !== 'delivery' &&
    value.failureKind !== 'source'
  ) {
    return false;
  }
  if (value.pendingLocalDelivery !== undefined) {
    const pending = value.pendingLocalDelivery;
    if (
      !isRecord(pending) ||
      typeof pending.deliveryId !== 'string' ||
      typeof pending.text !== 'string' ||
      typeof pending.hiddenContextText !== 'string' ||
      typeof pending.firedKind !== 'string' ||
      typeof pending.consume !== 'boolean' ||
      (pending.pipelineExecutionId !== undefined &&
        typeof pending.pipelineExecutionId !== 'string') ||
      (pending.pipelineTransitionKey !== undefined &&
        typeof pending.pipelineTransitionKey !== 'string') ||
      (pending.cloudRunOwner !== undefined &&
        typeof pending.cloudRunOwner !== 'string') ||
      (pending.appAdvisorPrompt !== undefined &&
        pending.appAdvisorPrompt !== true)
    )
      return false;
  }
  if (
    value.observedPipelinePauses !== undefined &&
    (!isRecord(value.observedPipelinePauses) ||
      !Object.values(value.observedPipelinePauses).every(
        (entry) => typeof entry === 'string',
      ))
  )
    return false;
  const isGitHubTrigger = value.trigger === 'github_workflow_runs_changed';
  if (
    value.trigger === 'scheduled_wakeup' ||
    value.trigger === 'command_watch_resolved'
  ) {
    const target = value.target;
    const state = value.runtimeState;
    return (
      isRecord(state) &&
      state.kind === 'local_watcher' &&
      isIntegerInRange(state.attempts, 0, Number.MAX_SAFE_INTEGER) &&
      typeof state.nextAttemptAt === 'string' &&
      Number.isFinite(Date.parse(state.nextAttemptAt)) &&
      (state.running === undefined || typeof state.running === 'boolean') &&
      (state.cancellationPending === undefined ||
        (isRecord(state.cancellationPending) &&
          (state.cancellationPending.previousStatus === 'active' ||
            state.cancellationPending.previousStatus === 'firing') &&
          (state.cancellationPending.scope === undefined ||
            (isRecord(state.cancellationPending.scope) &&
              nonBlank(state.cancellationPending.scope.projectId) &&
              nonBlank(state.cancellationPending.scope.worktreeId) &&
              (state.cancellationPending.scope.createdAt === undefined ||
                nonBlank(state.cancellationPending.scope.createdAt)))))) &&
      (state.pendingDelivery === undefined ||
        (isRecord(state.pendingDelivery) &&
          nonBlank(state.pendingDelivery.eventId) &&
          isIntegerInRange(
            state.pendingDelivery.attempts,
            0,
            Number.MAX_SAFE_INTEGER,
          ) &&
          isLocalWatcherEvent(state.pendingDelivery.event))) &&
      (value.trigger === 'scheduled_wakeup'
        ? target.kind === 'scheduled_wakeup' &&
          typeof target.scheduledFor === 'string' &&
          Number.isFinite(Date.parse(target.scheduledFor))
        : target.kind === 'command_watch' &&
          nonBlank(target.command) &&
          nonBlank(target.cwd) &&
          isIntegerInRange(target.intervalSeconds, 5, 3600) &&
          isIntegerInRange(target.maxAttempts, 1, 100))
    );
  }
  if (
    value.target.kind === 'scheduled_wakeup' ||
    value.target.kind === 'command_watch'
  )
    return false;
  const isGitHubTarget = isPersistedGitHubTarget(value.target);
  const isGitHubRuntime = isGitHubRuntimeState(value.runtimeState);
  if (isGitHubTrigger) {
    return isGitHubTarget && isGitHubRuntime;
  }
  if (isGitHubTarget) return false;
  if (value.trigger === 'github_pull_requests_changed') {
    return (
      isPersistedGitHubPullRequestTarget(value.target) &&
      isGitHubPullRequestRuntimeState(value.runtimeState, value.target)
    );
  }
  if (value.target.kind === 'github_pull_requests') return false;
  if (value.runtimeState === undefined) return true;
  return (
    value.trigger === 'automation_run' &&
    isAutomationRuntimeState(value.runtimeState)
  );
}

function isAutomationRuntimeState(
  value: unknown,
): value is AppAdvisorAutomationRunRuntimeState {
  if (!isRecord(value) || value.kind !== 'automation_run') return false;
  const pending = value.pendingCorrelation;
  if (!isRecord(pending)) return false;
  if (
    typeof pending.runId !== 'string' ||
    typeof pending.activityName !== 'string' ||
    typeof pending.manual !== 'boolean' ||
    typeof pending.recordedAt !== 'string'
  ) {
    return false;
  }
  if (pending.chat !== undefined) {
    const chat = pending.chat;
    if (
      !isRecord(chat) ||
      (chat.scope !== 'worktree' && chat.scope !== 'standalone') ||
      typeof chat.projectId !== 'string' ||
      typeof chat.chatId !== 'string' ||
      (chat.worktreeId !== undefined && typeof chat.worktreeId !== 'string')
    ) {
      return false;
    }
  }
  return (
    pending.pipelineExecutionId === undefined ||
    typeof pending.pipelineExecutionId === 'string'
  );
}

/**
 * Renderer-visible progress for a `github_workflow_runs` watcher: one entry per
 * runtime item, joined back to its target for the repository/run identity. The
 * queued-event backlog, delivery outbox, and retry state deliberately stay
 * behind — see the contract rule on `AppAdvisorGitHubWatcherRuntimeState`.
 */
function githubProgressForSummary(
  watcher: AppAdvisorWatcher,
): AppAdvisorWatcherSummary['githubProgress'] {
  if (
    watcher.target.kind !== 'github_workflow_runs' ||
    watcher.runtimeState?.kind !== 'github_workflow_runs'
  ) {
    return undefined;
  }
  const targetByKey = new Map(
    watcher.target.items.map((item) => [githubTargetKey(item), item]),
  );
  const runs: GitHubWorkflowRunWatchProgress[] = [];
  for (const item of watcher.runtimeState.items) {
    const target = targetByKey.get(item.key);
    if (!target) continue;
    runs.push({
      repository: target.repository,
      runId: target.runId,
      runAttempt: item.runAttempt,
      ...(target.requestedAttempt !== undefined
        ? { requestedAttempt: target.requestedAttempt }
        : {}),
      ...(item.last.workflowName
        ? { workflowName: item.last.workflowName }
        : {}),
      ...(item.last.runNumber !== undefined
        ? { runNumber: item.last.runNumber }
        : {}),
      htmlUrl: item.last.htmlUrl,
      state: item.last.state,
      ...(item.last.startedAt ? { startedAt: item.last.startedAt } : {}),
      observedAt: item.last.observedAt,
      ...(item.settledAt ? { settledAt: item.settledAt } : {}),
      ...(item.jobs ? { jobs: item.jobs.map((job) => ({ ...job })) } : {}),
      ...(item.definition
        ? {
            definition: {
              ...item.definition,
              jobs: item.definition.jobs.map((job) => ({
                ...job,
                names: [...job.names],
                needs: [...job.needs],
              })),
            },
          }
        : {}),
    });
  }
  return runs.length > 0 ? { runs } : undefined;
}

/** A GitHub watcher's resume time while it is still in the future. */
function githubRateLimitedUntilForSummary(
  watcher: AppAdvisorWatcher,
): string | undefined {
  const state = watcher.runtimeState;
  if (
    state?.kind !== 'github_workflow_runs' &&
    state?.kind !== 'github_pull_requests'
  ) {
    return undefined;
  }
  const until = state.rateLimitedUntil;
  return typeof until === 'string' && Date.parse(until) > Date.now()
    ? until
    : undefined;
}

/**
 * Renderer-visible progress for a `github_pull_requests` watcher: each
 * pull request's last snapshot, joined back to its target. Queue cursors,
 * queued events and the delivery outbox stay behind.
 */
function githubPullRequestProgressForSummary(
  watcher: AppAdvisorWatcher,
): AppAdvisorWatcherSummary['githubPullRequestProgress'] {
  if (
    watcher.target.kind !== 'github_pull_requests' ||
    watcher.runtimeState?.kind !== 'github_pull_requests'
  ) {
    return undefined;
  }
  const targetByKey = new Map(
    watcher.target.items.map((item) => [githubPullRequestKey(item), item]),
  );
  const pullRequests: GitHubPullRequestWatchProgress[] = [];
  for (const item of watcher.runtimeState.items) {
    const target = targetByKey.get(item.key);
    if (!target) continue;
    const { last } = item;
    pullRequests.push({
      repository: target.repository,
      number: target.number,
      url: last.url,
      ...(last.title ? { title: last.title } : {}),
      ...(last.additions !== undefined ? { additions: last.additions } : {}),
      ...(last.deletions !== undefined ? { deletions: last.deletions } : {}),
      state: last.state,
      baseRefName: last.baseRefName,
      queue: last.queue
        ? { phase: last.queue.phase, position: last.queue.position }
        : null,
      observedAt: last.observedAt,
      ...(item.settledAt ? { settledAt: item.settledAt } : {}),
    });
  }
  return { pullRequests };
}

function toSummary(
  watcher: AppAdvisorWatcher,
  completedAt?: string,
): AppAdvisorWatcherSummary {
  const githubProgress = githubProgressForSummary(watcher);
  const githubPullRequestProgress =
    githubPullRequestProgressForSummary(watcher);
  const githubRateLimitedUntil = githubRateLimitedUntilForSummary(watcher);
  const owner = ownerDelegate(watcher);
  return {
    id: watcher.id,
    trigger: watcher.trigger,
    status: watcher.status,
    label: watcher.label,
    target: watcher.target,
    destination: watcher.destination,
    ...(owner ? { ownerDelegate: owner } : {}),
    followUpInstruction: watcher.followUpInstruction,
    createdAt: watcher.createdAt,
    updatedAt: watcher.updatedAt,
    ...(completedAt ? { completedAt } : {}),
    firedAt: watcher.firedAt,
    deliveryError: watcher.deliveryError,
    failureKind: watcher.failureKind,
    ...(watcher.runtimeState?.kind === 'local_watcher'
      ? {
          localProgress: {
            attempts: watcher.runtimeState.attempts,
            nextAttemptAt: watcher.runtimeState.nextAttemptAt,
            outcome: watcher.runtimeState.pendingDelivery?.event.outcome,
            reason: watcher.runtimeState.pendingDelivery?.event.reason,
          },
        }
      : {}),
    ...(githubProgress ? { githubProgress } : {}),
    ...(githubPullRequestProgress ? { githubPullRequestProgress } : {}),
    ...(githubRateLimitedUntil ? { githubRateLimitedUntil } : {}),
  };
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizedPipelineStatuses(
  target: Extract<AppAdvisorWatcherTarget, { kind: 'worktree_pipeline' }>,
): AppAdvisorPipelineTerminalStatus[] {
  return target.terminalStatuses?.length
    ? [...target.terminalStatuses].sort()
    : PIPELINE_TERMINAL_STATUSES;
}

function normalizeOptionalString(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function optionalTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

/**
 * Destination fields of a dedupe key. A delegate recipient is part of the
 * identity, so identical watchers from different recipients never merge; root
 * chat keys keep their historical shape.
 */
function destinationKey(destination: AppAdvisorWatcherDestination): {
  destinationProjectId: string;
  destinationWorktreeId: string;
  destinationChatId: string;
  destinationDelegationId?: string;
} {
  return {
    destinationProjectId: destination.projectId,
    destinationWorktreeId: destination.worktreeId,
    destinationChatId: destination.chatId,
    ...(destination.delegationId
      ? { destinationDelegationId: destination.delegationId }
      : {}),
  };
}

/** A watcher bound to a turn dedupes only with watchers bound to that turn. */
function turnDedupeKey(turnUserMessageId: string | undefined): {
  turnUserMessageId?: string;
} {
  return turnUserMessageId ? { turnUserMessageId } : {};
}

function buildDedupeKey(
  trigger: AppAdvisorWatcherTriggerType,
  target: AppAdvisorWatcherTarget,
  destination: AppAdvisorWatcherDestination,
): string {
  if (target.kind === 'scheduled_wakeup' || target.kind === 'command_watch')
    return JSON.stringify({ trigger, target, destination });
  if (target.kind === 'github_workflow_runs') {
    return JSON.stringify({
      ...destinationKey(destination),
      trigger,
      kind: target.kind,
      items: target.items.map((item) => ({
        repository: item.repository,
        runId: item.runId,
        ...(item.requestedAttempt !== undefined
          ? { requestedAttempt: item.requestedAttempt }
          : {}),
      })),
      notifyOn: target.notifyOn,
    });
  }
  if (target.kind === 'github_pull_requests') {
    // Default selections keep the key written before queue notifications.
    const notifyOn = normalizedGitHubPullRequestNotifyOn(target.notifyOn);
    return JSON.stringify({
      ...destinationKey(destination),
      trigger,
      kind: target.kind,
      items: target.items.map(githubPullRequestKey).sort(),
      ...(notifyOn ? { notifyOn } : {}),
    });
  }
  if (target.kind === 'worktree_chat') {
    return JSON.stringify({
      ...destinationKey(destination),
      trigger,
      kind: target.kind,
      projectId: target.projectId.trim(),
      worktreeId: target.worktreeId.trim(),
      chatId: target.chatId.trim(),
      ...turnDedupeKey(target.turnUserMessageId),
    });
  }
  if (target.kind === 'standalone_chat') {
    return JSON.stringify({
      ...destinationKey(destination),
      trigger,
      kind: target.kind,
      projectId: target.projectId.trim(),
      chatId: target.chatId.trim(),
      ...turnDedupeKey(target.turnUserMessageId),
    });
  }
  if (target.kind === 'worktree_chat_scope') {
    return JSON.stringify({
      ...destinationKey(destination),
      trigger,
      kind: target.kind,
      projectId: target.projectId.trim(),
      worktreeId: target.worktreeId.trim(),
    });
  }
  if (target.kind === 'standalone_chat_project') {
    return JSON.stringify({
      ...destinationKey(destination),
      trigger,
      kind: target.kind,
      projectId: target.projectId.trim(),
    });
  }
  if (target.kind === 'worktree_hook') {
    return JSON.stringify({
      ...destinationKey(destination),
      trigger,
      kind: target.kind,
      projectId: target.projectId.trim(),
      worktreeId: target.worktreeId.trim(),
      triggerName: target.triggerName.trim(),
      hookKey: normalizeOptionalString(target.hookKey),
      scope: normalizeOptionalString(target.scope),
      repoId: normalizeOptionalString(target.repoId),
    });
  }
  if (target.kind === 'automation') {
    return JSON.stringify({
      ...destinationKey(destination),
      trigger,
      kind: target.kind,
      automationId: target.automationId.trim(),
    });
  }
  return JSON.stringify({
    ...destinationKey(destination),
    trigger,
    kind: target.kind,
    projectId: target.projectId.trim(),
    worktreeId: target.worktreeId.trim(),
    executionId: normalizeOptionalString(target.executionId),
    pipelineId: normalizeOptionalString(target.pipelineId),
    terminalStatuses: normalizedPipelineStatuses(target),
    // Absent on local watchers, so their keys are unchanged.
    ...(target.runOn === 'cloud' ? { runOn: target.runOn } : {}),
  });
}

/** Migration evidence only. Never a supported watcher or a delivery input. */
interface LegacyDelegateWatcherRow {
  readonly id: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly status: string;
  readonly targets: readonly {
    readonly delegationId: string;
    readonly runGeneration: number;
    readonly resultIndex: number | null;
  }[];
  readonly pendingDelivery?: { readonly eventId: string };
  readonly pendingLocalDelivery?: { readonly deliveryId: string };
  readonly chatDeliveryId?: string;
}

function isNonArrayRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Decode only the facts notice migration needs; callers round-trip the raw row. */
function decodeLegacyDelegateWatcher(
  raw: unknown,
): LegacyDelegateWatcherRow | undefined {
  if (
    !isNonArrayRecord(raw) ||
    raw.trigger !== 'managed_delegation_completion' ||
    !isNonArrayRecord(raw.target) ||
    raw.target.kind !== 'managed_delegation' ||
    !isNonArrayRecord(raw.runtimeState) ||
    raw.runtimeState.kind !== 'managed_delegation' ||
    !nonBlank(raw.id) ||
    !nonBlank(raw.target.projectId) ||
    !nonBlank(raw.target.worktreeId) ||
    !nonBlank(raw.status) ||
    !Array.isArray(raw.runtimeState.targets)
  )
    return undefined;
  const targets: Array<LegacyDelegateWatcherRow['targets'][number]> = [];
  for (const target of raw.runtimeState.targets) {
    if (
      !isNonArrayRecord(target) ||
      !nonBlank(target.delegationId) ||
      !positiveInteger(target.runGeneration) ||
      !(target.resultIndex === null || positiveInteger(target.resultIndex))
    )
      return undefined;
    targets.push({
      delegationId: target.delegationId,
      runGeneration: target.runGeneration,
      resultIndex: target.resultIndex,
    });
  }
  const pending = raw.runtimeState.pendingDelivery;
  const local = raw.pendingLocalDelivery;
  return {
    id: raw.id,
    projectId: raw.target.projectId,
    worktreeId: raw.target.worktreeId,
    status: raw.status,
    targets,
    ...(isNonArrayRecord(pending) && nonBlank(pending.eventId)
      ? { pendingDelivery: { eventId: pending.eventId } }
      : {}),
    ...(isNonArrayRecord(local) && nonBlank(local.deliveryId)
      ? { pendingLocalDelivery: { deliveryId: local.deliveryId } }
      : {}),
    ...(nonBlank(raw.chatDeliveryId)
      ? { chatDeliveryId: raw.chatDeliveryId }
      : {}),
  };
}

export {
  buildDedupeKey,
  CHAT_AUTHORITY_RECEIPT_LIMIT,
  CHAT_AUTHORITY_RECEIPT_RETENTION_MS,
  committedCanonicalRows,
  COMPLETED_STATUSES,
  decodeCanonicalRow,
  decodeLegacyDelegateWatcher,
  githubPullRequestKey,
  githubTargetKey,
  isMissingFileError,
  isPersistedWatcher,
  isRecord,
  isVisibleWatcher,
  loadCachedWatcher,
  MAX_GITHUB_EVENTS_PER_DELIVERY,
  MAX_GITHUB_QUEUED_EVENTS,
  nonBlank,
  normalizedGitHubPullRequestNotifyOn,
  normalizedPipelineStatuses,
  optionalTrimmed,
  parseLegacyWatcherFile,
  parseWatchersSnapshot,
  PIPELINE_TERMINAL_STATUSES,
  recentCompletedWatcherRows,
  releaseChatAuthorityReceipts,
  retainChatAuthorityReceipts,
  retainRecentCompletedWatchers,
  toSummary,
  watchersFileSignature,
  type ChatWatcherRecord,
  type LegacyDelegateWatcherRow,
  type WatchersFileSnapshot,
};
