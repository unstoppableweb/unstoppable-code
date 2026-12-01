// ---------------------------------------------------------------------------
// Best-effort automatic branch rename after a worktree's first turn
// (REG-3022 C8, D7). Server-only.
//
// A new worktree checks out a generated placeholder branch
// (`dormouse-1759900000000`). Once its root chat has a title from the model,
// the branch is renamed after what the task is about:
//
// 1. Request (`recordPendingBranchRename`, on the success path of the title
//    upgrade): only for the worktree's root chat, and only for a repository
//    whose branch is still the spec's generated name (no branch was chosen at
//    create, nothing renamed it since) and is not locked. The name comes from
//    the shared `DEFAULT_BRANCH_NAMING_SYSTEM_PROMPT` through the web model
//    gateway and the shared sanitizer, and is persisted as
//    `pendingBranchRename { name, titleGeneration, … }` under the project and
//    worktree locks. Nothing is sent to Core then: `git/branch` takes the
//    sandbox's EXCLUSIVE lease and answers busy while a turn runs.
// 2. Attempt (`attemptPendingBranchRename`, after the turn ends: the
//    turn-end runner in `cloud-turn-end-effects.ts`, and the usage-sync
//    cron's `renames` step as a backstop; only a request's first turn end
//    skips the backoff, FR-2): the
//    branch is sampled with `git/status` (`wake=false`), the dispatch is
//    recorded as the request's `inFlight` intent together with a `rename`
//    execution claim (the archive and recovery fence), and `git/branch` is
//    posted with
//    `{ repoId, expectedBranch, expectedHeadSha, name, onlyIfUnpublished }`,
//    `wake=false`, through the worktree's recorded git control session.
//
// Never: wake a sandbox, start a session (R56: no `ensureWorktreeGitSession`
// without wake consent; with no recorded session the request waits), mint a
// sandbox, hold a database lock across Core or model I/O, or throw into a
// turn. Each outcome:
// - RENAMED: the branch name is recorded and the upstream cleared (Core
//   unsets it); UNCHANGED records the name it already had.
// - SKIPPED_PUBLISHED: automatic naming is locked (`pushed`).
// - GIT_BRANCH_EXISTS: one retry with a 4-character suffix on a fresh key,
//   then the request is dropped.
// - Busy (`SANDBOX_LEASE_CONFLICT` and the other barriers) and transient
//   failures: counted, at most `BRANCH_RENAME_MAX_ATTEMPTS`, each on a fresh
//   key (a running turn's conflict spends the key).
// - The network gate (503) and a sleeping sandbox: pending, not counted.
// - An unknown outcome: reconciled from `git/status` before any new key.
// - A lost answer: the same key and body are sent again.
// - A branch someone changed by hand (status on another branch with no
//   rename in flight): automatic naming is locked (`user-renamed`).
//
// Lock order: project → worktree. Every write re-reads the record under the
// locks and applies only over the version this attempt read. The mapping of
// each Core answer to the request's next state, and those writes, live in
// `cloud-worktree-branch-rename-outcomes.ts`.
// ---------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import { stableStringify } from '@canopy/protocol/plans';
import { DEFAULT_BRANCH_NAMING_SYSTEM_PROMPT } from '@canopy/protocol/worktree-branch-names';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import type { CoreGitOperation } from '@/lib/agentic-core/types';
import { loggerFor } from '@/lib/logger';
import { GatewayLlmJson } from '@/lib/memory/llm';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  applyDispatchError,
  applyOperation,
  codeOf,
  countFailure,
  drop,
  lockAndDrop,
  markUnknown,
  NOT_NOW_CODES,
  readRecordLocked,
  recordRenamed,
  ROW_INCLUDE,
  withStored,
  write,
  writeRecordLocked,
  type CloudWorktreeBranchRenameCore,
  type CloudWorktreeBranchRenameDependencies,
  type RenameRepositoryRow,
  type RenameRun,
  type RenameSnapshot,
  type RenameWorktreeRow,
  type StepOutcome,
} from './cloud-worktree-branch-rename-outcomes';
import {
  BRANCH_RENAME_EXPIRY_MS,
  BRANCH_RENAME_HARD_CEILING_MS,
  BRANCH_RENAME_MAX_ATTEMPTS,
  branchRenameIdempotencyKey,
  branchRenameTarget,
  deriveBranchRenameName,
  newPendingBranchRename,
  pendingBranchRenameJson,
  readPendingBranchRename,
  type BranchRenameInFlightV1,
  type CloudWorktreePendingBranchRenameV1,
} from './cloud-worktree-branch-rename-record';
import { parseCloudWorktreeEffectiveSpec } from './cloud-worktree-effective-spec';
import { parseCloudWorktreeSpec } from './cloud-worktree-spec';
import {
  admitWorktreeExecutionClaimLocked,
  lockCloudWorktree,
  markWorktreeExecutionClaimDispatched,
  settleWorktreeExecutionClaim,
} from './cloud-worktree-store';

