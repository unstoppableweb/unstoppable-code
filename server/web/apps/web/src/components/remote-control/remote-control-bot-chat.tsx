'use client';

// ---------------------------------------------------------------------------
// A custom Bot's page on a directly controlled computer (BOTS-09, CAN-8412).
//
// The Bot's own chats come from the computer's client the way the
// Orchestrator's do (`useDirectOrchestrator` with the Bot's ID): its chat
// list from `appAdvisor.chats` and its Primary chat's transcript from
// `chat.history`, re-read whenever the list says the Primary changed. The
// transcript reads silent replies from that history, so runs of silent
// background turns fold into one line as on desktop. Sends go to the Bot's
// Primary chat, with the project chip's project for that message only.
//
// A computer that can't serve the Bot's chats (Bots off there, no Primary
// yet, or a read that failed) shows the shared "not available here" note.
// ---------------------------------------------------------------------------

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

/** The project a custom Bot's composer chip names (BOTS-09). */
export interface BotContextProject {
  readonly id: string;
  readonly name: string;
}

export interface RemoteControlBotChatProps {
  readonly bot: BotRecord;
  /** The directly controlled computer's client. */
  readonly client: CanopyClient;
  readonly state: RemoteControlSessionShellState;
  readonly sessionId: string;
  readonly visibleStatus: RemoteControlConnectionStatus;
  readonly commandsDisabled: boolean;
  readonly onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  /** The chip shown when the page opens, from a pinned project row. */
  readonly initialContextProject?: BotContextProject;
  readonly mobile?: boolean;
  readonly onClose: () => void;
  readonly onOpenSettings?: () => void;
  readonly onOpenBotsList: () => void;
  /** The Bot's setup, shown while its Primary chat is empty (CAN-10615). */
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
  onOpenSettings,
  emptyState,
}: RemoteControlBotChatProps): JSX.Element {
  const botId = bot.botId;
  // The Bot's Work panel, read only, from its glyph and name.
  const work = useWebBotWork(
    client.capabilities.bots === true ? client.bots : undefined,
    botId,
    useId(),
  );
  const reader = useDirectOrchestrator({
    child: client,
    open: true,
    epoch: 0,
    botId,
  });
  const projected = reader.project(state) ?? state;
  const { request } = reader;
  // `undefined` until asked; `null` when the computer can't serve the read.
  const [listCommandId, setListCommandId] = useState<string | null | undefined>(
    undefined,
  );
  // Each read's command ID is stored after the effect, as the shell does,
  // so the render that asked never sets state.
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
  // completedCommandIds keeps only recent IDs, and every history read below
  // adds one, so the list's settlement is kept the first time it shows, as
  // the App Advisor chat keeps its own. A new list command starts unsettled.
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

  // The list re-reads as the Bot's chats stream; the Primary's transcript
  // follows each change it reports.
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

  if (listFailed || (listLoaded && primary === undefined)) {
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

  const handleSend = (text: string, context: ChatPanelSendContext): void => {
    const trimmed = text.trim();
    if (!trimmed || primary === undefined) return;
    const chatId = primary.chatId;
    // The chip goes with this message only, as on desktop.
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
    void onSendCommand({ type: 'portal.app_advisor.send', payload })
      .then((result) => {
        if (result.ok === false || result.error !== undefined) {
          throw new Error(result.error ?? 'Bot send failed.');
        }
      })
      .catch(() => {
        if (optimisticLocalId !== undefined) {
          rollbackOptimisticSend(chatId, { localId: optimisticLocalId });
        }
        // A refused send gives its chip back, unless a newer one replaced it.
        if (sentProject !== undefined) {
          setContextProject((current) => current ?? sentProject);
        }
      });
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
      {...(work.wrapIdentity === undefined
        ? {}
        : { wrapIdentity: work.wrapIdentity })}
      aside={work.aside}
    >
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-testid={`${TEST_ID_PREFIX}-chat`}
      >
        <RemoteControlSharedChatPanel
          chatId={primaryChatId ?? `bot:${botId}`}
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
