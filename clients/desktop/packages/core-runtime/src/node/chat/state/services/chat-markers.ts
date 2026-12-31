import type {
  ChatRuntimeState,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';

/**
 * Why a chat's unread or attention marker was raised (CAN-7866). Every raise
 * goes through {@link raiseMarker}, so a read or attention acknowledgement
 * from another computer's window, which names the marker revision it saw,
 * clears nothing raised after it.
 */
export const CHAT_MARKER_RAISE_REASONS = [
  /** The chat was marked unread: a new reply, or the user's own mark. */
  'unread',
  /** A dismissed attention marker was shown again. */
  'attention',
  /** A plan review began, or a pending one moved to another plan revision. */
  'planReview',
  /** A turn ended. */
  'turnEnd',
  /** A question started waiting for an answer. */
  'question',
  /**
   * Visible output: an assistant row committed to the transcript for the
   * first time, by any write path (a provider event, a whole-tab write such
   * as terminal sync, a recovery).
   */
  'output',
] as const;

export type ChatMarkerRaiseReason = (typeof CHAT_MARKER_RAISE_REASONS)[number];

/** The chat's marker revision: 0 until its first raise. */
export function markerRevisionOf(tab: PersistedChatTab): number {
  return tab.markerRevision ?? 0;
}

/**
 * Raises the chat's marker: the only writer of `markerRevision`. Every
 * reason in {@link CHAT_MARKER_RAISE_REASONS} moves it the same way.
 */
export function raiseMarker(tab: PersistedChatTab): PersistedChatTab {
  return { ...tab, markerRevision: markerRevisionOf(tab) + 1 };
}

function hasReviewAttention(tab: PersistedChatTab): boolean {
  return (
    tab.pendingPlanExit !== undefined ||
    (tab.trackedPlanId !== undefined &&
      tab.trackedPlanReviewStatus === 'pending')
  );
}

function reviewKey(tab: PersistedChatTab): string | undefined {
  if (!hasReviewAttention(tab)) return undefined;
  return JSON.stringify([
    tab.pendingPlanExitRequestId ?? null,
    tab.trackedPlanId ?? null,
    tab.latestRevisionNumber ?? null,
  ]);
}

/**
 * Whether `next` holds a key that `previous` doesn't, or one whose outcome
 * changed, as when late output recovers a turn recorded as failed. The same
 * outcome written again, at any time, is no change.
 */
function endChanged(
  previous: Readonly<Record<string, unknown>> | undefined,
  next: Readonly<Record<string, unknown>> | undefined,
  outcome: (value: unknown) => unknown,
): boolean {
  const before = previous ?? {};
  return Object.entries(next ?? {}).some(
    ([id, value]) =>
      !Object.prototype.hasOwnProperty.call(before, id) ||
      outcome(before[id]) !== outcome(value),
  );
}

function turnEndOutcome(value: unknown): unknown {
  return typeof value === 'object' && value !== null && 'outcome' in value
    ? value.outcome
    : value;
}

/**
 * A turn ended since `previous`: a new end recorded for a prompt that ran,
 * or for one no provider accepted (cancelled from the queue, or its input
 * failed), or an end whose outcome changed. Writing the same settlement
 * again raises nothing.
 */
function endedNewTurn(
  previous: PersistedChatTab,
  next: PersistedChatTab,
): boolean {
  return (
    endChanged(previous.turnEnds, next.turnEnds, turnEndOutcome) ||
    endChanged(
      previous.unacceptedTurnEnds,
      next.unacceptedTurnEnds,
      (value) => value,
    )
  );
}

/**
 * What a tab write raised, if anything: unread turned on (or set again by
 * `unreadSetAgain`), dismissed attention shown again, a review that began
 * or moved, or a turn that ended. A brand-new chat raises nothing.
 */
export function markerRaisedByTabWrite(
  previous: PersistedChatTab | undefined,
  next: PersistedChatTab,
  options: { readonly unreadSetAgain?: boolean } = {},
): ChatMarkerRaiseReason | undefined {
  if (previous === undefined) return undefined;
  if (
    next.unread === true &&
    (previous.unread !== true || options.unreadSetAgain === true)
  )
    return 'unread';
  if (
    previous.attentionDismissedAt !== undefined &&
    next.attentionDismissedAt === undefined
  )
    return 'attention';
  const review = reviewKey(next);
  if (review !== undefined && review !== reviewKey(previous))
    return 'planReview';
  if (endedNewTurn(previous, next)) return 'turnEnd';
  return undefined;
}

/**
 * Applies {@link markerRaisedByTabWrite} to a tab write. The revision only
 * moves forward: a write that carries an older one keeps the chat's. A
 * writer that raised the marker itself (`chat.mark_unread`) already moved
 * it, so it is not raised twice.
 */
export function raiseMarkerForTabWrite(
  previous: PersistedChatTab | undefined,
  next: PersistedChatTab,
  options: { readonly unreadSetAgain?: boolean } = {},
): PersistedChatTab {
  const before = previous === undefined ? 0 : markerRevisionOf(previous);
  if (markerRevisionOf(next) > before) return next;
  const carried =
    previous === undefined || markerRevisionOf(next) === before
      ? next
      : { ...next, markerRevision: before };
  const reason = markerRaisedByTabWrite(previous, carried, options);
  return reason === undefined ? carried : raiseMarker(carried);
}

/**
 * Whether a chat's runtime ended a turn it hadn't (CAN-7866): its turn
 * state's `endedTurnIds` gained an id. Every path that ends a turn commits
 * it there (the turn handoff, recovery, autonomous and cancelled turns), so
 * this is where a turn's end raises the marker. A replay adds no id.
 */
export function runtimeEndedNewTurn(
  previous: ChatRuntimeState | undefined,
  next: ChatRuntimeState,
): boolean {
  const before = new Set(previous?.turn?.endedTurnIds ?? []);
  return (next.turn?.endedTurnIds ?? []).some((id) => !before.has(id));
}

/**
 * One commit raises a chat's marker at most once (CAN-7866): a turn's end
 * and its recorded end, or several rows of one reply, are one raise, so an
 * acknowledgement that names the commit's revision matches it.
 */
export function capMarkerRaisesPerCommit(
  before: readonly PersistedChatTab[],
  after: readonly PersistedChatTab[],
): PersistedChatTab[] | undefined {
  const revisions = new Map(
    before.map((tab) => [tab.id, markerRevisionOf(tab)]),
  );
  let capped: PersistedChatTab[] | undefined;
  after.forEach((tab, index) => {
    const start = revisions.get(tab.id);
    if (start === undefined || markerRevisionOf(tab) <= start + 1) return;
    capped ??= after.slice();
    capped[index] = { ...tab, markerRevision: start + 1 };
  });
  return capped;
}

/** A row that shows as output: a visible assistant message. */
export function isVisibleOutputRow(message: PersistedChatMessage): boolean {
  return message.role === 'assistant' && message.hidden !== true;
}

/**
 * Raises the marker of each chat whose transcript committed new visible
 * output in this commit (`outputChatIds`, from the transcript writes), once:
 * a chat the commit already raised, such as for its turn's end, keeps that
 * single raise. `before` holds each chat's revision at the commit's start.
 */
export function raiseMarkersForCommittedOutput<
  T extends { readonly id: string; readonly markerRevision?: number },
>(
  tabs: readonly T[],
  before: ReadonlyMap<string, { readonly markerRevision?: number }>,
  outputChatIds: ReadonlySet<string>,
): T[] | undefined {
  if (outputChatIds.size === 0) return undefined;
  let raised: T[] | undefined;
  tabs.forEach((tab, index) => {
    if (!outputChatIds.has(tab.id)) return;
    const previous = before.get(tab.id);
    const revision = tab.markerRevision ?? 0;
    if (previous && revision > (previous.markerRevision ?? 0)) return;
    raised ??= tabs.slice();
    raised[index] = { ...tab, markerRevision: revision + 1 };
  });
  return raised;
}
