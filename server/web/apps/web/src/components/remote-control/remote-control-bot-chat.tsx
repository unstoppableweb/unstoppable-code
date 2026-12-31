'use client';

import {
  useEffect,
  useId,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useChatStore } from '@canopy/app-state';
import type { CanopyClient } from '@canopy/app-core';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import type { ChatPanelSendContext } from '@canopy/ui-app';
import {
  BotSignInNotices,
  BotWorkspaceFrame,
  BotWorkspaceUnavailable,
} from '@canopy/ui-app/bots';
import { BotContextProjectChip } from '@canopy/ui-shared/components';
import type { AgentSentReceivingContext } from '@canopy/ui-shared';
import { useDirectOrchestrator } from '@/components/chat/use-direct-orchestrator';
import { useWebBotWork } from '@/components/bots/web-bot-work';
import { selectAppAdvisorChatMessages } from './remote-control-app-advisor-chat';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import {
  RemoteControlSharedChatPanel,
  snapshotChatMessages,
} from './remote-control-shared-chat-panel';
import type { RemoteControlSessionShellState } from './remote-control-types';

export interface BotContextProject {
  readonly id: string;
  readonly name: string;
}

export interface RemoteControlBotChatProps {
  readonly bot: BotRecord;
  readonly client: CanopyClient;
  readonly state: RemoteControlSessionShellState;
  readonly sessionId: string;
  readonly visibleStatus: RemoteControlConnectionStatus;
  readonly commandsDisabled: boolean;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  readonly initialContextProject?: BotContextProject;
  readonly mobile?: boolean;
  readonly onClose: () => void;
  readonly onOpenSettings?: () => void;
  readonly onOpenBotsList: () => void;
  readonly onWorkingBotChange?: (botId: string | null) => void;
  readonly emptyState?: ReactNode;
}

const TEST_ID_PREFIX = 'remote-control-bot';