export type {
  CloudWorktreeBranchRenameCore,
  CloudWorktreeBranchRenameDependencies,
};

const log = loggerFor('cloud-worktree-branch-rename');

const NAMING_MODEL = 'anthropic/claude-haiku-4.5';
const NAMING_MAX_TOKENS = 64;
const NAMING_TIMEOUT_MS = 10_000;
/** The prompt the namer sees: enough to name a task, bounded. */
const NAMING_PROMPT_MAX_CHARS = 4_000;
const NAMING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['branchName'],
  properties: { branchName: { type: 'string' } },
} as const;

/** What one turn's end may spend on the rename. */
const TURN_END_BUDGET_MS = 20_000;
/** Core waits at most this long for the rename before it answers. */
const MAX_GIT_WAIT_MS = 10_000;
/** Read, reconcile, dispatch and one collision retry in one attempt. */
const MAX_STEPS = 4;

const SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/**
 * The shared branch-naming prompt through the web model gateway: one
 * request, no retries, the same small model as chat titles.
 */
export async function suggestBranchNameThroughGateway(
  prompt: string,
): Promise<string> {
  const llm = new GatewayLlmJson(
    {},
    {
      timeoutMs: NAMING_TIMEOUT_MS,
      maxRetries: 0,
      budget: { maxRequests: 1, usedRequests: 0 },
      typedErrors: true,
    },
  );
  const completion = await llm.complete<{ branchName: string }>({
    model: NAMING_MODEL,
    system: DEFAULT_BRANCH_NAMING_SYSTEM_PROMPT,
    user: `<task_description>${prompt}</task_description>`,
    schema: NAMING_SCHEMA,
    maxTokens: NAMING_MAX_TOKENS,
  });
  return completion.value.branchName;
}

function randomSuffix(): string {
  const bytes = randomBytes(4);
  let suffix = '';
  for (const byte of bytes) suffix += SUFFIX_ALPHABET[byte % 36];
  return suffix;
}

/**
 * The production wiring. The facade is resolved when a step first reaches
 * Core, inside its own error handling, so building the wiring never throws
 * (a request that needs no Core never reaches it).
 */
