import type { StoreApi } from 'zustand';
import type { ChatRuntimeState } from '@canopy/desktop-shared/types';
import type { ChatState } from './state';

const ACTIVE_RUNTIME_STATUSES: ReadonlySet<ChatRuntimeState['status']> =
  new Set<ChatRuntimeState['status']>([
    'starting',
    'streaming',
    'completing',
    'awaiting_input',
  ]);

export function runtimeRunsTurn(
  runtime: Pick<ChatRuntimeState, 'status'> | undefined,
): boolean {
  return runtime !== undefined && ACTIVE_RUNTIME_STATUSES.has(runtime.status);
}

export function whenMessageRuns(
  store: Pick<StoreApi<ChatState>, 'getState' | 'subscribe'>,
  chatId: string,
  messageId: string,
  onRuns: () => void,
): () => void {
  const runs = (state: ChatState): boolean => {
    const runtime = state.runtimeByChatId[chatId];
    return (
      runtimeRunsTurn(runtime) &&
      runtime?.activeTurn?.userMessageId === messageId
    );
  };
  if (runs(store.getState())) {
    onRuns();
    return () => undefined;
  }
  const stop = store.subscribe((state) => {
    if (!runs(state)) return;
    stop();
    onRuns();
  });
  return stop;
}
