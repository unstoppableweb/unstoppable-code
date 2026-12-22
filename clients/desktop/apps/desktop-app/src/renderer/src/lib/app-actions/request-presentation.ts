import type {
  AppAdvisorActionError,
  AppAdvisorActionRequest,
} from '@canopy/desktop-shared/types';

/**
 * CAN-10546: whether a write may select, navigate or activate as its side
 * effect. False when main marked the request: the Bot turn that asked wasn't
 * the person's. Reads only the request main built, never the action, so a
 * payload's own `presentation` field changes nothing. The write itself and
 * its result are the same either way.
 */
export function requestMayMovePerson(
  request: Pick<AppAdvisorActionRequest, 'presentation'>,
): boolean {
  return request.presentation !== 'background';
}

/**
 * CAN-10712: what a background turn's write stopped for instead of opening
 * it over the person's screen. A closed set: each has fixed text.
 */
export type BackgroundTurnNeedsPersonReason =
  | 'commit_message_review'
  | 'github_sign_in'
  | 'worktree_repair'
  | 'uncommitted_changes';

/**
 * Called by a store instead of opening a dialog, offer or review when a
 * background turn asked. Its presence is what makes the store hold back.
 */
export type OnBackgroundTurnNeedsPerson = (
  reason: BackgroundTurnNeedsPersonReason,
) => void;

// Each text must stay true on every path that reports it.
const NEEDS_PERSON_REASON_TEXT: Record<
  BackgroundTurnNeedsPersonReason,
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
};

const NEEDS_PERSON_TEXT =
  "This needs the person: it would open something on their screen, and they didn't start this turn (a watcher, a schedule or another chat did).";

const NEEDS_PERSON_NEXT_STEP =
  'Tell them what you wanted to do; they can do it themselves or ask you from their own message.';

/**
 * CAN-10546/CAN-10712: the one refusal for a write a background turn can't
 * finish without the person. Never echoes the action's input.
 */
export function backgroundTurnNeedsPersonError(
  reason?: BackgroundTurnNeedsPersonReason,
): AppAdvisorActionError {
  return {
    code: 'surface_unavailable',
    message: reason
      ? `${NEEDS_PERSON_TEXT} ${NEEDS_PERSON_REASON_TEXT[reason]} ${NEEDS_PERSON_NEXT_STEP}`
      : `${NEEDS_PERSON_TEXT} Nothing changed. ${NEEDS_PERSON_NEXT_STEP}`,
    retryable: false,
  };
}

/**
 * Collects the reason a store reported for one background call. The handler
 * passes `sink.onNeedsPerson` only for a background request.
 */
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
