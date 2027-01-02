import type { CoreChatQueueEntryFile } from '@canopy/protocol/canopy-core';
import { typedChatDaemonError } from './daemon-chat-session';
import {
  daemonRouted,
  queryDaemonChatQueueSnapshot,
} from './daemon-chat-live-turns-route';
import {
  daemonSession,
  type ChatLiveTurnRouteOptions,
  type Queries,
} from './live-turns-route-session';

export interface MainHostedQueueRowPart {
  readonly id: string;
  readonly text: string;
  readonly textLength: number;
  readonly revision?: number;
  readonly editLocked?: true;
  readonly messageId?: string;
  readonly waitingReason?: string;
  readonly files?: readonly CoreChatQueueEntryFile[];
  readonly filesWithheld?: true;
}

type QueueRowRead = NonNullable<
  Parameters<Queries['core.chat.queue.snapshot.get']>[0]['entry']
>;

export async function readDaemonChatQueueRow(
  scope: { projectId: string; worktreeId: string },
  entry: QueueRowRead,
  options: ChatLiveTurnRouteOptions = {},
): Promise<MainHostedQueueRowPart | null | undefined> {
  if (!daemonRouted(options)) return null;
  try {
    const client = await daemonSession(options);
    const { snapshots } = await queryDaemonChatQueueSnapshot(client, {
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      entry,
    });
    const row = snapshots.find(({ chatId }) => chatId === entry.chatId)
      ?.queue[0];
    if (!row) return undefined;
    const { id, text, revision, textLength, files, filesWithheld } = row;
    const { supersedesUserMessageId: messageId, waitingReason } = row;
    return {
      id,
      text,
      textLength: textLength ?? text.length,
      ...(typeof revision === 'number' && { revision }),
      ...(row.editLocked === true && { editLocked: true as const }),
      ...(typeof messageId === 'string' && { messageId }),
      ...(typeof waitingReason === 'string' && { waitingReason }),
      ...(files && { files }),
      ...(filesWithheld && { filesWithheld }),
    };
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}
