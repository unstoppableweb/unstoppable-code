'use client';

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

const STREAM_REFRESH_MS = 500;
const MAX_SETTLED = 100;
const LOAD_FAILED = "Couldn't load this Bot from your computer.";

interface OrchestratorProjection {
  readonly child: CanopyClient;
  readonly epoch: number;
  readonly botId: BotId;
  readonly chats: readonly RemoteControlAppAdvisorChatSummary[];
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
  readonly project: (
    state: RemoteControlSessionShellState | null,
  ) => RemoteControlSessionShellState | null;
  readonly request: (
    target: Readonly<Record<string, string | undefined>> | undefined,
  ) => string | null;
}

export function useDirectOrchestrator(input: {
  readonly child: CanopyClient | null;
  readonly open: boolean;
  readonly epoch: number;
  readonly botId?: BotId;
}): DirectOrchestrator {
  const { child, open, epoch } = input;
  const botId = input.botId ?? APP_ADVISOR_BOT_ID;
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
    let started = 0;
    const shown = new Map<string, number>();
    const startRead = (key: string): (() => boolean) => {
      started += 1;
      const read = started;
      return () => {
        if (read < (shown.get(key) ?? 0)) return false;
        shown.set(key, read);
        return true;
      };
    };
    const refresh = async (): Promise<
      readonly RemoteControlAppAdvisorChatSummary[]
    > => {
      const isNewest = startRead('chats');
      const { chats, workEntries } = await child.query(
        'appAdvisor.chats',
        chatsArgs,
      );
      if (isNewest())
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
      const isNewest = startRead(`history:${chatId}`);
      const chunk = await child.query('chat.history', {
        scope: 'app_advisor',
        chatId,
        workspaceLocalId: projectId,
        worktreeLocalId: workEntryId,
        before: null,
      });
      if (!isNewest()) return;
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
