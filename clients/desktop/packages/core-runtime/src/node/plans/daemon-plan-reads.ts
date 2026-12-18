import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS,
  PLAN_ERROR_CODES,
  PlanCommentThreadsSchema,
  type PlanCommentsRefreshParams,
  type PlanCommentsSaveParams,
  type PlanCommentsSaveResult,
  type PlanCreateParams,
  type PlanDeleteParams,
  type PlanRecord,
  type PlanRecordWriteParams,
  type PlanUpdateParams,
} from '@canopy/protocol/canopy-core';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyUnavailableError,
  canopyDeadlineExceededError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  mergeCommentThreads,
  mergeRemoteCommentThreads,
  readablePlans,
  reevaluateCommentAnchors,
  salvageCommentThreads,
  toLocalThread,
  toPlanRecord,
  toTrackedPlan,
  withContentDerivedFields,
} from '../../plans';
import type { PlanCommentThread, TrackedPlanData } from '../../plans';
import type { CloudAccountRequestPort } from '../cloud-account/request-port';
import type { PlanDiagramArtifact } from '@canopy/protocol/plans';
import { worktreeDataFenceKey } from '../filesystem/worktree-fence-key';
import { validateId } from '../identifiers';
import { KeyedOutcomes } from '../operations/keyed-outcomes';
import { isErrnoException, isRecord } from '../w5/maintenance-guards';
import { worktreeIdForSavedReference } from '../w5/worktree-storage-keys';
import {
  admissionRefusal,
  assertWritable,
  callEnd,
  isCoworkProject,
  keyReused,
  type CallEnd,
} from './daemon-detected-plans';
import {
  createPlanEngine,
  isStoredPlan,
  storedPlanHash,
  type PlanEngine,
  type PlanScopeIds,
  type StoredPlan,
} from './engine';
import { planRefreshStage } from './state-file';
import { trackedPlansFileUnder } from './tracked-plans-path';

/**
 * The daemon's tracked-plans file for a scope: the file Electron main
 * resolves, with its refusals for the chat sentinels. Cowork projects are
 * refused by the reads before they resolve, from the workspace index.
 */
export function createDaemonTrackedPlansPathResolver(
  dataRoot: string,
): (scope: PlanScopeIds) => string {
  return ({ projectId, worktreeId }) => {
    if (projectId === 'plan-explore-chat') {
      throw new Error('Plan-explore chats do not have tracked plans');
    }
    if (projectId === 'code-review-chat') {
      throw new Error('Code-review chats do not have tracked plans');
    }
    if (projectId === STANDALONE_CHAT_PROJECT_ID) {
      throw new Error('Standalone chats do not have tracked plans');
    }
    return trackedPlansFileUnder(dataRoot, projectId, worktreeId);
  };
}

function unsupportedScope(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: PLAN_ERROR_CODES.UNSUPPORTED_SCOPE,
      message:
        cause instanceof Error
          ? cause.message
          : 'This scope does not have tracked plans.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function withCurrentOwner(plan: TrackedPlanData): TrackedPlanData {
  return {
    ...plan,
    worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
  };
}

/**
 * What the tracked-plans writes need beside the file (CAN-9910): the mutation
 * fence, so no write lands while desktop holds the worktree's data for
 * deletion. Unlike the detected plans, a plan is created for any worktree a
 * chat runs in (a Bot's, App Advisor's, one the index doesn't name), as
 * Electron main always created it, so no worktree row is required.
 */
export interface CorePlanWriteSources {
  /** The fence's admission of one write to `key`; returns its release. */
  admitKey(key: string): () => void;
}

/**
 * Refuse a call already ended at admission. A deadline can also expire
 * after admission, so refreshes additionally use a revocable stage.
 */
function assertCallLive(call: CallEnd): void {
  if (call.signal.aborted)
    throw canopyCancelledError(
      'The plans were left unchanged because the request ended first.',
    );
  if (call.deadlineAt !== undefined && call.deadlineAt <= Date.now())
    throw canopyDeadlineExceededError(
      'The plans were left unchanged because the request deadline passed first.',
    );
}

