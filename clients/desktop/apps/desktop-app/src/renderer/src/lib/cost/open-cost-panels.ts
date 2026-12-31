import {
  clampPanelTitle,
  isSessionBreakdownPanelInstance,
  type PanelKind,
} from '@canopy/protocol';
import { useChatStore } from '@/stores/chatStore';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';
import {
  openContentPanel,
  type ContentPanelIntent,
  type ContentPanelOpenResult,
  type ContentPanelSeed,
} from '@/lib/panels/chat-panel-sync';
import { ensureMinimalDestination } from '@/lib/panels/minimal-layout';

export const COST_PANEL_TITLE = 'Cost';
export const SESSION_BREAKDOWN_PANEL_NAME = 'Session breakdown';
export const COST_PANEL_ID = 'panel-cost';

export interface CostPanelScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

const FAILED: ContentPanelOpenResult = { status: 'failed' };

function worktreeKeyOf(scope: CostPanelScope): string {
  return makeWorktreePanelKey(scope.projectId, scope.worktreeId);
}

function placementIntent(
  worktreeKey: string,
  kind: PanelKind,
): ContentPanelIntent {
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  if (layout === undefined) return { kind: 'auto' };
  if (getWorkspaceLayoutMode(worktreeKey) === 'minimal') {
    const groupId = ensureMinimalDestination(worktreeKey, kind);
    return groupId === null ? { kind: 'auto' } : { kind: 'group', groupId };
  }
  const groupId = layout.activeGroupId;
  return groupId !== null && layout.groups[groupId] !== undefined
    ? { kind: 'group', groupId }
    : { kind: 'auto' };
}

export function costPanelSeed(): ContentPanelSeed {
  return {
    kind: 'cost',
    panelId: COST_PANEL_ID,
    title: COST_PANEL_TITLE,
    instance: {},
  };
}

export function sessionBreakdownPanelIdFor(chatId: string): string {
  return `panel-session-breakdown-${chatId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export function sessionBreakdownTitleFor(
  scope: CostPanelScope,
  chatId: string,
): string {
  const state = useChatStore.getState();
  const key = worktreeKeyOf(scope);
  const live = state.worktreeChats[key]?.tabs.find((tab) => tab.id === chatId);
  const archived = state.archivedChats[key]?.find(
    (chat) => chat.chatId === chatId,
  );
  const title = (live?.title ?? archived?.title ?? '').trim();
  return clampPanelTitle(
    title.length > 0 ? title : SESSION_BREAKDOWN_PANEL_NAME,
  );
}

export function sessionBreakdownPanelSeed(
  chatId: string,
  title: string,
): ContentPanelSeed {
  return {
    kind: 'session-breakdown',
    panelId: sessionBreakdownPanelIdFor(chatId),
    title: clampPanelTitle(title),
    instance: { chatId },
  };
}

export function openCostPanel(
  scope: CostPanelScope,
): Promise<ContentPanelOpenResult> {
  const worktreeKey = worktreeKeyOf(scope);
  return openContentPanel(worktreeKey, costPanelSeed(), {
    intent: placementIntent(worktreeKey, 'cost'),
  });
}

export function openSessionBreakdownPanel(
  scope: CostPanelScope,
  chatId: string,
): Promise<ContentPanelOpenResult> {
  if (!isSessionBreakdownPanelInstance({ chatId })) {
    return Promise.resolve(FAILED);
  }
  const worktreeKey = worktreeKeyOf(scope);
  return openContentPanel(
    worktreeKey,
    sessionBreakdownPanelSeed(chatId, sessionBreakdownTitleFor(scope, chatId)),
    { intent: placementIntent(worktreeKey, 'session-breakdown') },
  );
}
