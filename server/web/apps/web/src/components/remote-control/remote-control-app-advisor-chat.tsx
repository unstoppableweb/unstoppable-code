'use client';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

import type { OrchestratorWorkEntrySummary as RemoteControlAppAdvisorWorkEntrySummary } from '@canopy/ui-app/orchestrator/OrchestratorNav';
export type { OrchestratorWorkEntrySummary as RemoteControlAppAdvisorWorkEntrySummary } from '@canopy/ui-app/orchestrator/OrchestratorNav';

import { RemoteControlCommandFailure } from '@/lib/remote-control/command-completion';
import { ORCHESTRATOR_LABEL, chatTabLabel } from '@canopy/protocol';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import type { AgentExecutionHarness } from '@canopy/protocol/models';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useCanopyClient, useChatStore } from '@canopy/app-state';
import {
  TranscriptReadHostContext,
  type AskUserQuestionInteraction,
  type ChatPanelSendContext,
  type TranscriptReadHost,
} from '@canopy/ui-app';
import { useRemoteControlTranscriptReads } from './remote-control-transcript-reads-context';
import {
  renderRemoteControlDelegationChildBlock,
  renderRemoteControlDelegationChildRows,
} from './chat/remote-control-delegation-child-rows';
import {
  REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS,
  type RemoteControlAskUserQuestionAnswer,
  type RemoteControlConnectionStatus,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentReceivingContext } from '@canopy/ui-shared';
import { Button, Count } from '@canopy/ui-shared/components';
import { BOT_CONVERSATIONS_COPY } from '@canopy/ui-app/bots';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import { AppAdvisorIcon } from '@canopy/ui-shared/icons/AppIcons';
import { PanelTabBar } from '@canopy/ui-shared/components/panels';
import { RemoteControlChatTabLeadingContent } from './panels/remote-control-panel-grid';
import { isSameModelSelection } from '@canopy/protocol/agents';
import {
  clearAskUserQuestionDraft,
  getAskUserQuestionDraft,
  setAskUserQuestionDraft,
} from '@/lib/remote-control/ask-user-question-drafts';
import { ChatTabBar } from './chat/chat-tab-bar';
import { useRemoteControlComposerQuestion } from './use-remote-control-composer-question';
import { foldToolResultsIntoToolUses } from './remote-control-chat-selectors';
import { orderRemoteControlChatMessagesForDisplay } from './remote-control-chat-optimistic';
import {
  RemoteControlSharedChatPanel,
  snapshotChatMessages,
} from './remote-control-shared-chat-panel';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlAppAdvisorChatSummary,
  RemoteControlChatMessageView,
  RemoteControlChatSummaryEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';
import { REMOTE_CONTROL_STATE_HYDRATION_MAX_WAIT_MS } from './use-remote-control-state-request';
import { useRemoteControlWatcherDeletion } from './use-remote-control-watcher-deletion';

const APP_ADVISOR_RECEIVING_CONTEXT: AgentSentReceivingContext = {
  kind: 'bot',
  botId: APP_ADVISOR_BOT_ID,
};

export interface RemoteControlAppAdvisorChatProps {
  mobile: boolean;
  tabControls?: ReactNode;
  sessionId: string;
  state: RemoteControlSessionShellState;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  selectedWorkEntryId?: string | null;
  onViewedChatChange?: (chatId: string | null) => void;
  requestedChat?: { readonly chatId: string } | null;
  onRequestedChatHandled?: (request: { readonly chatId: string }) => void;
}

const PROVISIONAL_CHAT_ID = 'pending-app-advisor';
export const LEGACY_WORK_ENTRY_ID = 'legacy-app-advisor';

export function selectAppAdvisorChatMessages(
  messages: ReadonlyArray<RemoteControlChatMessageView>,
  chatId: string | undefined,
): RemoteControlChatMessageView[] {
  if (chatId === undefined) return [];
  return foldToolResultsIntoToolUses(
    orderRemoteControlChatMessagesForDisplay(
      messages.filter(
        (m) => m.scope === 'app_advisor' && m.localChatId === chatId,
      ),
    ),
  );
}

export function selectAppAdvisorChatSummaries(
  state: Pick<RemoteControlSessionShellState, 'appAdvisorChats'>,
  workEntryId?: string,
): RemoteControlAppAdvisorChatSummary[] {
  return (state.appAdvisorChats ?? [])
    .filter(
      (summary) =>
        workEntryId === undefined ||
        (summary.workEntryId ?? LEGACY_WORK_ENTRY_ID) === workEntryId,
    )
    .slice()
    .sort((a, b) => {
      const ao = a.order;
      const bo = b.order;
      const aHas = typeof ao === 'number';
      const bHas = typeof bo === 'number';
      if (aHas && bHas) {
        if (ao !== bo) return ao - bo;
      } else if (aHas !== bHas) {
        return aHas ? -1 : 1;
      }
      const ak = a.createdAt ?? '';
      const bk = b.createdAt ?? '';
      const byCreated = ak.localeCompare(bk);
      return byCreated !== 0 ? byCreated : a.chatId.localeCompare(b.chatId);
    });
}

function hasUnansweredQuestion(
  summary: RemoteControlAppAdvisorChatSummary,
): boolean {
  return (summary.pendingQuestions ?? []).some(
    (question) => !question.answered,
  );
}

