import {
  AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
  IPC_CHANNELS,
  type AiCreditsRoutingStatusEventData,
  type ChatInterestChatRef,
  type ChatInterestDeclaration,
} from '@canopy/desktop-shared/types';
import type { NativeTurnBinding } from '../canopy-runtime/daemon-turn-credentials';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getMainWindow } from '../lib/main-window-focus';
import { sendToWindow } from '../lib/window-send';

const MAX_CHAT_ROUTE_MARKS = 10_000;

export interface ChatRouteEvent extends ChatInterestChatRef {
  readonly data: AiCreditsRoutingStatusEventData;
}

const marks = new Map<string, AiCreditsRoutingStatusEventData>();

function markKey({
  projectId,
  worktreeId,
  chatId,
}: ChatInterestChatRef): string {
  return JSON.stringify([projectId, worktreeId, chatId]);
}

export function noteChatRoute(
  chat: ChatInterestChatRef,
  { active, accountProxyRouted, provider }: AiCreditsRoutingStatusEventData,
): void {
  const key = markKey(chat);
  marks.delete(key);
  marks.set(key, {
    type: AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
    active,
    ...(accountProxyRouted === true && { accountProxyRouted: true }),
    provider,
  });
  for (const oldest of marks.keys()) {
    if (marks.size <= MAX_CHAT_ROUTE_MARKS) break;
    marks.delete(oldest);
  }
}

export function chatRouteEventsFor({
  focused,
  warm,
}: Pick<ChatInterestDeclaration, 'focused' | 'warm'>): ChatRouteEvent[] {
  return [...focused, ...warm].flatMap(({ projectId, worktreeId, chatId }) => {
    const chat = { projectId, worktreeId, chatId };
    const data = marks.get(markKey(chat));
    return data ? [{ ...chat, data }] : [];
  });
}

export function markDaemonTurnRoute(
  { scope, provider, route }: NativeTurnBinding,
  send: (event: ChatRouteEvent) => void = (event) => {
    sendToWindow(getMainWindow(), IPC_CHANNELS.chatEvent, event);
  },
): void {
  const chat = {
    projectId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
  };
  const data: AiCreditsRoutingStatusEventData = {
    type: AI_CREDITS_ROUTING_STATUS_EVENT_TYPE,
    active: route === 'aiCredits' || route === 'modelGateway',
    ...(route === 'accountProxy' && { accountProxyRouted: true }),
    provider,
  };
  noteChatRoute(chat, data);
  try {
    send({ ...chat, data });
  } catch (error) {
    logMainProcessWarn('[agent-owner] The billing mark was not sent', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}
