import { randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import type {
  CreateTrackedPlanRequest,
  PlanDiagramArtifact,
  PlanUsageEvent,
  SaveTrackedPlanCommentsRequest,
  TrackedPlanData,
  TrackedPlanListWithSkippedResult,
  TrackedPlansFile,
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
  withPlanStateLock,
  type PlanScopeIds,
} from '@canopy/core-runtime/node/plans';
import {
  normalizeCommentThreads,
  readablePlans,
  toTrackedPlan,
} from '@canopy/core-runtime/plans';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  isPlanThreadSubmitted,
  PLAN_COMMENT_HANDOFF_GRACE_MS,
  selectPlanThreads,
  type PlanThreadOwner,
  type PlanThreadsRead,
} from '@canopy/execution-engine/node/canopy-tools/comment-threads';
import {
  PLAN_ERROR_CODES,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { isUsageInitiationSource } from '@canopy/desktop-shared/lib/turn-utils';
import { resolveTrackedPlansFilePath } from './resolve-worktree';
import {
  peekCanopyCloudAccountId,
  withCanopyCloudAccountFence,
} from './canopy-cloud-account-store';
import { isMissingFileError } from './fs-utils';
import { getPlanExplorePlanFilePath } from './paths';
import { isRecord } from './type-guards';
import { logMainProcessWarn } from './main-process-logging';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import {
  createPlanOnDaemon,
  deletePlanOnDaemon,
  importPlanOnDaemon,
  refreshCommentsOnDaemon,
  saveCommentsOnDaemon,
  updatePlanOnDaemon,
  writePlanRecordOnDaemon,
} from './daemon-plan-write-route';

const withFileLock = withPlanStateLock;

type PlanContentChangeListener = (plan: TrackedPlanData) => void;
type PlanShareChangeListener = (plan: TrackedPlanData) => void;
type PlanDiagramArtifactChangeListener = (plan: TrackedPlanData) => void;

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
  } catch {}

  return {
    version: 1,
    plans: [],
  };
}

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
  } catch {}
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
      // eslint-disable-next-line no-console
      console.error('Tracked-plans write listener failed:', error);
    }
  });
}

const ACCOUNT_MOVED = 'account-moved' as const;
type RefreshAnswer =
  | typeof ACCOUNT_MOVED
  | Awaited<ReturnType<typeof refreshCommentsOnDaemon>>;

export async function refreshTrackedPlanComments(
  projectId: string,
  worktreeId: string,
  planId: string,
  pulledAs: string | null | undefined = peekCanopyCloudAccountId(),
): Promise<{ plan: TrackedPlanData; changed: boolean } | null> {
  const scope = { projectId, worktreeId };
  const { sent, plan } = await commentWrite(
    scope,
    planId,
    (): Promise<RefreshAnswer> =>
      withCanopyCloudAccountFence<RefreshAnswer>((onRelease) =>
        peekCanopyCloudAccountId() !== pulledAs
          ? Promise.resolve(ACCOUNT_MOVED)
          : refreshCommentsOnDaemon(
              { scope, planId },
              pulledAs ?? undefined,
              onRelease,
            ),
      ),
    (answer) => answer !== ACCOUNT_MOVED && answer.changed,
  );
  if (sent === ACCOUNT_MOVED)
    return plan ? { plan: writtenPlan(plan), changed: false } : null;
  if (!sent.plan) return null;
  return { plan: writtenPlan(plan), changed: sent.changed };
}

export async function prefetchTrackedPlanComments(
  projectId: string,
  worktreeId: string,
  planId: string,
  pulledAs: string | null | undefined,
): Promise<void> {
  await refreshCommentsOnDaemon(
    { scope: { projectId, worktreeId }, planId, prefetch: true },
    pulledAs ?? undefined,
  );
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

export async function announcePlanFileRevision(
  plan: TrackedPlanData,
): Promise<void> {
  const { projectId, worktreeId } = plan;
  const after = await readWrittenPlans(projectId, worktreeId);
  emitTrackedPlansWrite(projectId, worktreeId, after);
  if (plan.reviewStatus === 'pending')
    recordPlanUsageEvent('plan_updated', plan, {});
  emitPlanContentChange(plan);
}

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
    existing.linkedExecutionIds.length !== updated.linkedExecutionIds.length;
  if (shareRelevantChanged) {
    emitPlanShareChange(updated);
  }
}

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

