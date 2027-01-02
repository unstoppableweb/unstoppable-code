import type {
  ChatActivePlanContext,
  ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import { followsLocalSend } from '@/stores/chat/local-refusal';
import {
  localSendOwner,
  ownsLocalSend,
  watchLocalSendOwner,
} from '@/stores/chat/local-send-owner';
import { useChatStore } from '@/stores/chatStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { resolveSelectionTargetTabId } from '@/lib/editorSelectionContext';
import {
  resolveOwningWorktreeChatId,
  type OwningWorktreeScope,
} from '@/lib/chat/owningWorktreeChat';

export type WorkspaceCommentDispatchResult =
  | { readonly ok: true; readonly chatId: string }
  | {
      readonly ok: false;
      readonly reason: 'no-chat' | 'rejected' | 'owner-changed';
    };

type WorkspaceCommentHiddenContext = NonNullable<
  ChatSendMessageRequest['hiddenContext']
>;

export interface WorkspaceCommentDispatchOptions {
  readonly activePlan?: ChatActivePlanContext;
  readonly chatId?: string;
}

function withdrawRendererQueuedComments(
  target: OwningWorktreeScope & { readonly chatId: string },
  hiddenContext: WorkspaceCommentHiddenContext,
): void {
  const index =
    useChatStore
      .getState()
      .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
        (tab) => tab.id === target.chatId,
      )
      ?.queuedMessages.findIndex(
        (entry) => entry.dispatchOptions?.hiddenContext === hiddenContext,
      ) ?? -1;
  if (index < 0) return;
  useChatStore.getState().clearQueuedMessage(index, {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  });
}

export async function dispatchWorkspaceComments(
  scope: OwningWorktreeScope,
  message: string,
  hiddenContext: WorkspaceCommentHiddenContext,
  options?: WorkspaceCommentDispatchOptions,
): Promise<WorkspaceCommentDispatchResult> {
  const localAccountEpoch = localSendOwner(scope.projectId);
  const changed: WorkspaceCommentDispatchResult = {
    ok: false,
    reason: 'owner-changed',
  };
  const refused: WorkspaceCommentDispatchResult = {
    ok: false,
    reason: 'rejected',
  };
  const unsent = (): WorkspaceCommentDispatchResult =>
    followsLocalSend(localAccountEpoch) ? refused : changed;
  const worktree =
    useChatStore.getState().worktreeChats[
      `${scope.projectId}/${scope.worktreeId}`
    ];
  const requestedChatId = options?.chatId;
  if (
    requestedChatId !== undefined &&
    !worktree?.tabs.some((tab) => tab.id === requestedChatId)
  ) {
    return { ok: false, reason: 'no-chat' };
  }
  const inlineChatId =
    requestedChatId ??
    (worktree
      ? resolveSelectionTargetTabId({
          tabs: worktree.tabs,
          activeTabId: worktree.activeTabId,
          lastActiveEditableChatId: worktree.lastActiveEditableChatId,
        })
      : null);

  let chatId = inlineChatId;
  if (!chatId) {
    let stopWatching: (() => void) | undefined;
    const ownerLeft = new Promise<null>((resolve) => {
      stopWatching = watchLocalSendOwner(localAccountEpoch, () =>
        resolve(null),
      );
    });
    try {
      chatId = await Promise.race([
        resolveOwningWorktreeChatId(scope),
        ownerLeft,
      ]);
      if (!ownsLocalSend(localAccountEpoch)) return unsent();
    } catch {
      return ownsLocalSend(localAccountEpoch)
        ? { ok: false, reason: 'no-chat' }
        : unsent();
    } finally {
      stopWatching?.();
    }
  }
  if (!chatId) {
    return { ok: false, reason: 'no-chat' };
  }
  const target = { ...scope, chatId };
  const dispatchHiddenContext: WorkspaceCommentHiddenContext = {
    ...hiddenContext,
  };

  useChatStore.getState().switchTab(chatId, scope);

  return new Promise<WorkspaceCommentDispatchResult>((resolve) => {
    let settled = false;
    const settle = (result: WorkspaceCommentDispatchResult): void => {
      if (settled) return;
      settled = true;
      stopWatching();
      resolve(followsLocalSend(localAccountEpoch) ? result : changed);
    };
    const watch = (owner: number | undefined): (() => void) =>
      watchLocalSendOwner(owner, () => {
        if (followsLocalSend(localAccountEpoch))
          stopWatching = watch(
            useWorkspaceContextStore.getState().accountEpoch,
          );
        else settle(changed);
      });
    let stopWatching = watch(localAccountEpoch);
    const sent: WorkspaceCommentDispatchResult = {
      ok: true,
      chatId: target.chatId,
    };
    void useChatStore
      .getState()
      .sendMessage(message, undefined, target, undefined, {
        hiddenContext: dispatchHiddenContext,
        localAccountEpoch,
        textKeptByCaller: true,
        ...(options?.activePlan ? { activePlan: options.activePlan } : {}),
        composerAttachmentsReserved: true,
        throwOnDispatchFailure: true,
        onDispatchAccepted: () => {
          queueMicrotask(() => settle(sent));
        },
        onQueuedWithoutDispatch: (queue) => {
          if (settled) return;
          if (queue === 'host') {
            settle(sent);
            return;
          }
          withdrawRendererQueuedComments(target, dispatchHiddenContext);
          settle(refused);
        },
        onDispatchRejected: () => settle(refused),
        onPreDispatchRejected: () => settle(refused),
      })
      .catch(() => settle(refused));
  });
}

export async function submitWorkspaceComments(
  scope: OwningWorktreeScope,
  message: string,
  hiddenContext: WorkspaceCommentHiddenContext,
  options?: WorkspaceCommentDispatchOptions,
): Promise<boolean> {
  return (
    await dispatchWorkspaceComments(scope, message, hiddenContext, options)
  ).ok;
}
