import { randomUUID } from 'node:crypto';
import { BRAND } from '@canopy/brand/current';
import type { AppAdvisorAction } from '@canopy/desktop-shared/types';
import {
  getSessionInterfaceToolRegistry,
  resolveSessionInterfaceTools,
} from '@canopy/desktop-shared/node/agent/interface-tool-binding';
import { routeRendererToolRequest } from '../ipc/app-advisor';

export const AGENT_CHAT_INTERFACE_TEXTS = Object.freeze({
  needsWindow: `Starting a chat in a new worktree needs the ${BRAND.displayName} window open. Open the app and try again.`,
});

export function advisorInterfaceTools(
  chatId: string,
): ReturnType<typeof resolveSessionInterfaceTools> {
  return resolveSessionInterfaceTools({ assistantMode: 'app-advisor', chatId });
}

export function agentChatInterfacePresent(chat: {
  projectId: string;
  worktreeId: string;
  chatId: string;
  action: AppAdvisorAction;
}): boolean {
  const live = getSessionInterfaceToolRegistry()?.available().toolNames ?? [];
  if (live.includes('ui.app_advisor.present')) return true;
  return (
    routeRendererToolRequest({
      kind: 'dispatch_action',
      requestId: randomUUID(),
      action: chat.action,
      originProjectId: chat.projectId,
      originWorktreeId: chat.worktreeId,
      originChatTabId: chat.chatId,
    }) !== null
  );
}
