import type {
  ChatRuntimeState,
  ChatStateChangedEvent,
} from '@canopy/desktop-shared/types';
import { isStreamedChatStateEvent } from '@canopy/desktop-shared/lib/chat-state-cadence';
import type {
  FrameBatchedStoreView,
  FrameScheduler,
} from './frame-batched-store-view';
import { chatScopeKey } from './revisioned-sync';
import {
  delegationStreamRunKey,
  type DelegationStreamScopeHints,
} from './types';

export function isStreamedContentEvent(
  event: ChatStateChangedEvent,
  runtimeByChatId: Readonly<Record<string, ChatRuntimeState>>,
  delegationStreamHints: Readonly<Record<string, DelegationStreamScopeHints>>,
): boolean {
  const runs =
    delegationStreamHints[chatScopeKey(event.projectId, event.worktreeId)]
      ?.runs;
  return isStreamedChatStateEvent(
    event,
    (chatId) => runtimeByChatId[chatId],
    (run) =>
      runs?.[
        delegationStreamRunKey(run.chatId, run.delegationId, run.runGeneration)
      ]?.cardRevision,
  );
}

export function applyChatStateChangedForRender<S>(
  event: ChatStateChangedEvent,
  options: {
    apply: (event: ChatStateChangedEvent) => void;
    runtimeByChatId: Readonly<Record<string, ChatRuntimeState>>;
    delegationStreamHints: Readonly<Record<string, DelegationStreamScopeHints>>;
    view: FrameBatchedStoreView<S>;
    scheduler: FrameScheduler;
  },
): void {
  if (
    isStreamedContentEvent(
      event,
      options.runtimeByChatId,
      options.delegationStreamHints,
    )
  ) {
    options.view.deferNotifications(options.scheduler, () =>
      options.apply(event),
    );
    return;
  }
  options.view.notifyOnce(() => options.apply(event));
}
