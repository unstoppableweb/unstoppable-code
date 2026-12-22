import { useCallback, useEffect, type JSX } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import type {
  BotWorkChatAddress,
  BotWorkItem,
  BotWorkLink,
} from '@canopy/protocol/canopy-core';
import { isBotId } from '@canopy/protocol/chat-targets';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { BotWorkPanelConnected } from '@canopy/ui-app/bots/work';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { openBotTaskInPlace } from '@/lib/bots/open-bot-task-in-place';
import type { BotWorkPanelEntryPoint } from '@canopy/desktop-shared/lib/bot-work';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import {
  closeBotWorkPanel,
  requestBotWorkPanel,
  selectBotWorkItem,
  useBotWorkPanelStore,
} from '@/stores/botWorkPanelStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';

/** Whether the desktop shows a Bot's Work panel: Bots and Bot work on. */
export function useDesktopBotWorkEnabled(): boolean {
  const botsOn = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const workOn = useFeatureFlagsStore((flags) =>
    flags.isEnabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotWork.key),
  );
  return botsOn && workOn;
}

/**
 * Shows a Bot's Work panel from its chat (a tracking line's Open, the
 * check-in card), in whichever window shows the chat: main relays it to the
 * main window, where the panel lives beside the Bot page.
 */
export function openBotWorkPanelFromChat(
  botId: string,
  itemId: string | null,
  entryPoint: Exclude<BotWorkPanelEntryPoint, 'header'>,
): void {
  void window.api.botWork
    .openPanel({ botId, itemId, entryPoint })
    .catch(reportClientAppError);
}

/** The header opened the panel beside itself; main records it. */
export function noteBotWorkPanelOpenedFromHeader(botId: string): void {
  void window.api.botWork
    .openPanel({ botId, itemId: null, entryPoint: 'header' })
    .catch(reportClientAppError);
}

/**
 * The main window takes main's checked requests to show a Bot's Work panel:
 * the Bot page takes it once it shows that Bot, docking the Bot first when
 * its page isn't open here.
 */
export function useBotWorkPanelOpenRequests(): void {
  const enabled = useDesktopBotWorkEnabled();
  useEffect(() => {
    if (!enabled) return undefined;
    return window.api.botWork.onPanelOpen((request) => {
      requestBotWorkPanel(request.botId, request.itemId);
      const advisor = useAppAdvisorStore.getState();
      if (!(advisor.open && advisor.layout === 'docked'))
        advisor.openBot(request.botId, { docked: true });
    });
  }, [enabled]);
}

/** Opens a chat a work item names, by the routes the work card's Open uses. */
export function openBotWorkChat(
  address: BotWorkChatAddress,
  bots: Parameters<typeof openBotTaskInPlace>[1],
): void {
  if ('botId' in address) {
    if (!isBotId(address.botId)) return;
    void openBotTaskInPlace(
      { botId: address.botId, taskId: address.taskId, chatId: address.chatId },
      bots,
    ).catch(reportClientAppError);
    return;
  }
  void openAgentArtifactNavigation({
    kind: 'worktree_chat',
    projectId: address.projectId,
    worktreeId: address.taskId,
    chatId: address.chatId,
  }).catch(reportClientAppError);
}

/**
 * A Bot's Work panel beside its page on this computer: the shared panel over
 * the desktop's client, with every action, and links that open a chat in
 * place or a URL in the external browser.
 */
export function DesktopBotWorkPanel({
  botId,
}: {
  readonly botId: string;
}): JSX.Element {
  const client = useOptionalCanopyClient();
  const bots = client?.capabilities.bots === true ? client.bots : undefined;
  const selectedItemId = useBotWorkPanelStore((s) => s.selectedItemId);
  const openLink = useCallback(
    (_item: BotWorkItem, link: BotWorkLink): void => {
      if (link.kind === 'chat') openBotWorkChat(link.address, bots);
      else if (link.kind === 'url')
        void window.api.browser
          .openExternal({ url: link.url })
          .catch(reportClientAppError);
    },
    [bots],
  );
  const openOrigin = useCallback(
    (item: BotWorkItem): void => {
      if (item.origin !== null) openBotWorkChat(item.origin.address, bots);
    },
    [bots],
  );
  return (
    <BotWorkPanelConnected
      key={botId}
      bots={bots}
      botId={botId}
      selectedItemId={selectedItemId}
      onSelectItem={selectBotWorkItem}
      onClose={closeBotWorkPanel}
      onOpenLink={openLink}
      onOpenOrigin={openOrigin}
      testIdPrefix="bot-work"
    />
  );
}
