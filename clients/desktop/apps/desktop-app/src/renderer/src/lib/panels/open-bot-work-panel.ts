import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import { replaceBotWorkRequest } from '@/lib/bots/bot-work-request';
import {
  activityCardHost,
  useActivityCardStore,
} from '@/stores/activityCardStore';
import {
  raiseActionFailure,
  worktreeFailurePlace,
} from '@/stores/actionFailureStore';
import { splitWorktreeKey } from '@/stores/chat/utils';
import {
  makeWorktreePanelKey,
  usePanelLayoutStore,
} from '@/stores/panelLayoutStore';
import { openContentPanel, type ContentPanelSeed } from './chat-panel-sync';
import {
  BOT_WORK_PANEL_TITLE,
  canAddBotWorkPanel,
  forgetUnarrangedBotLayout,
  hasBotWorkPanel,
} from './bot-work-panel';
import { DEFAULT_BOT_WORK_PANEL_ID } from './panel-group-ids';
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
