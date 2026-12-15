import { randomUUID } from 'node:crypto';
import { access, readFile, rm } from 'node:fs/promises';
import type {
  CreateTrackedPlanRequest,
  PlanComment,
  PlanCommentThread,
  PlanDiagramArtifact,
  PlanUsageEvent,
  SaveTrackedPlanCommentsRequest,
  WirePlanComment,
  WirePlanCommentThread,
  TrackedPlanData,
  TrackedPlanListWithSkippedResult,
  TrackedPlansFile,
  TrackedPlanShareState,
  TrackedPlanSource,
  UpdateTrackedPlanRequest,
  UsageInitiationSource,
  UsageMetricProvider,
} from '@canopy/desktop-shared/types';
import {
  isPlanCommentThreadArray,
  isTrackedPlanData,
} from '@canopy/desktop-shared/types';
import {
  isSavedWorktreeReference,
  worktreeIdForSavedReference,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  createPlanEngine,
  storedPlanHash,
  withPlanStateLock,
  type PlanScopeIds,
} from '@canopy/core-runtime/node/plans';
import {
  readablePlans,
  reevaluateCommentAnchors,
  toTrackedPlan,
} from '@canopy/core-runtime/plans';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { PLAN_ERROR_CODES } from '@canopy/protocol/canopy-core';
import { isUsageInitiationSource } from '@canopy/desktop-shared/lib/turn-utils';
import { resolveTrackedPlansFilePath } from './resolve-worktree';
import { isMissingFileError } from './fs-utils';
import { getPlanExplorePlanFilePath } from './paths';
import { isRecord } from './type-guards';
import { logMainProcessWarn } from './main-process-logging';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import {
  createPlanOnDaemon,
  deletePlanOnDaemon,
  updatePlanOnDaemon,
  writePlanRecordOnDaemon,
} from './daemon-plan-write-route';

/**
 * Serializes this process's writes to one tracked-plans file, so a merge
 * reads the file as the last write left it and withTrackedPlanRevision holds
 * every write off. The daemon is the file's only writer (CAN-9910): each
 * write is sent to it under this lock, and main is its only client.
 */
const withFileLock = withPlanStateLock;

/**
 * Dependency-inverted hook fired when a tracked plan's content is created or
 * changed. The plan-diagram scheduler registers here so persistence does not
 * import scheduler/Electron code directly. It is intentionally NOT invoked by
 * {@link setPlanDiagramArtifact}, which only mutates derived diagram artifacts
 * and must never re-trigger generation (that would loop forever).
 */
type PlanContentChangeListener = (plan: TrackedPlanData) => void;
type PlanShareChangeListener = (plan: TrackedPlanData) => void;
type PlanDiagramArtifactChangeListener = (plan: TrackedPlanData) => void;
type TrackedPlanShareStateUpdater = (
  current: TrackedPlanShareState | undefined,
) => TrackedPlanShareState | undefined;

const planContentChangeListeners = new Set<PlanContentChangeListener>();
const planShareChangeListeners = new Set<PlanShareChangeListener>();
const planDiagramArtifactChangeListeners =
  new Set<PlanDiagramArtifactChangeListener>();

export function addPlanContentChangeListener(
  fn: PlanContentChangeListener,
): void {
  planContentChangeListeners.add(fn);
}

export function removePlanContentChangeListener(
  fn: PlanContentChangeListener,
): void {
  planContentChangeListeners.delete(fn);
}

/**
 * Dependency-inverted hook fired after every tracked-plans file write
 * (including the empty-file removal on last-plan delete). The chat-search
 * index registers here so this persistence module stays Electron-free; the
 * payload is the exact file content just written, so subscribers never
 * re-read from disk.
 */
type TrackedPlansWriteListener = (
  projectId: string,
  worktreeId: string,
  file: TrackedPlansFile,
) => void;

const trackedPlansWriteListeners = new Set<TrackedPlansWriteListener>();

export function addTrackedPlansWriteListener(
  fn: TrackedPlansWriteListener,
): void {
  trackedPlansWriteListeners.add(fn);
}

export function removeTrackedPlansWriteListener(
  fn: TrackedPlansWriteListener,
): void {
  trackedPlansWriteListeners.delete(fn);
}

export function addPlanShareChangeListener(fn: PlanShareChangeListener): void {
  planShareChangeListeners.add(fn);
}

export function removePlanShareChangeListener(
  fn: PlanShareChangeListener,
): void {
  planShareChangeListeners.delete(fn);
}

export function addPlanDiagramArtifactChangeListener(
  fn: PlanDiagramArtifactChangeListener,
): void {
  planDiagramArtifactChangeListeners.add(fn);
}

export function removePlanDiagramArtifactChangeListener(
  fn: PlanDiagramArtifactChangeListener,
): void {
  planDiagramArtifactChangeListeners.delete(fn);
}

function emitPlanContentChange(plan: TrackedPlanData): void {
  planContentChangeListeners.forEach((listener) => {
    listener(plan);
  });
}

function emitPlanShareChange(plan: TrackedPlanData): void {
  planShareChangeListeners.forEach((listener) => {
    listener(plan);
  });
}

function emitPlanDiagramArtifactChange(plan: TrackedPlanData): void {
  planDiagramArtifactChangeListeners.forEach((listener) => {
    listener(plan);
  });
}

