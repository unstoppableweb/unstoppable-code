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

export const CLOUD_WORKTREE_HEALTH_COPY = {
  setupFailed: "Couldn't finish setting up this worktree",
  recoveryNeeded: "This worktree's environment is no longer running",
  archivePaused: 'Archiving is paused',
} as const;

export function cloudWorktreeArchivePausedMessage(
  worktree: Pick<CloudWorktreeSummaryDto, 'label' | 'repositories'>,
): string {
  const name =
    worktree.label?.trim() || worktree.repositories[0]?.branchName.trim();
  return name
    ? `Archiving "${name}" is paused. Open the worktree to choose how to continue.`
    : 'Archiving is paused. Open the worktree to choose how to continue.';
}

export const CLOUD_WORKTREE_CHANGED_MESSAGE =
  'This worktree changed. Reload the page and try again.';

export const CLOUD_WORKTREE_ARCHIVE_CANCEL_REQUIRED_MESSAGE =
  'This worktree is being archived. To keep it, choose Keep worktree in its notice.';

export const CLOUD_WORKTREE_MULTI_REPOSITORY_RECOVERY_UNSUPPORTED_MESSAGE =
  "This worktree has more than one repository, so it can't be rebuilt yet. Start a new task to keep working.";

export const CLOUD_WORKTREE_ACTION_FAILED_MESSAGE =
  "Couldn't update this worktree. Try again.";

export const CLOUD_WORKTREE_DELETE_AFTER_ARCHIVE_FAILED_MESSAGE =
  "Archived this worktree, but couldn't delete it. Delete it from Archived and deleted.";

type RemovalMode = 'archive' | 'delete';

const MULTI_REPOSITORY_RESTORE =
  'A restored worktree resumes its environment if it still exists. If not, start a new task.';

export const CLOUD_WORKTREE_NOTICE_COPY = {
  archiveChoice: {
    retry: 'Try again',
    wake: 'Wake and save',
    discard: (mode: RemovalMode): string =>
      mode === 'delete' ? 'Delete without saving' : 'Archive without saving',
    cancel: 'Keep worktree',
  },
  archiveCheckpoint: {
    savedNowPrefix: 'Changes saved',
    olderPrefix: 'The last saved checkpoint is from',
    olderSuffix: '; nothing newer is saved.',
    none: 'This worktree has no saved checkpoint.',
  },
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
  discardConfirm: (mode: RemovalMode): string =>
    `${mode === 'delete' ? 'Delete' : 'Archive'} without saving? Its unsaved changes are lost, and this can't be undone.`,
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
  archiveRunning:
    'This worktree is being archived. Keep it to stop the archive before its environment is shut down.',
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

export function cloudWorktreeArchiveChoiceLabel(
  choice: CloudWorktreeArchiveChoiceName,
  mode: RemovalMode,
): string {
  const labels = CLOUD_WORKTREE_NOTICE_COPY.archiveChoice;
  return choice === 'discard' ? labels.discard(mode) : labels[choice];
}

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

export function isConversationV2Unavailable(
  error: unknown,
): error is CloudRequestError {
  return (
    error instanceof CloudRequestError &&
    error.code === 'cloud-conversation-v2-unavailable'
  );
}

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
