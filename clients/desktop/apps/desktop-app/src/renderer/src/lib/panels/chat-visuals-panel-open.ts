import { requestChatVisualReveal, type ChatVisualOwner } from '@canopy/ui-app';
import {
  CHAT_VISUALS_PANEL_KIND,
  CHAT_VISUALS_PANEL_TITLE,
  findPanelByInstanceKey,
  getPanelInstanceKey,
  makeWorktreePanelKey,
  rebindChatVisualsPanel,
} from '@canopy/ui-app/panel-layout-store';
import { desktopChatVisualsKey } from '@/lib/desktop-chat-visuals-key';
import {
  openContentPanel,
  type ContentPanelOpenResult,
} from './chat-panel-sync';

export interface DesktopChatVisualScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type DesktopChatVisualsPanelOpenResult =
  | ContentPanelOpenResult
  | { readonly status: 'missing-chat' };

export async function openDesktopChatVisualsPanel(
  scope: DesktopChatVisualScope,
): Promise<DesktopChatVisualsPanelOpenResult> {
  const worktreeKey = makeWorktreePanelKey(scope.projectId, scope.worktreeId);
  const chat = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({
      kind: 'chat',
      instance: { chatTabId: scope.chatId },
    }),
  );
  if (chat === null) return { status: 'missing-chat' };
  rebindChatVisualsPanel(worktreeKey, scope.chatId);
  return openContentPanel(
    worktreeKey,
    {
      kind: CHAT_VISUALS_PANEL_KIND,
      panelId: `panel-chat-visuals-${worktreeKey}`,
      title: CHAT_VISUALS_PANEL_TITLE,
      instance: { chatId: scope.chatId },
    },
    chat.layoutKey === worktreeKey
      ? { origin: { chatTabId: scope.chatId } }
      : {},
  );
}

export async function expandDesktopChatVisual(
  scope: DesktopChatVisualScope,
  owner: ChatVisualOwner,
): Promise<boolean> {
  const result = await openDesktopChatVisualsPanel(scope);
  if (result.status !== 'placed' && result.status !== 'revealed') return false;
  requestChatVisualReveal(desktopChatVisualsKey(scope), owner.toolUseId);
  return true;
}
