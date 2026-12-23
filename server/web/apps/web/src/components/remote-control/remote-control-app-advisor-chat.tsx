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

// The worktree-shaped route above cannot name App Advisor as the receiver.
const APP_ADVISOR_RECEIVING_CONTEXT: AgentSentReceivingContext = {
  kind: 'bot',
  botId: APP_ADVISOR_BOT_ID,
};

/**
 * Slim App Advisor chat host (CAN-2567) — a remote view of the paired
 * desktop's App Advisor, in the style of `RemoteControlChatView`'s worktree branch
 * but deliberately much smaller:
 *
 * - summaries come from `state.appAdvisorChats` (an untargeted collection —
 *   no workspace/worktree routing anywhere in this family);
 * - sends/cancels/question mutations dispatch the `portal.app_advisor.*`
 *   commands with a payload `chatId` and NO envelope target (the server
 *   rejects one);
 * - model selection persists through `portal.app_advisor.set_model`, while
 *   the other composer setters remain intentionally unwired;
 * - the desktop does not register `portal.app_advisor.close_tab`, so tabs
 *   render without a close affordance;
 * - deep scrollback is out of scope for v1: the transcript renders the cached
 *   `/state` prefix plus live `portal.app_advisor.event` frames (the per-chat
 *   `portal.state.request` scope `chat` path is worktree/standalone-only).
 */
export interface RemoteControlAppAdvisorChatProps {
  mobile: boolean;
  tabControls?: ReactNode;
  sessionId: string;
  state: RemoteControlSessionShellState;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  onSendCommand: NonNullable<RemoteControlPanelProps['onSendCommand']>;
  /** Selected desktop App Advisor Work Entry (left-nav row). */
  selectedWorkEntryId?: string | null;
  /** Reports the tab on screen, so the shell can mark it read (turn-state phase 41c). */
  onViewedChatChange?: (chatId: string | null) => void;
  /**
   * A chat to open, such as the sender of an agent-sent message. Each new
   * request is honored once, when its chat is a tab of the selected entry,
   * and then reported through `onRequestedChatHandled` so the host drops it.
   */
  requestedChat?: { readonly chatId: string } | null;
  onRequestedChatHandled?: (request: { readonly chatId: string }) => void;
}

/**
 * The shared ChatPanel needs a stable id before the desktop resolves (or
 * mints) the first App Advisor tab; mirrors `RemoteControlChatView`'s
 * `pending-${worktreeLocalId}` provisional key.
 */
const PROVISIONAL_CHAT_ID = 'pending-app-advisor';
export const LEGACY_WORK_ENTRY_ID = 'legacy-app-advisor';

/**
 * App Advisor tab summaries in tab-bar order. Mirrors
 * `selectWorktreeChatSummaries`' ordering contract: explicit `order` first,
 * then creation time, then id. Exported for direct unit testing.
 */

/**
 * Snapshot transcript selector for the App Advisor overlay: scope-filtered,
 * display-ordered, with separate-message tool_results folded into their
 * tool_use rows — the same shape the worktree and standalone hosts feed the
 * shared panel. Without the fold every separate-shape tool_use renders a
 * perpetual pending spinner plus an orphan "Tool result" row (CAN-2608).
 */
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
        // A summary with an explicit order sorts before one without (e.g. the
        // optimistic placeholder), keeping new tabs at the end.
        return aHas ? -1 : 1;
      }
      const ak = a.createdAt ?? '';
      const bk = b.createdAt ?? '';
      const byCreated = ak.localeCompare(bk);
      return byCreated !== 0 ? byCreated : a.chatId.localeCompare(b.chatId);
    });
}

/** Answered questions stay projected (CAN-2608); only an open one waits. */
function hasUnansweredQuestion(
  summary: RemoteControlAppAdvisorChatSummary,
): boolean {
  return (summary.pendingQuestions ?? []).some(
    (question) => !question.answered,
  );
}

/**
 * Group the flat wire summaries into the desktop's two-level App Advisor
 * model. `workEntryOrder` is the registry index persisted by desktop; chat
 * `order` remains local to each Work Entry and is handled by the selector
 * above. Older desktops omit Work Entry metadata, so their flat chat list
 * stays together under one compatibility entry instead of disappearing.
 */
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
  // An entry with no open chat, such as Slack conversations once its tabs
  // close on their own (CAN-7604), still belongs in the nav.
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
  // A Bot's Primary first, the Orchestrator's included (BOTS-20), so the page
  // lands there as on the computer; the Work Entries keep their order after it.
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