async function commentWrite<T>(
  scope: PlanScopeIds,
  planId: string,
  send: () => Promise<T>,
  wrote: (sent: T) => boolean,
): Promise<{ sent: T; plan: TrackedPlanData | undefined }> {
  return lifecycleWrite(scope, send, (sent, _previous, after) => {
    if (wrote(sent))
      emitTrackedPlansWrite(scope.projectId, scope.worktreeId, after);
    return { sent, plan: findPlan(after, planId) };
  });
}

const findPlan = (
  file: TrackedPlansFile,
  planId: string,
): TrackedPlanData | undefined => file.plans.find((plan) => plan.id === planId);

function wireTitle(title: string | undefined): string | undefined {
  return title?.trim().slice(0, 512) || undefined;
}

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

export async function importTrackedPlan(
  request: {
    projectId: string;
    worktreeId: string;
    repoId: string;
    filePath: string;
    initiationSource?: UsageInitiationSource;
  },
  options?: {
    caller?: Pick<CanopyCallerDescriptor, 'principalId'>;
    idempotencyKey?: string;
    signal?: AbortSignal;
    deadlineAt?: string;
  },
): Promise<TrackedPlanData> {
  const scope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  return lifecycleWrite(
    scope,
    () =>
      importPlanOnDaemon(
        {
          scope,
          repoId: request.repoId,
          path: request.filePath,
          ...(request.initiationSource
            ? { initiationSource: request.initiationSource }
            : {}),
        },
        options,
      ),
    ({ plan: written }, previous, after) => {
      const plan = findPlan(after, written.id);
      announcePlanWrite(scope, previous(written.id), plan, after, {
        initiationSource: request.initiationSource ?? 'user',
      });
      return writtenPlan(plan);
    },
  );
}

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

export async function saveTrackedPlanComments(
  request: SaveTrackedPlanCommentsRequest,
): Promise<TrackedPlanData | null> {
  if (!isPlanCommentThreadArray(request.commentThreads)) {
    throw new Error('Invalid plan comment threads payload.');
  }
  const scope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const { sent, plan } = await commentWrite(
    scope,
    request.planId,
    () =>
      saveCommentsOnDaemon({
        scope,
        planId: request.planId,
        commentThreads: normalizeCommentThreads(request.commentThreads),
      }),
    ({ outcome }) => outcome === 'applied',
  );
  return sent.plan ? writtenPlan(plan) : null;
}

export interface AppendPlanCommentReplyRequest {
  projectId: string;
  worktreeId: string;
  planId: string;
  threadId: string;
  body: string;
  resolve?: boolean;
  requireSubmittedThread?: boolean;
}

export interface AppendPlanCommentReplyResult {
  ok: boolean;
  plan?: TrackedPlanData;
  error?: string;
  reason?: 'not-submitted';
}

export type PlanCommentThreadOwner = PlanThreadOwner;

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

export const isPlanCommentThreadSubmitted = isPlanThreadSubmitted;

export interface PlanCommentThreadRef {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly threadId: string;
}

export { PLAN_COMMENT_HANDOFF_GRACE_MS };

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

export type ReadScopedPlanCommentThreadsResult = PlanThreadsRead;

export async function readScopedPlanCommentThreads(request: {
  projectId: string;
  worktreeId: string;
  threadId?: string;
}): Promise<ReadScopedPlanCommentThreadsResult> {
  const file = await readTrackedPlansFile(
    request.projectId,
    request.worktreeId,
  );
  return selectPlanThreads(
    file.plans,
    toPlanCommentThreadOwner,
    request.threadId,
  );
}

export async function appendPlanCommentReply(
  request: AppendPlanCommentReplyRequest,
): Promise<AppendPlanCommentReplyResult> {
  const scope = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  const { sent, plan } = await commentWrite(
    scope,
    request.planId,
    () =>
      saveCommentsOnDaemon({
        scope,
        planId: request.planId,
        reply: {
          threadId: request.threadId,
          comment: {
            id: randomUUID(),
            author: 'agent',
            body: request.body,
            createdAt: new Date().toISOString(),
            staged: false,
          },
          ...(request.resolve && { resolve: true }),
          ...(request.requireSubmittedThread && { requireSubmitted: true }),
        },
      }),
    ({ outcome }) => outcome === 'applied',
  );
  switch (sent.outcome) {
    case 'plan-missing':
      return { ok: false, error: 'Plan not found.' };
    case 'thread-missing':
      return { ok: false, error: 'Comment thread not found.' };
    case 'not-submitted':
      return {
        ok: false,
        reason: 'not-submitted',
        error: 'Comment thread has not been submitted.',
      };
    case 'applied':
      return { ok: true, plan: writtenPlan(plan) };
  }
}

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
    await writePlanRecordOnDaemon({ scope, write: { kind: 'clear' } });
  });
}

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
