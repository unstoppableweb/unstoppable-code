import type { ChatRuntimeState } from '@canopy/desktop-shared/types';

/** The chat-store fields a Work Entry's waiting question is read from. */
interface QuestionWaitingSource {
  readonly worktreeChats: Readonly<
    Record<string, { readonly tabs: readonly { readonly id: string }[] }>
  >;
  readonly runtimeByChatId: Readonly<Record<string, ChatRuntimeState>>;
}

/**
 * CAN-9517: a Bot chat waits on the person's answer while its turn holds an
 * open question pause, or (CAN-9963) an open approval pause. Main opens that
 * pause before it asks and closes it once the question or card is answered,
 * dismissed or aborted, and the canonical
 * record reaches each window that tracks the chat's scope; the main window
 * tracks every Bot's that can wait (`useBotChatsTracked`).
 * So the cue is the pending question itself: a read sweep does not clear it.
 */
export function chatAwaitsQuestion(
  runtime: ChatRuntimeState | undefined,
): boolean {
  return (
    runtime?.turn?.current?.pauses.some(
      (pause) => pause.endedAtMs === undefined,
    ) === true
  );
}

/** Whether a chat of the `<projectId>/<worktreeId>` Work Entry waits. */
export function workEntryAwaitsQuestion(
  state: QuestionWaitingSource,
  key: string,
): boolean {
  return (
    state.worktreeChats[key]?.tabs.some((tab) =>
      chatAwaitsQuestion(state.runtimeByChatId[tab.id]),
    ) === true
  );
}

/**
 * Whether a chat of any Work Entry of the Bot project `projectId` waits, its
 * Primary's included: the roll-up its sidebar row shows, Bot row or nav row,
 * like its working spinner, so a folded or hidden chat list never hides a
 * waiting question.
 */
export function botAwaitsQuestion(
  state: QuestionWaitingSource,
  projectId: string,
): boolean {
  const prefix = `${projectId}/`;
  for (const key in state.worktreeChats) {
    if (key.startsWith(prefix) && workEntryAwaitsQuestion(state, key)) {
      return true;
    }
  }
  return false;
}