function planSourceToUsageMetricProvider(
  source: TrackedPlanSource,
): UsageMetricProvider | undefined {
  // Only agent/pipeline sources map to a usage-metric provider; file-origin
  // sources (imported/detected) have no provider to attribute usage to.
  switch (source) {
    case 'claude':
    case 'codex':
    case 'opencode':
    case 'ollama':
    case 'pipeline':
      return source;
    case 'imported':
    case 'detected':
      return undefined;
  }
}

export function isTrackedPlansFile(value: unknown): value is TrackedPlansFile {
  if (!isRecord(value)) {
    return false;
  }

  return (
    value.version === 1 &&
    Array.isArray(value.plans) &&
    value.plans.every((plan) => isTrackedPlanData(plan))
  );
}

async function readTrackedPlansFile(
  projectId: string,
  worktreeId: string,
): Promise<TrackedPlansFile> {
  try {
    const filePath = resolveTrackedPlansFilePath(projectId, worktreeId);
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isTrackedPlansFile(parsed)) {
      return parsed;
    }
  } catch {
    // Use empty state when missing or invalid.
  }

  return {
    version: 1,
    plans: [],
  };
}

/**
 * Strict reader for destructive whole-store replacement paths. Unlike the
 * general reader, unreadable, malformed, and invalid files are propagated so
 * a transient failure cannot be mistaken for authoritative empty plan state.
 * Callers that define a missing file as an empty store must handle ENOENT at
 * their boundary; this strict variant must not be used for ordinary reads.
 */
export async function readTrackedPlansFileForIndex(
  projectId: string,
  worktreeId: string,
): Promise<TrackedPlansFile> {
  const filePath = resolveTrackedPlansFilePath(projectId, worktreeId);
  const raw = await readFile(filePath, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!isTrackedPlansFile(parsed)) {
    throw new Error(`Invalid tracked plans file: ${filePath}`);
  }
  return parsed;
}

/**
 * Stores one plan this process merged under the file's lock, on the daemon,
 * against the record it read; `file` is the file with it, as written.
 */
async function replaceTrackedPlan(
  projectId: string,
  worktreeId: string,
  existing: TrackedPlanData,
  updated: TrackedPlanData,
  file: TrackedPlansFile,
): Promise<void> {
  await writePlanRecordOnDaemon({
    scope: { projectId, worktreeId },
    write: {
      kind: 'replace',
      planId: existing.id,
      expectedHash: storedPlanHash(existing),
      plan: { ...updated },
    },
  });
  emitTrackedPlansWrite(projectId, worktreeId, file);
}

/**
 * The file as the daemon left it, with the records desktop can read, in its
 * order: what the write listeners hear after a write.
 */
async function readWrittenPlans(
  projectId: string,
  worktreeId: string,
): Promise<TrackedPlansFile> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(
        resolveTrackedPlansFilePath(projectId, worktreeId),
        'utf8',
      ),
    );
    if (isRecord(parsed) && Array.isArray(parsed.plans))
      return { version: 1, plans: parsed.plans.filter(isTrackedPlanData) };
  } catch {
    // Removed (its last plan deleted) or unreadable: no plans.
  }
  return { version: 1, plans: [] };
}

function emitTrackedPlansWrite(
  projectId: string,
  worktreeId: string,
  file: TrackedPlansFile,
): void {
  trackedPlansWriteListeners.forEach((listener) => {
    try {
      listener(projectId, worktreeId, file);
    } catch (error) {
      // Plan persistence must never fail because a derived-index subscriber
      // threw; the index rebuilds itself on the next scan.
      // eslint-disable-next-line no-console
      console.error('Tracked-plans write listener failed:', error);
    }
  });
}

function isDurableComment(comment: PlanComment): boolean {
  return comment.author === 'agent' || comment.staged !== true;
}

function mergePlanComments(
  existingComments: PlanComment[],
  incomingComments: PlanComment[],
): PlanComment[] {
  const incomingIds = new Set(incomingComments.map((comment) => comment.id));
  const preservedExisting = existingComments.filter(
    (comment) => !incomingIds.has(comment.id) && isDurableComment(comment),
  );
  return [...incomingComments, ...preservedExisting].sort((left, right) => {
    const created = left.createdAt.localeCompare(right.createdAt);
    return created !== 0 ? created : left.id.localeCompare(right.id);
  });
}

function mergeCommentThread(
  existing: PlanCommentThread,
  incoming: PlanCommentThread,
): PlanCommentThread {
  const incomingCommentIds = new Set(
    incoming.comments.map((comment) => comment.id),
  );
  const missingDurableExisting = existing.comments.some(
    (comment) =>
      isDurableComment(comment) && !incomingCommentIds.has(comment.id),
  );

  return {
    ...incoming,
    // Anchor matching is owned by plan persistence when content changes. A
    // renderer save may carry an older anchorState snapshot, so preserve the
    // latest persisted anchor fields for existing threads.
    anchor: existing.anchor,
    anchorState: existing.anchorState,
    status:
      missingDurableExisting && existing.status === 'resolved'
        ? existing.status
        : incoming.status,
    comments: mergePlanComments(existing.comments, incoming.comments),
  };
}

