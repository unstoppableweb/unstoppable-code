import { useLayoutEffect } from 'react';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import { registerWebFeedbackChatContext } from '@/lib/canopy-client/web-feedback-context';
import type { RemoteControlSessionShellState } from './remote-control-types';
import type { RemoteControlSidebarTarget } from './remote-control-target-types';

export function useRemoteControlFeedbackContext({
  state,
  target,
  chatId,
  visible,
}: {
  state: Pick<
    RemoteControlSessionShellState,
    'standaloneChats' | 'chatSummaries'
  >;
  target: RemoteControlSidebarTarget;
  chatId?: string;
  visible: boolean;
}): void {
  const selectedChatId = visible ? chatId : undefined;
  const chat =
    selectedChatId === undefined
      ? undefined
      : target.kind === 'standalone-chat'
        ? state.standaloneChats.find((chat) => chat.localId === selectedChatId)
        : state.chatSummaries.find((chat) => chat.chatId === selectedChatId);
  // Standalone projectLocalId is a one-shot chat container, not a workspace.
  const workspaceId =
    visible && (target.kind === 'worktree' || target.kind === 'workspace')
      ? target.workspaceLocalId
      : undefined;
  const provider = chat?.executionHarness ?? chat?.providerType;
  const model = chat?.model;

  useLayoutEffect(
    () =>
      registerWebFeedbackChatContext({
        ...(selectedChatId
          ? { chatId: cloudExternalIdOf(selectedChatId) }
          : {}),
        ...(workspaceId ? { workspaceId: cloudExternalIdOf(workspaceId) } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
      }),
    [selectedChatId, workspaceId, provider, model],
  );
}