function defaultDependencies(): CloudWorktreeBranchRenameDependencies {
  return {
    get core(): CloudWorktreeBranchRenameCore {
      return getCoreFacade();
    },
    suggestBranchName: suggestBranchNameThroughGateway,
    now: () => new Date(),
    randomSuffix,
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** A branch named in the create request was the user's choice: never renamed. */
function branchChosenAtCreate(createRequest: unknown): boolean {
  if (!isRecord(createRequest)) return true;
  const checkout = createRequest.checkout;
  return (
    !isRecord(checkout) ||
    checkout.kind === 'existing-branch' ||
    checkout.branchName !== undefined
  );
}

/** The spec's generated branch for one repository; null when it was chosen. */
function generatedBranchOf(
  row: RenameWorktreeRow,
  repository: RenameRepositoryRow,
): string | null {
  if (branchChosenAtCreate(row.createRequest)) return null;
  const projectRepositoryId = repository.cloudWorkspaceRepository.externalId;
  if (row.effectiveSpec != null) {
    // A moved worktree (Task 5b): its rows are rebound to the destination,
    // which only the effective spec names. An added repository took the
    // worktree's branch at the combine; it was never generated for it.
    const mount = parseCloudWorktreeEffectiveSpec(
      row.effectiveSpec,
    )?.mounts.find(
      (candidate) =>
        candidate.workspaceRepositoryExternalId === projectRepositoryId,
    );
    return mount?.origin === 'source' && mount.checkout.kind === 'new-branch'
      ? mount.checkout.newBranch
      : null;
  }
  const spec = parseCloudWorktreeSpec(row.provisioningSpec);
  const mount = spec?.mounts.find(
    (candidate) =>
      candidate.workspaceRepositoryExternalId === projectRepositoryId,
  );
  return mount?.checkout.kind === 'new-branch'
    ? mount.checkout.newBranch
    : null;
}

/** Archived, purged, or in an archived or purged project. */
function retained(row: RenameWorktreeRow): boolean {
  return (
    row.purgedAt !== null ||
    row.archivedAt !== null ||
    row.state === 'ARCHIVED' ||
    row.cloudWorkspace.archivedAt !== null ||
    row.cloudWorkspace.purgedAt !== null
  );
}

/** A repository whose generated, unlocked branch may get a request. */
function requestable(
  row: RenameWorktreeRow,
  repository: RenameRepositoryRow,
): boolean {
  return (
    !retained(row) &&
    repository.branchNameLockedReason === null &&
    // A manual label edit leaves a durable cancellation even if inference
    // has not published a request yet. Rechecked under the locks below.
    repository.pendingBranchRename === null &&
    repository.branchName === generatedBranchOf(row, repository)
  );
}

// ---------------------------------------------------------------------------
// The request
// ---------------------------------------------------------------------------

/**
 * Records a bounded pending rename request for the root chat's worktree, on
 * the title upgrade's success path. Best effort: never throws.
 */
export async function recordPendingBranchRename(
  chatExternalId: string,
  prompt: string,
  titleGeneration: number,
  deps?: CloudWorktreeBranchRenameDependencies,
): Promise<void> {
  try {
    await recordRequest(
      deps ?? defaultDependencies(),
      chatExternalId,
      prompt,
      titleGeneration,
    );
  } catch (error) {
    log.warn('cloud worktree branch rename request failed', {
      chatExternalId,
      error: errorMessage(error),
    });
  }
}

async function recordRequest(
  deps: CloudWorktreeBranchRenameDependencies,
  chatExternalId: string,
  prompt: string,
  titleGeneration: number,
): Promise<void> {
  if (
    !isUuid(chatExternalId) ||
    prompt.trim().length === 0 ||
    !Number.isSafeInteger(titleGeneration) ||
    titleGeneration < 0
  ) {
    return;
  }
  const rootChatExternalId = chatExternalId.toLowerCase();
  const row = await prisma.cloudWorktree.findUnique({
    where: { rootChatExternalId },
    include: ROW_INCLUDE,
  });
  if (
    row === null ||
    !row.repositories.some((repository) => requestable(row, repository))
  ) {
    return;
  }
  // Model I/O, with no lock held.
  const name = deriveBranchRenameName(
    await deps.suggestBranchName(prompt.slice(0, NAMING_PROMPT_MAX_CHARS)),
  );
  if (name === null) return;
  const record = pendingBranchRenameJson(
    newPendingBranchRename({ name, titleGeneration, now: deps.now() }),
  );
  await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, row.cloudWorkspaceId);
    await lockCloudWorktree(tx, row.id, row.cloudWorkspaceId);
    const current = await tx.cloudWorktree.findUnique({
      where: { id: row.id },
      include: ROW_INCLUDE,
    });
    if (current === null || current.rootChatExternalId !== rootChatExternalId) {
      return;
    }
    for (const repository of current.repositories) {
      if (
        !requestable(current, repository) ||
        name === repository.branchName ||
        name === repository.baseBranch
      ) {
        continue;
      }
      await tx.cloudWorktreeRepository.updateMany({
        where: { id: repository.id, cloudWorktreeId: current.id },
        data: { pendingBranchRename: record },
      });
    }
  });
}