function mergeCommentThreads(
  existingThreads: PlanCommentThread[],
  incomingThreads: PlanCommentThread[],
): PlanCommentThread[] {
  const existingById = new Map(
    existingThreads.map((thread) => [thread.id, thread]),
  );
  const incomingIds = new Set(incomingThreads.map((thread) => thread.id));

  const merged = incomingThreads.map((incoming) => {
    const existing = existingById.get(incoming.id);
    return existing ? mergeCommentThread(existing, incoming) : incoming;
  });

  for (const existing of existingThreads) {
    if (incomingIds.has(existing.id)) {
      continue;
    }
    if (existing.comments.some((comment) => isDurableComment(comment))) {
      merged.push(existing);
    }
  }

  return merged;
}

// ---------------------------------------------------------------------------
// Remote (server) comment-thread merge (CAN-393).
//
// Distinct from `mergeCommentThreads` (which reconciles renderer saves): a
// server pull must NEVER drop locally-staged drafts (which are not "durable"),
// and the server is authoritative for thread resolution status while the local
// side stays authoritative for anchor matching against plan content.
// ---------------------------------------------------------------------------

function toLocalComment(comment: WirePlanComment): PlanComment {
  const local: PlanComment = {
    id: comment.id,
    author: comment.author,
    body: comment.body,
    createdAt: comment.createdAt,
  };
  if (comment.author === 'remote' && comment.remoteAuthor) {
    local.remoteAuthor = comment.remoteAuthor;
  }
  return local;
}

function toLocalThread(thread: WirePlanCommentThread): PlanCommentThread {
  return {
    id: thread.id,
    status: thread.status,
    createdAt: thread.createdAt,
    anchor: thread.anchor,
    anchorState: thread.anchorState,
    comments: thread.comments.map(toLocalComment),
  };
}

function mergeRemoteThreadComments(
  existing: PlanComment[],
  incoming: PlanComment[],
): PlanComment[] {
  const existingIds = new Set(existing.map((comment) => comment.id));
  const serverOnly = incoming.filter((comment) => !existingIds.has(comment.id));
  // Keep every existing local comment (including staged drafts) and append the
  // server-only ones (e.g. teammate replies), ordered by creation time.
  return [...existing, ...serverOnly].sort((left, right) => {
    const created = left.createdAt.localeCompare(right.createdAt);
    return created !== 0 ? created : left.id.localeCompare(right.id);
  });
}

function mergeRemoteThread(
  existing: PlanCommentThread,
  incoming: PlanCommentThread,
): PlanCommentThread {
  return {
    ...existing,
    // Server is canonical for resolution status; local owns anchor matching, so
    // the local anchor + anchorState are preserved verbatim.
    status: incoming.status,
    comments: mergeRemoteThreadComments(existing.comments, incoming.comments),
  };
}

function mergeRemoteCommentThreads(
  existing: PlanCommentThread[],
  incoming: PlanCommentThread[],
): PlanCommentThread[] {
  const incomingById = new Map(incoming.map((thread) => [thread.id, thread]));
  const existingIds = new Set(existing.map((thread) => thread.id));
  const merged = existing.map((thread) => {
    const incomingThread = incomingById.get(thread.id);
    return incomingThread ? mergeRemoteThread(thread, incomingThread) : thread;
  });
  for (const thread of incoming) {
    if (!existingIds.has(thread.id)) {
      merged.push(thread);
    }
  }
  return merged;
}

/**
 * Merge server-authored comment threads (pulled from a shared plan) into the
 * local store (CAN-393). Preserves locally-staged drafts, attributes remote
 * authors, and re-evaluates anchor state against the current local content.
 * Returns `null` when the plan is unknown; otherwise the plan plus whether the
 * merge changed anything (so callers can skip a redundant update event).
 */
export async function applyRemoteSharedPlanComments(
  projectId: string,
  worktreeId: string,
  planId: string,
  remoteThreads: WirePlanCommentThread[],
): Promise<{ plan: TrackedPlanData; changed: boolean } | null> {
  const filePath = resolveTrackedPlansFilePath(projectId, worktreeId);
  return withFileLock(filePath, async () => {
    const file = await readTrackedPlansFile(projectId, worktreeId);
    const existing = file.plans.find((plan) => plan.id === planId);
    if (!existing) {
      return null;
    }
    const incoming = remoteThreads.map(toLocalThread);
    const mergedThreads = mergeRemoteCommentThreads(
      existing.commentThreads ?? [],
      incoming,
    );
    const reevaluated =
      reevaluateCommentAnchors(mergedThreads, existing.content) ??
      mergedThreads;

    const changed =
      JSON.stringify(existing.commentThreads ?? []) !==
      JSON.stringify(reevaluated);
    if (!changed) {
      return { plan: existing, changed: false };
    }

    const updated: TrackedPlanData = {
      ...existing,
      commentThreads: reevaluated,
    };
    file.plans = file.plans.map((plan) =>
      plan.id === planId ? updated : plan,
    );
    await replaceTrackedPlan(projectId, worktreeId, existing, updated, file);
    return { plan: updated, changed: true };
  });
}

