import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import type { ConversationPresentationView } from '@/lib/cloud-client/conversation-host-binding';

export function projectCloudChatSnapshot(
  state: RemoteControlSessionShellState,
  chatId: string,
  view: Pick<ConversationPresentationView, 'transcript' | 'hasMoreHistory'>,
): RemoteControlSessionShellState {
  return {
    ...state,
    cloudChatHasOlderMessages: {
      ...state.cloudChatHasOlderMessages,
      [chatId]: view.hasMoreHistory,
    },
    chatMessages: [
      ...state.chatMessages.filter((message) => message.localChatId !== chatId),
      ...view.transcript.flatMap((row) => row.projected),
    ],
  };
}
