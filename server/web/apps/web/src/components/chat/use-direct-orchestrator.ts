'use client';

// ---------------------------------------------------------------------------
// The Orchestrator of a directly controlled computer (CAN-5985).
//
// The web Orchestrator panel reads its rows from the session's shell state:
// `appAdvisorChats` (one row per tab, with open questions), the selected
// chat's transcript in `chatMessages`, and settlement of its state requests
// through `completedCommandIds` / `failedCommandErrors`. A Portal session
// projects those from Portal's event stream; here they come from the
// computer's own client:
//
// - rows from `appAdvisor.chats`, re-read when a question arrives or leaves
//   (`appAdvisor.changed`, which also tells the computer to deliver waiting
//   questions here), when an Orchestrator chat streams (`chat.message` for
//   the Orchestrator project, bounded to one read per half second, as mobile
//   paces it) and when the session snapshot goes stale;
// - a chat's transcript from `chat.history` when the panel asks for it;
// - nothing is kept across a reconnect: every opening is its own epoch.
//
// `botId` addresses another Bot the same way (CAN-7400): its chat list, its
// transcripts and its stream filter use that Bot's project. Missing is the
// Orchestrator. The computer's client refuses a custom Bot unless the
// computer announced Bots, so the panel then reads as failed to load.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type {
  RemoteControlAppAdvisorChatSummary,
  RemoteControlAppAdvisorWorkEntry,
  RemoteControlChatMessage,
} from '@canopy/protocol/remote-control/shell';
import type {
  RemoteControlChatMessageView,
  RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';

/** One read per this interval while Orchestrator chats stream. */
const STREAM_REFRESH_MS = 500;
/** Settled state requests remembered for the panel. */
const MAX_SETTLED = 100;
const LOAD_FAILED = "Couldn't load the Orchestrator from your computer.";

interface OrchestratorProjection {
  readonly child: CanopyClient;
  readonly epoch: number;
  /** The Bot these rows belong to; another Bot's never show. */
  readonly botId: BotId;
  readonly chats: readonly RemoteControlAppAdvisorChatSummary[];
  /** Every Work Entry, open chats or not; absent from older adapters. */
  readonly workEntries?: readonly RemoteControlAppAdvisorWorkEntry[];
  readonly messages: Readonly<
    Record<string, readonly RemoteControlChatMessageView[]>
  >;
  readonly completed: readonly string[];
  readonly failed: Readonly<Record<string, string>>;
}

interface OrchestratorReader {
  readonly refresh: () => Promise<
    readonly RemoteControlAppAdvisorChatSummary[]
  >;
  readonly history: (
    chatId: string,
    chats: readonly RemoteControlAppAdvisorChatSummary[],
  ) => Promise<void>;
  readonly settle: (commandId: string, error?: string) => void;
}

function messageView(
  message: RemoteControlChatMessage,
  projectId: string,
  workEntryId: string,
  customBot: boolean,
): RemoteControlChatMessageView {
  return {
    scope: 'app_advisor',
    localChatId: message.chatId,
    localMessageId: message.messageId,
    workspaceLocalId: projectId,
    worktreeLocalId: workEntryId,
    role: message.role,
    status: message.status,
    content: message.text,
    occurredAt: new Date(message.createdAtMs).toISOString(),
    ...(message.presentationOrder === undefined
      ? {}
      : { presentationOrder: message.presentationOrder }),
    ...(message.parts === undefined ? {} : { parts: message.parts }),
    // A custom Bot's silent replies and chip project (CAN-8412); the
    // Orchestrator's transcript stays as it was.
    ...(customBot && message.silent === true ? { silent: true } : {}),
    ...(customBot && message.silentInput !== undefined
      ? { silentInput: message.silentInput }
      : {}),
    ...(customBot && message.contextProjectId !== undefined
      ? { contextProjectId: message.contextProjectId }
      : {}),
  };
}

export interface DirectOrchestrator {
  /** The shell state with the Orchestrator's rows, transcript and settlements. */
  readonly project: (
    state: RemoteControlSessionShellState | null,
  ) => RemoteControlSessionShellState | null;
  /**
   * Serves an Orchestrator state request (`portal.state.request` with scope
   * `app_advisor`): returns its command id, settled in the projected state
   * once read; null when the Orchestrator is not served here.
   */
  readonly request: (
    target: Readonly<Record<string, string | undefined>> | undefined,
  ) => string | null;
}

export function useDirectOrchestrator(input: {
  readonly child: CanopyClient | null;
  readonly open: boolean;
  readonly epoch: number;
  /** The Bot to show; missing is the Orchestrator. */
  readonly botId?: BotId;
}): DirectOrchestrator {
  const { child, open, epoch } = input;
  const botId = input.botId ?? APP_ADVISOR_BOT_ID;
  // A malformed Bot ID is never served rather than read as the Orchestrator.
  const projectId = isBotId(botId) ? projectIdForBotId(botId) : null;
  const served =
    open &&
    child !== null &&
    projectId !== null &&
    child.capabilities.appAdvisorChats === true;
  const [projection, setProjection] = useState<OrchestratorProjection | null>(
    null,
  );
  const readerRef = useRef<OrchestratorReader | null>(null);

  useEffect(() => {
    if (!served || child === null || projectId === null) {
      readerRef.current = null;
      return undefined;
    }
    let cancelled = false;
    // The Orchestrator's read stays as before: no Bot in its arguments.
    const chatsArgs = botId === APP_ADVISOR_BOT_ID ? {} : { botId };
    const update = (
      change: (current: OrchestratorProjection) => OrchestratorProjection,
    ): void => {
      if (cancelled) return;
      setProjection((current) =>
        change(
          current !== null &&
            current.child === child &&
            current.epoch === epoch &&
            current.botId === botId
            ? current
            : {
                child,
                epoch,
                botId,
                chats: [],
                messages: {},
                completed: [],
                failed: {},
              },
        ),
      );
    };
    const refresh = async (): Promise<
      readonly RemoteControlAppAdvisorChatSummary[]
    > => {
      const { chats, workEntries } = await child.query(
        'appAdvisor.chats',
        chatsArgs,
      );
      update((current) => ({
        ...current,
        chats,
        ...(workEntries === undefined ? {} : { workEntries }),
      }));
      return chats;
    };
    const history = async (
      chatId: string,
      chats: readonly RemoteControlAppAdvisorChatSummary[],
    ): Promise<void> => {
      const workEntryId = chats.find(
        (chat) => chat.chatId === chatId,
      )?.workEntryId;
      if (workEntryId === undefined) return;
      const chunk = await child.query('chat.history', {
        scope: 'app_advisor',
        chatId,
        workspaceLocalId: projectId,
        worktreeLocalId: workEntryId,
        before: null,
      });
      const views = chunk.messages.map((message) =>
        messageView(
          message,
          projectId,
          workEntryId,
          botId !== APP_ADVISOR_BOT_ID,
        ),
      );
      update((current) => ({
        ...current,
        messages: { ...current.messages, [chatId]: views },
      }));
    };
    const settle = (commandId: string, error?: string): void =>
      update((current) =>
        error === undefined
          ? {
              ...current,
              completed: [...current.completed, commandId].slice(-MAX_SETTLED),
            }
          : { ...current, failed: { ...current.failed, [commandId]: error } },
      );
    const quietRefresh = (): void => {
      void refresh().catch(() => undefined);
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stopQuestions = child.subscribe('appAdvisor.changed', quietRefresh);
    const stopStreaming = child.subscribe(
      'chat.message',
      () => {
        timer ??= setTimeout(() => {
          timer = null;
          quietRefresh();
        }, STREAM_REFRESH_MS);
      },
      { projectId },
    );
    const stopStale = child.subscribe('session.snapshot-stale', quietRefresh);
    readerRef.current = { refresh, history, settle };
    quietRefresh();
    return (): void => {
      cancelled = true;
      readerRef.current = null;
      stopQuestions();
      stopStreaming();
      stopStale();
      if (timer !== null) clearTimeout(timer);
    };
  }, [served, child, epoch, botId, projectId]);

  const request = useCallback(
    (
      target: Readonly<Record<string, string | undefined>> | undefined,
    ): string | null => {
      const reader = readerRef.current;
      if (reader === null) return null;
      const commandId = crypto.randomUUID();
      const chatId = target?.chatLocalId;
      void reader
        .refresh()
        .then((chats) =>
          chatId === undefined ? undefined : reader.history(chatId, chats),
        )
        .then(
          () => reader.settle(commandId),
          () => reader.settle(commandId, LOAD_FAILED),
        );
      return commandId;
    },
    [],
  );

  const project = useCallback(
    (
      state: RemoteControlSessionShellState | null,
    ): RemoteControlSessionShellState | null => {
      if (
        state === null ||
        !served ||
        projection === null ||
        projection.child !== child ||
        projection.epoch !== epoch ||
        projection.botId !== botId
      )
        return state;
      return {
        ...state,
        appAdvisorChats: [...projection.chats],
        ...(projection.workEntries === undefined
          ? {}
          : { appAdvisorWorkEntries: [...projection.workEntries] }),
        chatMessages: [
          ...state.chatMessages,
          ...Object.values(projection.messages).flat(),
        ],
        completedCommandIds: [
          ...state.completedCommandIds,
          ...projection.completed,
        ],
        failedCommandErrors: {
          ...state.failedCommandErrors,
          ...projection.failed,
        },
      };
    },
    [served, projection, child, epoch, botId],
  );

  return useMemo(() => ({ project, request }), [project, request]);
}
