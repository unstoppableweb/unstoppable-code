import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { BotWorkPanelEntryPoint } from '@canopy/desktop-shared/lib/bot-work';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import { isDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import { openBotWorkPanel } from '@/lib/panels/open-bot-work-panel';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import { useArchivedContainersStore } from '@/stores/archivedContainersStore';
import { selectBotWorkItem } from '@/stores/botWorkPanelStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export function openShownBotWork(
  botId: string,
  itemId: string | null,
  keepSelection = false,
): boolean {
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
  useArchivedContainersStore.getState().closeViewer();
  useStandaloneChatStore.getState().closeArchiveOverlay();
  if (!keepSelection) selectBotWorkItem(botId, itemId);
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
  const inPlace =
    useAppAdvisorStore.getState().layout !== 'floating' &&
    openShownBotWork(botId, itemId);
  void window.api.botWork
    .openPanel({ botId, itemId, entryPoint, inPlace })
    .catch(reportClientAppError);
}