// ---------------------------------------------------------------------------
// The attempt
// ---------------------------------------------------------------------------

/**
 * Advances the pending renames of the worktree whose root chat this is,
 * after one of its turns ended. Rejects on an unexpected failure (a database
 * or worktree read), so the turn-end runner retries it once on the next
 * sweep; a rename's own Git outcomes are recorded on the request instead.
 */
export async function attemptPendingBranchRename(
  chatExternalId: string,
  injected?: CloudWorktreeBranchRenameDependencies,
): Promise<void> {
  const deps = injected ?? defaultDependencies();
  if (!isUuid(chatExternalId)) return;
  const row = await prisma.cloudWorktree.findUnique({
    where: { rootChatExternalId: chatExternalId.toLowerCase() },
    select: { id: true },
  });
  if (row === null) return;
  await advanceWorktreeBranchRenames(
    row.id,
    {
      deadlineMs: deps.now().getTime() + TURN_END_BUDGET_MS,
      ignoreBackoff: true,
    },
    deps,
  );
}

/**
 * The cron's entry point (and the turn end's): advances every pending rename
 * of one worktree until `deadlineMs`. Throws only for an unexpected database
 * failure, which the sweep logs and counts.
 */
export async function advanceWorktreeBranchRenames(
  worktreeId: number,
  options: { readonly deadlineMs: number; readonly ignoreBackoff?: boolean },
  deps: CloudWorktreeBranchRenameDependencies = defaultDependencies(),
): Promise<{ readonly kind: string }> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    include: ROW_INCLUDE,
  });
  const pending =
    row?.repositories.filter(
      (repository) => repository.pendingBranchRename !== null,
    ) ?? [];
  const run: RenameRun = {
    deps,
    deadlineMs: options.deadlineMs,
    ignoreBackoff: options.ignoreBackoff === true,
    busyWaited: new Set<number>(),
  };
  let kind: StepOutcome = 'idle';
  for (const repository of pending) {
    kind = await advanceRepository(run, worktreeId, repository.id);
  }
  return { kind };
}

async function advanceRepository(
  run: RenameRun,
  worktreeId: number,
  repositoryId: number,
): Promise<StepOutcome> {
  for (let step = 0; step < MAX_STEPS; step += 1) {
    if (run.deps.now().getTime() >= run.deadlineMs) return 'pending';
    const snapshot = await readSnapshot(worktreeId, repositoryId);
    if (snapshot === null) return 'idle';
    const outcome = await stepOnce(run, snapshot);
    if (outcome !== 'continue') return outcome;
  }
  return 'pending';
}

async function readSnapshot(
  worktreeId: number,
  repositoryId: number,
): Promise<RenameSnapshot | null> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    include: ROW_INCLUDE,
  });
  const repository = row?.repositories.find(
    (candidate) => candidate.id === repositoryId,
  );
  if (row === null || repository === undefined) return null;
  const account = await prisma.cloudAccount.findUnique({
    where: { id: row.cloudWorkspace.accountId },
    select: { coreContextAccountId: true },
  });
  if (account === null || account.coreContextAccountId === '') return null;
  return {
    worktreeId,
    workspaceId: row.cloudWorkspaceId,
    userId: row.cloudWorkspace.account.userId,
    coreAccountId: account.coreContextAccountId,
    row,
    repository,
    record: readPendingBranchRename(repository.pendingBranchRename),
    expected: stableStringify(repository.pendingBranchRename),
  };
}