function invalidRecord(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'The plan record is not one the plans file can store.',
    retry: { kind: 'never' },
  });
}

function storedRecord(value: Record<string, unknown>): StoredPlan {
  if (!isStoredPlan(value)) throw invalidRecord();
  return value;
}

/** The tracked-plans writes as the daemon serves them. */
export interface TrackedPlanWriter {
  create(params: PlanCreateParams): Promise<{ plan: PlanRecord }>;
  update(params: PlanUpdateParams): Promise<{ plan: PlanRecord | null }>;
  delete(params: PlanDeleteParams): Promise<{ deleted: boolean }>;
  recordWrite(
    params: PlanRecordWriteParams,
  ): Promise<{ plan: Record<string, unknown> | null }>;
  commentsSave(params: PlanCommentsSaveParams): Promise<PlanCommentsSaveResult>;
  /**
   * Merges a shared plan's Cloud threads, read by `cloud.pull` (with
   * `prefetch`, only read, kept for the next merge), or a share push's.
   */
  commentsRefresh(
    params: PlanCommentsRefreshParams,
    cloud: SharedCommentsSource,
  ): Promise<{ plan: Record<string, unknown> | null; changed: boolean }>;
}

/** Where a comment refresh reads a shared plan, and whose push it merges. */
export interface SharedCommentsSource {
  /** Reads the shared plan; `keep`: kept for the next refresh to take. */
  pull: (remoteId: string, keep?: boolean) => Promise<SharedCommentsRead>;
  /**
   * Throws unless the account a share push was sent with holds custody now:
   * checked under the file's lock right before the push's threads are written.
   */
  assertPushCustody: () => Promise<void>;
}

/** A push's threads whose account no longer holds custody: not merged. */
class PushAccountMoved extends Error {}

/** One Cloud read: an older read never replaces a newer one's merge. */
export interface SharedCommentsRead {
  threads: unknown;
  order: number;
  /** Throws unless the account that read still holds custody. */
  assertCustody: () => Promise<void>;
}

/** Monotonic order of comment refreshes, process wide. */
let observations = 0;

/**
 * The next comment refresh order: a Cloud read takes one when it starts, a
 * pushed refresh when it arrives, so the later one wins whichever lands last.
 */
export function nextCommentRefreshOrder(): number {
  return (observations += 1);
}

/** Threads parsed to their known, bounded fields, with unique ids. */
function parseThreads(value: unknown): PlanCommentThread[] | null {
  const parsed = PlanCommentThreadsSchema.safeParse(value);
  if (!parsed.success) return null;
  const ids = new Set(parsed.data.map(({ id }) => id));
  return ids.size === parsed.data.length ? parsed.data : null;
}

/** Short: Electron main waits on the refresh's reply (CAN-9910). */
const SHARED_PLAN_READ_TIMEOUT_MS = 5_000;
/** How long a prefetched read waits for the refresh that takes it. */
const PREFETCH_TTL_MS = 30_000;
/** Most prefetched reads kept at once; the oldest is dropped first. */
const PREFETCH_LIMIT = 64;
/** Bound the accumulated response even if a server keeps issuing cursors. */
const MAX_COMMENT_PAGES = 16;

const cloudUnavailable = (): CanopyOperationError =>
  canopyUnavailableError(
    "Couldn't load the shared plan's comments. Try again.",
    { kind: 'never' },
  );

/** A page can end inside a thread. Join its continuation before the usual
 * per-thread validation, which otherwise keeps only the first copy of an id. */
function appendCommentPage(
  threads: unknown[],
  body: unknown,
): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.commentThreads))
    throw cloudUnavailable();
  const page: unknown[] = body.commentThreads;
  if (page.length > 1_000 || (threads.length && !page.length))
    throw cloudUnavailable();
  if (body.continued === true) {
    const last = threads[threads.length - 1];
    const first = page[0];
    if (
      !isRecord(last) ||
      !isRecord(first) ||
      first.id !== last.id ||
      !Array.isArray(last.comments) ||
      !Array.isArray(first.comments)
    )
      throw cloudUnavailable();
    last.comments = last.comments.concat(first.comments);
    threads.push(...page.slice(1));
  } else {
    threads.push(...page);
  }
  if (threads.length > 1_000) throw cloudUnavailable();
  const cursor = body.nextCursor;
  if (cursor === undefined) return undefined;
  if (
    typeof cursor !== 'string' ||
    !cursor ||
    cursor.length > 128 ||
    !page.length
  )
    throw cloudUnavailable();
  return cursor;
}

