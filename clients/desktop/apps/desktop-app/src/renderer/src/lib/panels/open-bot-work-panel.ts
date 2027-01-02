import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import {
  currentBotWorkRequest,
  replaceBotWorkRequest,
} from '@/lib/bots/bot-work-request';
import {
  activityCardHost,
  useActivityCardStore,
  type ActivityCardHost,
} from '@/stores/activityCardStore';
import { useActivitySectionRevealStore } from '@/stores/activitySectionRevealStore';
import { selectBotWorkItem } from '@/stores/botWorkPanelStore';
import {
  raiseActionFailure,
  worktreeFailurePlace,
} from '@/stores/actionFailureStore';
import { splitWorktreeKey } from '@/stores/chat/utils';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { openContentPanel, type ContentPanelSeed } from './chat-panel-sync';
import {
  BOT_WORK_PANEL_TITLE,
  canAddBotWorkPanel,
  forgetUnarrangedBotLayout,
  hasBotWorkPanel,
} from './bot-work-panel';
import {
  DEFAULT_BOT_WORK_PANEL_ID,
  DEFAULT_CHAT_GROUP_ID,
} from './panel-group-ids';
import { revealPanel } from './panel-reveal';
import { ensureWorktreePanelLayout } from './persistence-bridge';
import {
  createWorkspaceSideGroup,
  openSideGroupId,
  workspacePanelGroups,
} from './workspace-side-group';

export interface BotWorkPanelScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export function hiddenChatTarget(
  layout: WorktreePanelLayout,
  focused: string | undefined,
): Pick<ActivityCardHost, 'groupId' | 'panelId'> | undefined {
  const chats = Object.entries(layout.groups).flatMap(([groupId, group]) =>
    group.tabs.flatMap((tab) =>
      tab.kind === 'chat' && tab.instance?.chatTabId
        ? [{ groupId, panelId: tab.panelId }]
        : [],
    ),
  );
  const active = layout.groups[DEFAULT_CHAT_GROUP_ID]?.activePanelId;
  return (
    chats.find((chat) => chat.panelId === focused) ??
    chats.find((chat) => chat.panelId === active) ??
    chats.find((chat) => chat.groupId === DEFAULT_CHAT_GROUP_ID) ??
    chats[0]
  );
}

let pendingReveal: { worktreeKey: string; request: number } | undefined;

export function isRevealingBotWorkActivity(worktreeKey: string): boolean {
  return (
    pendingReveal?.worktreeKey === worktreeKey &&
    pendingReveal.request === currentBotWorkRequest()
  );
}

export async function revealBotWorkActivity(
  worktreeKey: string,
): Promise<void> {
  const scope = splitWorktreeKey(worktreeKey);
  const botId = botIdForProjectId(scope.projectId);
  const request = replaceBotWorkRequest(botId);
  pendingReveal = { worktreeKey, request };
  try {
    await ensureWorktreePanelLayout(worktreeKey);
  } finally {
    if (pendingReveal?.request === request) pendingReveal = undefined;
  }
  const { scopedWorkspaceId, activeWorkEntryId } =
    useStandaloneChatStore.getState();
  if (
    request !== currentBotWorkRequest() ||
    scopedWorkspaceId !== scope.projectId ||
    activeWorkEntryId !== scope.worktreeId ||
    !canAddBotWorkPanel(worktreeKey)
  )
    return;
  const card = useActivityCardStore.getState();
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  const focused = card.focusedChatPanels[worktreeKey];
  if (!activityCardHost(layout, focused)) {
    const target = layout && hiddenChatTarget(layout, focused);
    if (!target) {
      if (botId !== null) selectBotWorkItem(botId, null);
      await openBotWorkPanel(scope);
      return;
    }
    revealPanel({ layoutKey: worktreeKey, ...target });
    card.setFocusedChatPanel(worktreeKey, target.panelId);
  }
  card.revealForSession(worktreeKey);
  useActivitySectionRevealStore
    .getState()
    .requestSectionExpand(worktreeKey, 'bot-work');
}

const BOT_WORK_PANEL_SEED: ContentPanelSeed = {
  kind: 'bot-work',
  panelId: DEFAULT_BOT_WORK_PANEL_ID,
  title: BOT_WORK_PANEL_TITLE,
  instance: {},
};

async function placePanel(
  worktreeKey: string,
  groupId: string | null,
): Promise<boolean> {
  const opened = await openContentPanel(
    worktreeKey,
    BOT_WORK_PANEL_SEED,
    groupId === null ? {} : { intent: { kind: 'group', groupId } },
  );
  return opened.status === 'placed' || opened.status === 'revealed';
}

async function openPanel(
  worktreeKey: string,
  groupId?: string,
): Promise<boolean> {
  await ensureWorktreePanelLayout(worktreeKey);
  if (!canAddBotWorkPanel(worktreeKey)) return false;
  forgetUnarrangedBotLayout(worktreeKey);
  if (hasBotWorkPanel(worktreeKey)) return placePanel(worktreeKey, null);
  if (groupId !== undefined) return placePanel(worktreeKey, groupId);
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  if (layout === undefined) return false;
  const host = activityCardHost(
    layout,
    useActivityCardStore.getState().focusedChatPanels[worktreeKey],
  );
  const sideId = openSideGroupId(layout);
  if (sideId !== null) return placePanel(worktreeKey, sideId);
  const { root, anchor } = workspacePanelGroups(layout, host?.groupId);
  if (layout.maximizedGroupId !== null)
    usePanelLayoutStore
      .getState()
      .maximizeGroup(worktreeKey, layout.maximizedGroupId, false);
  const created = createWorkspaceSideGroup(worktreeKey, root ?? anchor, true);
  return created !== null && placePanel(worktreeKey, created);
}

export async function openBotWorkPanel(
  scope: BotWorkPanelScope,
  groupId?: string,
): Promise<boolean> {
  replaceBotWorkRequest(botIdForProjectId(scope.projectId));
  const worktreeKey = makeWorktreePanelKey(scope.projectId, scope.worktreeId);
  if (await openPanel(worktreeKey, groupId)) return true;
  raiseActionFailure(worktreeFailurePlace(scope), {
    source: 'bot-work-open',
    message: "Couldn't open Work.",
    retry: async () => {
      await openBotWorkPanel(scope, groupId);
    },
  });
  return false;
}

export function openBotWorkPanelInGroup(
  worktreeKey: string,
  groupId: string,
): Promise<boolean> {
  return openBotWorkPanel(splitWorktreeKey(worktreeKey), groupId);
}