export function selectAppAdvisorWorkEntries(
  state: Pick<
    RemoteControlSessionShellState,
    'appAdvisorChats' | 'appAdvisorWorkEntries'
  >,
): RemoteControlAppAdvisorWorkEntrySummary[] {
  const entries = new Map<string, RemoteControlAppAdvisorWorkEntrySummary>();
  for (const summary of state.appAdvisorChats ?? []) {
    const id = summary.workEntryId ?? LEGACY_WORK_ENTRY_ID;
    const current = entries.get(id);
    if (current) {
      current.chatCount += 1;
      current.turnActive ||= summary.turnActive === true;
      current.hasUnread ||= summary.hasUnread === true;
      current.hasQuestion ||= hasUnansweredQuestion(summary);
      continue;
    }
    entries.set(id, {
      id,
      title:
        summary.workEntryTitle ??
        (summary.customTitle?.trim() || undefined) ??
        summary.description ??
        summary.title ??
        'New chat',
      createdAt: summary.workEntryCreatedAt ?? summary.createdAt,
      lastMessageAt: summary.workEntryLastMessageAt ?? summary.lastMessageAt,
      order: summary.workEntryOrder,
      providerType: summary.providerType,
      turnActive: summary.turnActive === true,
      hasUnread: summary.hasUnread === true,
      hasQuestion: hasUnansweredQuestion(summary),
      chatCount: 1,
    });
  }
  for (const entry of state.appAdvisorWorkEntries ?? []) {
    const current = entries.get(entry.id);
    if (current) {
      current.order ??= entry.order;
      continue;
    }
    entries.set(entry.id, {
      id: entry.id,
      title: entry.title ?? 'New chat',
      createdAt: entry.createdAt,
      lastMessageAt: entry.lastMessageAt,
      order: entry.order,
      turnActive: false,
      hasUnread: false,
      hasQuestion: false,
      chatCount: 0,
    });
  }
  return [...entries.values()].sort((a, b) => {
    const aPrimary = a.id === BOT_PRIMARY_SCOPE_ID;
    if (aPrimary !== (b.id === BOT_PRIMARY_SCOPE_ID)) return aPrimary ? -1 : 1;
    const aHasOrder = typeof a.order === 'number';
    const bHasOrder = typeof b.order === 'number';
    if (aHasOrder && bHasOrder && a.order !== b.order) {
      return (a.order ?? 0) - (b.order ?? 0);
    }
    if (aHasOrder !== bHasOrder) return aHasOrder ? -1 : 1;
    const byCreated = (a.createdAt ?? '').localeCompare(b.createdAt ?? '');
    return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id);
  });
}

function OrchestratorTabs({
  summaries,
  selected,
  onSelect,
  onCreate,
  streaming,
  controls,
}: {
  summaries: readonly RemoteControlAppAdvisorChatSummary[];
  selected: string | null;
  onSelect: (id: string) => void;
  onCreate?: () => void;
  streaming: ReadonlySet<string>;
  controls?: ReactNode;
}): ReactNode {
  const [order, setOrder] = useState<string[]>([]);
  const { tabs, byId, primary } = useMemo(() => {
    const byId = new Map(summaries.map((summary) => [summary.chatId, summary]));
    const primary = summaries.find(
      (summary) => summary.role === 'primary',
    )?.chatId;
    const ids = new Set([
      ...(primary ? [primary] : []),
      ...order,
      ...byId.keys(),
    ]);
    const tabs = Array.from(ids).flatMap((panelId) => {
      const summary = byId.get(panelId);
      return summary
        ? [
            {
              panelId,
              kind: 'chat',
              title:
                panelId === primary
                  ? BOT_CONVERSATIONS_COPY.primaryChat
                  : chatTabLabel(summary),
            },
          ]
        : [];
    });
    return { tabs, byId, primary };
  }, [order, summaries]);
  return (
    <div className="canopy-panel-group-title" data-fill-tabs="">
      <PanelTabBar
        groupId="orchestrator"
        tabStyle="fill"
        tabs={tabs}
        activePanelId={selected}
        onSelectTab={(_, id) => onSelect(id)}
        isTabTitlePrivate={() => true}
        canDragTab={(tab) => tab.panelId !== primary}
        onReorderTab={(_, id, index) => {
          if (id === primary || !byId.has(id)) return;
          const ids = tabs
            .map((tab) => tab.panelId)
            .filter((tabId) => tabId !== id);
          ids.splice(Math.max(primary ? 1 : 0, index), 0, id);
          setOrder(ids);
        }}
        canCloseTab={() => false}
        onCloseTab={() => {}}
        addTab={
          onCreate ? { label: 'New chat', onAddTab: onCreate } : undefined
        }
        renderTabIcon={({ panelId }) => {
          const chat = byId.get(panelId);
          if (
            chat &&
            panelId === primary &&
            !streaming.has(panelId) &&
            !hasUnansweredQuestion(chat) &&
            (!chat.hasUnread || selected === panelId)
          ) {
            return (
              <OrchestratorGlyph
                size="xs"
                fallback={<AppAdvisorIcon size="sm" />}
              />
            );
          }
          return (
            chat && (
              <RemoteControlChatTabLeadingContent
                chatId={panelId}
                provider={chat.providerType ?? ''}
                streaming={streaming.has(panelId)}
                question={hasUnansweredQuestion(chat)}
                planReview={false}
                unread={chat.hasUnread === true && selected !== panelId}
                backgroundTasks={0}
              />
            )
          );
        }}
        renderTabTrailing={({ panelId }) => {
          const count = byId.get(panelId)?.armedWatcherCount ?? 0;
          return count > 0 ? (
            <span
              className="inline-flex shrink-0 text-2xs"
              title={`${count} armed watcher${count === 1 ? '' : 's'}`}
              data-testid="remote-control-chat-tab-watcher-badge"
            >
              <Count value={count} />
            </span>
          ) : null;
        }}
      />
      {controls}
    </div>
  );
}

