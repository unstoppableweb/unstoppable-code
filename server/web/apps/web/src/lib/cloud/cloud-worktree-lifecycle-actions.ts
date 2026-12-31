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

export type CloudWorktreeVerificationKind = Exclude<
  CloudWorktreeVerification['kind'],
  'busy'
>;

export interface CloudWorktreeActionAnswer {
  readonly worktree: CloudWorktreeDto | null;
  readonly pending: boolean;
  readonly verification?: CloudWorktreeVerificationKind;
}

type JobIntent = 'advance' | 'cancel';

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

async function ownedWorktree(
  userId: number,
  worktreeExternalId: string,
): Promise<OwnedWorktreeRow> {
  const row = await readOwnedWorktreeRow(userId, worktreeExternalId);
  if (row === null) throw new CloudNotFoundError('worktree not found');
  return row;
}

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

async function archiveThroughJob(
  userId: number,
  worktreeExternalId: string,
  action: TransitionAction,
  aggregate: { readonly expectedAggregateRevision?: number },
): Promise<CloudWorktreeActionAnswer | null> {
  if (action.state !== 'archived' || action.cancelProvisioning) return null;
  const current = await getCloudWorktree(userId, worktreeExternalId);
  if (!archivesThroughJob(current)) return null;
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

const WAKE_CHECK_BUDGET_MS = 20_000;

async function verifyOwnedWorktree(
  userId: number,
  worktreeExternalId: string,
  wake: boolean,
): Promise<CloudWorktreeActionAnswer> {
  const row = await ownedWorktree(userId, worktreeExternalId);
  if (wake && verificationSkipOf(row) === null) {
    await assertWorktreeComputeFundable(
      userId,
      row.cloudWorkspace.ownerOrganization,
    );
  }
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
