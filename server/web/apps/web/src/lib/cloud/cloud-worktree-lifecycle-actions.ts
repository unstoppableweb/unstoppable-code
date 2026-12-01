// ---------------------------------------------------------------------------
// Cloud worktrees: the lifecycle and recover actions the routes apply
// (REG-3022 C6). Server-only.
//
// The routes stay thin: they check the session, the request shape, the
// trash gate and the same-origin wake proof, then call one function here and
// serialize what it answers (`cloud-worktree-route.ts`). This module composes
// the worktree service's entry points:
//
// - C1 `setCloudWorktreeLifecycle`: restore, archived <-> deleted, purge, and
//   the explicit cancel of an unfinished setup;
// - C2 `archiveCloudWorktree` / `chooseCloudWorktreeArchive`: the archive job
//   of a READY worktree and the user's choices on its block;
// - C3 `recoverCloudWorktree` / `chooseCloudWorktreeRecovery` /
//   `verifyCloudWorktreeSandbox`: the explicit rebuild and the verification.
//
// Two rules live here:
//
// - **Which path an archive takes.** A live READY or ARCHIVING worktree is
//   archived by its job; anything else (a restored worktree whose VM is still
//   ARCHIVED, a deleted one, an unfinished setup) is a lifecycle change, which
//   answers the typed refusal for what it cannot do. Both services re-check
//   under their locks, so the unlocked read only picks the path.
// - **Whether an answer is pending.** Derived from the worktree the answer
//   carries, never from a job's outcome alone (`jobRunning`), for every
//   action. A job outcome of `superseded` (another worker took the job, or
//   another actor ended it) is pending only while the worktree still shows
//   the job running. An archive or a rebuild this request started or
//   advanced that another actor cancelled meanwhile (the worktree is READY
//   again, or still needs its recovery with none running) is the coded
//   `cloud-worktree-changed` (409), never a 202 with a settled worktree. A
//   cancel is pending until its job is gone.
//
// Waking (an archive's wake consent, which its job gates, the `wake` choice,
// a waking verification) is the same paid boundary as a billable mint
// (`assertWorktreeComputeFundable`: the work owner, then the balance), for
// the project's owner, before any Core call, and after the refusals that cost
// nothing (FF-5): a stale revision or attempt, a choice the block no longer
// offers, a rebuild in progress, a verification the row alone skips. A stale
// request from an empty wallet is the typed refusal, never a 402. A
// verification another job keeps from running answers
// `cloud-worktree-recovery-in-progress` (503 with `Retry-After`): nothing was
// verified.
// ---------------------------------------------------------------------------

import { CloudNotFoundError } from './cloud-errors';
import type { CloudWorktreeDto } from './cloud-worktree-contracts';
import {
  CloudWorktreeError,
  cloudWorktreeChanged,
} from './cloud-worktree-errors';
import { assertWorktreeComputeFundable } from './cloud-worktree-funding';
import type {
  CloudWorktreeLifecycleAction,
  CloudWorktreeRecoverAction,
} from './cloud-worktree-lifecycle-contracts';
import {
  readOwnedWorktreeRow,
  type OwnedWorktreeRow,
} from './cloud-worktree-store';
import {
  archiveCloudWorktree,
  continueCloudWorktreeArchive,
  chooseCloudWorktreeArchive,
  chooseCloudWorktreeRecovery,
  getCloudWorktree,
  recoverCloudWorktree,
  setCloudWorktreeLifecycle,
  verifyCloudWorktreeSandbox,
  type CloudWorktreeArchiveChoice,
  type CloudWorktreeVerification,
} from './cloud-worktrees';
import { verificationSkipOf } from './cloud-worktree-verification';

/** What a verification found, without its internal reason or generation. */
export type CloudWorktreeVerificationKind = Exclude<
  CloudWorktreeVerification['kind'],
  'busy'
>;

/** What a lifecycle or recover action answers. */
export interface CloudWorktreeActionAnswer {
  /** The worktree after the action; null once it is purged. */
  readonly worktree: CloudWorktreeDto | null;
  /** A job still works on it: the route answers 202 and the client polls. */
  readonly pending: boolean;
  /** A verification's outcome (the recover route's `verify` only). */
  readonly verification?: CloudWorktreeVerificationKind;
}

/**
 * Whether the action is answered for the job's progress (`advance`: a start,
 * retry, discard or wake) or for its end (`cancel`).
 */
type JobIntent = 'advance' | 'cancel';

/**
 * Whether a job still works on a live worktree without waiting for the user:
 * an archive or a rebuild with no block, or a setup still provisioning.
 */
function jobRunning(worktree: CloudWorktreeDto | null): boolean {
  if (worktree === null || worktree.lifecycle !== 'active') return false;
  if (worktree.state === 'ARCHIVING') {
    return (worktree.archive?.block ?? null) === null;
  }
  if (worktree.recovery?.inProgress === true) {
    return worktree.recovery.block === null;
  }
  return worktree.state === 'CREATING';
}

