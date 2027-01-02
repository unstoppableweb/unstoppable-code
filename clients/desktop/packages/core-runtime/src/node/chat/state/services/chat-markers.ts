import type {
  ChatRuntimeState,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';

export const CHAT_MARKER_RAISE_REASONS = [
  'unread',
  'attention',
  'planReview',
  'turnEnd',
  'question',
  'output',
] as const;

export type ChatMarkerRaiseReason = (typeof CHAT_MARKER_RAISE_REASONS)[number];

export function markerRevisionOf(tab: PersistedChatTab): number {
  return tab.markerRevision ?? 0;
}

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

export function runtimeEndedNewTurn(
  previous: ChatRuntimeState | undefined,
  next: ChatRuntimeState,
): boolean {
  const before = new Set(previous?.turn?.endedTurnIds ?? []);
  return (next.turn?.endedTurnIds ?? []).some((id) => !before.has(id));
}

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

export function isVisibleOutputRow(message: PersistedChatMessage): boolean {
  return message.role === 'assistant' && message.hidden !== true;
}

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