/**
 * The worktree's recorded git control session on its current sandbox, or
 * null (R56: never started here; the request waits for one).
 */
function recordedSession(
  snapshot: RenameSnapshot,
): { readonly sessionId: string; readonly sandboxId: string } | null {
  const { gitCoreSessionId, coreSandboxId } = snapshot.row;
  return gitCoreSessionId === null || coreSandboxId === null
    ? null
    : { sessionId: gitCoreSessionId, sandboxId: coreSandboxId };
}

/** Not now: provisioning, archive, recovery, a combine, or nothing to address yet. */
function notExecutable(snapshot: RenameSnapshot): boolean {
  const { row, repository } = snapshot;
  return (
    row.state !== 'READY' ||
    // Add repository: waits for the combine (never counted as a failure).
    row.activeCombineId != null ||
    row.recoveryProgress !== null ||
    row.sandboxRecoveryNeededAt !== null ||
    repository.coreRepoId === null ||
    recordedSession(snapshot) === null
  );
}

async function stepOnce(
  run: RenameRun,
  snapshot: RenameSnapshot,
): Promise<StepOutcome> {
  const { record } = snapshot;
  if (record === null) return 'idle';
  if (record === 'unreadable') return drop(run, snapshot, 'unreadable');
  if (retained(snapshot.row)) return drop(run, snapshot, 'retained');
  const ended = endedReason(run, snapshot, record);
  if (ended !== null && record.inFlight === null) {
    return drop(run, snapshot, ended);
  }
  if (notExecutable(snapshot)) return waitOrEnd(run, snapshot, record, ended);
  if (record.inFlight !== null) {
    // An ended request whose dispatch may have run is read back once from
    // git/status, never sent again; that read decides how it ends.
    return ended === null
      ? reconcileInFlight(run, snapshot, record, record.inFlight)
      : reconcileFromStatus(run, snapshot, record, record.inFlight, ended);
  }
  // A turn end skips the backoff once per request (FR-2): repeated finish
  // frames of a turn (every viewer's stream, a reload) wait for it.
  const firstTurnEnd = run.ignoreBackoff && !record.turnEndAttempted;
  if (
    !firstTurnEnd &&
    Date.parse(record.nextAttemptAt) > run.deps.now().getTime()
  ) {
    return 'not-due';
  }
  return startFresh(
    run,
    snapshot,
    run.ignoreBackoff ? { ...record, turnEndAttempted: true } : record,
  );
}

/**
 * "Not now" for a request, except an ended one past the hard ceiling: a
 * sandbox asleep that long never gives its final read, so the request ends
 * without it (it would otherwise stay selected, and block a new request and
 * the observed-change lock). The next verification records what landed.
 */
async function waitOrEnd(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  ended: string | null,
): Promise<StepOutcome> {
  const age = run.deps.now().getTime() - Date.parse(record.requestedAt);
  return ended !== null && age > BRANCH_RENAME_HARD_CEILING_MS
    ? drop(run, snapshot, `${ended}:unreconciled`)
    : 'waiting';
}

/**
 * Why a request ends now, or null. With a dispatch in flight only its expiry
 * and its exhausted attempts end it (after a final git/status read); a
 * cancel is reconciled like any in-flight dispatch.
 */
function endedReason(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
): string | null {
  const { repository } = snapshot;
  if (
    run.deps.now().getTime() - Date.parse(record.requestedAt) >
    BRANCH_RENAME_EXPIRY_MS
  ) {
    return 'expired';
  }
  if (record.attempts >= BRANCH_RENAME_MAX_ATTEMPTS) return 'exhausted';
  if (record.inFlight !== null) return null;
  if (record.cancelled) return 'cancelled';
  if (
    repository.branchNameLockedReason !== null ||
    repository.branchName !== generatedBranchOf(snapshot.row, repository)
  ) {
    return 'not-generated';
  }
  return null;
}

