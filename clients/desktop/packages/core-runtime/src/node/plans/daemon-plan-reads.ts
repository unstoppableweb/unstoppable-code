import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  type FileHandle,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_FILE_QUERY_DEFINITIONS,
  CORE_PLAN_FILE_STREAM_DEFINITIONS,
  CORE_PLAN_QUERY_DEFINITIONS,
  CORE_PLAN_SHARE_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_SHARE_STREAM_DEFINITIONS,
  CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS,
  MAX_PLAN_COMMENTS_PER_THREAD,
  MAX_PLAN_COMMENT_THREADS,
  PLAN_ERROR_CODES,
  PlanCommentThreadsSchema,
  type PlanCommentsRefreshParams,
  type PlanCommentsSaveParams,
  type PlanCommentsSaveResult,
  type PlanCreateParams,
  type PlanDeleteParams,
  type PlanImportParams,
  type PlanRecord,
  type PlanRecordWriteParams,
  type PlanShareEvent,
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
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
  CanopyHandlerContext,
} from '../../runtime/types';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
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
import type { ConfinedWindowReader } from '../bounded-file-reader';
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
import { createPlanFileSync } from './daemon-plan-file-sync';
import { planRefreshStage } from './state-file';
import { trackedPlansFileUnder } from './tracked-plans-path';
import {
  createSharedPlanSyncCoordinator,
  type CorePlanShareSources,
  type SharedPlanSyncCoordinator,
} from './share/sync-coordinator';
import {
  createDaemonPlanDiagramHandler,
  isPlanDiagramPreDispatchError,
  markPlanDiagramPreDispatchError,
  type DaemonPlanDiagramHost,
  type DaemonPlanDiagramOutcome,
  type DaemonPlanDiagramRequest,
} from './daemon-plan-diagram';

export type { CorePlanShareSources } from './share/sync-coordinator';
export {
  isPlanDiagramPreDispatchError,
  markPlanDiagramPreDispatchError,
  type DaemonPlanDiagramHost,
  type DaemonPlanDiagramOutcome,
  type DaemonPlanDiagramRequest,
};

const MAX_IMPORT_PLAN_BYTES = 5 * 1024 * 1024;
const O_NOFOLLOW_ANY_DARWIN = 0x20000000;

async function openContainedPlanFile(
  os: PlatformOperatingSystem,
  realCwd: string,
  realFilePath: string,
): Promise<FileHandle> {
  const rel = relative(realCwd, realFilePath);
  const segments = rel.split(sep).filter(Boolean);
  if (segments.length === 0) {
    throw importPathRefusal(
      undefined,
      'Plan import path must stay inside the worktree.',
    );
  }
  const baseFlags =
    constants.O_RDONLY |
    (typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0);
  const noFollow =
    typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;

  if (os === 'linux') {
    const dirFlags = baseFlags | constants.O_DIRECTORY | noFollow;
    let dirHandle = await open(realCwd, dirFlags);
    try {
      const heldCwdPath = await readlink(`/proc/self/fd/${dirHandle.fd}`);
      if (heldCwdPath !== realCwd) {
        throw importPathRefusal(
          undefined,
          'Plan import path must stay inside the worktree.',
        );
      }
      for (const segment of segments.slice(0, -1)) {
        const next = await open(
          `/proc/self/fd/${dirHandle.fd}/${segment}`,
          dirFlags,
        );
        await dirHandle.close();
        dirHandle = next;
      }
      const leaf = segments[segments.length - 1] ?? '';
      const handle = await open(
        `/proc/self/fd/${dirHandle.fd}/${leaf}`,
        baseFlags | noFollow,
      );
      try {
        const heldFilePath = await readlink(`/proc/self/fd/${handle.fd}`);
        if (heldFilePath !== realFilePath) {
          throw importPathRefusal(
            undefined,
            'Plan import path must stay inside the worktree.',
          );
        }
        return handle;
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }
    } finally {
      await dirHandle.close().catch(() => undefined);
    }
  }

  if (os === 'darwin') {
    return open(realFilePath, baseFlags | O_NOFOLLOW_ANY_DARWIN);
  }

  throw importPathRefusal(
    undefined,
    'Plan import path must stay inside the worktree.',
  );
}

async function verifyNoSymlinkComponents(
  realCwd: string,
  segments: readonly string[],
): Promise<void> {
  const rootInfo = await lstat(realCwd, { bigint: true });
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw importPathRefusal(
      undefined,
      'Plan import path must stay inside the worktree.',
    );
  }
  let current = realCwd;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index] ?? '');
    const info = await lstat(current, { bigint: true });
    if (info.isSymbolicLink()) {
      throw importPathRefusal(
        undefined,
        'Plan import path must stay inside the worktree.',
      );
    }
    if (index < segments.length - 1 && !info.isDirectory()) {
      throw importPathRefusal(
        undefined,
        'Plan import path must stay inside the worktree.',
      );
    }
  }
}

