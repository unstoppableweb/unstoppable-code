import type { ChatCancelRequest } from '@canopy/desktop-shared/types';
import { getChatSessionLiveness } from '@canopy/core-runtime/node/agent/session';
import {
  captureChatTurnStop,
  type ChatTurnStopContext,
} from './chat-turn-cancel';
import { runningMainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';
import { hasActiveTransientRetryForChat } from './transient-error-retry-service';

export function captureChatTurnStopWithTurn(request: ChatCancelRequest): {
  readonly context: ChatTurnStopContext;
  readonly userMessageId: string | undefined;
} {
  const context = captureChatTurnStop(request);
  return { context, userMessageId: context.turn?.userMessageId };
}

export function hasChatTurnToStop(request: ChatCancelRequest): boolean {
  const { turn, preparations } = captureChatTurnStop(request);
  const { projectId, worktreeId, chatId } = request;
  return (
    turn !== undefined ||
    runningMainHostedTurn(request, { includePending: true }) !== undefined ||
    getChatSessionLiveness(projectId, worktreeId, chatId).foreground ||
    (preparations?.size ?? 0) > 0 ||
    hasActiveTransientRetryForChat(request)
  );
}