function getPlanLineCount(content: string): number {
  return content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

function buildPlanUsageEventId(
  type: PlanUsageEvent['type'],
  plan: TrackedPlanData,
  request: {
    chatId?: string;
  },
): string {
  return `plan-${type.replace('plan_', '')}:${plan.projectId}/${plan.worktreeId}/${request.chatId ?? 'unknown-chat'}:${plan.id}:${String(plan.latestRevisionNumber)}`;
}

function buildPlanUsageEvent(
  type: PlanUsageEvent['type'],
  plan: TrackedPlanData,
  request: {
    chatId?: string;
    initiationSource?: PlanUsageEvent['initiationSource'];
  },
): PlanUsageEvent {
  const timestamp = new Date().toISOString();
  return {
    version: 1,
    // Keep the dedupe ID's owner in its saved form.
    id: buildPlanUsageEventId(type, plan, request),
    type,
    timestamp,
    workspaceId: plan.projectId,
    worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
    provider: planSourceToUsageMetricProvider(plan.source),
    initiationSource: request.initiationSource ?? 'unknown',
    chatId: request.chatId,
    planId: plan.id,
    planVersion: plan.latestRevisionNumber,
    planTextBytes: Buffer.byteLength(plan.content, 'utf8'),
    planLineCount: getPlanLineCount(plan.content),
  };
}

function recordPlanUsageEvent(
  type: PlanUsageEvent['type'],
  plan: TrackedPlanData,
  request: {
    chatId?: string;
    initiationSource?: PlanUsageEvent['initiationSource'];
  },
): void {
  getExecutionObservabilityIngest().recordUsageMetricEvent(
    buildPlanUsageEvent(type, plan, request),
  );
}

function usageRequest(
  input: { chatId?: string; initiationSource?: string } | undefined,
): { chatId?: string; initiationSource?: UsageInitiationSource } {
  const initiationSource = input?.initiationSource;
  return {
    chatId: input?.chatId,
    ...(isUsageInitiationSource(initiationSource) ? { initiationSource } : {}),
  };
}

type PlanUsageInput = { chatId?: string; initiationSource?: string };

/**
 * Usage events and listeners for a plan a create or update left as `plan`,
 * from `previous` (none for a new plan); a plan the write left as it was (a
 * replay) announces nothing.
 */
function announcePlanWrite(
  scope: PlanScopeIds,
  previous: TrackedPlanData | undefined,
  plan: TrackedPlanData | undefined,
  after: TrackedPlansFile,
  input: PlanUsageInput,
): void {
  if (!plan || (previous && JSON.stringify(previous) === JSON.stringify(plan)))
    return;
  emitTrackedPlansWrite(scope.projectId, scope.worktreeId, after);
  const request = usageRequest(input);
  if (!previous) {
    recordPlanUsageEvent('plan_created', plan, request);
    emitPlanContentChange(plan);
    emitPlanShareChange(plan);
    return;
  }
  const existing = previous;
  const updated = plan;
  const contentChanged =
    updated.latestRevisionNumber > existing.latestRevisionNumber;
  const becameApproved =
    existing.reviewStatus !== 'approved' && updated.reviewStatus === 'approved';
  if (
    contentChanged &&
    updated.reviewStatus !== 'dismissed' &&
    (updated.reviewStatus !== 'approved' || becameApproved)
  ) {
    recordPlanUsageEvent('plan_updated', updated, request);
  }
  if (becameApproved) {
    recordPlanUsageEvent('plan_approved', updated, request);
  }
  if (contentChanged) {
    emitPlanContentChange(updated);
  }
  const shareRelevantChanged =
    existing.title !== updated.title ||
    existing.content !== updated.content ||
    existing.source !== updated.source ||
    existing.reviewStatus !== updated.reviewStatus ||
    existing.latestRevisionNumber !== updated.latestRevisionNumber ||
    // Linking an execution changes the derived "implementation started" signal
    // (telemetry maps linkedExecutionIds.length > 0 to implementationStartedAt),
    // so a new linked execution must propagate to the shared/synced plan.
    existing.linkedExecutionIds.length !== updated.linkedExecutionIds.length;
  if (shareRelevantChanged) {
    emitPlanShareChange(updated);
  }
}

/**
 * One write sent to the daemon under this process's lock on the file, then
 * its announcements, in the order they always ran: under the lock, once the
 * write is durable. `announce` gets the send's answer, the plans as they were
 * before it, and the file as the daemon left it.
 */
async function lifecycleWrite<T, R>(
  scope: PlanScopeIds,
  send: () => Promise<T>,
  announce: (
    sent: T,
    previous: (planId: string) => TrackedPlanData | undefined,
    after: TrackedPlansFile,
  ) => R,
): Promise<R> {
  const { projectId, worktreeId } = scope;
  return withFileLock(
    resolveTrackedPlansFilePath(projectId, worktreeId),
    async () => {
      const before = await readWrittenPlans(projectId, worktreeId);
      const sent = await send();
      return announce(
        sent,
        (planId) => before.plans.find((plan) => plan.id === planId),
        await readWrittenPlans(projectId, worktreeId),
      );
    },
  );
}

const findPlan = (
  file: TrackedPlansFile,
  planId: string,
): TrackedPlanData | undefined => file.plans.find((plan) => plan.id === planId);

/** A title the wire carries: the engine trims it and derives an empty one. */
function wireTitle(title: string | undefined): string | undefined {
  return title?.trim().slice(0, 512) || undefined;
}

/**
 * The tracked-plan reads (CAN-4165): the core-runtime plan engine over the
 * file the daemon writes.
 */
const trackedPlanEngine = createPlanEngine({
  statePath: ({ projectId, worktreeId }) =>
    resolveTrackedPlansFilePath(projectId, worktreeId),
  onSkippedRecords: ({ projectId, worktreeId }, skipped) =>
    logMainProcessWarn(
      `[tracked-plans] skipped ${skipped} unreadable plan record${skipped === 1 ? '' : 's'}`,
      { projectId, worktreeId, skipped },
    ),
});

export async function listTrackedPlans(
  projectId: string,
  worktreeId: string,
): Promise<TrackedPlanData[]> {
  return (await listTrackedPlansWithSkipped(projectId, worktreeId)).plans;
}

/**
 * The worktree's plans, counting the stored records left out: those the
 * engine couldn't read and those desktop can't type (CAN-6666).
 */
export async function listTrackedPlansWithSkipped(
  projectId: string,
  worktreeId: string,
): Promise<TrackedPlanListWithSkippedResult> {
  const read = await trackedPlanEngine.listWithSkipped({
    projectId,
    worktreeId,
  });
  const plans = readablePlans(read.plans);
  const skipped = read.skipped + read.plans.length - plans.length;
  return skipped > 0 ? { plans, skipped } : { plans };
}

export async function getTrackedPlan(
  projectId: string,
  worktreeId: string,
  planId: string,
): Promise<TrackedPlanData | null> {
  return toTrackedPlan(
    await trackedPlanEngine.get({ projectId, worktreeId }, planId),
  );
}

function writtenPlan(plan: TrackedPlanData | undefined): TrackedPlanData {
  if (!plan) throw new Error('The stored plan could not be read.');
  return plan;
}

export async function createTrackedPlan(
  request: CreateTrackedPlanRequest,
): Promise<TrackedPlanData> {
  const scope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  return lifecycleWrite(
    scope,
    () =>
      createPlanOnDaemon({
        scope,
        source: request.source,
        content: request.content,
        title: wireTitle(request.title),
        planId: request.id,
        proposalRequestId: request.proposalRequestId,
        reviewStatus: request.reviewStatus,
        linkedExecutionId: request.linkedExecutionId,
        chatId: request.chatId,
        sourceFilePath: request.sourceFilePath,
        sourceRepoId: request.sourceRepoId,
      }),
    ({ plan: written }, previous, after) => {
      if (!written) return writtenPlan(undefined);
      const plan = findPlan(after, written.id);
      announcePlanWrite(scope, previous(written.id), plan, after, request);
      return writtenPlan(plan);
    },
  );
}

/** Keep the reviewed revision stable until its implementation message commits. */
export async function withTrackedPlanRevision<T>(
  request: {
    projectId: string;
    worktreeId: string;
    planId: string;
    revisionNumber: number;
    source?: TrackedPlanData['source'];
    reviewStatus?: TrackedPlanData['reviewStatus'];
  },
  commit: (plan: TrackedPlanData) => Promise<T>,
): Promise<{ accepted: false } | { accepted: true; result: T }> {
  const filePath = resolveTrackedPlansFilePath(
    request.projectId,
    request.worktreeId,
  );
  return withFileLock(filePath, async () => {
    const file = await readTrackedPlansFile(
      request.projectId,
      request.worktreeId,
    );
    const plan = file.plans.find((entry) => entry.id === request.planId);
    if (
      !plan ||
      plan.latestRevisionNumber !== request.revisionNumber ||
      (request.source !== undefined && plan.source !== request.source) ||
      (request.reviewStatus !== undefined &&
        plan.reviewStatus !== request.reviewStatus)
    ) {
      return { accepted: false as const };
    }
    if (request.reviewStatus === 'approved') {
      // The implementation instruction reads this working copy. Its edits can
      // still be waiting for the sync debounce or another worktree turn, so
      // checking only the stored revision does not validate the reviewed bytes.
      // Other sources (CAN-9449): a copy matching a stored revision is stale,
      // not edited (the plan editor saves revisions without writing it), and
      // a missing one was never edited; materializing writes the revision.
      const strict = plan.source === 'opencode';
      try {
        const content = await readFile(
          getPlanExplorePlanFilePath(
            request.projectId,
            request.worktreeId,
            request.planId,
          ),
          'utf8',
        );
        if (
          content !== plan.content &&
          (strict || !plan.revisions.some((entry) => entry.content === content))
        )
          return { accepted: false as const };
      } catch (error) {
        // Missing or unreadable content cannot authorize implementation.
        if (strict || !isMissingFileError(error))
          return { accepted: false as const };
      }
    }
    return { accepted: true as const, result: await commit(plan) };
  });
}

export async function updateTrackedPlan(
  request: UpdateTrackedPlanRequest & {
    expectedRevision?: number;
    expectedSource?: TrackedPlanData['source'];
    expectedReviewStatus?: TrackedPlanData['reviewStatus'];
  },
): Promise<TrackedPlanData | null> {
  const scope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  return lifecycleWrite(
    scope,
    () =>
      updatePlanOnDaemon({
        scope,
        planId: request.planId,
        expectedRevision: request.expectedRevision,
        expectedSource: request.expectedSource,
        expectedReviewStatus: request.expectedReviewStatus,
        proposalRequestId: request.proposalRequestId,
        content: request.content,
        title: wireTitle(request.title),
        source: request.source,
        reviewStatus: request.reviewStatus,
        linkedExecutionId: request.linkedExecutionId,
        approvedAt: request.approvedAt,
        dismissedAt: request.dismissedAt,
        hidden: request.hidden,
        chatId: request.chatId,
        lastEditSource: request.lastEditSource,
      }),
    ({ plan: stored }, previous, after) => {
      if (!stored) return null;
      const plan = findPlan(after, stored.id);
      announcePlanWrite(scope, previous(stored.id), plan, after, request);
      return writtenPlan(plan);
    },
  );
}

export async function setTrackedPlanShareState(
  projectId: string,
  worktreeId: string,
  planId: string,
  share: TrackedPlanShareState | undefined | TrackedPlanShareStateUpdater,
): Promise<TrackedPlanData | null> {
  const filePath = resolveTrackedPlansFilePath(projectId, worktreeId);
  return withFileLock(filePath, async () => {
    const file = await readTrackedPlansFile(projectId, worktreeId);
    const existing = file.plans.find((plan) => plan.id === planId);
    if (!existing) {
      return null;
    }

    const nextShare =
      typeof share === 'function' ? share(existing.share) : share;
    const updated: TrackedPlanData = {
      ...existing,
      ...(nextShare ? { share: nextShare } : {}),
    };
    if (!nextShare) {
      delete updated.share;
    }

    file.plans = file.plans.map((plan) =>
      plan.id === planId ? updated : plan,
    );
    await replaceTrackedPlan(projectId, worktreeId, existing, updated, file);
    return updated;
  });
}

export async function saveTrackedPlanComments(
  request: SaveTrackedPlanCommentsRequest,
): Promise<TrackedPlanData | null> {
  if (!isPlanCommentThreadArray(request.commentThreads)) {
    throw new Error('Invalid plan comment threads payload.');
  }

  const filePath = resolveTrackedPlansFilePath(
    request.projectId,
    request.worktreeId,
  );
  return withFileLock(filePath, async () => {
    const file = await readTrackedPlansFile(
      request.projectId,
      request.worktreeId,
    );
    const existing = file.plans.find((plan) => plan.id === request.planId);
    if (!existing) {
      return null;
    }
    const mergedCommentThreads = mergeCommentThreads(
      existing.commentThreads ?? [],
      request.commentThreads,
    );
    const updated: TrackedPlanData = {
      ...existing,
      commentThreads: mergedCommentThreads,
      updatedAt: new Date().toISOString(),
    };
    file.plans = file.plans.map((plan) =>
      plan.id === request.planId ? updated : plan,
    );
    await replaceTrackedPlan(
      request.projectId,
      request.worktreeId,
      existing,
      updated,
      file,
    );
    return updated;
  });
}

export interface AppendPlanCommentReplyRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
  threadId: string;
  body: string;
  resolve?: boolean;
  /**
   * When true, reject the reply (no write, no side effects) unless the thread
   * has at least one non-draft comment. Callers that expose replies to a
   * shared collaborator (e.g. the plan-comment agent tool) set this so an
   * agent can never respond to a thread the owner has not yet submitted.
   */
  requireSubmittedThread?: boolean;
}

