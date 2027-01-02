import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  BotWorkPanelEntryPoint,
  BotWorkPanelOpenRequest,
} from '@canopy/desktop-shared/lib/bot-work';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import { isDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import {
  isRevealingBotWorkActivity,
  openBotWorkPanel,
  revealBotWorkActivity,
} from '@/lib/panels/open-bot-work-panel';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import {
  selectBotWorkDialog,
  selectBotWorkItem,
} from '@/stores/botWorkPanelStore';
import { makeWorktreePanelKey } from '@/stores/panelLayoutStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export function openShownBotWork({
  botId,
  itemId,
  entryPoint,
}: BotWorkPanelOpenRequest): boolean {
  const { scopedWorkspaceId, activeWorkEntryId } =
    useStandaloneChatStore.getState();
  if (
    !isBotId(botId) ||
    !isDesktopBotWorkEnabled() ||
    scopedWorkspaceId === null ||
    scopedWorkspaceId !== projectIdForBotId(botId) ||
    activeWorkEntryId === null
  )
    return false;
  const worktreeKey = makeWorktreePanelKey(
    scopedWorkspaceId,
    activeWorkEntryId,
  );
  if (entryPoint === 'agent_action' && isRevealingBotWorkActivity(worktreeKey))
    return true;
  if (entryPoint !== 'agent_action') selectBotWorkDialog(null);
  useArchivedContainersStore.getState().closeViewer();
  useStandaloneChatStore.getState().closeArchiveOverlay();
  if (entryPoint === 'bot_menu' && itemId === null) {
    void revealBotWorkActivity(worktreeKey).catch(reportClientAppError);
    return true;
  }
  if (entryPoint !== 'agent_action') selectBotWorkItem(botId, itemId);
  void openBotWorkPanel({
    projectId: scopedWorkspaceId,
    worktreeId: activeWorkEntryId,
  }).catch(reportClientAppError);
  return true;
}

export function openBotWork(
  botId: string,
  itemId: string | null,
  entryPoint: BotWorkPanelEntryPoint,
): void {
  const request = { botId, itemId, entryPoint };
  const inPlace =
    useAppAdvisorStore.getState().layout !== 'floating' &&
    openShownBotWork(request);
  void window.api.botWork
    .openPanel({ ...request, inPlace })
    .catch(reportClientAppError);
}
