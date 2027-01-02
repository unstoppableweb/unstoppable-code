'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { INSERT_CHAT_TEXT_EVENT } from '@canopy/app-core';

const COMPOSING_EVENTS = [
  'beforeinput',
  'paste',
  'drop',
  'change',
  'canopy:insert-file-reference',
  INSERT_CHAT_TEXT_EVENT,
];

export interface RemoteControlQuestionLandingSummary {
  readonly chatId: string;
  readonly pendingQuestions?: readonly { readonly answered: boolean }[];
}

export function summaryHasUnansweredQuestion(
  summary: RemoteControlQuestionLandingSummary,
): boolean {
  return (summary.pendingQuestions ?? []).some(
    (question) => !question.answered,
  );
}

export function resolveRemoteControlQuestionLanding(
  ordered: readonly RemoteControlQuestionLandingSummary[],
  currentChatId: string | undefined,
): string | null {
  const waiting = ordered.filter(summaryHasUnansweredQuestion);
  if (waiting.length === 0) return null;
  if (waiting.some((summary) => summary.chatId === currentChatId)) return null;
  return waiting[0]?.chatId ?? null;
}

export interface RemoteControlWorktreeChatSelection {
  readonly worktreeLocalId: string;
  readonly chatId: string;
}

const implicitSelections = new WeakSet<RemoteControlWorktreeChatSelection>();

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
  readonly entry: {
    readonly workspaceLocalId: string;
    readonly worktreeLocalId: string;
  } | null;
  readonly summaries: readonly RemoteControlQuestionLandingSummary[];
  readonly selection: RemoteControlWorktreeChatSelection | undefined;
  readonly currentChatId: string | undefined;
  readonly hydrating: boolean;
  readonly openedOnChat: boolean;
  readonly onLand: (chatId: string) => void;
}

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
  const [pendingEntryKey, setPendingEntryKey] = useState<string | null>(() =>
    openedOnChat ? null : entryKey,
  );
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

  if (pending && (explicit || (ready && landingChatId === null))) {
    setPendingEntryKey(null);
  }

  useEffect(() => {
    if (!pending) return undefined;
    const stay = (): void => setPendingEntryKey(null);
    for (const name of COMPOSING_EVENTS)
      document.addEventListener(name, stay, true);
    return (): void => {
      for (const name of COMPOSING_EVENTS)
        document.removeEventListener(name, stay, true);
    };
  }, [pending, entryKey]);

  const onLandRef = useRef(onLand);
  useLayoutEffect(() => {
    onLandRef.current = onLand;
  });

  useEffect(() => {
    if (landingChatId === null || entryKey === null) return;
    const timer = setTimeout(() => {
      onLandRef.current(landingChatId);
      setPendingEntryKey(null);
    }, 0);
    return (): void => {
      clearTimeout(timer);
    };
  }, [entryKey, landingChatId]);
}