export interface AppendPlanCommentReplyResult {
  ok: boolean;
  plan?: TrackedPlanData;
  error?: string;
  /**
   * Set only when `requireSubmittedThread` rejected a draft-only thread, so a
   * caller can wait for the submit hand-off and retry. `error` keeps the same
   * text.
   */
  reason?: 'not-submitted';
}

/**
 * A plan comment thread's owning plan, projected to the fields a formatter or
 * caller needs without exposing the whole {@link TrackedPlanData} record.
 */
export interface PlanCommentThreadOwner {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly title: string;
  readonly latestRevisionNumber: number;
  readonly content: string;
}

function toPlanCommentThreadOwner(
  plan: TrackedPlanData,
): PlanCommentThreadOwner {
  return {
    projectId: plan.projectId,
    worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
    planId: plan.id,
    title: plan.title,
    latestRevisionNumber: plan.latestRevisionNumber,
    content: plan.content,
  };
}

/**
 * Whether a plan comment thread has been submitted to the agent at least
 * once, i.e. it has at least one comment that is not still a local-only
 * draft. Draft-only threads must never be exposed to (or replied to by) an
 * agent tool.
 */
export function isPlanCommentThreadSubmitted(
  thread: PlanCommentThread,
): boolean {
  return thread.comments.some((comment) => comment.staged !== true);
}

