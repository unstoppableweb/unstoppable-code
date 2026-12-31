import {
  useCallback,
  useEffect,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  BotWorkChatAddress,
  BotWorkItem,
  BotWorkLink,
  BotWorkQuestion,
} from '@canopy/protocol/canopy-core';
import { isBotId } from '@canopy/protocol/chat-targets';
import {
  botWorkNeedsYou,
  botWorkSection,
  useBotWorkRecord,
  type BotWorkTabProps,
} from '@canopy/ui-app/bots/work';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { useDesktopBotWorkEnabled } from '@/lib/bots/bot-work-enabled';
import { openBotTaskInPlace } from '@/lib/bots/open-bot-task-in-place';
import { openBotWork } from '@/lib/bots/open-bot-work';
import {
  sendBotWorkAnswer,
  useAppAdvisorStore,
} from '@/stores/appAdvisorStore';
import {
  selectBotWorkItem,
  useBotWorkPanelStore,
} from '@/stores/botWorkPanelStore';
import {
  DesktopBotWorkEntryContext,
  DesktopBotWorkTabContext,
  type DesktopBotWorkEntry,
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

async function answerBotWork(
  pending: BotWorkQuestion,
  answer: Parameters<NonNullable<BotWorkTabProps['onAnswer']>>[1],
): Promise<boolean> {
  await sendBotWorkAnswer(pending.requestId, pending.chatId, answer);
  return true;
}

export function DesktopBotWorkProvider({
  botId,
  projectId,
  children,
}: {
  readonly botId: string;
  readonly projectId: string;
  readonly children: (section: ReturnType<typeof botWorkSection>) => ReactNode;
}): JSX.Element {
  const enabled = useDesktopBotWorkEnabled();
  const bots =
    enabled && ipcCanopyClient.capabilities.bots === true
      ? ipcCanopyClient.bots
      : undefined;
  const available = bots?.botWork !== undefined;
  const record = useBotWorkRecord(bots, botId);
  const pendingQuestions = useAppAdvisorStore(
    (state) => state.pendingQuestions,
  );
  const questions = useMemo(
    () =>
      pendingQuestions.flatMap(({ requestId, chatId, scope, question }) =>
        chatId &&
        scope?.projectId === projectId &&
        question.id?.startsWith('work:')
          ? [{ requestId, chatId, question }]
          : [],
      ),
    [pendingQuestions, projectId],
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
            questions,
            selectedItemId,
            onSelectItem,
            onAnswer: answerBotWork,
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
      questions,
      selectedItemId,
      onSelectItem,
      onOpenLink,
      onOpenOrigin,
    ],
  );
  const needsYou = state.status === 'ready' && botWorkNeedsYou(state.items);
  const entry = useMemo(
    (): DesktopBotWorkEntry | null =>
      available
        ? {
            needsYou,
            open: (): void => openBotWork(botId, null, 'primary_tab'),
          }
        : null,
    [available, botId, needsYou],
  );
  return (
    <DesktopBotWorkEntryContext.Provider value={entry}>
      <DesktopBotWorkTabContext.Provider value={tab}>
        {children(
          available
            ? botWorkSection(
                state,
                (itemId): void => openBotWork(botId, itemId, 'activity'),
                refresh,
                'bot-work-card',
              )
            : undefined,
        )}
      </DesktopBotWorkTabContext.Provider>
    </DesktopBotWorkEntryContext.Provider>
  );
}