export function RemoteControlBotChat({
  bot,
  client,
  state,
  sessionId,
  visibleStatus,
  commandsDisabled,
  onSendCommand,
  initialContextProject,
  mobile = false,
  onClose,
  onOpenBotsList,
  onWorkingBotChange,
  onOpenSettings,
  emptyState,
}: RemoteControlBotChatProps): JSX.Element {
  const botId = bot.botId;
  const reader = useDirectOrchestrator({
    child: client,
    open: true,
    epoch: 0,
    botId,
  });
  const projected = reader.project(state) ?? state;
  const work = useWebBotWork(
    client,
    bot,
    useId(),
    projected.appAdvisorChats,
    commandsDisabled,
    onOpenSettings,
    onOpenBotsList,
  );
  const { request } = reader;
  const [listCommandId, setListCommandId] = useState<string | null | undefined>(
    undefined,
  );
  useEffect(() => {
    let live = true;
    queueMicrotask(() => {
      if (live) setListCommandId(request(undefined));
    });
    return (): void => {
      live = false;
    };
  }, [request]);
  const listFailed =
    listCommandId === null ||
    (listCommandId !== undefined &&
      projected.failedCommandErrors[listCommandId] !== undefined);
  const [settledListCommandId, setSettledListCommandId] = useState<
    string | null
  >(null);
  const listLoaded =
    typeof listCommandId === 'string' &&
    (settledListCommandId === listCommandId ||
      projected.completedCommandIds.includes(listCommandId));
  if (listLoaded && settledListCommandId !== listCommandId) {
    setSettledListCommandId(listCommandId);
  }
  const primary = listLoaded
    ? projected.appAdvisorChats?.find((chat) => chat.role === 'primary')
    : undefined;
  const primaryChatId = primary?.chatId;
  const working = primary?.turnActive === true && !listFailed;
  useEffect(() => {
    if (!working || !onWorkingBotChange) return;
    onWorkingBotChange(botId);
    return () => onWorkingBotChange(null);
  }, [botId, onWorkingBotChange, working]);

  const [historyCommandId, setHistoryCommandId] = useState<string | null>(null);
  useEffect(() => {
    if (primaryChatId === undefined) return undefined;
    let live = true;
    queueMicrotask(() => {
      if (live) setHistoryCommandId(request({ chatLocalId: primaryChatId }));
    });
    return (): void => {
      live = false;
    };
  }, [
    request,
    primaryChatId,
    primary?.messageCount,
    primary?.lastMessageAt,
    primary?.turnActive,
  ]);
  const historyRead =
    historyCommandId !== null &&
    (projected.completedCommandIds.includes(historyCommandId) ||
      projected.failedCommandErrors[historyCommandId] !== undefined);

  const snapshotViewMessages = useMemo(
    () => selectAppAdvisorChatMessages(projected.chatMessages, primaryChatId),
    [projected.chatMessages, primaryChatId],
  );
  const snapshotMessages = useMemo(
    () => snapshotChatMessages(snapshotViewMessages),
    [snapshotViewMessages],
  );

  const [contextProject, setContextProject] = useState<
    BotContextProject | undefined
  >(initialContextProject);
  const bindOptimisticSend = useChatStore((s) => s.bindOptimisticSend);
  const rollbackOptimisticSend = useChatStore((s) => s.rollbackOptimisticSend);
  const receivingContext = useMemo<AgentSentReceivingContext>(
    () => ({ kind: 'bot', botId }),
    [botId],
  );

  if (
    !(commandsDisabled && work.aside) &&
    (listFailed || (listLoaded && primary === undefined))
  ) {
    return (
      <BotWorkspaceUnavailable
        bot={bot}
        mobile={mobile}
        onClose={onClose}
        onOpenSettings={onOpenSettings}
        onOpenBotsList={onOpenBotsList}
        testIdPrefix={TEST_ID_PREFIX}
      />
    );
  }

  const handleSend = async (
    text: string,
    context: ChatPanelSendContext,
  ): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed || primary === undefined) return;
    const chatId = primary.chatId;
    const sentProject = contextProject;
    setContextProject(undefined);
    const userMessageId = crypto.randomUUID();
    const { optimisticLocalId } = context;
    if (optimisticLocalId !== undefined) {
      bindOptimisticSend(chatId, { optimisticLocalId, userMessageId });
    }
    const payload = {
      botId,
      chatId,
      ...(primary.workEntryId === undefined
        ? {}
        : { workEntryId: primary.workEntryId }),
      userMessageId,
      text: trimmed,
      ...(context.fileReferences && context.fileReferences.length > 0
        ? { fileReferences: context.fileReferences }
        : {}),
      ...(sentProject === undefined
        ? {}
        : { contextProjectId: sentProject.id }),
    };
    try {
      const result = await onSendCommand({
        type: 'portal.app_advisor.send',
        payload,
      });
      if (result.ok === false || result.error !== undefined) {
        throw new Error(result.error ?? 'Bot send failed.');
      }
    } catch (error) {
      if (optimisticLocalId !== undefined) {
        rollbackOptimisticSend(chatId, { localId: optimisticLocalId });
      }
      if (sentProject !== undefined) {
        setContextProject((current) => current ?? sentProject);
      }
      throw error;
    }
  };
  const handleStop = (): void => {
    if (primaryChatId === undefined) return;
    void onSendCommand({
      type: 'portal.app_advisor.cancel',
      payload: { botId, chatId: primaryChatId },
    }).catch(() => undefined);
  };

  return (
    <BotWorkspaceFrame
      bot={bot}
      mobile={mobile}
      onClose={onClose}
      onOpenSettings={onOpenSettings}
      testIdPrefix={TEST_ID_PREFIX}
      activityAction={work.activityAction}
      aside={work.aside}
    >
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-testid={`${TEST_ID_PREFIX}-chat`}
      >
        <div className="mx-auto w-full max-w-[var(--chat-reading-width)] shrink-0 px-4 pt-3 empty:hidden">
          <BotSignInNotices
            bots={client.capabilities.bots === true ? client.bots : undefined}
            botId={botId}
            botName={bot.name}
          />
        </div>
        <RemoteControlSharedChatPanel
          chatId={primaryChatId ?? `bot:${botId}`}
          startedAsChatId={`bot:${botId}`}
          snapshotMessages={snapshotMessages}
          turnActive={primary?.turnActive}
          queueTargetReady={primary !== undefined}
          receivingContext={receivingContext}
          foldSilentRuns
          onSend={
            commandsDisabled || primary === undefined ? undefined : handleSend
          }
          onStop={commandsDisabled ? undefined : handleStop}
          historyLoading={
            !listLoaded ||
            ((primary?.messageCount ?? 0) > 0 &&
              snapshotMessages.length === 0 &&
              !historyRead)
          }
          sessionId={sessionId}
          modelLabel={primary?.modelLabel}
          providerType={primary?.providerType}
          visibleStatus={visibleStatus}
          canUsePlanMode={false}
          emptyState={emptyState}
          composerNotice={
            contextProject === undefined ? null : (
              <div
                className="flex min-w-0 px-2 pt-2"
                data-testid="bot-context-project-chip"
              >
                <BotContextProjectChip
                  name={contextProject.name}
                  onRemove={(): void => setContextProject(undefined)}
                />
              </div>
            )
          }
        />
      </div>
    </BotWorkspaceFrame>
  );
}