/** Identifies one comment thread on one tracked plan. */
export interface PlanCommentThreadRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly threadId: string;
}

/**
 * How long the agent-facing plan comment tools wait for a thread to become
 * submitted before treating it as a draft. The renderer acknowledges a
 * handed-off snapshot (drafts become `staged: false`) only after the owning
 * chat accepted the send, and acceptance means the provider turn has already
 * started. A thread named in the message that started the turn can therefore
 * still be draft-only for about one IPC round trip when the agent's first
 * tool call reads or replies to it. The grace bounds that wait; a thread that
 * stays draft-only past it is treated as unsubmitted.
 */
export const PLAN_COMMENT_HANDOFF_GRACE_MS = 5_000;

type PlanCommentThreadSubmission = 'submitted' | 'draft' | 'missing';

function planCommentThreadSubmission(
  file: TrackedPlansFile,
  ref: PlanCommentThreadRef,
): PlanCommentThreadSubmission {
  const plan = file.plans.find((entry) => entry.id === ref.planId);
  const thread = plan?.commentThreads?.find(
    (entry) => entry.id === ref.threadId,
  );
  if (!thread) {
    return 'missing';
  }
  return isPlanCommentThreadSubmitted(thread) ? 'submitted' : 'draft';
}

/**
 * Wait up to `timeoutMs` for a plan comment thread to have at least one
 * submitted comment (see {@link PLAN_COMMENT_HANDOFF_GRACE_MS}). Resolves
 * `true` as soon as it does, including immediately when it already has one,
 * and `false` on timeout or once the plan or thread is gone. Never rejects.
 *
 * The write listener is registered before the current file is read, so an
 * acknowledgment that lands between the two is still observed. The plan file
 * lock is never held while waiting: the acknowledgment itself needs it.
 */