async function startFresh(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
): Promise<StepOutcome> {
  const { repository } = snapshot;
  const target = branchRenameTarget(record);
  if (target === null) return drop(run, snapshot, 'invalid-name');
  const sample = await readBranch(run, snapshot);
  switch (sample.kind) {
    case 'asleep':
      return 'waiting';
    case 'failed':
      return countFailure(run, snapshot, record, sample.code, 'unused');
    case 'read':
      break;
  }
  if (sample.branch === target) {
    return recordRenamed(run, snapshot, record, target, false);
  }
  if (sample.branch !== repository.branchName) {
    return lockAndDrop(run, snapshot, record, 'user-renamed', sample.branch);
  }
  const session = recordedSession(snapshot);
  if (session === null || repository.coreRepoId === null) return 'waiting';
  return dispatch(run, snapshot, record, {
    key: branchRenameIdempotencyKey(
      repository.externalId,
      record.titleGeneration,
      record.sequence,
    ),
    name: target,
    expectedBranch: sample.branch,
    expectedHeadSha: sample.headSha,
    repoId: repository.coreRepoId,
    sandboxId: session.sandboxId,
    sessionId: session.sessionId,
    operationId: null,
    outcomeUnknown: false,
    recordedAt: run.deps.now().toISOString(),
  });
}

/**
 * A dispatch recorded earlier: an unknown outcome (or one on a sandbox the
 * worktree no longer uses, or cancelled before its answer was saved) is read
 * back from `git/status`; a known operation is polled; a lost answer is sent
 * again with the same key and body.
 */
async function reconcileInFlight(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
): Promise<StepOutcome> {
  if (
    inFlight.outcomeUnknown ||
    inFlight.sandboxId !== snapshot.row.coreSandboxId ||
    (record.cancelled && inFlight.operationId === null)
  ) {
    return reconcileFromStatus(run, snapshot, record, inFlight);
  }
  if (inFlight.operationId !== null) {
    return pollOperation(run, snapshot, record, inFlight, inFlight.operationId);
  }
  return dispatch(run, snapshot, record, inFlight);
}

/**
 * Reads back what a dispatch did. `ended` (expired, exhausted) makes it the
 * request's final read: whatever it shows ends the request, and a read that
 * fails ends it too; nothing is ever sent again.
 */
async function reconcileFromStatus(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
  ended: string | null = null,
): Promise<StepOutcome> {
  const sample = await readBranch(run, snapshot);
  if (sample.kind === 'asleep') return waitOrEnd(run, snapshot, record, ended);
  if (sample.kind === 'failed') {
    return ended === null
      ? countFailure(run, snapshot, record, sample.code, 'kept')
      : drop(run, snapshot, `${ended}:${sample.code}`);
  }
  if (sample.branch === inFlight.name) {
    return recordRenamed(run, snapshot, record, inFlight.name, true);
  }
  if (sample.branch !== inFlight.expectedBranch) {
    return lockAndDrop(run, snapshot, record, 'user-renamed', sample.branch);
  }
  // Nothing was renamed: the spent key is left behind.
  if (ended !== null) return drop(run, snapshot, ended);
  if (record.cancelled) return drop(run, snapshot, 'cancelled');
  return write(run, snapshot, {
    record: { ...record, inFlight: null, sequence: record.sequence + 1 },
    outcome: 'continue',
  });
}

async function pollOperation(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
  operationId: string,
): Promise<StepOutcome> {
  let operation: CoreGitOperation;
  try {
    operation = await run.deps.core.getSessionGitOperation(
      snapshot.coreAccountId,
      inFlight.sessionId,
      operationId,
      { key: 'cloud', repoId: inFlight.repoId },
    );
  } catch (error) {
    if (error instanceof CoreApiError && error.status === 404) {
      // Core holds no such operation: read the branch back now.
      return markUnknown(
        run,
        snapshot,
        record,
        inFlight,
        operationId,
        'NOT_FOUND',
        'continue',
      );
    }
    return countFailure(run, snapshot, record, codeOf(error), 'kept');
  }
  return applyOperation(run, snapshot, record, inFlight, operation);
}

