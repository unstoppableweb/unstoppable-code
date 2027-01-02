import { useCallback, useEffect, useMemo, type JSX } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  BotWorkChatAddress,
  BotWorkItem,
  BotWorkLink,
} from '@canopy/protocol/canopy-core';
import { isBotId } from '@canopy/protocol/chat-targets';
import {
  botWorkNeedsYou,
  BotWorkPanelConnected,
  useBotWorkRecord,
  type BotWorkPanelConnectedProps,
  type BotWorkTabProps,
} from '@canopy/ui-app/bots/work';
import { useBotWorkDecisions } from '@canopy/ui-app/bots/decisions';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import { openBotTaskInPlace } from '@/lib/bots/open-bot-task-in-place';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import {
  selectBotWorkDialog,
  selectBotWorkItem,
  useBotWorkPanelStore,
} from '@/stores/botWorkPanelStore';
import {
  DesktopBotWorkNeedsYouContext,
  DesktopBotWorkTabContext,
} from './desktop-bot-work-context';
import { useShownBotId } from './useBotWorkspace';

export function useBotWorkPanelOpenRequests(): void {
  const enabled = useDesktopBotWorkEnabled();
  const shown = useShownBotId();
  useEffect(() => {
    if (!enabled) return undefined;
    return window.api.botWork.onPanelOpen(({ botId }) => {
      const advisor = useAppAdvisorStore.getState();
      const showsBot = advisor.open && shown === botId;
      if (showsBot && advisor.layout === 'docked') return;
      if (showsBot && advisor.layout === 'full') advisor.openDialog();
      else advisor.openBot(botId, { docked: true, forBotWork: true });
    });
  }, [enabled, shown]);
}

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

export function DesktopBotWorkProvider({
  botId,
  children,
}: {
  readonly botId: string;
  readonly children: BotWorkPanelConnectedProps['children'];
}): JSX.Element {
  const enabled = useDesktopBotWorkEnabled();
  const bots =
    enabled && ipcCanopyClient.capabilities.bots === true
      ? ipcCanopyClient.bots
      : undefined;
  const available = bots?.botWork !== undefined;
  const record = useBotWorkRecord(bots, botId);
  const dialogItemId = useBotWorkPanelStore(({ dialog }) =>
    dialog?.botId === botId ? dialog.itemId : null,
  );
  useEffect(() => {
    if (!available) return undefined;
    return (): void => selectBotWorkDialog(null);
  }, [available]);
  const selectFromActivity = useCallback(
    (itemId: string | null): void => {
      selectBotWorkDialog(itemId === null ? null : { botId, itemId });
      if (itemId !== null) {
        void window.api.botWork
          .openPanel({ botId, itemId, entryPoint: 'activity', inPlace: true })
          .catch(reportClientAppError);
      }
    },
    [botId],
  );
  const decisions = useBotWorkDecisions(bots, botId);
  const onOpenDecision = useCallback(
    (itemId: string): void => {
      const decisionId = decisions?.decisionIdFor(itemId) ?? null;
      if (decisionId === null) return;
      selectBotWorkDialog(null);
      void openAgentArtifactNavigation({ kind: 'bot_decision', decisionId });
    },
    [decisions],
  );
  const decisionEntry = useMemo(
    () =>
      decisions === null
        ? {}
        : { decisionWaits: decisions.decisionWaits, onOpenDecision },
    [decisions, onOpenDecision],
  );
  const selectedItemId = useBotWorkPanelStore(
    (state) => state.selected[botId] ?? null,
  );
  const onSelectItem = useCallback(
    (itemId: string | null): void => selectBotWorkItem(botId, itemId),
    [botId],
  );
  const onOpenLink = useCallback(
    (_item: BotWorkItem, link: BotWorkLink): void => {
      if (link.kind === 'chat') openBotWorkChat(link.address, bots);
      else if (link.kind === 'url')
        void window.api.browser
          .openExternal({ url: link.url })
          .catch(reportClientAppError);
    },
    [bots],
  );
  const onOpenOrigin = useCallback(
    (item: BotWorkItem): void => {
      if (item.origin !== null) openBotWorkChat(item.origin.address, bots);
    },
    [bots],
  );
  const { state, refresh } = record;
  const tab = useMemo(
    (): BotWorkTabProps | null =>
      available
        ? {
            bots,
            botId,
            record: { state, refresh },
            selectedItemId,
            onSelectItem,
            ...decisionEntry,
            onOpenLink,
            onOpenOrigin,
            testIdPrefix: 'bot-work',
          }
        : null,
    [
      available,
      bots,
      botId,
      state,
      refresh,
      decisionEntry,
      selectedItemId,
      onSelectItem,
      onOpenLink,
      onOpenOrigin,
    ],
  );
  const needsYou =
    state.status === 'ready' &&
    botWorkNeedsYou(state.items, decisions?.decisionWaits);
  return (
    <DesktopBotWorkNeedsYouContext.Provider value={available && needsYou}>
      <DesktopBotWorkTabContext.Provider value={tab}>
        <BotWorkPanelConnected
          bots={bots}
          botId={botId}
          record={record}
          selectedItemId={dialogItemId}
          onSelectItem={selectFromActivity}
          {...decisionEntry}
          onOpenLink={onOpenLink}
          onOpenOrigin={onOpenOrigin}
          testIdPrefix="bot-work-card"
        >
          {children}
        </BotWorkPanelConnected>
      </DesktopBotWorkTabContext.Provider>
    </DesktopBotWorkNeedsYouContext.Provider>
  );
}