/**
 * The answer to an archive start or choice, from the worktree it left. A
 * cancel is pending until the worktree leaves ARCHIVING. A READY worktree
 * after an advance means another actor cancelled the archive.
 */
function archiveAnswer(
  worktree: CloudWorktreeDto,
  intent: JobIntent,
): CloudWorktreeActionAnswer {
  if (intent === 'cancel') {
    return { worktree, pending: worktree.state === 'ARCHIVING' };
  }
  if (worktree.state === 'READY' && worktree.lifecycle === 'active') {
    throw cloudWorktreeChanged();
  }
  return { worktree, pending: jobRunning(worktree) };
}

/**
 * The answer to a rebuild start or choice, from the worktree it left. A
 * cancel is pending until the rebuild is gone. A worktree that still needs
 * its recovery with none running after an advance means another actor
 * cancelled the rebuild.
 */
function recoveryAnswer(
  worktree: CloudWorktreeDto,
  intent: JobIntent,
): CloudWorktreeActionAnswer {
  const { recovery } = worktree;
  if (intent === 'cancel') {
    return { worktree, pending: recovery?.inProgress === true };
  }
  if (recovery?.needed === true && !recovery.inProgress) {
    throw cloudWorktreeChanged();
  }
  return { worktree, pending: jobRunning(worktree) };
}

/**
 * The owner's live worktree (the store's ownership predicate), read before
 * any gate or Core call: not found otherwise.
 */
async function ownedWorktree(
  userId: number,
  worktreeExternalId: string,
): Promise<OwnedWorktreeRow> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) throw new CloudNotFoundError('worktree not found');
  return row;
}

/**
 * The job's own refusal of a choice, read for free before a wake is charged
 * (FF-5): the archive must still be blocked on the attempt the caller saw,
 * offering the choice. The job checks it again under its lease.
 */
function assertArchiveChoiceOffered(
  worktree: CloudWorktreeDto,
  expectedArchiveAttempt: number,
  choice: CloudWorktreeArchiveChoice,
): void {
  const { archive } = worktree;
  if (
    worktree.state !== 'ARCHIVING' ||
    archive === null ||
    archive.attempt !== expectedArchiveAttempt ||
    archive.block === null ||
    !archive.block.choices.includes(choice)
  ) {
    throw cloudWorktreeChanged();
  }
}

/**
 * The archive start's own refusals, read for free before its wake consent is
 * charged (FF-5): a stale revision, a rebuild in progress. The job checks
 * them again under its locks.
 */
function assertArchiveStartable(
  worktree: CloudWorktreeDto,
  expectedRevision: number,
): void {
  if (worktree.lifecycleRevision !== expectedRevision) {
    throw cloudWorktreeChanged();
  }
  if (worktree.recovery?.inProgress === true) {
    throw new CloudWorktreeError('cloud-worktree-recovery-in-progress');
  }
}

/** Whether an archive of this worktree is its archive job's to do. */
function archivesThroughJob(worktree: CloudWorktreeDto): boolean {
  return (
    worktree.lifecycle === 'active' &&
    (worktree.state === 'READY' || worktree.state === 'ARCHIVING')
  );
}

type ArchiveChoiceAction = Extract<
  CloudWorktreeLifecycleAction,
  { readonly kind: 'archive-choice' }
>;
type TransitionAction = Extract<
  CloudWorktreeLifecycleAction,
  { readonly kind: 'transition' }
>;

/** The user's choice on a blocked archive; the wake choice is gated first. */
async function applyArchiveChoice(
  userId: number,
  worktreeExternalId: string,
  action: ArchiveChoiceAction,
): Promise<CloudWorktreeActionAnswer> {
  if (action.choice === 'wake') {
    const row = await ownedWorktree(userId, worktreeExternalId);
    assertArchiveChoiceOffered(
      await getCloudWorktree(userId, worktreeExternalId),
      action.expectedArchiveAttempt,
      action.choice,
    );
    await assertWorktreeComputeFundable(
      userId,
      row.cloudWorkspace.ownerOrganization,
    );
  }
  const result = await chooseCloudWorktreeArchive(userId, worktreeExternalId, {
    expectedArchiveAttempt: action.expectedArchiveAttempt,
    choice: action.choice,
  });
  return archiveAnswer(
    result.worktree,
    action.choice === 'cancel' ? 'cancel' : 'advance',
  );
}

/**
 * The archive of a live READY or ARCHIVING worktree, through its job, which
 * holds the one spend gate for every wake it records; null when the request
 * is not an archive or the worktree's archive is a lifecycle change.
 */