export function RemoteControlAppAdvisorChat({
  mobile,
  tabControls,
  sessionId,
  state,
  visibleStatus,
  commandsDisabled,
  onSendCommand,
  selectedWorkEntryId,
  onViewedChatChange,
  requestedChat,
  onRequestedChatHandled,
}: RemoteControlAppAdvisorChatProps): ReactNode {
  const client = useCanopyClient();
  const deleteWatcher = useRemoteControlWatcherDeletion({
    sessionId,
    enabled:
      client.capabilities.chatWatchers === true &&
      !commandsDisabled &&
      visibleStatus === 'active',
    state,
    onSendCommand,
  });
  const allSummaries = useMemo(
    () => selectAppAdvisorChatSummaries(state),
    [state],
  );
  const workEntries = useMemo(
    () => selectAppAdvisorWorkEntries(state),
    [state],
  );
  const desktopActiveSummary = useMemo(
    () => allSummaries.find((summary) => summary.desktopCurrent),
    [allSummaries],
  );
  const desktopActiveChatId = desktopActiveSummary?.chatId;
  const desktopActiveWorkEntryId = desktopActiveSummary
    ? (desktopActiveSummary.workEntryId ?? LEGACY_WORK_ENTRY_ID)
    : undefined;
  const effectiveWorkEntryId =
    selectedWorkEntryId &&
    workEntries.some((entry) => entry.id === selectedWorkEntryId)
      ? selectedWorkEntryId
      : desktopActiveWorkEntryId &&
          workEntries.some((entry) => entry.id === desktopActiveWorkEntryId)
        ? desktopActiveWorkEntryId
        : workEntries[0]?.id;
  const summaries = useMemo(
    () => selectAppAdvisorChatSummaries(state, effectiveWorkEntryId),
    [effectiveWorkEntryId, state],
  );

  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [handledChatRequest, setHandledChatRequest] =
    useState<RemoteControlAppAdvisorChatProps['requestedChat']>(null);
  const hydrationUiKey = `${sessionId}|${commandsDisabled ? 'cached' : 'live'}`;
  const [summariesHydrationUi, setSummariesHydrationUi] = useState<{
    key: string;
    pending: boolean;
    commandId: string | undefined;
    firedAtMs: number | undefined;
    error: string | undefined;
  }>({
    key: hydrationUiKey,
    pending: allSummaries.length === 0,
    commandId: undefined,
    firedAtMs: undefined,
    error: undefined,
  });
  if (summariesHydrationUi.key !== hydrationUiKey) {
    setSummariesHydrationUi({
      key: hydrationUiKey,
      pending: allSummaries.length === 0,
      commandId: undefined,
      firedAtMs: undefined,
      error: undefined,
    });
  }
  if (
    summariesHydrationUi.key === hydrationUiKey &&
    summariesHydrationUi.pending &&
    summariesHydrationUi.commandId
  ) {
    const hydrationError =
      state.failedCommandErrors[summariesHydrationUi.commandId];
    if (hydrationError !== undefined) {
      setSummariesHydrationUi({
        ...summariesHydrationUi,
        pending: false,
        error: 'Unable to load chats from the desktop. Try again.',
      });
    } else if (
      state.completedCommandIds.includes(summariesHydrationUi.commandId)
    ) {
      setSummariesHydrationUi({
        ...summariesHydrationUi,
        pending: false,
        error: undefined,
      });
    }
  }
  const summariesLoading =
    allSummaries.length === 0 &&
    summariesHydrationUi.key === hydrationUiKey &&
    summariesHydrationUi.pending;
  const summariesError =
    allSummaries.length === 0 &&
    summariesHydrationUi.key === hydrationUiKey &&
    !summariesHydrationUi.pending
      ? summariesHydrationUi.error
      : undefined;

  useEffect(() => {
    if (
      summariesHydrationUi.key !== hydrationUiKey ||
      !summariesHydrationUi.pending ||
      summariesHydrationUi.firedAtMs === undefined
    ) {
      return;
    }
    const remainingMs = Math.max(
      0,
      summariesHydrationUi.firedAtMs +
        REMOTE_CONTROL_STATE_HYDRATION_MAX_WAIT_MS -
        Date.now(),
    );
    const timeout = setTimeout(() => {
      setSummariesHydrationUi((current) =>
        current.key === hydrationUiKey && current.pending
          ? {
              ...current,
              pending: false,
              error: 'Unable to load chats from the desktop. Try again.',
            }
          : current,
      );
    }, remainingMs);
    return () => clearTimeout(timeout);
  }, [
    hydrationUiKey,
    summariesHydrationUi.firedAtMs,
    summariesHydrationUi.key,
    summariesHydrationUi.pending,
  ]);

  const [pendingNewChat, setPendingNewChat] = useState<{
    chatId: string;
    workEntryId?: string;
  } | null>(null);
  if (
    pendingNewChat &&
    (allSummaries.some((s) => s.chatId === pendingNewChat.chatId) ||
      selectedChatId !== pendingNewChat.chatId)
  ) {
    setPendingNewChat(null);
  }

  const tabSummaries = useMemo<RemoteControlAppAdvisorChatSummary[]>(() => {
    if (
      !pendingNewChat ||
      pendingNewChat.workEntryId !== effectiveWorkEntryId ||
      summaries.some((s) => s.chatId === pendingNewChat.chatId)
    ) {
      return summaries;
    }
    return [
      ...summaries,
      {
        localId: pendingNewChat.chatId,
        chatId: pendingNewChat.chatId,
        title: 'New chat',
        ...(effectiveWorkEntryId
          ? {
              workEntryId: effectiveWorkEntryId,
              workEntryTitle:
                workEntries.find((entry) => entry.id === effectiveWorkEntryId)
                  ?.title ?? 'New chat',
            }
          : {}),
        createdAt: new Date().toISOString(),
        active: true,
      },
    ];
  }, [effectiveWorkEntryId, summaries, pendingNewChat, workEntries]);

  if (
    requestedChat &&
    requestedChat !== handledChatRequest &&
    tabSummaries.some((s) => s.chatId === requestedChat.chatId)
  ) {
    setHandledChatRequest(requestedChat);
    setSelectedChatId(requestedChat.chatId);
  } else if (tabSummaries.length > 0) {
    if (selectedChatId === null) {
      const active =
        tabSummaries.find((s) => s.chatId === desktopActiveChatId) ??
        tabSummaries.find((s) => s.active === true) ??
        tabSummaries[0];
      setSelectedChatId(active.chatId);
    } else if (!tabSummaries.some((s) => s.chatId === selectedChatId)) {
      const active =
        tabSummaries.find((s) => s.active === true) ?? tabSummaries[0];
      setSelectedChatId(active.chatId);
    }
  } else if (selectedChatId !== null) {
    setSelectedChatId(null);
  }

  useEffect(() => {
    if (requestedChat && requestedChat === handledChatRequest) {
      onRequestedChatHandled?.(requestedChat);
    }
  }, [requestedChat, handledChatRequest, onRequestedChatHandled]);

  const effectiveChatId =
    selectedChatId !== null &&
    tabSummaries.some((s) => s.chatId === selectedChatId)
      ? selectedChatId
      : undefined;
  const activeChatId = effectiveChatId ?? PROVISIONAL_CHAT_ID;
  useEffect(() => {
    onViewedChatChange?.(effectiveChatId ?? null);
    return (): void => onViewedChatChange?.(null);
  }, [effectiveChatId, onViewedChatChange]);
  const activeSummary = useMemo(
    () => tabSummaries.find((s) => s.chatId === effectiveChatId),
    [tabSummaries, effectiveChatId],
  );
  const transcriptReads = useRemoteControlTranscriptReads();
  const transcriptReadHost = useMemo<TranscriptReadHost | null>(
    () =>
      transcriptReads.available && effectiveChatId && effectiveWorkEntryId
        ? {
            source: {
              scope: {
                workspaceId: APP_ADVISOR_PROJECT_ID,
                worktreeId: effectiveWorkEntryId,
                chatId: effectiveChatId,
              },
            },
            renderRows: renderRemoteControlDelegationChildRows,
            renderBlock: renderRemoteControlDelegationChildBlock,
            v2Available: transcriptReads.v2Available,
            epoch: transcriptReads.epoch,
          }
        : null,
    [
      transcriptReads.available,
      transcriptReads.v2Available,
      transcriptReads.epoch,
      effectiveChatId,
      effectiveWorkEntryId,
    ],
  );
  const [modelOverride, setModelOverride] = useState<{
    chatId: string;
    model: string;
    executionHarness?: AgentExecutionHarness;
    commandId?: string;
    selectionToken: symbol;
  } | null>(null);
  if (
    modelOverride &&
    (modelOverride.chatId !== activeChatId ||
      (isSameModelSelection(activeSummary?.model, modelOverride.model) &&
        (modelOverride.executionHarness === undefined ||
          activeSummary?.executionHarness ===
            modelOverride.executionHarness)) ||
      (modelOverride.commandId !== undefined &&
        state.failedCommandErrors[modelOverride.commandId] !== undefined))
  ) {
    setModelOverride(null);
  }
  const effectiveModel =
    modelOverride?.chatId === activeChatId
      ? modelOverride.model
      : activeSummary?.model;
  const effectiveHarness =
    modelOverride?.chatId === activeChatId
      ? (modelOverride.executionHarness ?? activeSummary?.executionHarness)
      : activeSummary?.executionHarness;
  const handleSelectModel = (
    nextModel: string,
    executionHarness?: AgentExecutionHarness,
  ): Promise<boolean> => {
    if (!effectiveChatId) return Promise.resolve(false);
    const selectionToken = Symbol();
    setModelOverride({
      selectionToken,
      chatId: activeChatId,
      model: nextModel,
      executionHarness,
    });
    const clearMatchingOverride = (): void => {
      setModelOverride((current) =>
        current?.selectionToken === selectionToken ? null : current,
      );
    };
    return onSendCommand({
      type: 'portal.app_advisor.set_model',
      payload: {
        chatId: effectiveChatId,
        model: nextModel,
        ...(executionHarness === undefined ? {} : { executionHarness }),
      },
    })
      .then(({ commandId, ok, error }) => {
        if (ok === false || error !== undefined) {
          clearMatchingOverride();
          throw new RemoteControlCommandFailure(
            error ?? 'The desktop could not change the model.',
          );
        }
        setModelOverride((current) =>
          current?.selectionToken === selectionToken
            ? { ...current, commandId }
            : current,
        );
        return true;
      })
      .catch((cause: unknown) => {
        clearMatchingOverride();
        throw cause;
      });
  };

  const barSummaries = useMemo<RemoteControlChatSummaryEntity[]>(
    () => tabSummaries.map((summary) => ({ ...summary, scope: 'standalone' })),
    [tabSummaries],
  );

  const watcherCountsByChatId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const summary of tabSummaries) {
      if ((summary.armedWatcherCount ?? 0) > 0) {
        counts.set(summary.chatId, summary.armedWatcherCount ?? 0);
      }
    }
    return counts;
  }, [tabSummaries]);

  const streamingChatIds = useMemo(() => {
    const set = new Set<string>();
    for (const m of state.chatMessages) {
      if (
        m.scope === 'app_advisor' &&
        (m.status === 'streaming' || m.status === 'pending')
      ) {
        set.add(m.localChatId);
      }
    }
    for (const summary of summaries) {
      if (summary.turnActive === true) set.add(summary.chatId);
    }
    return set;
  }, [state.chatMessages, summaries]);

  const snapshotViewMessages = useMemo(
    () => selectAppAdvisorChatMessages(state.chatMessages, effectiveChatId),
    [state.chatMessages, effectiveChatId],
  );
  const snapshotMessages = useMemo(
    () => snapshotChatMessages(snapshotViewMessages),
    [snapshotViewMessages],
  );

  const hydrationRef = useRef<{
    sessionId: string;
    issued: Set<string>;
    commandIds: Map<string, string>;
    pending: Map<
      string,
      { attemptId: number; request: Promise<string | undefined> }
    >;
    nextAttemptId: number;
  }>({
    sessionId,
    issued: new Set(),
    commandIds: new Map(),
    pending: new Map(),
    nextAttemptId: 0,
  });
  const [hydrationRetryNonce, setHydrationRetryNonce] = useState(0);
  const retrySummariesHydration = useCallback((): void => {
    const modeSuffix = commandsDisabled ? '|cached' : '';
    const summariesKey = `app_advisor|summaries${modeSuffix}`;
    hydrationRef.current.issued.delete(summariesKey);
    hydrationRef.current.commandIds.delete(summariesKey);
    hydrationRef.current.pending.delete(summariesKey);
    setSummariesHydrationUi({
      key: hydrationUiKey,
      pending: true,
      commandId: undefined,
      firedAtMs: undefined,
      error: undefined,
    });
    setHydrationRetryNonce((current) => current + 1);
  }, [commandsDisabled, hydrationUiKey]);
  useEffect(() => {
    if (hydrationRef.current.sessionId !== sessionId) {
      hydrationRef.current = {
        sessionId,
        issued: new Set(),
        commandIds: new Map(),
        pending: new Map(),
        nextAttemptId: 0,
      };
    }
    const hydrationSession = hydrationRef.current;
    let cancelled = false;
    const hydrationChatId = summaries.some(
      (summary) => summary.chatId === effectiveChatId,
    )
      ? effectiveChatId
      : undefined;
    if (commandsDisabled) {
      for (const issuedKey of hydrationSession.issued) {
        if (!issuedKey.endsWith('|cached')) {
          hydrationSession.issued.delete(issuedKey);
        }
      }
    }

    const modeSuffix = commandsDisabled ? '|cached' : '';
    const issueHydration = (
      key: string,
      chatLocalId?: string,
    ): Promise<string | undefined> => {
      const pending = hydrationSession.pending.get(key);
      if (pending) return pending.request;
      if (hydrationSession.issued.has(key)) {
        return Promise.resolve(hydrationSession.commandIds.get(key));
      }
      hydrationSession.issued.add(key);
      const attemptId = ++hydrationSession.nextAttemptId;
      const isCurrentAttempt = (): boolean =>
        hydrationSession.pending.get(key)?.attemptId === attemptId;
      const request = onSendCommand({
        type: 'portal.state.request',
        payload: { scope: 'app_advisor' },
        ...(chatLocalId ? { target: { chatLocalId } } : {}),
      })
        .then((result) => {
          if (!isCurrentAttempt()) return undefined;
          if (result.error) {
            hydrationSession.issued.delete(key);
            return undefined;
          }
          hydrationSession.commandIds.set(key, result.commandId);
          return result.commandId;
        })
        .catch(() => {
          if (isCurrentAttempt()) {
            hydrationSession.issued.delete(key);
          }
          return undefined;
        })
        .finally(() => {
          if (isCurrentAttempt()) {
            hydrationSession.pending.delete(key);
          }
        });
      hydrationSession.pending.set(key, { attemptId, request });
      return request;
    };

    const summariesKey = `app_advisor|summaries${modeSuffix}`;
    const trackSummariesHydration = (
      request: Promise<string | undefined>,
    ): void => {
      setSummariesHydrationUi((current) =>
        current.key === hydrationUiKey && current.pending
          ? {
              ...current,
              firedAtMs: current.firedAtMs ?? Date.now(),
              error: undefined,
            }
          : current,
      );
      void request.then((commandId) => {
        if (!cancelled) {
          setSummariesHydrationUi((current) =>
            current.key === hydrationUiKey
              ? commandId
                ? { ...current, commandId }
                : {
                    ...current,
                    pending: false,
                    error: 'Unable to load chats from the desktop. Try again.',
                  }
              : current,
          );
        }
      });
    };
    if (hydrationChatId) {
      const transcriptKey = `app_advisor|${hydrationChatId}${modeSuffix}`;
      void issueHydration(transcriptKey, hydrationChatId).then(() => {
        if (!cancelled) {
          const request = issueHydration(summariesKey);
          trackSummariesHydration(request);
          return request;
        }
      });
    } else {
      trackSummariesHydration(issueHydration(summariesKey));
    }
    return () => {
      cancelled = true;
    };
  }, [
    commandsDisabled,
    effectiveChatId,
    hydrationRetryNonce,
    hydrationUiKey,
    onSendCommand,
    sessionId,
    summaries,
  ]);

  const rollbackOptimisticSend = useChatStore((s) => s.rollbackOptimisticSend);
  const bindOptimisticSend = useChatStore((s) => s.bindOptimisticSend);
  const adoptThread = useChatStore((s) => s.adoptThread);

  interface PendingFirstSend {
    userMessageId: string;
    optimisticLocalId?: string;
    deadlineTimer?: ReturnType<typeof setTimeout>;
    reconcileTimer?: ReturnType<typeof setTimeout>;
    phase: 'awaiting' | 'reconciling';
  }
  const pendingFirstSendRef = useRef<PendingFirstSend | null>(null);
  const lapsedFirstSendRef = useRef<{ userMessageId: string } | null>(null);
  const [firstSendPending, setFirstSendPending] = useState(false);
  const effectiveChatIdRef = useRef(effectiveChatId);
  useEffect(() => {
    effectiveChatIdRef.current = effectiveChatId;
  }, [effectiveChatId]);

  const clearPendingFirstSend = useCallback((): void => {
    const pending = pendingFirstSendRef.current;
    if (!pending) return;
    if (pending.deadlineTimer !== undefined) {
      clearTimeout(pending.deadlineTimer);
    }
    if (pending.reconcileTimer !== undefined) {
      clearTimeout(pending.reconcileTimer);
    }
    pendingFirstSendRef.current = null;
    setFirstSendPending(false);
  }, []);

  const rollbackPendingFirstSend = useCallback((): void => {
    const pending = pendingFirstSendRef.current;
    if (!pending) return;
    if (pending.optimisticLocalId !== undefined) {
      rollbackOptimisticSend(PROVISIONAL_CHAT_ID, {
        localId: pending.optimisticLocalId,
      });
    }
    clearPendingFirstSend();
  }, [clearPendingFirstSend, rollbackOptimisticSend]);

  const lapsePendingFirstSend = useCallback(
    (pending: PendingFirstSend): void => {
      if (pendingFirstSendRef.current !== pending) return;
      if (pending.optimisticLocalId !== undefined) {
        rollbackOptimisticSend(PROVISIONAL_CHAT_ID, {
          localId: pending.optimisticLocalId,
        });
      }
      lapsedFirstSendRef.current = { userMessageId: pending.userMessageId };
      clearPendingFirstSend();
    },
    [clearPendingFirstSend, rollbackOptimisticSend],
  );

  const adoptPendingFirstSend = useCallback(
    (targetChatId: string): void => {
      clearPendingFirstSend();
      adoptThread(PROVISIONAL_CHAT_ID, targetChatId);
      setPendingNewChat({
        chatId: targetChatId,
        ...(effectiveWorkEntryId ? { workEntryId: effectiveWorkEntryId } : {}),
      });
      setSelectedChatId(targetChatId);
    },
    [adoptThread, clearPendingFirstSend, effectiveWorkEntryId],
  );

  useEffect(
    () => () => {
      const pending = pendingFirstSendRef.current;
      if (pending?.deadlineTimer !== undefined) {
        clearTimeout(pending.deadlineTimer);
      }
      if (pending?.reconcileTimer !== undefined) {
        clearTimeout(pending.reconcileTimer);
      }
      pendingFirstSendRef.current = null;
      lapsedFirstSendRef.current = null;
    },
    [],
  );

  useEffect(() => {
    const pending = pendingFirstSendRef.current;
    if (pending) {
      const projected = state.chatMessages.find(
        (message) =>
          message.scope === 'app_advisor' &&
          message.localMessageId === pending.userMessageId,
      );
      if (projected) {
        adoptPendingFirstSend(projected.localChatId);
      }
      return;
    }
    const lapsed = lapsedFirstSendRef.current;
    if (!lapsed) return;
    const projected = state.chatMessages.find(
      (message) =>
        message.scope === 'app_advisor' &&
        message.localMessageId === lapsed.userMessageId,
    );
    if (!projected) return;
    lapsedFirstSendRef.current = null;
    if (effectiveChatId === undefined) {
      adoptPendingFirstSend(projected.localChatId);
    }
  }, [adoptPendingFirstSend, effectiveChatId, state.chatMessages]);

  const handleSend = async (
    text: string,
    context: ChatPanelSendContext,
  ): Promise<void> => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const sendChatId = activeChatId;
    const { optimisticLocalId } = context;
    const isFirstSend = effectiveChatId === undefined;
    const userMessageId = crypto.randomUUID();
    let pending: PendingFirstSend | null = null;
    if (isFirstSend) {
      if (pendingFirstSendRef.current !== null) {
        if (optimisticLocalId !== undefined) {
          rollbackOptimisticSend(sendChatId, { localId: optimisticLocalId });
        }
        throw new Error('Wait for your first message to be sent.');
      }
      const record: PendingFirstSend = {
        userMessageId,
        optimisticLocalId,
        phase: 'awaiting',
      };
      pending = record;
      record.deadlineTimer = setTimeout(() => {
        if (
          pendingFirstSendRef.current !== record ||
          record.phase !== 'awaiting'
        ) {
          return;
        }
        record.phase = 'reconciling';
        record.reconcileTimer = setTimeout(() => {
          if (pendingFirstSendRef.current !== record) {
            return;
          }
          lapsePendingFirstSend(record);
        }, REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS);
        void onSendCommand({
          type: 'portal.state.request',
          payload: { scope: 'app_advisor' },
        })
          .then((result) => {
            if (pendingFirstSendRef.current !== record) return;
            if (result.error !== undefined) {
              lapsePendingFirstSend(record);
              return;
            }
            lapsePendingFirstSend(record);
          })
          .catch(() => {
            lapsePendingFirstSend(record);
          });
      }, REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS);
      lapsedFirstSendRef.current = null;
      pendingFirstSendRef.current = record;
      setFirstSendPending(true);
    }
    if (optimisticLocalId !== undefined) {
      bindOptimisticSend(sendChatId, { optimisticLocalId, userMessageId });
    }
    const payload = {
      ...(effectiveWorkEntryId ? { workEntryId: effectiveWorkEntryId } : {}),
      ...(isFirstSend ? {} : { chatId: effectiveChatId }),
      userMessageId,
      text: trimmed,
      ...(context.fileReferences && context.fileReferences.length > 0
        ? { fileReferences: context.fileReferences }
        : {}),
    };
    try {
      const result = await onSendCommand({
        type: 'portal.app_advisor.send',
        payload,
      });
      if (result.ok === false || result.error !== undefined) {
        throw new Error(result.error ?? `${ORCHESTRATOR_LABEL} send failed.`);
      }
      if (result.chatId !== undefined && result.chatId !== sendChatId) {
        if (pending !== null) {
          if (pendingFirstSendRef.current === pending) {
            adoptPendingFirstSend(result.chatId);
          } else if (
            lapsedFirstSendRef.current?.userMessageId === pending.userMessageId
          ) {
            lapsedFirstSendRef.current = null;
            if (
              pendingFirstSendRef.current === null &&
              effectiveChatIdRef.current === undefined
            ) {
              adoptPendingFirstSend(result.chatId);
            }
          }
        } else {
          adoptThread(sendChatId, result.chatId);
          setPendingNewChat({
            chatId: result.chatId,
            ...(effectiveWorkEntryId
              ? { workEntryId: effectiveWorkEntryId }
              : {}),
          });
          setSelectedChatId(result.chatId);
        }
      }
    } catch (error) {
      if (pending !== null) {
        if (pendingFirstSendRef.current === pending) {
          rollbackPendingFirstSend();
        }
        if (
          lapsedFirstSendRef.current?.userMessageId === pending.userMessageId
        ) {
          lapsedFirstSendRef.current = null;
        }
      } else if (optimisticLocalId !== undefined) {
        rollbackOptimisticSend(sendChatId, { localId: optimisticLocalId });
      }
      throw error;
    }
  };

  const handleStop = (): void => {
    if (effectiveChatId === undefined) return;
    void onSendCommand({
      type: 'portal.app_advisor.cancel',
      payload: { chatId: effectiveChatId },
    }).catch(() => {});
  };

  const handleSelectChatTab = (chatId: string | null): void => {
    setSelectedChatId(chatId);
  };

  const handleCreateNewChat = (): void => {
    const newChatId = crypto.randomUUID();
    setPendingNewChat({
      chatId: newChatId,
      ...(effectiveWorkEntryId ? { workEntryId: effectiveWorkEntryId } : {}),
    });
    setSelectedChatId(newChatId);
    void onSendCommand({
      type: 'portal.app_advisor.create_tab',
      payload: {
        chatId: newChatId,
        ...(effectiveWorkEntryId ? { workEntryId: effectiveWorkEntryId } : {}),
      },
    })
      .then((result) => {
        if (result.error !== undefined || result.result?.ok === false) {
          throw new Error(result.error ?? 'Could not create chat');
        }
        void onSendCommand({
          type: 'portal.state.request',
          payload: { scope: 'app_advisor' },
        }).catch(() => undefined);
      })
      .catch(() => {
        setPendingNewChat((current) =>
          current?.chatId === newChatId ? null : current,
        );
        setSelectedChatId((current) =>
          current === newChatId ? null : current,
        );
      });
  };

  const [questionMutations, setQuestionMutations] = useState<
    Record<
      string,
      {
        action: 'answer' | 'dismiss';
        commandId?: string;
        reconcileCommandId?: string;
        pendingReconciliation: boolean;
        failed?: boolean;
      }
    >
  >({});

  useEffect(() => {
    const projected = state.appAdvisorChats;
    if (!projected) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setQuestionMutations((prev) => {
        const awaiting = new Set(
          projected.flatMap((chat) =>
            (chat.pendingQuestions ?? [])
              .filter((question) => !question.answered)
              .map((question) => question.requestId),
          ),
        );
        let changed = false;
        const next = { ...prev };
        for (const requestId of Object.keys(prev)) {
          if (!awaiting.has(requestId)) {
            delete next[requestId];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [state.appAdvisorChats]);

  const runQuestionMutation = (
    requestId: string,
    action: 'answer' | 'dismiss',
    command: { type: string; payload: unknown },
  ): void => {
    setQuestionMutations((prev) => ({
      ...prev,
      [requestId]: { action, pendingReconciliation: true },
    }));
    void (async (): Promise<void> => {
      try {
        const response = await onSendCommand(command);
        setQuestionMutations((prev) => {
          const current = prev[requestId];
          if (!current || current.action !== action) return prev;
          return {
            ...prev,
            [requestId]: {
              ...current,
              commandId: response.commandId,
              ...(response.error ? { failed: true } : {}),
            },
          };
        });
        const reconcileResponse = await onSendCommand({
          type: 'portal.state.request',
          payload: { scope: 'app_advisor' },
        });
        setQuestionMutations((prev) => {
          const current = prev[requestId];
          if (!current || current.action !== action) return prev;
          return {
            ...prev,
            [requestId]: {
              ...current,
              reconcileCommandId: reconcileResponse.commandId,
              ...(reconcileResponse.error ? { failed: true } : {}),
            },
          };
        });
      } catch {
        setQuestionMutations((prev) => {
          const current = prev[requestId];
          if (!current || current.action !== action) return prev;
          return {
            ...prev,
            [requestId]: {
              ...current,
              pendingReconciliation: false,
              failed: true,
            },
          };
        });
      }
    })();
  };

  const handleAnswerQuestion = (
    requestId: string,
    answers: RemoteControlAskUserQuestionAnswer[],
  ): void => {
    if (effectiveChatId === undefined) return;
    clearAskUserQuestionDraft(requestId);
    runQuestionMutation(requestId, 'answer', {
      type: 'portal.app_advisor.answer_question',
      payload: { chatId: effectiveChatId, requestId, answers },
    });
  };

  const handleDismissQuestion = (requestId: string): void => {
    if (effectiveChatId === undefined) return;
    clearAskUserQuestionDraft(requestId);
    runQuestionMutation(requestId, 'dismiss', {
      type: 'portal.app_advisor.dismiss_question',
      payload: { chatId: effectiveChatId, requestId },
    });
  };

  const askUserInteraction = useMemo<AskUserQuestionInteraction | null>(() => {
    const states = activeSummary?.pendingQuestions;
    if (!states || states.length === 0) return null;
    return {
      states,
      disconnected: commandsDisabled,
      getRequestStatus: (requestId) => {
        const mutation = questionMutations[requestId];
        if (!mutation) return undefined;
        const commandFailed =
          mutation.failed === true ||
          (mutation.commandId !== undefined &&
            state.failedCommandErrors[mutation.commandId] !== undefined) ||
          (mutation.reconcileCommandId !== undefined &&
            state.failedCommandErrors[mutation.reconcileCommandId] !==
              undefined);
        if (commandFailed) {
          return {
            errorKind: mutation.action === 'answer' ? 'submit' : 'dismiss',
          };
        }
        return { busy: mutation.action };
      },
      onAnswer: handleAnswerQuestion,
      onDismiss: handleDismissQuestion,
      getDraft: getAskUserQuestionDraft,
      onDraftChange: setAskUserQuestionDraft,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeSummary?.pendingQuestions,
    commandsDisabled,
    questionMutations,
    state.failedCommandErrors,
    effectiveChatId,
    onSendCommand,
  ]);
  const composerQuestion = useRemoteControlComposerQuestion(askUserInteraction);

  return (
    <Surface
      as="section"
      variant="tinted-panel"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      data-testid="remote-control-app-advisor-chat"
    >
      <div className="shrink-0">
        {!mobile && tabSummaries.length > 0 ? (
          <OrchestratorTabs
            key={effectiveWorkEntryId}
            summaries={tabSummaries}
            selected={effectiveChatId ?? null}
            onSelect={handleSelectChatTab}
            onCreate={
              commandsDisabled ||
              summariesLoading ||
              summariesError !== undefined
                ? undefined
                : handleCreateNewChat
            }
            streaming={streamingChatIds}
            controls={tabControls}
          />
        ) : (
          <ChatTabBar
            trailing={tabControls}
            summaries={barSummaries}
            selectedChatId={effectiveChatId ?? null}
            onSelect={handleSelectChatTab}
            onCreateNew={handleCreateNewChat}
            createDisabled={summariesLoading || summariesError !== undefined}
            fallbackTitle={
              summariesLoading
                ? 'Loading chats…'
                : summariesError !== undefined
                  ? 'Chats unavailable'
                  : 'New chat'
            }
            streamingChatIds={streamingChatIds}
            watcherCountsByChatId={watcherCountsByChatId}
          />
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {summariesError !== undefined ? (
          <div
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
            data-testid="remote-control-app-advisor-hydration-error"
          >
            <p className="text-s fg-secondary">{summariesError}</p>
            <Button
              size="compact"
              data-testid="remote-control-app-advisor-hydration-retry"
              onClick={retrySummariesHydration}
            >
              Try again
            </Button>
          </div>
        ) : (
          <TranscriptReadHostContext.Provider value={transcriptReadHost}>
            <RemoteControlSharedChatPanel
              watchedGitHubItems={state.watchers}
              onDeleteWatcher={deleteWatcher}
              usageLimit={activeSummary?.usageLimit}
              claudeConnectorAvailability={
                activeSummary?.claudeConnectorAvailability
              }
              usage={activeSummary?.usage}
              chatId={activeChatId}
              startedAsChatId={PROVISIONAL_CHAT_ID}
              snapshotMessages={snapshotMessages}
              snapshotTurnGroups={activeSummary?.chatTurnGroups}
              turnActive={activeSummary?.turnActive}
              queueTargetReady={
                activeSummary !== undefined &&
                effectiveWorkEntryId !== undefined
              }
              workspaceLocalId="app-advisor"
              worktreeLocalId={effectiveWorkEntryId}
              receivingContext={APP_ADVISOR_RECEIVING_CONTEXT}
              queuedMessages={activeSummary?.queuedMessages}
              inputDelivery={activeSummary?.inputDelivery}
              steeringCapabilities={activeSummary?.steeringCapabilities}
              providerType={activeSummary?.providerType}
              onSend={
                commandsDisabled || firstSendPending || summariesLoading
                  ? undefined
                  : handleSend
              }
              sendBlocked={modelOverride !== null}
              onStop={commandsDisabled ? undefined : handleStop}
              historyLoading={
                summariesLoading ||
                ((activeSummary?.messageCount ?? 0) > 0 &&
                  snapshotViewMessages.length === 0)
              }
              sessionId={sessionId}
              modelLabel={activeSummary?.modelLabel}
              model={effectiveModel}
              modelLibraryScope="app_advisor"
              availableModels={activeSummary?.availableModels}
              providerAvailability={activeSummary?.providerAvailability}
              capturedHarness={effectiveHarness}
              modelHarnessLocked={activeSummary?.modelHarnessLocked}
              onSelectModel={handleSelectModel}
              visibleStatus={visibleStatus}
              canUsePlanMode={false}
              askUserInteraction={askUserInteraction}
              question={composerQuestion}
            />
          </TranscriptReadHostContext.Provider>
        )}
      </div>
    </Surface>
  );
}