async function readCommentPages(
  requests: CloudAccountRequestPort,
  path: string,
  expected: string,
): Promise<{ threads: unknown[]; credentialGeneration: number }> {
  const threads: unknown[] = [];
  const seen = new Set<string>();
  const deadline = Date.now() + SHARED_PLAN_READ_TIMEOUT_MS;
  let cursor: string | undefined;
  let generation: number | undefined;
  for (;;) {
    const timeoutMs = cursor
      ? deadline - Date.now()
      : SHARED_PLAN_READ_TIMEOUT_MS;
    if (timeoutMs <= 0) throw cloudUnavailable();
    const reply = await requests.request({
      audience: {
        operation: 'core.plan.comments.refresh',
        key: randomUUID(),
      },
      path: cursor ? `${path}&cursor=${encodeURIComponent(cursor)}` : path,
      timeoutMs,
      expectedAccountId: expected,
      expectedCredentialGeneration: generation,
      // A gateway's 401 is an outage, not the Cloud refusing the account.
      requireValidated401: true,
    });
    if (reply.kind !== 'response' || reply.status !== 200)
      throw cloudUnavailable();
    generation ??= reply.credentialGeneration;
    if (reply.credentialGeneration !== generation) throw cloudUnavailable();
    cursor = appendCommentPage(threads, reply.body);
    if (!cursor) return { threads, credentialGeneration: generation };
    if (seen.has(cursor) || seen.size >= MAX_COMMENT_PAGES - 1)
      throw cloudUnavailable();
    seen.add(cursor);
  }
}

const noop = (): void => undefined;

/** An engine admitted for one write by the fence, or, for a removal, not at all. */
export type PlanWriteAdmission = 'fence' | 'none';

/**
 * The tracked-plans writes over one file resolver, as the daemon serves them
 * (CAN-9910). `engineFor` gives the engine a write runs on, admitted as the
 * write needs: a removal, which never brings data back, is never refused.
 */
