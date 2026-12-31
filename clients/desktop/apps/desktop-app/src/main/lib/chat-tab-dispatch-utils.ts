import type { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import { sendToWindow } from './window-send';
import { getChatStateService } from '../services/chat-state-service';
import { mainHostedTurnFor } from '../canopy-runtime/daemon-chat-provider-event-route';

export async function emitChatDispatchFailure(args: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  errorMessage: string;
  getWindow: () => BrowserWindow | null;
  turnUserMessageId?: string;
}): Promise<void> {
  getExecutionObservabilityIngest().completeChatTurn(
    args.projectId,
    args.worktreeId,
    args.chatId,
    'failure',
    args.errorMessage,
    { setupFailure: true },
  );
  const data = {
    type: 'error',
    error: args.errorMessage,
  } as const;
  const hosted = mainHostedTurnFor(args, args.turnUserMessageId);
  if (hosted) {
    await hosted
      .forward({
        data,
        source: 'provider',
        mutationId: `${args.chatId}:${hosted.target.userMessageId}:dispatch-failure`,
        turnUserMessageId: hosted.target.userMessageId,
      })
      .finally(() => hosted.settle('failed').catch(() => undefined));
  } else
    await getChatStateService().ingestProviderEvent({
      projectId: args.projectId,
      worktreeId: args.worktreeId,
      chatId: args.chatId,
      data,
      mutationId: `dispatch-failure:${args.chatId}:${randomUUID()}`,
      source: 'provider',
    });
  sendToWindow(args.getWindow(), IPC_CHANNELS.chatEvent, {
    projectId: args.projectId,
    worktreeId: args.worktreeId,
    chatId: args.chatId,
    data,
  });
}