export function waitForSubmittedPlanCommentThread(
  ref: PlanCommentThreadRef,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (submitted: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      removeTrackedPlansWriteListener(onWrite);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(submitted);
    };

    const check = (file: TrackedPlansFile): void => {
      const submission = planCommentThreadSubmission(file, ref);
      if (submission !== 'draft') {
        finish(submission === 'submitted');
      }
    };

    function onWrite(
      projectId: string,
      worktreeId: string,
      file: TrackedPlansFile,
    ): void {
      if (
        projectId === ref.projectId &&
        isSavedWorktreeReference(projectId, worktreeId, ref.worktreeId)
      ) {
        check(file);
      }
    }

    addTrackedPlansWriteListener(onWrite);
    timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
    readTrackedPlansFile(ref.projectId, ref.worktreeId).then(check, () => {
      finish(false);
    });
  });
}

export type ReadScopedPlanCommentThreadsResult =
  | { ok: false; reason: 'not-found' | 'ambiguous'; error: string }
  | {
      ok: true;
      mode: 'single';
      owner: PlanCommentThreadOwner;
      thread: PlanCommentThread;
    }
  | {
      ok: true;
      mode: 'all';
      threads: Array<{
        owner: PlanCommentThreadOwner;
        thread: PlanCommentThread;
      }>;
    };

/**
 * Read-only access to every tracked plan's comment threads within a
 * `(projectId, worktreeId)` scope, for the shared file-comment tool surface
 * (which searches file annotations, code-review, and plan storage together).
 * No file lock is needed because nothing is mutated.
 *
 * With a `threadId`, searches every plan in the scope: a match in exactly one
 * plan returns it (`mode: 'single'`); a match in more than one plan is
 * `ambiguous` (thread ids are only unique within their own store); no match is
 * `not-found`. Without a `threadId`, returns every OPEN thread across every
 * plan in the scope (`mode: 'all'`), ordered the same as {@link
 * listTrackedPlans} (most-recently-updated plan first).
 */
export async function readScopedPlanCommentThreads(request: {
  projectId: string;
  worktreeId: string;
  threadId?: string;
}): Promise<ReadScopedPlanCommentThreadsResult> {
  const file = await readTrackedPlansFile(
    request.projectId,
    request.worktreeId,
  );
  const plans = [...file.plans].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );

  if (request.threadId !== undefined) {
    const matches: Array<{
      owner: PlanCommentThreadOwner;
      thread: PlanCommentThread;
    }> = [];
    for (const plan of plans) {
      const thread = (plan.commentThreads ?? []).find(
        (entry) => entry.id === request.threadId,
      );
      if (thread) {
        matches.push({ owner: toPlanCommentThreadOwner(plan), thread });
      }
    }
    if (matches.length === 0) {
      return {
        ok: false,
        reason: 'not-found',
        error: 'Comment thread not found.',
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        reason: 'ambiguous',
        error: 'Ambiguous comment thread id.',
      };
    }
    const [match] = matches;
    return {
      ok: true,
      mode: 'single',
      owner: match.owner,
      thread: match.thread,
    };
  }

  const threads: Array<{
    owner: PlanCommentThreadOwner;
    thread: PlanCommentThread;
  }> = [];
  for (const plan of plans) {
    const owner = toPlanCommentThreadOwner(plan);
    for (const thread of plan.commentThreads ?? []) {
      if (thread.status === 'open') {
        threads.push({ owner, thread });
      }
    }
  }
  return { ok: true, mode: 'all', threads };
}

/**
 * Append an agent reply to a single plan comment thread, optionally resolving
 * it. Performs a read-modify-write under the per-file lock and mutates ONLY the
 * matched thread so concurrent UI edits to other threads (or staged drafts) are
 * not clobbered. The thread's other fields (anchor, anchorState, prior
 * comments) are preserved verbatim.
 */
export async function appendPlanCommentReply(
  request: AppendPlanCommentReplyRequest,
): Promise<AppendPlanCommentReplyResult> {
  const filePath = resolveTrackedPlansFilePath(
    request.projectId,
    request.worktreeId,
  );
  return withFileLock(filePath, async () => {
    const file = await readTrackedPlansFile(
      request.projectId,
      request.worktreeId,
    );
    const existing = file.plans.find((plan) => plan.id === request.planId);
    if (!existing) {
      return { ok: false, error: 'Plan not found.' };
    }

    const threads = existing.commentThreads ?? [];
    const thread = threads.find((entry) => entry.id === request.threadId);
    if (!thread) {
      return { ok: false, error: 'Comment thread not found.' };
    }

    if (
      request.requireSubmittedThread &&
      !isPlanCommentThreadSubmitted(thread)
    ) {
      return {
        ok: false,
        reason: 'not-submitted',
        error: 'Comment thread has not been submitted.',
      };
    }

    const now = new Date().toISOString();
    const reply: PlanComment = {
      id: randomUUID(),
      author: 'agent',
      body: request.body,
      createdAt: now,
      staged: false,
    };
    const nextThread: PlanCommentThread = {
      ...thread,
      comments: [...thread.comments, reply],
      ...(request.resolve ? { status: 'resolved' } : {}),
    };
    const nextThreads = threads.map((entry) =>
      entry.id === request.threadId ? nextThread : entry,
    );

    const updated: TrackedPlanData = {
      ...existing,
      commentThreads: nextThreads,
      updatedAt: now,
    };
    file.plans = file.plans.map((plan) =>
      plan.id === request.planId ? updated : plan,
    );
    await replaceTrackedPlan(
      request.projectId,
      request.worktreeId,
      existing,
      updated,
      file,
    );
    return { ok: true, plan: updated };
  });
}