// ---------------------------------------------------------------------------
// Core I/O
// ---------------------------------------------------------------------------

type BranchSample =
  | {
      readonly kind: 'read';
      readonly branch: string;
      readonly headSha: string;
    }
  | { readonly kind: 'asleep' }
  | { readonly kind: 'failed'; readonly code: string };

/** The repository's entry of a status sample, as the rename reads it. */
function sampleOf(
  status: Awaited<
    ReturnType<CloudWorktreeBranchRenameCore['getSessionGitStatus']>
  >,
  sandboxId: string,
  repoId: string,
): BranchSample {
  if (status.sandboxId !== sandboxId) {
    return { kind: 'failed', code: 'GIT_SESSION_SANDBOX_MISMATCH' };
  }
  const entry = status.repositories.find(
    (candidate) => candidate.repoId === repoId,
  );
  if (entry === undefined) {
    return { kind: 'failed', code: 'GIT_REPOSITORY_NOT_FOUND' };
  }
  if (entry.state === 'ERROR') {
    return NOT_NOW_CODES.has(entry.error.code)
      ? { kind: 'asleep' }
      : { kind: 'failed', code: entry.error.code.slice(0, 64) };
  }
  if (entry.branch === null) {
    return { kind: 'failed', code: 'GIT_HEAD_DETACHED' };
  }
  if (entry.headSha === null) {
    return { kind: 'failed', code: 'GIT_HEAD_UNBORN' };
  }
  return { kind: 'read', branch: entry.branch, headSha: entry.headSha };
}

/**
 * One `git/status` sample of the repository through the recorded session,
 * never waking (a READONLY lease: it never blocks a turn), aborted at the
 * attempt's deadline (a read cut off there is "not now", not a failure).
 */
async function readBranch(
  run: RenameRun,
  snapshot: RenameSnapshot,
): Promise<BranchSample> {
  const session = recordedSession(snapshot);
  const repoId = snapshot.repository.coreRepoId;
  if (session === null || repoId === null) return { kind: 'asleep' };
  const left = run.deadlineMs - run.deps.now().getTime();
  try {
    const status = await run.deps.core.getSessionGitStatus(
      snapshot.coreAccountId,
      session.sessionId,
      { key: 'cloud', wake: false, repoId },
      // A share of the sweep's deadline can be fractional; the timer takes
      // whole milliseconds only (it throws on anything else).
      { signal: AbortSignal.timeout(Math.max(1, Math.floor(left))) },
    );
    return sampleOf(status, session.sandboxId, repoId);
  } catch (error) {
    const code = codeOf(error);
    return NOT_NOW_CODES.has(code) || run.deps.now().getTime() >= run.deadlineMs
      ? { kind: 'asleep' }
      : { kind: 'failed', code };
  }
}

type DispatchResult =
  | { readonly kind: 'stale' }
  | { readonly kind: 'fenced'; readonly reason: string }
  | {
      readonly kind: 'answered';
      readonly record: CloudWorktreePendingBranchRenameV1;
      readonly operation: CoreGitOperation;
    }
  | {
      readonly kind: 'error';
      readonly record: CloudWorktreePendingBranchRenameV1;
      readonly error: unknown;
    };

/**
 * The one Core mutation. Under the project and worktree locks, the record is
 * re-checked, a `rename` execution claim is admitted against the worktree's
 * current sandbox and lifecycle (the archive and recovery fence: refused
 * while either runs, and waited for by an archive), and the intent is
 * recorded, all in one transaction, before Core is called. The claim is
 * settled after the answer.
 */