function isImportablePlanFileName(fileName: string): boolean {
  if (fileName.startsWith('.')) return false;
  const dotIndex = fileName.lastIndexOf('.');
  if (dotIndex <= 0) return false;
  const extension = fileName.slice(dotIndex + 1).toLowerCase();
  return extension === 'md' || extension === 'txt';
}

function sameRootPath(a: string, b: string): boolean {
  const norm = (value: string): string => {
    const trimmed =
      value.length > 1 && value.endsWith(sep) ? value.slice(0, -1) : value;
    return /^[A-Za-z]:/.test(trimmed)
      ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
      : trimmed;
  };
  return norm(a) === norm(b);
}

function extendsPathExactly(parent: string, child: string): boolean {
  return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function isStrictlyContained(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

async function readBoundedUtf8(
  handle: Awaited<ReturnType<typeof open>>,
  maxBytes: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = 64 * 1024;
  for (;;) {
    const remaining = maxBytes + 1 - total;
    const buffer = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) {
      throw importPathRefusal();
    }
    chunks.push(
      bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead),
    );
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function toPosixPath(value: string): string {
  return value.split(sep).join('/');
}

function importPathRefusal(
  cause?: unknown,
  message = 'Could not read the selected file.',
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: PLAN_ERROR_CODES.IMPORT_PATH,
      message,
      details: { reason: 'IMPORT_PATH' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

export interface CorePlanImportSources {
  resolveImportTarget(input: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly repoId: string;
    readonly relativePath: string;
  }): Promise<{
    readonly cwd: string;
    readonly containmentRoot?: string;
    readonly resolvedFilePath: string;
    readonly sourceRepoId: string | undefined;
    readonly guardEntry?: () => Promise<void>;
  }>;
  readonly isHostAbsolute?: (value: string) => boolean;
  readonly os: () => PlatformOperatingSystem;
}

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

export interface CorePlanWriteSources {
  admitKey(key: string): () => void;
}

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

export async function backUpTrackedPlansFile(
  dataRoot: string,
  projectId: string,
  file: string,
): Promise<void> {
  const copy = join(
    dataRoot,
    'backups',
    'tracked-plans',
    projectId,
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
}

export interface TrackedPlanWriter {
  create(params: PlanCreateParams): Promise<{ plan: PlanRecord }>;
  update(params: PlanUpdateParams): Promise<{ plan: PlanRecord | null }>;
  delete(params: PlanDeleteParams): Promise<{ deleted: boolean }>;
  recordWrite(
    params: PlanRecordWriteParams,
  ): Promise<{ plan: Record<string, unknown> | null }>;
  commentsSave(params: PlanCommentsSaveParams): Promise<PlanCommentsSaveResult>;
  commentsRefresh(
    params: PlanCommentsRefreshParams,
    cloud: SharedCommentsSource,
  ): Promise<{ plan: Record<string, unknown> | null; changed: boolean }>;
}

export interface SharedCommentsSource {
  pull: (remoteId: string, keep?: boolean) => Promise<SharedCommentsRead>;
  assertPushCustody: () => Promise<void>;
}

class PushAccountMoved extends Error {}

class CommentMergeUnsharing extends Error {}

export interface SharedCommentsRead {
  threads: unknown;
  order: number;
  assertCustody: () => Promise<void>;
}

let observations = 0;

export function nextCommentRefreshOrder(): number {
  return (observations += 1);
}

function parseThreads(value: unknown): PlanCommentThread[] | null {
  const parsed = PlanCommentThreadsSchema.safeParse(value);
  if (!parsed.success) return null;
  const ids = new Set(parsed.data.map(({ id }) => id));
  return ids.size === parsed.data.length ? parsed.data : null;
}

const SHARED_PLAN_READ_TIMEOUT_MS = 5_000;
const PREFETCH_TTL_MS = 30_000;
const PREFETCH_LIMIT = 64;
const MAX_COMMENT_PAGES = 16;

const cloudUnavailable = (): CanopyOperationError =>
  canopyUnavailableError(
    "Couldn't load the shared plan's comments. Try again.",
    { kind: 'never' },
  );

function appendCommentPage(
  threads: unknown[],
  body: unknown,
): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.commentThreads))
    throw cloudUnavailable();
  const page: unknown[] = body.commentThreads;
  if (
    page.length > MAX_PLAN_COMMENT_THREADS ||
    (threads.length && !page.length)
  )
    throw cloudUnavailable();
  if (body.continued === true) {
    const last = threads[threads.length - 1];
    const first = page[0];
    if (
      !isRecord(last) ||
      !isRecord(first) ||
      first.id !== last.id ||
      !Array.isArray(last.comments) ||
      !Array.isArray(first.comments) ||
      last.comments.length + first.comments.length >
        MAX_PLAN_COMMENTS_PER_THREAD
    )
      throw cloudUnavailable();
    last.comments = last.comments.concat(first.comments);
    threads.push(...page.slice(1));
  } else {
    threads.push(...page);
  }
  if (threads.length > MAX_PLAN_COMMENT_THREADS) throw cloudUnavailable();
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
  signal?: AbortSignal,
): Promise<{ threads: unknown[]; credentialGeneration: number }> {
  const threads: unknown[] = [];
  const seen = new Set<string>();
  const deadline = Date.now() + SHARED_PLAN_READ_TIMEOUT_MS;
  let cursor: string | undefined;
  let generation: number | undefined;
  for (;;) {
    if (signal?.aborted) throw cloudUnavailable();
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
      signal,
      requireValidated401: true,
    });
    if (signal?.aborted) throw cloudUnavailable();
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

export type PlanWriteAdmission = 'fence' | 'none';

export function createTrackedPlanWriter(options: {
  statePath: (scope: PlanScopeIds) => string;
  engineFor: (
    admission: PlanWriteAdmission,
    check?: () => Promise<void>,
  ) => PlanEngine;
  refreshes?: {
    observed: Map<string, number>;
    accepting: Map<string, Promise<void>>;
  };
  isUnsharing?: (scope: PlanScopeIds, planId: string) => boolean;
}): TrackedPlanWriter {
  const { statePath, engineFor, isUnsharing } = options;
  const { observed, accepting } = options.refreshes ?? {
    observed: new Map<string, number>(),
    accepting: new Map<string, Promise<void>>(),
  };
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
      let outcome: PlanCommentsSaveResult['outcome'] = 'applied';
      const { plan } = await mergeComments(scope, params.planId, (stored) => {
        outcome = 'applied';
        const threads = stored.commentThreads ?? [];
        const thread = threads.find(({ id }) => id === reply.threadId);
        if (!thread) {
          outcome = 'thread-missing';
          return null;
        }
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
      const key = `${statePath(scope)}\0${params.planId}`;
      let remote: unknown = params.commentThreads;
      let order = nextCommentRefreshOrder();
      let remoteId = params.remoteId;
      let check: (() => Promise<void>) | undefined;
      const pushed = remote !== undefined;
      if (!pushed) {
        const stored = await engineFor('none').get(scope, params.planId);
        const readable = toTrackedPlan(stored);
        if (!stored || !readable) return { plan: null, changed: false };
        remoteId = readable.share?.remoteId;
        if (!remoteId) return { plan: stored, changed: false };
        const read = await cloud.pull(remoteId, params.prefetch);
        if (params.prefetch) return { plan: stored, changed: false };
        ({ threads: remote, order } = read);
        check = read.assertCustody;
      } else {
        if (params.prefetch)
          throw canopyInvalidArgumentError('A prefetch carries no threads.');
        check = (): Promise<void> =>
          cloud.assertPushCustody().catch(() => {
            throw new PushAccountMoved();
          });
      }
      const threads = salvageCommentThreads(remote);
      if (!threads || !remoteId)
        throw pushed
          ? canopyInvalidArgumentError('Invalid comment threads or remoteId.')
          : cloudUnavailable();
      const incoming = threads.map(toLocalThread);
      const gatedCheck = async (): Promise<void> => {
        if (isUnsharing?.(scope, params.planId) === true) {
          throw new CommentMergeUnsharing();
        }
        await check?.();
        if (isUnsharing?.(scope, params.planId) === true) {
          throw new CommentMergeUnsharing();
        }
      };
      const run = (accepting.get(key) ?? Promise.resolve()).then(async () => {
        let accepted = false;
        const result = await mergeComments(
          scope,
          params.planId,
          (stored) => {
            accepted =
              order > (observed.get(key) ?? 0) &&
              isUnsharing?.(scope, params.planId) !== true &&
              stored.share?.remoteId === remoteId;
            if (!accepted) return null;
            const merged = mergeRemoteCommentThreads(
              stored.commentThreads ?? [],
              incoming,
            );
            const next =
              reevaluateCommentAnchors(merged, stored.content) ?? merged;
            return JSON.stringify(stored.commentThreads ?? []) ===
              JSON.stringify(next)
              ? null
              : { commentThreads: next };
          },
          gatedCheck,
        ).catch(async (error: unknown) => {
          if (
            !(error instanceof PushAccountMoved) &&
            !(error instanceof CommentMergeUnsharing)
          )
            throw error;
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

  async function mergeComments(
    scope: PlanScopeIds,
    planId: string,
    merge: (
      plan: TrackedPlanData,
    ) => { commentThreads: PlanCommentThread[]; updatedAt?: string } | null,
    check?: () => Promise<void>,
  ): Promise<{ plan: Record<string, unknown> | null; changed: boolean }> {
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

export function createCorePlanReadModule(options: {
  dataRoot: string;
  writes?: CorePlanWriteSources;
  importSources?: CorePlanImportSources;
  windowsFs?: () => ConfinedWindowReader;
  sharedPlans?: {
    requests: CloudAccountRequestPort;
    apiPrefix: string;
    prefetchLimit?: number;
  };
  shareSources?: CorePlanShareSources;
  diagramHost?: DaemonPlanDiagramHost;
  onDispose?: (dispose: () => Promise<void>) => void;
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
  const fileSync = createPlanFileSync(engine, supportedScope);
  const queries = {
    'core.plan.file.check': fileSync.check,
    'core.plan.list': async ({
      scope,
    }: {
      scope: PlanScopeIds;
    }): Promise<{ plans: PlanRecord[]; skipped?: number }> => {
      validateId(scope.projectId, 'projectId');
      validateId(scope.worktreeId, 'worktreeId');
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
    ...CORE_PLAN_FILE_QUERY_DEFINITIONS,
    'core.plan.get': CORE_PLAN_QUERY_DEFINITIONS['core.plan.get'],
  };
  if (!writes)
    return defineRuntimeModule({
      name: 'core.plan.read',
      plane: 'core',
      definitions: {
        queries: definitions,
        instructions: {},
        streams: CORE_PLAN_FILE_STREAM_DEFINITIONS,
      },
      handlers: { queries, instructions: {}, streams: fileSync.streams },
    });

  const backedUp = new Set<string>();
  async function backUp(scope: PlanScopeIds): Promise<void> {
    const file = statePath(scope);
    if (backedUp.has(file)) return;
    await backUpTrackedPlansFile(options.dataRoot, scope.projectId, file);
    backedUp.add(file);
  }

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
  let shareCoordinator: SharedPlanSyncCoordinator | undefined;
  const writer = (
    context: CanopyHandlerContext,
    refreshStage?: string,
  ): TrackedPlanWriter =>
    createTrackedPlanWriter({
      statePath,
      engineFor: (admission, check) =>
        engineFor(context, admission, check, refreshStage),
      refreshes,
      isUnsharing: (scope, planId) =>
        shareCoordinator?.isUnsharing(scope, planId) === true,
    });

  const sharedReads = new Map<string, Promise<SharedCommentsRead>>();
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
        prefetched.delete(key);
        prefetched.set(key, entry);
        const limit = shared.prefetchLimit ?? PREFETCH_LIMIT;
        for (const oldest of prefetched.keys()) {
          if (prefetched.size <= limit) break;
          prefetched.delete(oldest);
        }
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
  const imports = new KeyedOutcomes<{ plan: PlanRecord }>({
    reusedError: keyReused,
    forget,
  });
  const recordWrites = new KeyedOutcomes<{
    plan: Record<string, unknown> | null;
  }>({ reusedError: keyReused, forget, max: 64 });
  const commentSaves = new KeyedOutcomes<PlanCommentsSaveResult>({
    reusedError: keyReused,
    forget,
    max: 64,
  });
  const commentRefreshes = new KeyedOutcomes<{
    plan: Record<string, unknown> | null;
    changed: boolean;
  }>({ reusedError: keyReused, forget, max: 64 });
  const shares = new KeyedOutcomes<{ plan: Record<string, unknown> | null }>({
    reusedError: keyReused,
    forget,
    max: 64,
  });
  const unshares = new KeyedOutcomes<{ plan: Record<string, unknown> | null }>({
    reusedError: keyReused,
    forget,
    max: 64,
  });
  const shareSyncs = new KeyedOutcomes<{ queued: boolean }>({
    reusedError: keyReused,
    forget,
    max: 64,
  });

  const writeScopeCheck = (scope: PlanScopeIds): PlanScopeIds => {
    validateId(scope.projectId, 'projectId');
    validateId(scope.worktreeId, 'worktreeId');
    assertWritable(scope.projectId);
    try {
      statePath(scope);
    } catch (cause) {
      throw unsupportedScope(cause);
    }
    return scope;
  };

  async function mergeOrderedRemoteComments(input: {
    readonly scope: PlanScopeIds;
    readonly planId: string;
    readonly remoteId: string;
    readonly remoteThreads: unknown;
    readonly order: number;
    readonly fenceHeld?: boolean;
    readonly assertCustody: () => Promise<void>;
  }): Promise<{ plan: StoredPlan | null; changed: boolean }> {
    const salvaged = salvageCommentThreads(input.remoteThreads);
    if (!salvaged) return { plan: null, changed: false };
    const incoming = salvaged.map(toLocalThread);
    const key = `${statePath(input.scope)}\0${input.planId}`;
    const bgEngine = createPlanEngine({
      statePath,
      onContentChange: withContentDerivedFields,
      admit: async (targetScope) => {
        let release = (): void => undefined;
        if (writes && !input.fenceHeld) {
          try {
            release = writes.admitKey(
              worktreeDataFenceKey(
                targetScope.projectId,
                targetScope.worktreeId,
              ),
            );
          } catch (cause) {
            throw admissionRefusal(cause);
          }
        }
        try {
          await backUp(targetScope);
          if (shareCoordinator?.isUnsharing(targetScope, input.planId)) {
            throw new CommentMergeUnsharing();
          }
          await input.assertCustody();
          if (shareCoordinator?.isUnsharing(targetScope, input.planId)) {
            throw new CommentMergeUnsharing();
          }
        } catch (error) {
          release();
          throw error;
        }
        return release;
      },
    });
    const run = (refreshes.accepting.get(key) ?? Promise.resolve()).then(
      async (): Promise<{ plan: StoredPlan | null; changed: boolean }> => {
        let accepted = false;
        try {
          for (let attempt = 1; ; attempt += 1) {
            const stored = await bgEngine.get(input.scope, input.planId);
            const tracked = toTrackedPlan(stored);
            if (!stored || !tracked) return { plan: null, changed: false };
            accepted =
              input.order > (refreshes.observed.get(key) ?? 0) &&
              shareCoordinator?.isUnsharing(input.scope, input.planId) !==
                true &&
              tracked.share?.remoteId === input.remoteId;
            if (!accepted) return { plan: stored, changed: false };
            const existing = tracked.commentThreads ?? [];
            const merged =
              reevaluateCommentAnchors(
                mergeRemoteCommentThreads(existing, incoming),
                tracked.content,
              ) ?? [];
            if (JSON.stringify(merged) === JSON.stringify(existing)) {
              refreshes.observed.set(key, input.order);
              return { plan: stored, changed: false };
            }
            try {
              const written = await bgEngine.replace(
                input.scope,
                input.planId,
                storedPlanHash(stored),
                { ...stored, commentThreads: merged },
              );
              refreshes.observed.set(key, input.order);
              return { plan: written, changed: written !== null };
            } catch (error) {
              if (error instanceof CommentMergeUnsharing) {
                accepted = false;
                return {
                  plan: await engine.get(input.scope, input.planId),
                  changed: false,
                };
              }
              if (
                attempt >= 3 ||
                !(error instanceof CanopyOperationError) ||
                error.payload.code !== PLAN_ERROR_CODES.REVISION_CONFLICT
              ) {
                throw error;
              }
            }
          }
        } catch (error) {
          if (error instanceof CommentMergeUnsharing) {
            return {
              plan: await engine.get(input.scope, input.planId),
              changed: false,
            };
          }
          throw error;
        }
      },
    );
    const tail = run.then(noop, noop);
    refreshes.accepting.set(key, tail);
    void tail.then(() => {
      if (refreshes.accepting.get(key) === tail)
        refreshes.accepting.delete(key);
    });
    return run;
  }

  if (options.shareSources) {
    const coordinator = createSharedPlanSyncCoordinator({
      sources: options.shareSources,
      readPlan: (scope, planId) => engine.get(scope, planId),
      engineFor: (check, engineOptions) =>
        createPlanEngine({
          statePath,
          onContentChange: withContentDerivedFields,
          admit: async (scope) => {
            let release = (): void => undefined;
            if (writes && !engineOptions?.fenceHeld) {
              try {
                release = writes.admitKey(
                  worktreeDataFenceKey(scope.projectId, scope.worktreeId),
                );
              } catch (cause) {
                throw admissionRefusal(cause);
              }
            }
            try {
              await backUp(scope);
              await check?.();
            } catch (error) {
              release();
              throw error;
            }
            return release;
          },
        }),
      admitFence: writes
        ? (scope): (() => void) => {
            try {
              return writes.admitKey(
                worktreeDataFenceKey(scope.projectId, scope.worktreeId),
              );
            } catch (cause) {
              throw admissionRefusal(cause);
            }
          }
        : undefined,
      nextCommentRefreshOrder,
      drainCommentRefreshes: async (scope, planId): Promise<void> => {
        const key = `${statePath(scope)}\0${planId}`;
        while (refreshes.accepting.has(key)) {
          await refreshes.accepting.get(key);
        }
      },
      writeScope: writeScopeCheck,
      supportedScope,
      mergeRemoteComments: ({
        scope,
        planId,
        remoteId,
        commentThreads,
        order,
        fenceHeld,
        assertCustody,
      }) =>
        mergeOrderedRemoteComments({
          scope,
          planId,
          remoteId,
          remoteThreads: commentThreads,
          order: order ?? nextCommentRefreshOrder(),
          fenceHeld,
          assertCustody,
        }),
      ...(options.sharedPlans
        ? {
            pullLatestComments: async (
              scope,
              planId,
              expectedAccountId,
              expectedCredentialGeneration,
              signal,
            ): Promise<{
              plan: StoredPlan | null;
              changed: boolean;
              remoteThreads?: unknown;
            }> => {
              const shared = options.sharedPlans;
              if (!shared || signal?.aborted) {
                return { plan: null, changed: false };
              }
              const current = toTrackedPlan(await engine.get(scope, planId));
              if (signal?.aborted) return { plan: null, changed: false };
              const remoteId = current?.share?.remoteId;
              if (!remoteId) return { plan: null, changed: false };
              const order = nextCommentRefreshOrder();
              const { threads, credentialGeneration } = await readCommentPages(
                shared.requests,
                `${shared.apiPrefix}/plans/${encodeURIComponent(remoteId)}?view=comments`,
                expectedAccountId,
                signal,
              );
              if (
                signal?.aborted ||
                credentialGeneration !== expectedCredentialGeneration
              ) {
                throw cloudUnavailable();
              }
              const merged = await mergeOrderedRemoteComments({
                scope,
                planId,
                remoteId,
                remoteThreads: threads,
                order,
                assertCustody: async () => {
                  if (signal?.aborted) throw cloudUnavailable();
                  const now = await shared.requests.current();
                  if (
                    signal?.aborted ||
                    now.kind !== 'ready' ||
                    now.accountId !== expectedAccountId ||
                    now.credentialGeneration !== credentialGeneration
                  ) {
                    throw cloudUnavailable();
                  }
                },
              });
              return { ...merged, remoteThreads: threads };
            },
          }
        : {}),
    });
    shareCoordinator = coordinator;
    options.onDispose?.(() => coordinator.dispose());
  }

  const shareUnavailableError = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'Canopy Cloud is not configured.',
      details: {
        cloudCode: 'cloud-not-configured',
        writeSent: false,
        stage: 'access',
      },
      retry: { kind: 'never' },
    });

  async function runImport(
    params: PlanImportParams,
    context: CanopyHandlerContext,
  ): Promise<{ plan: PlanRecord }> {
    const scope = writeScopeCheck(params.scope);
    await supportedScope(scope);
    const importSources = options.importSources;
    if (!importSources) {
      throw canopyUnavailableError(
        'Plan import is unavailable on this daemon.',
        { kind: 'never' },
      );
    }
    if (
      isAbsolute(params.path) ||
      importSources.isHostAbsolute?.(params.path) === true
    ) {
      throw importPathRefusal(
        undefined,
        'Plan import paths must be relative to the worktree.',
      );
    }
    let target: Awaited<
      ReturnType<CorePlanImportSources['resolveImportTarget']>
    >;
    try {
      target = await importSources.resolveImportTarget({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        repoId: params.repoId,
        relativePath: params.path,
      });
    } catch (cause) {
      if (cause instanceof CanopyOperationError) throw cause;
      throw importPathRefusal(cause);
    }
    if (!isImportablePlanFileName(basename(target.resolvedFilePath))) {
      throw importPathRefusal(
        undefined,
        'Only Markdown (.md) and plain text (.txt) plan documents can be imported.',
      );
    }
    if (target.guardEntry) {
      try {
        await target.guardEntry();
      } catch (cause) {
        if (cause instanceof CanopyOperationError) throw cause;
        throw importPathRefusal(cause);
      }
    }
    const relativeToCwd = relative(target.cwd, target.resolvedFilePath);
    if (!isStrictlyContained(target.cwd, target.resolvedFilePath)) {
      throw importPathRefusal(
        undefined,
        'Plan import path must stay inside the worktree.',
      );
    }
    let realContainmentRoot: string;
    let realCwd: string;
    let realFilePath: string;
    try {
      realContainmentRoot = await realpath(
        target.containmentRoot ?? target.cwd,
      );
      realCwd = await realpath(target.cwd);
      realFilePath = await realpath(target.resolvedFilePath);
    } catch (cause) {
      throw importPathRefusal(cause);
    }
    if (
      realCwd !== realContainmentRoot &&
      !isStrictlyContained(realContainmentRoot, realCwd)
    ) {
      throw importPathRefusal(
        undefined,
        'Plan import path must stay inside the worktree.',
      );
    }
    if (!isStrictlyContained(realCwd, realFilePath)) {
      throw importPathRefusal(
        undefined,
        'Plan import path must stay inside the worktree.',
      );
    }
    if (!isImportablePlanFileName(basename(realFilePath))) {
      throw importPathRefusal(
        undefined,
        'Only Markdown (.md) and plain text (.txt) plan documents can be imported.',
      );
    }
    let content: string;
    const os = importSources.os();
    if (os === 'win32' || options.windowsFs) {
      const configuredRoot = resolve(target.containmentRoot ?? target.cwd);
      if (
        !sameRootPath(configuredRoot, realContainmentRoot) ||
        !sameRootPath(resolve(target.cwd), realCwd)
      ) {
        throw importPathRefusal(
          undefined,
          "Plans can't be imported from a worktree reached through a link or junction.",
        );
      }
      const winSegments =
        isStrictlyContained(configuredRoot, resolve(target.resolvedFilePath)) &&
        isStrictlyContained(realContainmentRoot, realFilePath) &&
        extendsPathExactly(realContainmentRoot, realFilePath) &&
        extendsPathExactly(realCwd, realFilePath) &&
        (realCwd === realContainmentRoot ||
          extendsPathExactly(realContainmentRoot, realCwd))
          ? relative(realContainmentRoot, realFilePath)
              .split(sep)
              .filter(Boolean)
          : [];
      if (!options.windowsFs || winSegments.length === 0) {
        throw importPathRefusal(
          undefined,
          'Plan import path must stay inside the worktree.',
        );
      }
      const winRead = await options
        .windowsFs()
        .readWindow(
          realContainmentRoot,
          winSegments,
          MAX_IMPORT_PLAN_BYTES,
          'full',
        );
      if (
        winRead.state !== 'present' ||
        winRead.truncated ||
        winRead.bytes.byteLength > MAX_IMPORT_PLAN_BYTES
      ) {
        throw importPathRefusal(
          undefined,
          'Plan import path must stay inside the worktree.',
        );
      }
      return writer(context).create({
        scope,
        source: 'imported',
        content: Buffer.from(winRead.bytes).toString('utf8'),
        sourceFilePath: toPosixPath(relativeToCwd),
        ...(target.sourceRepoId ? { sourceRepoId: target.sourceRepoId } : {}),
        ...(params.initiationSource
          ? { initiationSource: params.initiationSource }
          : {}),
      });
    }
    let handle: FileHandle | undefined;
    try {
      handle = await openContainedPlanFile(os, realCwd, realFilePath);
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.size > BigInt(MAX_IMPORT_PLAN_BYTES)) {
        throw importPathRefusal();
      }
      const reachedContainmentRoot = await realpath(
        target.containmentRoot ?? target.cwd,
      );
      const reachedCwd = await realpath(target.cwd);
      const reachedFilePath = await realpath(target.resolvedFilePath);
      if (
        reachedContainmentRoot !== realContainmentRoot ||
        reachedCwd !== realCwd ||
        reachedFilePath !== realFilePath ||
        (reachedCwd !== reachedContainmentRoot &&
          !isStrictlyContained(reachedContainmentRoot, reachedCwd)) ||
        !isStrictlyContained(reachedCwd, reachedFilePath)
      ) {
        throw importPathRefusal(
          undefined,
          'Plan import path must stay inside the worktree.',
        );
      }
      const reachedSegments = relative(realCwd, realFilePath)
        .split(sep)
        .filter(Boolean);
      await verifyNoSymlinkComponents(realCwd, reachedSegments);
      const reached = await lstat(realFilePath, { bigint: true });
      if (
        reached.isSymbolicLink() ||
        !reached.isFile() ||
        opened.ino === 0n ||
        opened.dev !== reached.dev ||
        opened.ino !== reached.ino
      ) {
        throw importPathRefusal(
          undefined,
          'Plan import path must stay inside the worktree.',
        );
      }
      content = await readBoundedUtf8(handle, MAX_IMPORT_PLAN_BYTES);
    } catch (cause) {
      if (cause instanceof CanopyOperationError) throw cause;
      throw importPathRefusal(cause);
    } finally {
      await handle?.close().catch(() => undefined);
    }
    return writer(context).create({
      scope,
      source: 'imported',
      content,
      sourceFilePath: toPosixPath(relativeToCwd),
      ...(target.sourceRepoId ? { sourceRepoId: target.sourceRepoId } : {}),
      ...(params.initiationSource
        ? { initiationSource: params.initiationSource }
        : {}),
    });
  }

  const diagramHandler = options.diagramHost
    ? createDaemonPlanDiagramHandler({
        engine,
        assertSupportedScope: supportedScope,
        host: options.diagramHost,
      })
    : undefined;

  const baseInstructionDefinitions = {
    'core.plan.create': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.create'],
    'core.plan.update': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.update'],
    'core.plan.delete': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.delete'],
    'core.plan.import': CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.import'],
    'core.plan.record.write':
      CORE_PLAN_STORE_INSTRUCTION_DEFINITIONS['core.plan.record.write'],
    ...CORE_PLAN_COMMENT_INSTRUCTION_DEFINITIONS,
    ...CORE_PLAN_SHARE_INSTRUCTION_DEFINITIONS,
  };
  const baseInstructionHandlers: CanopyDispatcherInstructionHandlerMap<
    typeof baseInstructionDefinitions
  > = {
    'core.plan.create': (params, context) =>
      creates.run(context, params, () => writer(context).create(params)),
    'core.plan.update': (params, context) =>
      updates.run(context, params, async () => {
        const result = await writer(context).update(params);
        if (result.plan && shareCoordinator) {
          const latest = await engine.get(params.scope, result.plan.id);
          if (latest) shareCoordinator.onPlanMutated(latest);
        }
        return result;
      }),
    'core.plan.delete': (params, context) =>
      deletes.run(context, params, () => writer(context).delete(params)),
    'core.plan.import': (params, context) =>
      imports.run(context, params, () => runImport(params, context)),
    'core.plan.record.write': (params, context) =>
      recordWrites.run(context, params, async () => {
        const result = await writer(context).recordWrite(params);
        if (
          shareCoordinator &&
          (params.write.kind === 'diagram' ||
            params.write.kind === 'removeDataModelDiagram') &&
          result.plan &&
          isStoredPlan(result.plan)
        ) {
          shareCoordinator.onPlanMutated(result.plan);
        }
        return result;
      }),
    'core.plan.comments.save': (params, context) =>
      commentSaves.run(context, params, async () => {
        const result = await writer(context).commentsSave(params);
        if (
          shareCoordinator &&
          result.outcome === 'applied' &&
          result.plan &&
          isStoredPlan(result.plan)
        ) {
          shareCoordinator.onPlanMutated(result.plan);
        }
        return result;
      }),
    'core.plan.comments.refresh': (params, context) =>
      commentRefreshes.run(
        context,
        { ...params, account: context.metadata.expectedCloudAccountId },
        async () => {
          if (!params.prefetch && !params.commitToken)
            throw canopyInvalidArgumentError('A refresh needs a commit token.');
          if (
            shareCoordinator?.isUnsharing(params.scope, params.planId) === true
          ) {
            const stored = await engine.get(params.scope, params.planId);
            return { plan: stored, changed: false };
          }
          const stage =
            params.commitToken &&
            planRefreshStage(options.dataRoot, params.commitToken);
          return writer(context, stage).commentsRefresh(
            params,
            sourceFor(context),
          );
        },
      ),
    'core.plan.share': (params, context) =>
      shares.run(
        context,
        { ...params, account: context.metadata.expectedCloudAccountId },
        async () => {
          if (!shareCoordinator) throw shareUnavailableError();
          return shareCoordinator.share(params, context);
        },
      ),
    'core.plan.unshare': (params, context) =>
      unshares.run(
        context,
        { ...params, account: context.metadata.expectedCloudAccountId },
        async () => {
          if (!shareCoordinator) throw shareUnavailableError();
          return shareCoordinator.unshare(params, context);
        },
      ),
    'core.plan.share.sync': (params, context) =>
      shareSyncs.run(context, params, async () => {
        if (!shareCoordinator) return { queued: false };
        return shareCoordinator.queueSync(params.scope, params.planId);
      }),
  };
  const streams: CanopyDispatcherStreamHandlerMap<
    typeof CORE_PLAN_SHARE_STREAM_DEFINITIONS &
      typeof CORE_PLAN_FILE_STREAM_DEFINITIONS
  > = {
    ...fileSync.streams,
    'core.plan.share.events': (params, context, sink): Promise<() => void> => {
      if (context.signal.aborted || !shareCoordinator) {
        return Promise.resolve((): void => undefined);
      }
      let open = true;
      let unsubscribe: (() => void) | undefined;
      const cleanup = (): void => {
        open = false;
        context.signal.removeEventListener('abort', cleanup);
        unsubscribe?.();
        unsubscribe = undefined;
      };
      try {
        unsubscribe = shareCoordinator.subscribeEvents(
          (event: PlanShareEvent, cursor) => {
            if (!open) return;
            if (sink.emitAt(cursor, event) === null) {
              cleanup();
            }
          },
          params.cursor ?? null,
        );
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      if (!open) {
        cleanup();
        return Promise.resolve((): void => undefined);
      }
      context.signal.addEventListener('abort', cleanup, { once: true });
      return Promise.resolve(cleanup);
    },
  };

  if (diagramHandler) {
    return defineRuntimeModule({
      name: 'core.plan.read',
      plane: 'core',
      definitions: {
        queries: definitions,
        instructions: {
          ...baseInstructionDefinitions,
          'core.plan.diagram.generate':
            CORE_PLAN_INSTRUCTION_DEFINITIONS['core.plan.diagram.generate'],
        },
        streams: {
          ...CORE_PLAN_SHARE_STREAM_DEFINITIONS,
          ...CORE_PLAN_FILE_STREAM_DEFINITIONS,
        },
      },
      handlers: {
        queries,
        instructions: {
          ...baseInstructionHandlers,
          'core.plan.diagram.generate': diagramHandler,
        },
        streams,
      },
    });
  }

  return defineRuntimeModule({
    name: 'core.plan.read',
    plane: 'core',
    definitions: {
      queries: definitions,
      instructions: baseInstructionDefinitions,
      streams: {
        ...CORE_PLAN_SHARE_STREAM_DEFINITIONS,
        ...CORE_PLAN_FILE_STREAM_DEFINITIONS,
      },
    },
    handlers: {
      queries,
      instructions: baseInstructionHandlers,
      streams,
    },
  });
}