/**
 * Persist a generated diagram artifact onto a tracked plan. This mutates only
 * the derived `diagrams` map; it does NOT alter plan content and therefore must
 * NOT invoke the content-change listener (doing so would cause generation to
 * loop forever).
 */
export async function setPlanDiagramArtifact(
  projectId: string,
  worktreeId: string,
  planId: string,
  key: 'sequence' | 'logicDiff' | 'dataModelDiff',
  artifact: PlanDiagramArtifact<unknown>,
): Promise<TrackedPlanData | null> {
  return diagramWrite({ projectId, worktreeId }, planId, {
    kind: 'diagram',
    planId,
    key,
    artifact,
  });
}

/**
 * A diagram write on the daemon. One over a plans file that can't be read
 * writes nothing and answers null, as diagram writes always have; every
 * other failure throws. A diagram the plan refused announces nothing.
 */
async function diagramWrite(
  scope: PlanScopeIds,
  planId: string,
  write:
    | {
        kind: 'diagram';
        planId: string;
        key: 'sequence' | 'logicDiff' | 'dataModelDiff';
        artifact: PlanDiagramArtifact<unknown>;
      }
    | {
        kind: 'removeDataModelDiagram';
        planId: string;
        expectedRevision: number;
      },
): Promise<TrackedPlanData | null> {
  try {
    return await lifecycleWrite(
      scope,
      () =>
        writePlanRecordOnDaemon({
          scope,
          write:
            write.kind === 'diagram'
              ? { ...write, artifact: { ...write.artifact } }
              : write,
        }),
      ({ plan }, previous, after) => {
        if (!isTrackedPlanData(plan)) return null;
        const before = previous(planId);
        if (before && JSON.stringify(before) !== JSON.stringify(plan)) {
          emitTrackedPlansWrite(scope.projectId, scope.worktreeId, after);
          emitPlanDiagramArtifactChange(plan);
        }
        return plan;
      },
    );
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === PLAN_ERROR_CODES.DAMAGED_STATE
    )
      return null;
    throw error;
  }
}

export async function removePlanDiagramArtifact(
  projectId: string,
  worktreeId: string,
  planId: string,
  expectedRevision: number,
): Promise<TrackedPlanData | null> {
  return diagramWrite({ projectId, worktreeId }, planId, {
    kind: 'removeDataModelDiagram',
    planId,
    expectedRevision,
  });
}

export async function deleteTrackedPlan(
  projectId: string,
  worktreeId: string,
  planId: string,
): Promise<boolean> {
  const scope = { projectId, worktreeId };
  return lifecycleWrite(
    scope,
    () => deletePlanOnDaemon({ scope, planId }),
    ({ deleted }, _previous, after) => {
      if (deleted) emitTrackedPlansWrite(projectId, worktreeId, after);
      return deleted;
    },
  );
}

/**
 * Removes the worktree's plans file on the daemon. A worktree with no plans
 * file has nothing to remove, so it is done without the daemon: under this
 * lock no write can create the file, every one being this process's. A
 * worktree being deleted loses its plans even when no daemon can be reached:
 * a clear the daemon refused before it was sent removes the file here, under
 * the same lock. No daemon write can land meanwhile; each is sent under it.
 */
export async function deleteTrackedPlansForWorktree(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const scope = { projectId, worktreeId };
  const filePath = resolveTrackedPlansFilePath(projectId, worktreeId);
  await withFileLock(filePath, async () => {
    try {
      await access(filePath);
    } catch (error) {
      if (isMissingFileError(error)) return;
    }
    try {
      await writePlanRecordOnDaemon({ scope, write: { kind: 'clear' } });
    } catch (error) {
      if (!isClearNotSent(error)) throw error;
      await rm(filePath, { force: true });
    }
  });
}

/** A clear the daemon route refused before sending: nothing can land. */
function isClearNotSent(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'unavailable' &&
    error.payload.retry.kind === 'never'
  );
}

/**
 * Installs plans captured from an archived container into a restored
 * worktree. Each plan is re-bound to the destination ids; everything else
 * (revisions, comments, diagrams, share state, execution links) is preserved
 * verbatim. An empty list is a no-op rather than clearing the destination.
 */
export async function installRestoredTrackedPlans(
  projectId: string,
  worktreeId: string,
  plans: TrackedPlanData[],
): Promise<void> {
  if (plans.length === 0) return;
  const scope = { projectId, worktreeId };
  await lifecycleWrite(
    scope,
    () =>
      writePlanRecordOnDaemon({
        scope,
        write: { kind: 'install', plans: plans.map((plan) => ({ ...plan })) },
      }),
    (_sent, _previous, after) => {
      emitTrackedPlansWrite(projectId, worktreeId, after);
    },
  );
}