async function archiveThroughJob(
  userId: number,
  worktreeExternalId: string,
  action: TransitionAction,
  aggregate: { readonly expectedAggregateRevision?: number },
): Promise<CloudWorktreeActionAnswer | null> {
  if (action.state !== 'archived' || action.cancelProvisioning) return null;
  const current = await getCloudWorktree(userId, worktreeExternalId);
  if (!archivesThroughJob(current)) return null;
  // The refusals that cost nothing come before the job's spend gate, which
  // funds an explicit wake and the consent asking to archive gives alike, on
  // a READY worktree or one paused only to ask to wake (CAN-6981).
  if (action.wake && current.state === 'READY') {
    assertArchiveStartable(current, action.expectedRevision);
  }
  const result = await archiveCloudWorktree(userId, worktreeExternalId, {
    expectedRevision: action.expectedRevision,
    ...(action.wake ? { wake: true } : {}),
    ...aggregate,
  });
  return archiveAnswer(result.worktree, 'advance');
}

/**
 * Applies a lifecycle request for the caller's worktree: a state change, an
 * archive (through its job for a live READY or ARCHIVING worktree), or a
 * choice on a blocked archive. A wake is gated before the job runs.
 * `expectedAggregateRevision` (the web core's; the route names none) is
 * checked by the locked writers of every action but a choice.
 */
export async function applyCloudWorktreeLifecycleAction(
  userId: number,
  worktreeExternalId: string,
  action: CloudWorktreeLifecycleAction,
  expectedAggregateRevision?: number,
): Promise<CloudWorktreeActionAnswer> {
  const aggregate =
    expectedAggregateRevision === undefined
      ? {}
      : { expectedAggregateRevision };
  if (action.kind === 'archive-continue') {
    const result = await continueCloudWorktreeArchive(
      userId,
      worktreeExternalId,
      { ...action, ...aggregate },
    );
    return archiveAnswer(result.worktree, 'advance');
  }
  if (action.kind === 'archive-choice') {
    return applyArchiveChoice(userId, worktreeExternalId, action);
  }
  const archived = await archiveThroughJob(
    userId,
    worktreeExternalId,
    action,
    aggregate,
  );
  if (archived !== null) return archived;
  const { worktree } = await setCloudWorktreeLifecycle(
    userId,
    worktreeExternalId,
    {
      state: action.state,
      expectedRevision: action.expectedRevision,
      ...(action.cancelProvisioning ? { cancelProvisioning: true } : {}),
      ...aggregate,
    },
  );
  return { worktree, pending: jobRunning(worktree) };
}

/** How long a "Wake and check" request may spend on its verification. */
const WAKE_CHECK_BUDGET_MS = 20_000;

/**
 * Verifies the caller's worktree sandbox (C3): a non-waking probe, or with
 * `wake` the user's explicit resume of a stopped sandbox, gated first.
 * Another job holding the worktree means nothing was verified: the
 * in-progress refusal with `Retry-After`. Every other outcome is in the
 * worktree it answers (`recovery.verification`, `recovery.needed`, `state`).
 */
async function verifyOwnedWorktree(
  userId: number,
  worktreeExternalId: string,
  wake: boolean,
): Promise<CloudWorktreeActionAnswer> {
  const row = await ownedWorktree(userId, worktreeExternalId);
  // A check the row alone skips is free, whatever the wake (FF-5).
  if (wake && verificationSkipOf(row) === null) {
    await assertWorktreeComputeFundable(
      userId,
      row.cloudWorkspace.ownerOrganization,
    );
  }
  // A wake waits (non-waking reads) for Core to settle the sandbox it woke;
  // the request's deadline bounds that wait, and an answer it cuts short is
  // `unknown` (the user checks again; a later check never wakes it twice).
  const verification = await verifyCloudWorktreeSandbox(
    row.id,
    wake
      ? { wake, signal: AbortSignal.timeout(WAKE_CHECK_BUDGET_MS) }
      : { wake },
  );
  if (verification.kind === 'busy') {
    throw new CloudWorktreeError('cloud-worktree-recovery-in-progress');
  }
  const worktree = await getCloudWorktree(userId, worktreeExternalId);
  return {
    worktree,
    pending: jobRunning(worktree),
    verification: verification.kind,
  };
}

/**
 * Applies a recover request for the caller's worktree: an explicit rebuild
 * from the chosen source, a choice on the running rebuild, or a
 * verification. Works with Cloud Git off.
 */
export async function applyCloudWorktreeRecoverAction(
  userId: number,
  worktreeExternalId: string,
  action: CloudWorktreeRecoverAction,
): Promise<CloudWorktreeActionAnswer> {
  switch (action.kind) {
    case 'start': {
      const result = await recoverCloudWorktree(userId, worktreeExternalId, {
        source: action.source,
        expectedRevision: action.expectedRevision,
        ...(action.branchName === undefined
          ? {}
          : { branchName: action.branchName }),
      });
      return recoveryAnswer(result.worktree, 'advance');
    }
    case 'choice': {
      const result = await chooseCloudWorktreeRecovery(
        userId,
        worktreeExternalId,
        { expectedRevision: action.expectedRevision, choice: action.choice },
      );
      return recoveryAnswer(
        result.worktree,
        action.choice === 'cancel' ? 'cancel' : 'advance',
      );
    }
    case 'verify':
      return verifyOwnedWorktree(userId, worktreeExternalId, action.wake);
  }
}