export function createTrackedPlanWriter(options: {
  statePath: (scope: PlanScopeIds) => string;
  /** `check` runs under the file's lock right before the write; throws to refuse it. */
  engineFor: (
    admission: PlanWriteAdmission,
    check?: () => Promise<void>,
  ) => PlanEngine;
  /** Each plan's newest accepted refresh order, and its refresh in progress. */
  refreshes?: {
    observed: Map<string, number>;
    accepting: Map<string, Promise<void>>;
  };
}): TrackedPlanWriter {
  const { statePath, engineFor } = options;
  const { observed, accepting } = options.refreshes ?? {
    observed: new Map<string, number>(),
    accepting: new Map<string, Promise<void>>(),
  };
  /** The scope checks every write makes before it reads the file. */
  function writeScope(scope: PlanScopeIds): PlanScopeIds {
    validateId(scope.projectId, 'projectId');
    validateId(scope.worktreeId, 'worktreeId');
    assertWritable(scope.projectId);
    try {
      statePath(scope);
    } catch (cause) {
      throw unsupportedScope(cause);
    }
    return scope;
  }
  const record = (plan: StoredPlan | null): PlanRecord | null => {
    const tracked = toTrackedPlan(plan);
    return tracked && toPlanRecord(withCurrentOwner(tracked));
  };
  return {
    async create(params) {
      const scope = writeScope(params.scope);
      const plan = record(
        await engineFor('fence').create({
          ...scope,
          source: params.source,
          content: params.content,
          title: params.title,
          id: params.planId,
          proposalRequestId: params.proposalRequestId,
          reviewStatus: params.reviewStatus,
          linkedExecutionId: params.linkedExecutionId,
          chatId: params.chatId,
          sourceFilePath: params.sourceFilePath,
          sourceRepoId: params.sourceRepoId,
        }),
      );
      if (!plan) throw invalidRecord();
      return { plan };
    },
    async update(params) {
      const scope = writeScope(params.scope);
      validateId(params.planId, 'planId');
      return {
        plan: record(
          await engineFor('fence').update({
            ...scope,
            planId: params.planId,
            expectedRevision: params.expectedRevision,
            expectedSource: params.expectedSource,
            expectedReviewStatus: params.expectedReviewStatus,
            proposalRequestId: params.proposalRequestId,
            content: params.content,
            title: params.title,
            source: params.source,
            reviewStatus: params.reviewStatus,
            linkedExecutionId: params.linkedExecutionId,
            approvedAt: params.approvedAt,
            dismissedAt: params.dismissedAt,
            hidden: params.hidden,
            chatId: params.chatId,
            lastEditSource: params.lastEditSource,
          }),
        ),
      };
    },
    async delete(params) {
      const scope = writeScope(params.scope);
      validateId(params.planId, 'planId');
      return { deleted: await engineFor('fence').delete(scope, params.planId) };
    },
    async recordWrite(params) {
      const scope = writeScope(params.scope);
      const { write } = params;
      if (write.kind === 'clear') {
        await engineFor('none').clear(scope);
        return { plan: null };
      }
      if (write.kind === 'install') {
        await engineFor('fence').install(scope, write.plans.map(storedRecord));
        return { plan: null };
      }
      validateId(write.planId, 'planId');
      const engine = engineFor('fence');
      const plan =
        write.kind === 'replace'
          ? await engine.replace(
              scope,
              write.planId,
              write.expectedHash,
              storedRecord(write.plan),
            )
          : write.kind === 'diagram'
            ? await engine.writeDiagram(
                scope,
                write.planId,
                write.key,
                // Stored as sent, as the desktop store kept the generator's
                // values; the engine checks the diagram itself.
                write.artifact as PlanDiagramArtifact<unknown>,
              )
            : await engine.removeDataModelDiagram(
                scope,
                write.planId,
                write.expectedRevision,
              );
      return { plan };
    },
    async commentsSave(params) {
      const scope = writeScope(params.scope);
      validateId(params.planId, 'planId');
      const { reply, commentThreads } = params;
      if ((reply === undefined) === (commentThreads === undefined))
        throw canopyInvalidArgumentError(
          'Send either comment threads or one reply.',
        );
      if (!reply) {
        const incoming = parseThreads(commentThreads);
        if (!incoming)
          throw canopyInvalidArgumentError(
            'Invalid plan comment threads payload.',
          );
        const { plan } = await mergeComments(
          scope,
          params.planId,
          (stored) => ({
            commentThreads: mergeCommentThreads(
              stored.commentThreads ?? [],
              incoming,
            ),
            updatedAt: new Date().toISOString(),
          }),
        );
        return { plan, outcome: plan ? 'applied' : 'plan-missing' };
      }
      // Decided again on each record a conflict rereads.
      let outcome: PlanCommentsSaveResult['outcome'] = 'applied';
      const { plan } = await mergeComments(scope, params.planId, (stored) => {
        outcome = 'applied';
        const threads = stored.commentThreads ?? [];
        const thread = threads.find(({ id }) => id === reply.threadId);
        if (!thread) {
          outcome = 'thread-missing';
          return null;
        }
        // A reply already stored (a retry) is applied as it is.
        if (thread.comments.some(({ id }) => id === reply.comment.id))
          return null;
        if (
          reply.requireSubmitted &&
          !thread.comments.some(({ staged }) => staged !== true)
        ) {
          outcome = 'not-submitted';
          return null;
        }
        return {
          commentThreads: threads.map((entry) =>
            entry === thread
              ? {
                  ...thread,
                  comments: [...thread.comments, reply.comment],
                  ...(reply.resolve ? { status: 'resolved' as const } : {}),
                }
              : entry,
          ),
          updatedAt: reply.comment.createdAt,
        };
      });
      return plan ? { plan, outcome } : { plan: null, outcome: 'plan-missing' };
    },
    async commentsRefresh(params, cloud) {
      const scope = writeScope(params.scope);
      validateId(params.planId, 'planId');
      // Keyed by the plans file the scope resolves to, not the caller's ids:
      // a migrated worktree's id and its legacy storage key name one file,
      // so their refreshes must share one queue and one accepted order.
      const key = `${statePath(scope)}\0${params.planId}`;
      let remote: unknown = params.commentThreads;
      let order = nextCommentRefreshOrder();
      let remoteId = params.remoteId;
      let check: (() => Promise<void>) | undefined;
      const pushed = remote !== undefined;
      if (!pushed) {
        const stored = await engineFor('none').get(scope, params.planId);
        const readable = toTrackedPlan(stored);
        // A record this build can't read is answered as missing.
        if (!stored || !readable) return { plan: null, changed: false };
        remoteId = readable.share?.remoteId;
        // A plan that isn't shared has nothing to pull.
        if (!remoteId) return { plan: stored, changed: false };
        const read = await cloud.pull(remoteId, params.prefetch);
        // Only read, outside the caller's lock: the merge that follows takes it.
        if (params.prefetch) return { plan: stored, changed: false };
        ({ threads: remote, order } = read);
        check = read.assertCustody;
      } else {
        if (params.prefetch)
          throw canopyInvalidArgumentError('A prefetch carries no threads.');
        // A push's threads merge only while its account holds custody.
        check = (): Promise<void> =>
          cloud.assertPushCustody().catch(() => {
            throw new PushAccountMoved();
          });
      }
      // Each Cloud thread on its own: one the schema refuses is skipped.
      const threads = salvageCommentThreads(remote);
      // A share push's answer names the share it pushed to.
      if (!threads || !remoteId)
        throw pushed
          ? canopyInvalidArgumentError('Invalid comment threads or remoteId.')
          : cloudUnavailable();
      const incoming = threads.map(toLocalThread);
      // One plan's refreshes are decided, written and recorded one at a time:
      // an older one never undoes a newer one, even a no-op.
      const run = (accepting.get(key) ?? Promise.resolve()).then(async () => {
        let accepted = false;
        const result = await mergeComments(
          scope,
          params.planId,
          (stored) => {
            // Stale (a newer refresh was accepted), or unshared or shared
            // again since the read: nothing to merge.
            accepted =
              order > (observed.get(key) ?? 0) &&
              stored.share?.remoteId === remoteId;
            if (!accepted) return null;
            const merged = mergeRemoteCommentThreads(
              stored.commentThreads ?? [],
              incoming,
            );
            const next =
              reevaluateCommentAnchors(merged, stored.content) ?? merged;
            // Unchanged threads are no write (and no plan update to announce).
            return JSON.stringify(stored.commentThreads ?? []) ===
              JSON.stringify(next)
              ? null
              : { commentThreads: next };
          },
          check,
        ).catch(async (error: unknown) => {
          if (!(error instanceof PushAccountMoved)) throw error;
          // Dropped, and not accepted: answered as the plan stands.
          accepted = false;
          return {
            plan: await engineFor('none').get(scope, params.planId),
            changed: false,
          };
        });
        if (accepted) observed.set(key, order);
        return result;
      });
      const tail = run.then(noop, noop);
      accepting.set(key, tail);
      void tail.then(() => {
        if (accepting.get(key) === tail) accepting.delete(key);
      });
      return run;
    },
  };

  /** Read, merge, replace against the hash read; a conflict merges again. */
  async function mergeComments(
    scope: PlanScopeIds,
    planId: string,
    merge: (
      plan: TrackedPlanData,
    ) => { commentThreads: PlanCommentThread[]; updatedAt?: string } | null,
    check?: () => Promise<void>,
  ): Promise<{ plan: Record<string, unknown> | null; changed: boolean }> {
    // Admission runs only for a write the engine makes, so it marks a change.
    let admitted = false;
    const engine = engineFor('fence', async () => {
      await check?.();
      admitted = true;
    });
    for (let attempt = 1; ; attempt += 1) {
      const stored = await engine.get(scope, planId);
      const plan = toTrackedPlan(stored);
      if (!stored || !plan) return { plan: null, changed: false };
      const fields = merge(plan);
      if (!fields) return { plan: stored, changed: false };
      try {
        const written = await engine.replace(
          scope,
          planId,
          storedPlanHash(stored),
          { ...stored, ...fields },
        );
        return { plan: written, changed: admitted && written !== null };
      } catch (error) {
        if (
          attempt >= 3 ||
          !(error instanceof CanopyOperationError) ||
          error.payload.code !== PLAN_ERROR_CODES.REVISION_CONFLICT
        )
          throw error;
      }
    }
  }
}

