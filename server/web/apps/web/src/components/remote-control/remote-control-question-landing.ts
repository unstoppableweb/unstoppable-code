'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Question-first landing for the Portal worktree view (CAN-4957).
 *
 * Opening a worktree implicitly (its sidebar row, a reload that restores it)
 * lands on a chat whose agent waits on an unanswered question, so the user
 * does not hunt for it. Only question summaries are authoritative here: the
 * Portal does not land on approvals, plan reviews, or unread chats, which the
 * desktop also covers.
 *
 * The rule matches the desktop's needs-input tier: keep the current chat when
 * it is waiting on a question; otherwise take the first waiting chat in strip
 * order. An explicit chat choice (a chat route, chat search, a tab the user
 * picked) is never redirected, and landing happens once per entry: summaries
 * that update, or a question that arrives later, never move the user.
 */

/** The fields of a worktree chat summary that landing reads. */
export interface RemoteControlQuestionLandingSummary {
  readonly chatId: string;
  readonly pendingQuestions?: readonly { readonly answered: boolean }[];
}

/**
 * Whether a summary has an unanswered question. Answered entries stay
 * projected and dismissed ones are removed, so only an unanswered entry waits.
 */
export function summaryHasUnansweredQuestion(
  summary: RemoteControlQuestionLandingSummary,
): boolean {
  return (summary.pendingQuestions ?? []).some(
    (question) => !question.answered,
  );
}

/**
 * The chat to land on, or `null` to keep the current selection: the current
 * chat when it waits on a question, else the first waiting chat in `ordered`
 * (the strip's order).
 */
export function resolveRemoteControlQuestionLanding(
  ordered: readonly RemoteControlQuestionLandingSummary[],
  currentChatId: string | undefined,
): string | null {
  const waiting = ordered.filter(summaryHasUnansweredQuestion);
  if (waiting.length === 0) return null;
  if (waiting.some((summary) => summary.chatId === currentChatId)) return null;
  return waiting[0]?.chatId ?? null;
}

/** A worktree chat selection as the Portal shell holds it. */
export interface RemoteControlWorktreeChatSelection {
  readonly worktreeLocalId: string;
  readonly chatId: string;
}

// Selections the shell made on its own (a restored persisted tab, a restored
// panel's activation, this landing). Anything else that names the entered
// worktree is the user's or a route's explicit choice. Selection objects are
// created fresh for each change, so identity marks exactly one change.
const implicitSelections = new WeakSet<RemoteControlWorktreeChatSelection>();

/**
 * Marks a selection the shell made on its own, so landing still treats the
 * entry as implicit. Returns the same object.
 */
export function markImplicitWorktreeChatSelection<
  T extends RemoteControlWorktreeChatSelection,
>(selection: T): T {
  implicitSelections.add(selection);
  return selection;
}

function isExplicitSelectionFor(
  selection: RemoteControlWorktreeChatSelection | undefined,
  worktreeLocalId: string,
): boolean {
  return (
    selection !== undefined &&
    selection.worktreeLocalId === worktreeLocalId &&
    !implicitSelections.has(selection)
  );
}

export interface UseRemoteControlQuestionLandingOptions {
  /** The entered worktree, or `null` when the target is not a worktree. */
  readonly entry: {
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  } | null;
  /** The worktree's chat summaries in strip order. */
  readonly summaries: readonly RemoteControlQuestionLandingSummary[];
  /** The shell's selection, which may still name another worktree. */
  readonly selection: RemoteControlWorktreeChatSelection | undefined;
  /** The chat the view shows now, after the shell's fallbacks. */
  readonly currentChatId: string | undefined;
  /** True while the entered scope's state is still loading. */
  readonly hydrating: boolean;
  /**
   * True when the page opened on a chat URL: the worktree already entered at
   * mount is that route's, so it is an explicit choice, not a landing.
   */
  readonly openedOnChat: boolean;
  /** Selects the landed chat, as an automatic (non-history) change. */
  readonly onLand: (chatId: string) => void;
}

/**
 * Applies question-first landing once per implicit worktree entry, after the
 * entered scope's summaries are ready.
 */
export function useRemoteControlQuestionLanding({
  entry,
  summaries,
  selection,
  currentChatId,
  hydrating,
  openedOnChat,
  onLand,
}: UseRemoteControlQuestionLandingOptions): void {
  const entryKey =
    entry === null
      ? null
      : `${entry.workspaceLocalId}\n${entry.worktreeLocalId}`;
  // The entry still waiting to decide. A new entry (A → B, or back to A)
  // replaces it, so a decision for an entry the user left never applies.
  const [pendingEntryKey, setPendingEntryKey] = useState<string | null>(() =>
    openedOnChat ? null : entryKey,
  );
  // The last entry and selection seen. A selection unchanged across an entry
  // predates it (an earlier visit's choice), so it is not this entry's
  // explicit choice; one set together with the entry (a chat route, chat
  // search) is.
  const [seen, setSeen] = useState<{
    readonly entryKey: string | null;
    readonly selection: RemoteControlWorktreeChatSelection | undefined;
    readonly carried: RemoteControlWorktreeChatSelection | undefined;
  }>({ entryKey, selection, carried: undefined });
  if (entryKey !== seen.entryKey) {
    setSeen({
      entryKey,
      selection,
      carried: selection === seen.selection ? selection : undefined,
    });
    setPendingEntryKey(entryKey);
  } else if (selection !== seen.selection) {
    setSeen({ ...seen, selection });
  }

  const pending =
    entry !== null && entryKey !== null && pendingEntryKey === entryKey;
  const explicit =
    entry !== null &&
    selection !== seen.carried &&
    isExplicitSelectionFor(selection, entry.worktreeLocalId);
  const ready = !hydrating;
  const landingChatId =
    pending && !explicit && ready
      ? resolveRemoteControlQuestionLanding(summaries, currentChatId)
      : null;

  // An explicit choice settles the entry at once, so a question arriving
  // later cannot redirect it; a ready scope settles it with the decision.
  // Render-phase, as the shell adjusts its other selection state.
  if (pending && (explicit || (ready && landingChatId === null))) {
    setPendingEntryKey(null);
  }

  // Read through a ref so a host callback rebuilt each render does not keep
  // restarting the deferral below.
  const onLandRef = useRef(onLand);
  useLayoutEffect(() => {
    onLandRef.current = onLand;
  });

  useEffect(() => {
    if (landingChatId === null || entryKey === null) return;
    // One task later: a restored panel layout adopts its own active chat in
    // the same commit the scope becomes ready, and the panel grid holds that
    // adoption until the shell agrees. Landing after it moves the restored
    // panel instead of racing it.
    // A new entry, an explicit choice, or a changed decision re-runs this
    // effect, and the cleanup cancels the stale landing.
    const timer = setTimeout(() => {
      onLandRef.current(landingChatId);
      setPendingEntryKey(null);
    }, 0);
    return (): void => {
      clearTimeout(timer);
    };
  }, [entryKey, landingChatId]);
}