/** Portal projects the desktop's open chats. A drag changes their order
 * in this view only, and the Bot's primary chat stays first. */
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
        // The paired desktop has no portal.app_advisor.close_tab command.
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
  // Each Work Entry independently marks one tab `active`. `desktopCurrent`
  // identifies the tab and owning Work Entry selected on desktop without
  // disturbing the registry order used by the portal navigation.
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
  // An empty projected collection is ambiguous until the first authoritative
  // App Advisor snapshot settles: it can mean either "no chats" or simply
  // "the desktop has not returned them yet". Keep that distinction explicit
  // so the cold portal surface never flashes a fake New chat / empty
  // conversation state while the desktop is still reading persisted tabs.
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
  // Reset synchronously for a new session/connection mode so the first frame
  // cannot inherit the previous mode's settled empty state. Guarded render-
  // phase convergence matches the selected-tab clamps below.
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
      // A desktop-side command failure is terminal for this attempt. Keep the
      // ambiguous empty collection out of view, but replace the spinner with
      // an actionable error instead of leaving the Advisor disabled forever.
      setSummariesHydrationUi({
        ...summariesHydrationUi,
        pending: false,
        error: 'Unable to load chats from the desktop. Try again.',
      });
    } else if (
      state.completedCommandIds.includes(summariesHydrationUi.commandId)
    ) {
      // Persist the first authoritative completion. completedCommandIds is a
      // bounded history, so deriving settlement from continued membership
      // would relock an empty Advisor after enough unrelated commands.
      setSummariesHydrationUi({
        ...summariesHydrationUi,
        pending: false,
        error: undefined,
      });
    }
  }
  // A command result only acknowledges queueing. completedCommandIds is
  // published after the ordered snapshot is applied. Failed requests remain
  // non-authoritative but transition to the explicit retry surface below.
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

  // Completion events can be dropped when a session changes underneath an
  // in-flight request. Bound the loading gate just like the other portal
  // state hydrations, then offer an explicit retry rather than rendering a
  // false authoritative empty state.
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

  // The `+` tab button optimistically creates a new tab (CAN-1233 semantics):
  // the browser mints the chat id, selects it, and fires
  // `portal.app_advisor.create_tab`; until the projected summary arrives, the
  // id is held here and a placeholder tab is synthesized so it renders and
  // stays selected.
  const [pendingNewChat, setPendingNewChat] = useState<{
    chatId: string;
    workEntryId?: string;
  } | null>(null);
  // Drop the stored slot once its projected summary lands or the selection
  // moves off it. Render-phase, guarded so it cannot loop.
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
        // Stamp a creation time so the ascending-`createdAt` fallback keeps
        // this just-created placeholder at the end of the bar.
        createdAt: new Date().toISOString(),
        active: true,
      },
    ];
  }, [effectiveWorkEntryId, summaries, pendingNewChat, workEntries]);

  // Open a requested chat once it is a tab; otherwise default to the
  // desktop-active tab, then the first summary, and clamp a stale selection
  // back onto a visible tab. Render-phase, guarded so it converges.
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

  // The handled guard is lost on unmount, so the host drops a taken request:
  // reopening App Advisor then defaults to the desktop-active chat.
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
  // An Orchestrator delegate's pages, read from the paired computer on the
  // scope this chat's history uses: the Orchestrator project and the selected
  // Work Entry (CAN-7432, decision D). None until the tab has its id.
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
  // Keep the chip responsive while the desktop persists and re-projects the
  // selection. A failed command rolls back to the authoritative summary.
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

  // The tab bar reuses the worktree summary shape; App Advisor tabs have no
  // scope on the wire, so stamp the workspace-less `standalone` variant purely
  // to satisfy the prop type (the bar only reads id/title/provider fields).
  const barSummaries = useMemo<RemoteControlChatSummaryEntity[]>(
    () => tabSummaries.map((summary) => ({ ...summary, scope: 'standalone' })),
    [tabSummaries],
  );

  // Armed-watcher badge counts per tab (CAN-2569), from the projected
  // `armedWatcherCount` summary field.
  const watcherCountsByChatId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const summary of tabSummaries) {
      if ((summary.armedWatcherCount ?? 0) > 0) {
        counts.set(summary.chatId, summary.armedWatcherCount ?? 0);
      }
    }
    return counts;
  }, [tabSummaries]);

  // Streaming state: live frames the browser observed, plus the projected
  // `turnActive` flag so a turn that started before the overlay opened (or
  // desktop-side) still shows the working indicator.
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

  // Snapshot transcript for the active tab, mapped to the neutral wire shape
  // that seeds the shared chat store; live deltas arrive via the store's own
  // `chat.message` subscription (scope pinned from `portal.app_advisor.event`).
  const snapshotViewMessages = useMemo(
    () => selectAppAdvisorChatMessages(state.chatMessages, effectiveChatId),
    [state.chatMessages, effectiveChatId],
  );
  const snapshotMessages = useMemo(
    () => snapshotChatMessages(snapshotViewMessages),
    [snapshotViewMessages],
  );

  // Hydrate the selected chat first on a cold mount, then refresh the full
  // App Advisor collection. A `chatLocalId` snapshot replaces only that
  // summary/transcript while preserving sibling tabs, so a large inactive
  // history cannot block the visible conversation. Dedupe per session + mode
  // + selected chat and re-arm on failure. While disconnected the transport
  // serves the server-side cache.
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
    // An optimistic new-tab placeholder is browser-only until create_tab has
    // persisted and projected its real summary. Targeting that provisional id
    // would force the desktop's expensive fallback scan and could race an
    // authoritative empty targeted snapshot. Hydrate only confirmed summaries.
    const hydrationChatId = summaries.some(
      (summary) => summary.chatId === effectiveChatId,
    )
      ? effectiveChatId
      : undefined;
    if (commandsDisabled) {
      // Losing the link invalidates every live dedupe key: the desktop may
      // have changed while disconnected, so reconnect must re-hydrate any tab
      // selected earlier in this browser session.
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
      // Make the visible transcript usable before the authoritative
      // collection refresh reads inactive histories. The second request is
      // still required to reconcile tabs created/deleted while disconnected.
      const transcriptKey = `app_advisor|${hydrationChatId}${modeSuffix}`;
      void issueHydration(transcriptKey, hydrationChatId).then(() => {
        if (!cancelled) {
          const request = issueHydration(summariesKey);
          trackSummariesHydration(request);
          return request;
        }
      });
    } else {
      // This includes optimistic browser-only ids: refresh summaries without
      // sending an unresolvable target to the desktop.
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
  // Pair each dispatched send's optimistic echo with its wire `userMessageId`.
  // The App Advisor waited send (window ensure + provider session spin-up)
  // routinely outlives the store's text-skew reconcile window, so the
  // authoritative echo must supersede the optimistic bubble by identity.
  const bindOptimisticSend = useChatStore((s) => s.bindOptimisticSend);
  const adoptThread = useChatStore((s) => s.adoptThread);

  // The one in-flight chatId-less first send (the desktop mints the tab). Its
  // optimistic turn lives under the provisional thread until the canonical
  // chat id is known, then `adoptThread` migrates messages/turn state onto it
  // — mirroring RemoteControlChatView's minted-tab adoption. While it is pending the
  // composer is disabled (`firstSendPending` below), so a follow-up can NEVER
  // dispatch another chatId-less send and mint a second desktop tab; the ref
  // additionally guards the pre-re-render race.
  //
  // Lifecycle: `awaiting` (waited command in flight) → on deadline expiry
  // `reconciling` (latch still held — TTL expiry is NOT failure: the desktop
  // only drops a command that has not started executing, so the send may
  // still complete) → adoption (result chatId or projected echo) OR `lapsed`
  // (reconciliation found no trace: optimistic echo rolled back, composer
  // re-enabled, but the echo watcher stays armed so a very late tab is still
  // adopted instead of orphaned). An explicit waited-result rejection at any
  // point resolves the latch as failure immediately — the desktop declined,
  // so no tab exists to wait for.
  interface PendingFirstSend {
    userMessageId: string;
    optimisticLocalId?: string;
    deadlineTimer?: ReturnType<typeof setTimeout>;
    reconcileTimer?: ReturnType<typeof setTimeout>;
    phase: 'awaiting' | 'reconciling';
  }
  const pendingFirstSendRef = useRef<PendingFirstSend | null>(null);
  // A lapsed first send: rolled back and no longer latching the composer, but
  // its desktop-minted tab may still materialize. Retained until the next
  // first send replaces it.
  const lapsedFirstSendRef = useRef<{ userMessageId: string } | null>(null);
  const [firstSendPending, setFirstSendPending] = useState(false);
  // Current selection for async completions: a closure captures the
  // send-time value (always undefined for a first send), but late-result
  // handling must read what is selected NOW.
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

  // Terminal failure (rejection or resolved error): remove the provisional
  // optimistic echo and re-enable the composer for a retry. The desktop
  // explicitly declined, so no echo watcher is retained.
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

  // Reconciliation found no trace of the send: roll the optimistic echo back
  // and release the latch, but RETAIN the userMessageId echo watcher — the
  // desktop may still execute the dropped-looking command, and a very late
  // echo must adopt its tab instead of orphaning it.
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

  // Adoption: migrate the provisional thread (optimistic echo, streaming and
  // reconciliation state) onto the desktop-minted chat id, then keep the tab
  // visible/selected via the optimistic placeholder until the projected
  // `app_advisor_chat` summary lands.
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

  // A waited first send may be accepted without returning a chat id (e.g. the
  // HTTP wait expired). The authoritative message projection completes the
  // same pending-to-canonical handoff: the desktop echoes the user message
  // (matched by the browser-minted `userMessageId`) under the canonical tab.
  // The watcher stays armed through the `reconciling` phase and — for a
  // lapsed record — beyond it, so a very late tab is adopted rather than
  // orphaned. A lapsed match never steals the UI from work the user has
  // moved on to: with a retry in flight (or another tab already adopted) the
  // late tab simply appears in the strip once its summary projects.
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

  const handleSend = (text: string, context: ChatPanelSendContext): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const sendChatId = activeChatId;
    const { optimisticLocalId } = context;
    const isFirstSend = effectiveChatId === undefined;
    const userMessageId = crypto.randomUUID();
    let pending: PendingFirstSend | null = null;
    if (isFirstSend) {
      if (pendingFirstSendRef.current !== null) {
        // The composer is disabled while a first send is pending, so this is
        // purely a re-render race guard: never dispatch a second chatId-less
        // send (each would mint another desktop tab). Roll the panel's
        // optimistic echo back so the dropped attempt leaves no bubble.
        if (optimisticLocalId !== undefined) {
          rollbackOptimisticSend(sendChatId, { localId: optimisticLocalId });
        }
        return;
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
        // TTL expiry is NOT failure: the desktop only drops a command that
        // has not started executing yet, so the send may still complete
        // after the deadline. Keep the latch held and reconcile once against
        // the authoritative untargeted snapshot; the echo watcher stays
        // armed throughout, so a match adopts mid-reconciliation. Only a
        // reconciliation that surfaces no trace lapses the record — and even
        // then the retained watcher adopts a very late tab.
        record.phase = 'reconciling';
        // The reconciliation transport is an unbounded fetch, so it gets its
        // own deadline: a stalled request must not pin the composer disabled
        // forever. Lapsing is idempotent (guarded on the live ref), so a
        // response that settles after this fires is harmless — and the
        // retained echo watcher still adopts a genuinely late tab.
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
            // The snapshot applies through the event stream; if the echo had
            // reconciled into the cached state the watcher would have
            // adopted (clearing the ref). Still current ⇒ no match: lapse,
            // retaining the echo watcher for a snapshot that lands after
            // this completion races it.
            lapsePendingFirstSend(record);
          })
          .catch(() => {
            lapsePendingFirstSend(record);
          });
      }, REMOTE_CONTROL_COMMAND_DEFAULT_EXPIRATION_MS);
      // A new first send supersedes any lapsed predecessor's watcher.
      lapsedFirstSendRef.current = null;
      pendingFirstSendRef.current = record;
      setFirstSendPending(true);
    }
    // Bind the optimistic echo (inserted under `sendChatId` — the provisional
    // thread on a first send) to the wire `userMessageId`. Adoption carries
    // the binding onto the desktop-minted chat id, where the authoritative
    // echo lands with a dispatch-time `createdAtMs` well past the text-skew
    // window; the identity binding reconciles it regardless. Rollback paths
    // clear the binding with the echo.
    if (optimisticLocalId !== undefined) {
      bindOptimisticSend(sendChatId, { optimisticLocalId, userMessageId });
    }
    const payload = {
      ...(effectiveWorkEntryId ? { workEntryId: effectiveWorkEntryId } : {}),
      // Omit `chatId` on the very first send (no tab exists yet) so the
      // desktop mints the tab; the canonical id is adopted from the result.
      ...(isFirstSend ? {} : { chatId: effectiveChatId }),
      userMessageId,
      text: trimmed,
      ...(context.fileReferences && context.fileReferences.length > 0
        ? { fileReferences: context.fileReferences }
        : {}),
    };
    void (async (): Promise<void> => {
      try {
        const result = await onSendCommand({
          type: 'portal.app_advisor.send',
          payload,
        });
        if (result.ok === false || result.error !== undefined) {
          throw new Error(result.error ?? `${ORCHESTRATOR_LABEL} send failed.`);
        }
        // Adopt the desktop-minted (or reused) tab id so follow-up sends and
        // the tab highlight land on the canonical chat.
        if (result.chatId !== undefined && result.chatId !== sendChatId) {
          if (pending !== null) {
            if (pendingFirstSendRef.current === pending) {
              // Covers both phases: a late waited success during
              // reconciliation completes the handoff exactly like an
              // in-window one.
              adoptPendingFirstSend(result.chatId);
            } else if (
              lapsedFirstSendRef.current?.userMessageId ===
              pending.userMessageId
            ) {
              // Lapsed and then resolved: the tab exists after all. Mirror
              // the lapsed echo watcher — adopt/select only if nothing else
              // was selected or retried meanwhile; otherwise the tab appears
              // in the strip once its summary projects.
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
        // First send resolved without a chat id: keep the pending record (and
        // the disabled composer) — the projection-driven effect above adopts
        // once the desktop's message echo lands, and the deadline timer
        // escalates to reconciliation if it never does.
      } catch {
        // Pre-host rejection or resolved error: roll this exact optimistic
        // send back so the composer returns to idle (the store no-ops
        // superseded raises). An explicit rejection resolves the latch as
        // failure immediately — even mid-reconciliation — and drops any
        // matching lapsed watcher: the desktop declined, so no tab is
        // coming. The command transport surfaces its own delivery/error UI;
        // swallow the rejection so it is not an unhandled promise rejection.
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
      }
    })();
  };

  const handleStop = (): void => {
    if (effectiveChatId === undefined) return;
    void onSendCommand({
      type: 'portal.app_advisor.cancel',
      payload: { chatId: effectiveChatId },
    }).catch(() => {
      // Cancel is best-effort; ignore rejection to avoid an unhandled reject.
    });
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
        // A new, empty tab has no message event to refresh the list.
        // Re-read after the host accepts it, even if the user has already
        // switched away from the optimistic tab.
        void onSendCommand({
          type: 'portal.state.request',
          payload: { scope: 'app_advisor' },
        }).catch(() => undefined);
      })
      .catch(() => {
        // Roll the optimistic tab back so a declined create cannot strand a
        // phantom tab; the clamp above re-selects the first real tab.
        setPendingNewChat((current) =>
          current?.chatId === newChatId ? null : current,
        );
        setSelectedChatId((current) =>
          current === newChatId ? null : current,
        );
      });
  };

  // Interactive AskUserQuestion (portal → desktop), following RemoteControlChatView's
  // `runQuestionMutation` pattern: per-request in-flight/error state keyed by
  // requestId, each mutation followed by a serial untargeted `app_advisor`
  // state request as the authoritative reconciliation.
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
        // Serial untargeted state request = authoritative reconciliation.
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
        // Pre-host rejection: surface the retry error and drop busy so the
        // user can try again. Host-side failures surface via
        // failedCommandErrors.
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
      // Disconnected relay → read-only cached cards with the reconnect helper.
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
    // handleAnswerQuestion/handleDismissQuestion are stable per-render
    // closures over the active chat; recompute when the relevant inputs
    // change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeSummary?.pendingQuestions,
    commandsDisabled,
    questionMutations,
    state.failedCommandErrors,
    effectiveChatId,
    onSendCommand,
  ]);
  // The Orchestrator's composer asks its questions, as desktop's does.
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
            // Intentionally no `onCloseChat`: the desktop does not register
            // `portal.app_advisor.close_tab` (it responds unsupported_command).
            streamingChatIds={streamingChatIds}
            watcherCountsByChatId={watcherCountsByChatId}
          />
        )}
      </div>
      {/* Height-constrained slot for the shared ChatPanel, mirroring
          RemoteControlChatView (CAN-1221): the panel renders `h-full`, so it must sit
          in a `min-h-0 flex-1` flex child rather than competing with the tab
          bar's height. */}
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
              // While the chatId-less first send awaits its canonical tab id the
              // composer is read-only: dispatching a follow-up would either mint a
              // second desktop tab (chatId-less) or address a tab that does not
              // exist yet. Serialization choice over the worktree view's
              // buffered-queue model — acceptable for this slim host.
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
              // Plugins / plan / thinking / fast remain desktop-managed.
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