/**
 * `core.plan.list` and `core.plan.get` over `dataRoot`'s tracked-plans files.
 * With `writes`, also `core.plan.create`, `update`, `delete`,
 * `core.plan.record.write` and the `core.plan.comments.*` merges, this
 * process being the file's only writer
 * (CAN-9910). Before its first write to a file, a copy of the file as it was
 * is kept under `<data>/backups/tracked-plans`.
 */
export function createCorePlanReadModule(options: {
  dataRoot: string;
  writes?: CorePlanWriteSources;
  /** The Cloud port (CAN-6997) a shared plan's comment refresh reads with. */
  sharedPlans?: {
    requests: CloudAccountRequestPort;
    apiPrefix: string;
    /** Most prefetched reads kept at once (default 64). */
    prefetchLimit?: number;
  };
}): RuntimeModule {
  const statePath = createDaemonTrackedPlansPathResolver(options.dataRoot);
  const engine = createPlanEngine({ statePath });
  const writes = options.writes;
  const supportedScope = async (scope: PlanScopeIds): Promise<void> => {
    if (await isCoworkProject(options.dataRoot, scope.projectId))
      throw unsupportedScope(
        new Error(
          `Tracked plans are not available for cowork project ${scope.projectId}`,
        ),
      );
    try {
      statePath(scope);
    } catch (cause) {
      throw unsupportedScope(cause);
    }
  };
  const queries = {
    'core.plan.list': async ({
      scope,
    }: {
      scope: PlanScopeIds;
    }): Promise<{ plans: PlanRecord[]; skipped?: number }> => {
      validateId(scope.projectId, 'projectId');
      validateId(scope.worktreeId, 'worktreeId');
      // Electron main lists nothing for a cowork project, and counts the
      // standalone chat sentinel as one.
      if (
        scope.projectId === STANDALONE_CHAT_PROJECT_ID ||
        (await isCoworkProject(options.dataRoot, scope.projectId))
      )
        return { plans: [] };
      await supportedScope(scope);
      const read = await engine.listWithSkipped(scope);
      const typed = readablePlans(read.plans);
      const plans: PlanRecord[] = [];
      for (const plan of typed) {
        const record = toPlanRecord(withCurrentOwner(plan));
        if (record) plans.push(record);
      }
      const skipped = read.skipped + read.plans.length - plans.length;
      return skipped > 0 ? { plans, skipped } : { plans };
    },
    'core.plan.get': async ({
      scope,
      planId,
    }: {
      scope: PlanScopeIds;
      planId: string;
    }): Promise<{ plan: PlanRecord | null }> => {
      validateId(scope.projectId, 'projectId');
      validateId(scope.worktreeId, 'worktreeId');
      validateId(planId, 'planId');
      await supportedScope(scope);
      const plan = toTrackedPlan(await engine.get(scope, planId));
      if (!plan) return { plan: null };
      return { plan: toPlanRecord(withCurrentOwner(plan)) };
    },
  };
  const definitions = {
    'core.plan.list': CORE_PLAN_QUERY_DEFINITIONS['core.plan.list'],
    'core.plan.get': CORE_PLAN_QUERY_DEFINITIONS['core.plan.get'],
  };
  if (!writes)
    return defineRuntimeModule({
      name: 'core.plan.read',
      plane: 'core',
      definitions: { queries: definitions, instructions: {}, streams: {} },
      handlers: { queries, instructions: {}, streams: {} },
    });

  // The first write to each file this process makes keeps the file as it
  // was: a person's plans are never lost to the owner change.
  const backedUp = new Set<string>();
  async function backUp(scope: PlanScopeIds): Promise<void> {
    const file = statePath(scope);
    if (backedUp.has(file)) return;
    const copy = join(
      options.dataRoot,
      'backups',
      'tracked-plans',
      scope.projectId,
      basename(file),
    );
    try {
      await mkdir(dirname(copy), { recursive: true });
      await copyFile(file, copy, constants.COPYFILE_EXCL);
    } catch (error) {
      if (
        !isErrnoException(error) ||
        (error.code !== 'ENOENT' && error.code !== 'EEXIST')
      )
        throw error;
    }
    backedUp.add(file);
  }

  /**
   * The engine one call writes through: its admission, the backup, and the
   * call's liveness, all under the file's lock.
   */
  function engineFor(
    context: CanopyHandlerContext,
    admission: PlanWriteAdmission,
    check?: () => Promise<void>,
    refreshStage?: string,
  ): PlanEngine {
    const call = callEnd(context);
    return createPlanEngine({
      refreshStage,
      statePath,
      onContentChange: withContentDerivedFields,
      admit: async (scope) => {
        let release = (): void => undefined;
        if (admission === 'fence' && writes)
          try {
            release = writes.admitKey(
              worktreeDataFenceKey(scope.projectId, scope.worktreeId),
            );
          } catch (cause) {
            throw admissionRefusal(cause);
          }
        try {
          assertCallLive(call);
          await backUp(scope);
          // Last, right before the write: custody, then the call's liveness.
          await check?.();
          assertCallLive(call);
        } catch (error) {
          release();
          throw error;
        }
        return release;
      },
    });
  }

  const refreshes = {
    observed: new Map<string, number>(),
    accepting: new Map<string, Promise<void>>(),
  };
  const writer = (
    context: CanopyHandlerContext,
    refreshStage?: string,
  ): TrackedPlanWriter =>
    createTrackedPlanWriter({
      statePath,
      engineFor: (admission, check) =>
        engineFor(context, admission, check, refreshStage),
      refreshes,
    });

  /** One Cloud read per account and shared plan in flight; others join it. */
  const sharedReads = new Map<string, Promise<SharedCommentsRead>>();
  /**
   * Reads a prefetch kept (CAN-9910), each for the next refresh of its
   * account and shared plan: the caller reads outside its lock on the plans
   * file and merges under it. A read keeps the order it started with, so an
   * older one taken late never undoes a newer merge.
   */
  const prefetched = new Map<
    string,
    { read: Promise<SharedCommentsRead>; at: number }
  >();
  const takePrefetched = (
    key: string,
  ): Promise<SharedCommentsRead> | undefined => {
    const now = Date.now();
    for (const [entry, { at }] of prefetched)
      if (now - at > PREFETCH_TTL_MS) prefetched.delete(entry);
    const kept = prefetched.get(key);
    prefetched.delete(key);
    return kept?.read;
  };
  const sourceFor = (context: CanopyHandlerContext): SharedCommentsSource => ({
    pull: pullComments(context),
    assertPushCustody: async () => {
      const expected = context.metadata.expectedCloudAccountId?.trim();
      const now = await options.sharedPlans?.requests.current();
      if (!expected || now?.kind !== 'ready' || now.accountId !== expected)
        throw cloudUnavailable();
    },
  });
  const pullComments =
    (context: CanopyHandlerContext) =>
    (remoteId: string, keep = false): Promise<SharedCommentsRead> => {
      const shared = options.sharedPlans;
      const expected = context.metadata.expectedCloudAccountId?.trim();
      if (!shared || !expected) return Promise.reject(cloudUnavailable());
      const key = `${expected}\0${remoteId}`;
      if (keep) {
        const read = joinOrRead(shared, expected, remoteId, key);
        const entry = { read, at: Date.now() };
        // Newest last; past the limit, the oldest kept read is dropped.
        prefetched.delete(key);
        prefetched.set(key, entry);
        const limit = shared.prefetchLimit ?? PREFETCH_LIMIT;
        for (const oldest of prefetched.keys()) {
          if (prefetched.size <= limit) break;
          prefetched.delete(oldest);
        }
        // A failed read is not kept: the merge reads again.
        read.catch(() => {
          if (prefetched.get(key) === entry) prefetched.delete(key);
        });
        return read;
      }
      return takePrefetched(key) ?? joinOrRead(shared, expected, remoteId, key);
    };
  const joinOrRead = (
    shared: NonNullable<typeof options.sharedPlans>,
    expected: string,
    remoteId: string,
    key: string,
  ): Promise<SharedCommentsRead> => {
    const pending = sharedReads.get(key);
    if (pending) return pending;
    const order = nextCommentRefreshOrder();
    const read = (async (): Promise<SharedCommentsRead> => {
      const { threads, credentialGeneration } = await readCommentPages(
        shared.requests,
        `${shared.apiPrefix}/plans/${encodeURIComponent(remoteId)}?view=comments`,
        expected,
      );
      return {
        threads,
        order,
        // Custody that moved since the read: its answer is not kept.
        assertCustody: async () => {
          const now = await shared.requests.current();
          if (
            now.kind !== 'ready' ||
            now.accountId !== expected ||
            now.credentialGeneration !== credentialGeneration
          )
            throw cloudUnavailable();
        },
      };
    })().finally(() => {
      if (sharedReads.get(key) === read) sharedReads.delete(key);
    });
    sharedReads.set(key, read);
    return read;
  };

  // A repeat under the same caller and key answers the first outcome without
  // writing again; a failed attempt may be retried under its key.
  const forget = (): boolean => true;
  const creates = new KeyedOutcomes<{ plan: PlanRecord }>({
    reusedError: keyReused,
    forget,
  });
  const updates = new KeyedOutcomes<{ plan: PlanRecord | null }>({
    reusedError: keyReused,
    forget,
  });
  const deletes = new KeyedOutcomes<{ deleted: boolean }>({
    reusedError: keyReused,
    forget,
  });
  // Restores carry whole plans files, so only recent outcomes are kept.
  const recordWrites = new KeyedOutcomes<{
    plan: Record<string, unknown> | null;
  }>({ reusedError: keyReused, forget, max: 64 });
  // Comment threads can be large, so only recent outcomes are kept.
  const commentSaves = new KeyedOutcomes<PlanCommentsSaveResult>({
    reusedError: keyReused,
    forget,
    max: 64,
  });
  const commentRefreshes = new KeyedOutcomes<{
    plan: Record<string, unknown> | null;
    changed: boolean;
  }>({ reusedError: keyReused, forget, max: 64 });

  return defineRuntimeModule({
    name: 'core.plan.read',
    plane: 'core',
    definitions: {
      queries: definitions,
      instructions: {
        'core.plan.create':
          CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.create'],
        'core.plan.update':
          CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.update'],
        'core.plan.delete':
          CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.delete'],
        'core.plan.record.write':
          CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS['core.plan.record.write'],
        ...CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS,
      },
      streams: {},
    },
    handlers: {
      queries,
      instructions: {
        'core.plan.create': (params, context) =>
          creates.run(context, params, () => writer(context).create(params)),
        'core.plan.update': (params, context) =>
          updates.run(context, params, () => writer(context).update(params)),
        'core.plan.delete': (params, context) =>
          deletes.run(context, params, () => writer(context).delete(params)),
        'core.plan.record.write': (params, context) =>
          recordWrites.run(context, params, () =>
            writer(context).recordWrite(params),
          ),
        'core.plan.comments.save': (params, context) =>
          commentSaves.run(context, params, () =>
            writer(context).commentsSave(params),
          ),
        'core.plan.comments.refresh': (params, context) =>
          // A key's replay is bound to the account its Cloud read was for.
          commentRefreshes.run(
            context,
            { ...params, account: context.metadata.expectedCloudAccountId },
            async () => {
              if (!params.prefetch && !params.commitToken)
                throw canopyInvalidArgumentError(
                  'A refresh needs a commit token.',
                );
              const stage =
                params.commitToken &&
                planRefreshStage(options.dataRoot, params.commitToken);
              return writer(context, stage).commentsRefresh(
                params,
                sourceFor(context),
              );
            },
          ),
      },
      streams: {},
    },
  });
}
