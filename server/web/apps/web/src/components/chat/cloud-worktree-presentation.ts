// ---------------------------------------------------------------------------
// How a repository project's worktree reads on screen (REG-3022).
//
// Pure and browser-safe: fixed copy, the mapping of a worktree's stored state
// onto the shared row's setup phase and health marker, and the copy of the
// notices its chats show about archive, recovery and setup (C7). Nothing here
// reads a message off a response except an archive or recovery block's own
// `message`, which the server takes from the same fixed tables: provider
// text, a token or a path can never reach the screen through it.
//
// `state` tracks provisioning and the VM only. Setup in flight and teardown
// in flight use the row's existing setup phases; a failed setup, a lost
// environment and an archive paused on the user's choice are health problems
// the row warns about.
// ---------------------------------------------------------------------------

import {
  isCloudWorktreeErrorCode,
  readCloudWorktreeErrorDetails,
  type CloudWorktreeSummaryDto,
} from '@/lib/cloud/cloud-worktree-contracts';
import { CLOUD_WORKTREE_ERROR_COPY } from '@/lib/cloud/cloud-worktree-errors';
import type {
  CloudWorktreeArchiveChoiceName,
  CloudWorktreeRecoverSourceName,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import type {
  RemoteControlWorktreeEntity,
  RemoteControlWorktreeSetupPhase,
} from '@/components/remote-control/remote-control-types';
import { CloudRequestError } from './cloud-request-error';

/** The row's health reasons: single-sentence tooltips, so no full stop. */
export const CLOUD_WORKTREE_HEALTH_COPY = {
  setupFailed: "Couldn't finish setting up this worktree",
  recoveryNeeded: "This worktree's environment is no longer running",
  archivePaused: 'Archiving is paused',
} as const;

/**
 * The banner when an archive the user started is paused on a choice. The
 * banner is page-wide and can show over another worktree, so it names this
 * one by its label, else its branch. The choices themselves are in the
 * worktree's notice.
 */
export function cloudWorktreeArchivePausedMessage(
  worktree: Pick<CloudWorktreeSummaryDto, 'label' | 'repositories'>,
): string {
  const name =
    worktree.label?.trim() || worktree.repositories[0]?.branchName.trim();
  return name
    ? `Archiving "${name}" is paused. Open the worktree to choose how to continue.`
    : 'Archiving is paused. Open the worktree to choose how to continue.';
}

/**
 * A lifecycle change found the worktree changed under it (a stale revision or
 * attempt, or a job another tab settled): a plain 409 with no code.
 */
export const CLOUD_WORKTREE_CHANGED_MESSAGE =
  'This worktree changed. Reload the page and try again.';

/**
 * A restore of a worktree whose archive is running (`cloud-worktree-archiving`
 * with reason `archive-cancel-required`): keeping it is the archive's own
 * cancel, which its notice offers, not a wait.
 */
export const CLOUD_WORKTREE_ARCHIVE_CANCEL_REQUIRED_MESSAGE =
  'This worktree is being archived. To keep it, choose Keep worktree in its notice.';

/**
 * A rebuild of a multi-repo worktree (`cloud-worktree-request-invalid` with
 * reason `multi-repository-recovery-unsupported`, REG-3023): a rebuild
 * restores one repository, so a new worktree is the way to keep working.
 */
export const CLOUD_WORKTREE_MULTI_REPOSITORY_RECOVERY_UNSUPPORTED_MESSAGE =
  "This worktree has more than one repository, so it can't be rebuilt yet. Start a new task to keep working.";

/** A worktree action failed with nothing more specific to say. */
export const CLOUD_WORKTREE_ACTION_FAILED_MESSAGE =
  "Couldn't update this worktree. Try again.";

/** A delete whose archive went through, but whose delete step did not. */
export const CLOUD_WORKTREE_DELETE_AFTER_ARCHIVE_FAILED_MESSAGE =
  "Archived this worktree, but couldn't delete it. Delete it from Archived and deleted.";

type RemovalMode = 'archive' | 'delete';

/**
 * What a restore offers a multi-repo worktree (REG-3023): it is never
 * rebuilt, so only an environment that still exists comes back.
 */
const MULTI_REPOSITORY_RESTORE =
  'A restored worktree resumes its environment if it still exists. If not, start a new task.';

/** The notices a repository worktree's chats show (C7). */
export const CLOUD_WORKTREE_NOTICE_COPY = {
  /** What each archive choice does, as its button reads. */
  archiveChoice: {
    retry: 'Try again',
    wake: 'Wake and save',
    discard: (mode: RemovalMode): string =>
      mode === 'delete' ? 'Delete without saving' : 'Archive without saving',
    cancel: 'Keep worktree',
  },
  /**
   * What a blocked archive has saved. The date is said once, here; the
   * discard disclosure refers back to it.
   */
  archiveCheckpoint: {
    savedNowPrefix: 'Changes saved',
    olderPrefix: 'The last saved checkpoint is from',
    olderSuffix: '; nothing newer is saved.',
    none: 'This worktree has no saved checkpoint.',
  },
  /**
   * What discarding gives up, and what a restore can rebuild from: a pushed
   * branch only when one is tracked. A multi-repo worktree is not rebuilt.
   */
  discardSinceCheckpoint: (
    mode: RemovalMode,
    pushed: boolean,
    multiRepo: boolean,
  ): string =>
    `If you ${mode} without saving, changes since then are lost. ${multiRepo ? MULTI_REPOSITORY_RESTORE : `A restored worktree can be rebuilt from ${pushed ? 'that checkpoint, its pushed branch or the base branch' : 'that checkpoint or the base branch'}.`}`,
  discardNoCheckpoint: (
    mode: RemovalMode,
    pushed: boolean,
    multiRepo: boolean,
  ): string =>
    `If you ${mode} without saving, its unsaved changes are lost. ${multiRepo ? MULTI_REPOSITORY_RESTORE : `A restored worktree can be rebuilt from ${pushed ? 'its pushed branch or the base branch' : 'the base branch'}.`}`,
  /** The confirmation archiving without saving asks first (R83). */
  discardConfirm: (mode: RemovalMode): string =>
    `${mode === 'delete' ? 'Delete' : 'Archive'} without saving? Its unsaved changes are lost, and this can't be undone.`,
  /** What a restore can rebuild from, said after the confirmation's question. */
  discardRebuildFrom: (
    checkpoint: boolean,
    pushed: boolean,
    multiRepo: boolean,
  ): string => {
    if (multiRepo) return MULTI_REPOSITORY_RESTORE;
    const sources = [
      ...(checkpoint ? ['its last checkpoint'] : []),
      ...(pushed ? ['its pushed branch'] : []),
      'the base branch',
    ];
    const last = sources.pop() ?? 'the base branch';
    const list =
      sources.length === 0 ? last : `${sources.join(', ')} or ${last}`;
    return `A restored worktree can be rebuilt from ${list}.`;
  },
  discardBack: 'Go back',
  /** An archive still running before teardown, which can still be kept. */
  archiveRunning:
    'This worktree is being archived. Keep it to stop the archive before its environment is shut down.',
  /** The billing disclosure of every wake. */
  wakeBilling:
    "Waking it starts the worktree's environment again, which uses credits.",
  setupFailed: "Couldn't finish setting up this worktree.",
  setupWarning: "Setup didn't finish. You can use chat to fix it.",
  setupRunning: 'Setup has not finished yet.',
  retrySetup: 'Try again',
  recoveryNeeded: "This worktree's environment is no longer running.",
  recoverSource: {
    checkpoint: 'Rebuild from checkpoint',
    'pushed-branch': 'Rebuild from pushed branch',
    base: 'Rebuild from base branch',
  } satisfies Readonly<Record<CloudWorktreeRecoverSourceName, string>>,
  /**
   * The rebuild disclosure, before and after the checkpoint's date; it names
   * a pushed branch only when that source is offered.
   */
  recoverWithCheckpointPrefix:
    'Rebuilding starts a new environment, which uses credits. The checkpoint has the changes saved',
  recoverWithCheckpointTail: (pushed: boolean): string =>
    `; ${pushed ? 'a pushed branch or the base branch' : 'the base branch'} has only what's on GitHub. Chats keep their messages, but the agent starts fresh.`,
  recoverWithoutCheckpoint: (pushed: boolean): string =>
    `Rebuilding starts a new environment, which uses credits. ${pushed ? 'A pushed branch or the base branch' : 'The base branch'} has only what's on GitHub. Chats keep their messages, but the agent starts fresh.`,
  recoveryRunning:
    "Rebuilding this worktree. Its chats stay as they are until it's ready.",
  recoveryChoice: {
    retry: 'Try again',
    cancel: 'Cancel rebuild',
  },
  verificationDeferred:
    'This worktree was restored. Wake it to check its environment before you keep working.',
  verifyAction: 'Wake and check',
  /** The project archive that waits on its worktrees. */
  projectArchivePending: (mode: RemovalMode): string =>
    `Archive this project's worktrees first, then ${mode} the project.`,
  projectArchiveUnlisted: (count: number): string =>
    count === 1
      ? "1 more worktree isn't shown in the sidebar. Look under Hidden worktrees in the project to archive it."
      : `${count} more worktrees aren't shown in the sidebar. Look under Hidden worktrees in the project to archive them.`,
  projectArchiveWorktree: 'Archive',
  projectArchiveRetry: (mode: RemovalMode): string =>
    mode === 'delete' ? 'Delete project' : 'Archive project',
  dismiss: 'Dismiss',
} as const;

/** The label each archive choice's button carries, for a mode. */
export function cloudWorktreeArchiveChoiceLabel(
  choice: CloudWorktreeArchiveChoiceName,
  mode: RemovalMode,
): string {
  const labels = CLOUD_WORKTREE_NOTICE_COPY.archiveChoice;
  return choice === 'discard' ? labels.discard(mode) : labels[choice];
}

/**
 * An ARCHIVED worktree has no setup activity left; the project listing does
 * not carry one, but a row read mid-archive must still say something. An
 * archive paused on the user's choice is not running anything, so the row
 * rests and its health marker says why.
 */
const SETUP_PHASE: Readonly<
  Record<CloudWorktreeSummaryDto['state'], RemoteControlWorktreeSetupPhase>
> = {
  CREATING: 'git-pending',
  READY: 'idle',
  FAILED: 'idle',
  ARCHIVING: 'running-archive',
  ARCHIVED: 'idle',
};

export function cloudWorktreeSetupPhase(
  worktree: Pick<CloudWorktreeSummaryDto, 'state' | 'archive' | 'setup'>,
): RemoteControlWorktreeSetupPhase {
  if (worktree.archive?.block != null) return 'idle';
  if (
    worktree.state === 'READY' &&
    (worktree.setup?.status === 'pending' ||
      worktree.setup?.status === 'running' ||
      worktree.setup?.status === 'stopping')
  )
    return 'running-setup';
  return SETUP_PHASE[worktree.state];
}

/**
 * Why the row is broken, or undefined when it is not. An archive paused on a
 * choice comes first: the worktree stays fenced until the user answers. A
 * failed setup comes next: a worktree that never finished setting up has no
 * environment to recover. Recovery already under way is not a problem to
 * report.
 */
export function cloudWorktreeHealthIssue(
  worktree: Pick<
    CloudWorktreeSummaryDto,
    'state' | 'recovery' | 'archive' | 'setup'
  >,
): NonNullable<RemoteControlWorktreeEntity['healthIssue']> | undefined {
  if (worktree.archive?.block != null) {
    return {
      status: 'broken',
      reason: CLOUD_WORKTREE_HEALTH_COPY.archivePaused,
    };
  }
  if (worktree.state === 'FAILED') {
    return { status: 'broken', reason: CLOUD_WORKTREE_HEALTH_COPY.setupFailed };
  }
  if (worktree.recovery?.needed === true) {
    return {
      status: 'broken',
      reason: CLOUD_WORKTREE_HEALTH_COPY.recoveryNeeded,
    };
  }
  return undefined;
}

/**
 * A create refused because Core can't start a v2 chat yet (CAN-7747): before
 * anything was claimed, so the caller says why and lets the person try again.
 */
export function isConversationV2Unavailable(
  error: unknown,
): error is CloudRequestError {
  return (
    error instanceof CloudRequestError &&
    error.code === 'cloud-conversation-v2-unavailable'
  );
}

/**
 * A worktree create's typed answer, after which New Task reopens its draft:
 * a coded 4xx other than a timeout, or a 503 refused before the create's claim
 * because Core can't start a v2 chat yet (CAN-7747). An uncoded 5xx may still
 * have created the task, so it stays retryable.
 */
export function isDefiniteWorktreeCreateRefusal(
  error: unknown,
): error is CloudRequestError {
  return (
    isConversationV2Unavailable(error) ||
    (error instanceof CloudRequestError &&
      error.status < 500 &&
      error.status !== 408 &&
      error.code !== null)
  );
}

/**
 * The product copy of a failed worktree action. A worktree code reads from
 * the fixed table, never from the response; a 409 with no code is the
 * lifecycle conflict of an older server (a current one answers the coded
 * `cloud-worktree-changed`); another coded refusal (out of credits, not the
 * work owner) keeps Canopy's own message. A restore refused because the
 * archive is still running points at keeping the worktree instead, and a
 * refused rebuild of a multi-repo worktree at a new task.
 */
export function cloudWorktreeActionFailureCopy(error: unknown): string {
  if (!(error instanceof CloudRequestError)) {
    return CLOUD_WORKTREE_ACTION_FAILED_MESSAGE;
  }
  const reason = readCloudWorktreeErrorDetails(error.details)?.reason;
  if (
    error.code === 'cloud-worktree-archiving' &&
    reason === 'archive-cancel-required'
  ) {
    return CLOUD_WORKTREE_ARCHIVE_CANCEL_REQUIRED_MESSAGE;
  }
  if (
    error.code === 'cloud-worktree-request-invalid' &&
    reason === 'multi-repository-recovery-unsupported'
  ) {
    return CLOUD_WORKTREE_MULTI_REPOSITORY_RECOVERY_UNSUPPORTED_MESSAGE;
  }
  if (isCloudWorktreeErrorCode(error.code)) {
    return CLOUD_WORKTREE_ERROR_COPY[error.code];
  }
  if (error.code === null) {
    return error.status === 409
      ? CLOUD_WORKTREE_CHANGED_MESSAGE
      : CLOUD_WORKTREE_ACTION_FAILED_MESSAGE;
  }
  return error.message;
}
