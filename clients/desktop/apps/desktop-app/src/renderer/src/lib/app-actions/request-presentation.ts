import type {
  AppAdvisorActionError,
  AppAdvisorActionRequest,
} from '@canopy/desktop-shared/types';

export function requestMayMovePerson(
  request: Pick<AppAdvisorActionRequest, 'presentation'>,
): boolean {
  return request.presentation !== 'background';
}

export type BackgroundTurnNeedsPersonReason =
  | 'commit_message_review'
  | 'github_sign_in'
  | 'worktree_repair'
  | 'uncommitted_changes'
  | 'git_action_busy'
  | 'github_connect_pending';

export type OnBackgroundTurnNeedsPerson = (
  reason: BackgroundTurnNeedsPersonReason,
) => void;

const NEEDS_PERSON_REASON_TEXT: Record<
  Exclude<BackgroundTurnNeedsPersonReason, 'git_action_busy'>,
  string
> = {
  commit_message_review:
    'Commit message review is on, so the person reviews each commit message before anything is committed. Nothing was committed.',
  github_sign_in:
    "GitHub needs the person to log in before this can finish. Anything that already finished, such as a commit or a push, stays; the rest didn't happen.",
  worktree_repair:
    "The new worktree needs a repair that only the person can choose, so it wasn't set up.",
  uncommitted_changes:
    'The source worktree has uncommitted changes, and only the person can choose whether to commit them before branching. Nothing was branched.',
  github_connect_pending:
    "GitHub is waiting for the person to finish connecting it. This git action didn't run.",
};

const GIT_ACTION_BUSY_ERROR: AppAdvisorActionError = {
  code: 'surface_unavailable',
  message: 'A git action is already running for this worktree.',
  retryable: true,
};

const NEEDS_PERSON_TEXT =
  "This needs the person: it would open something on their screen, and they didn't start this turn (a watcher, a schedule or another chat did).";

const NEEDS_PERSON_NEXT_STEP =
  'Tell them what you wanted to do; they can do it themselves or ask you from their own message.';

export function backgroundTurnNeedsPersonError(
  reason?: BackgroundTurnNeedsPersonReason,
): AppAdvisorActionError {
  if (reason === 'git_action_busy') return { ...GIT_ACTION_BUSY_ERROR };
  return {
    code: 'surface_unavailable',
    message: reason
      ? `${NEEDS_PERSON_TEXT} ${NEEDS_PERSON_REASON_TEXT[reason]} ${NEEDS_PERSON_NEXT_STEP}`
      : `${NEEDS_PERSON_TEXT} Nothing changed. ${NEEDS_PERSON_NEXT_STEP}`,
    retryable: false,
  };
}

export function backgroundTurnNeedsPersonSink(): {
  readonly onNeedsPerson: OnBackgroundTurnNeedsPerson;
  readonly reason: () => BackgroundTurnNeedsPersonReason | undefined;
} {
  let reported: BackgroundTurnNeedsPersonReason | undefined;
  return {
    onNeedsPerson: (reason) => {
      reported ??= reason;
    },
    reason: () => reported,
  };
}