async function dispatchRename(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
): Promise<DispatchResult> {
  const next: CloudWorktreePendingBranchRenameV1 = { ...record, inFlight };
  const admission = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, snapshot.workspaceId);
    await lockCloudWorktree(tx, snapshot.worktreeId, snapshot.workspaceId);
    if (!(await readRecordLocked(tx, snapshot))) {
      return { kind: 'stale' } as const;
    }
    const claim = await admitWorktreeExecutionClaimLocked(tx, {
      userId: snapshot.userId,
      worktreeId: snapshot.worktreeId,
      kind: 'rename',
      sandboxId: inFlight.sandboxId,
      // The lifecycle the sample was read under: an archive started and
      // cancelled since moved it, and the attempt samples again.
      lifecycleRevision: snapshot.row.lifecycleRevision,
      idempotencyKey: inFlight.key,
      now: run.deps.now(),
    });
    if (claim.kind === 'refused') {
      return { kind: 'fenced', reason: claim.reason } as const;
    }
    await writeRecordLocked(tx, snapshot, next);
    return {
      kind: 'admitted',
      claimId: claim.claim.id,
      owned: claim.kind === 'admitted',
    } as const;
  });
  if (admission.kind !== 'admitted') return admission;
  try {
    if (
      !(await markWorktreeExecutionClaimDispatched(
        snapshot.worktreeId,
        admission.claimId,
        run.deps.now(),
      ))
    ) {
      // Reaped by an archive fence before Core was called: nothing was sent.
      return { kind: 'fenced', reason: 'claim-reaped' };
    }
    const operation = await run.deps.core.postSessionGitBranchRename(
      snapshot.coreAccountId,
      inFlight.sessionId,
      inFlight.key,
      {
        repoId: inFlight.repoId,
        expectedBranch: inFlight.expectedBranch,
        expectedHeadSha: inFlight.expectedHeadSha,
        name: inFlight.name,
        onlyIfUnpublished: true,
      },
      { wake: false, waitMs: gitWaitMs(run) },
    );
    return { kind: 'answered', record: next, operation };
  } catch (error) {
    return { kind: 'error', record: next, error };
  } finally {
    if (admission.owned) await settleClaim(snapshot, admission.claimId);
  }
}

/** Core's wait for the answer: whole milliseconds, 0 to `MAX_GIT_WAIT_MS`. */
function gitWaitMs(run: RenameRun): number {
  const left = run.deadlineMs - run.deps.now().getTime() - 1_000;
  return Math.max(0, Math.min(MAX_GIT_WAIT_MS, Math.floor(left)));
}

async function settleClaim(
  snapshot: RenameSnapshot,
  claimId: string,
): Promise<void> {
  try {
    await settleWorktreeExecutionClaim(snapshot.worktreeId, claimId);
  } catch (error) {
    // The archive's reaper settles what this could not.
    log.warn('cloud worktree branch rename claim was not settled', {
      worktreeId: snapshot.worktreeId,
      claimId,
      error: errorMessage(error),
    });
  }
}

async function dispatch(
  run: RenameRun,
  snapshot: RenameSnapshot,
  record: CloudWorktreePendingBranchRenameV1,
  inFlight: BranchRenameInFlightV1,
): Promise<StepOutcome> {
  const sent = await dispatchRename(run, snapshot, record, inFlight);
  switch (sent.kind) {
    case 'stale':
      return 'continue';
    case 'fenced':
      log.info('cloud worktree branch rename waits for its worktree', {
        worktreeId: snapshot.worktreeId,
        reason: sent.reason,
      });
      // A moved lifecycle or sandbox: sample again; any other fence waits.
      return sent.reason === 'stale-lifecycle' ||
        sent.reason === 'stale-sandbox'
        ? 'continue'
        : 'waiting';
    case 'answered':
      return applyOperation(
        run,
        withStored(snapshot, sent.record),
        sent.record,
        inFlight,
        sent.operation,
      );
    case 'error':
      return applyDispatchError(
        run,
        withStored(snapshot, sent.record),
        sent.record,
        sent.error,
      );
  }
}
