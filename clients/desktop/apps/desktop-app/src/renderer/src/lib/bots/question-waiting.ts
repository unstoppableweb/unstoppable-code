import type { ChatRuntimeState } from '@canopy/desktop-shared/types';

interface QuestionWaitingSource {
  readonly worktreeChats: Readonly<
    Record<string, { readonly tabs: readonly { readonly id: string }[] }>
  >;
  readonly runtimeByChatId: Readonly<Record<string, ChatRuntimeState>>;
}

export function chatAwaitsQuestion(
  runtime: ChatRuntimeState | undefined,
): boolean {
  return (
    runtime?.turn?.current?.pauses.some(
      (pause) => pause.endedAtMs === undefined,
    ) === true
  );
}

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
