'use client';

/**
 * React hooks that project a worktree's chats into subagent tree data. A chat
 * the shared chat store holds is read from there, since a cloud chat's live
 * turns reach that store before the shell projects them.
 */
import { useState } from 'react';
import { useChatStore, useRetainChatThreads } from '@canopy/app-state';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import type { SubagentRootChatSummary } from '@canopy/ui-app/subagents';
import { useShallow } from 'zustand/react/shallow';
import { cachedRemoteControlSubagentTree } from '@/lib/remote-control/subagent-tree-projection-cache';
import { selectWorktreeChatSummaries } from '../remote-control-chat-selectors';
import type {
  RemoteControlChatMessageView,
  RemoteControlChatSummaryEntity,
  RemoteControlSessionShellState,
} from '../remote-control-types';
import type { RemoteControlSidebarTarget } from '../remote-control-target-types';
import {
  buildRemoteControlSubagentTreeData,
  remoteControlSubagentRootChats,
  remoteControlSubagentRootTitle,
  type RemoteControlClosedSubagentRoot,
  type RemoteControlSubagentTaskRows,
} from '@/lib/remote-control/subagent-tree-projection';
import type { RemoteControlCloudSubagentInputs } from '@/lib/remote-control/cloud-subagent-inputs';
import type { RemoteControlSubagentTreeData } from './remote-control-subagent-types';
import { withCurrentDelegationViews } from '@/lib/remote-control/cloud-delegation-overlay';

type RemoteControlWorktreeTarget = Extract<
  RemoteControlSidebarTarget,
  { kind: 'worktree' }
>;

export interface RemoteControlWorktreeSubagents {
  /** Root picker rows for the worktree (see `remoteControlSubagentRootChats`). */
  readonly rootChats: readonly SubagentRootChatSummary[];
  /** Tree data per root chat id, for chats with at least one delegation. */
  readonly treeDataByChatId: ReadonlyMap<string, RemoteControlSubagentTreeData>;
  /**
   * Open chat ids of the worktree in tab order, then listed closed roots
   * (for forgetting removed roots).
   */
  readonly openChatIds: readonly string[];
}

function projectedTree(
  target: RemoteControlWorktreeTarget,
  chatId: string,
  title: string,
  messages: readonly RemoteControlChatMessageView[],
  taskRows?: RemoteControlSubagentTaskRows,
): RemoteControlSubagentTreeData | null {
  return cachedRemoteControlSubagentTree(
    {
      workspaceLocalId: target.workspaceLocalId,
      worktreeLocalId: target.worktreeLocalId,
      chatId,
    },
    title,
    messages,
    () =>
      buildRemoteControlSubagentTreeData(
        { id: chatId, title },
        messages,
        taskRows,
      ),
    taskRows,
  );
}

type LiveChatMessages = readonly RemoteControlChatMessage[] | undefined;
type LiveChatMessagesById = ReadonlyMap<string, LiveChatMessages>;

const EMPTY_CHAT_IDS: readonly string[] = [];
const EMPTY_LIVE_MESSAGES: readonly LiveChatMessages[] = [];

const liveMessageViews = new WeakMap<
  RemoteControlChatMessage,
  RemoteControlChatMessageView
>();
const liveThreadViews = new WeakMap<
  readonly RemoteControlChatMessage[],
  readonly RemoteControlChatMessageView[]
>();

function liveMessageView(
  message: RemoteControlChatMessage,
  target: RemoteControlWorktreeTarget,
): RemoteControlChatMessageView {
  const cached = liveMessageViews.get(message);
  if (cached) return cached;
  const view: RemoteControlChatMessageView = {
    scope: 'worktree',
    localChatId: message.chatId,
    localMessageId: message.messageId,
    workspaceLocalId: target.workspaceLocalId,
    worktreeLocalId: target.worktreeLocalId,
    role: message.role,
    status: message.status,
    content: message.text,
    occurredAt: new Date(message.createdAtMs).toISOString(),
    ...(message.parts !== undefined ? { parts: message.parts } : {}),
  };
  liveMessageViews.set(message, view);
  return view;
}

/** The chat store's messages for a chat, or undefined when it holds none. */
function liveChatMessages(
  messages: LiveChatMessages,
  target: RemoteControlWorktreeTarget,
): readonly RemoteControlChatMessageView[] | undefined {
  if (!messages || messages.length === 0) return undefined;
  const cached = liveThreadViews.get(messages);
  if (cached) return cached;
  const views = messages.map((message) => liveMessageView(message, target));
  liveThreadViews.set(messages, views);
  return views;
}

function useLiveMessages(
  chatIds: readonly string[],
  isVisible: boolean,
): readonly LiveChatMessages[] {
  // An evicted thread holds at most the frames that arrived since; the shell
  // transcript stays authoritative until a hydrate completes the thread.
  return useChatStore(
    useShallow((state) =>
      isVisible
        ? chatIds.map((chatId) => {
            const thread = state.threads[chatId];
            return thread?.historyIncomplete ? undefined : thread?.messages;
          })
        : EMPTY_LIVE_MESSAGES,
    ),
  );
}

const messageArrayIdentities = new WeakMap<
  readonly RemoteControlChatMessage[],
  number
>();
let nextMessageArrayIdentity = 1;

function messageArrayIdentity(messages: LiveChatMessages): number {
  if (!messages) return 0;
  const existing = messageArrayIdentities.get(messages);
  if (existing !== undefined) return existing;
  const identity = nextMessageArrayIdentity;
  nextMessageArrayIdentity += 1;
  messageArrayIdentities.set(messages, identity);
  return identity;
}

function sameMessageArrayIdentities(
  left: readonly number[],
  right: readonly number[],
): boolean {
  return (
    left.length === right.length &&
    left.every((identity, index) => identity === right[index])
  );
}

function liveMessagesById(
  chatIds: readonly string[],
  messages: readonly LiveChatMessages[],
): LiveChatMessagesById {
  return new Map(chatIds.map((chatId, index) => [chatId, messages[index]]));
}

function worktreeMessagesByChatId(
  state: RemoteControlSessionShellState,
  target: RemoteControlWorktreeTarget,
): Map<string, readonly RemoteControlChatMessageView[]> {
  const messagesByChatId = new Map<string, RemoteControlChatMessageView[]>();
  for (const message of state.chatMessages) {
    if (
      message.scope !== 'worktree' ||
      message.worktreeLocalId !== target.worktreeLocalId ||
      (message.workspaceLocalId !== undefined &&
        message.workspaceLocalId !== target.workspaceLocalId)
    ) {
      continue;
    }
    const messages = messagesByChatId.get(message.localChatId) ?? [];
    messages.push(message);
    messagesByChatId.set(message.localChatId, messages);
  }
  return messagesByChatId;
}

function openWorktreeChatSummaries(
  state: RemoteControlSessionShellState,
  target: RemoteControlWorktreeTarget,
): RemoteControlChatSummaryEntity[] {
  return selectWorktreeChatSummaries(state, target.worktreeLocalId).filter(
    (summary) => summary.workspaceLocalId === target.workspaceLocalId,
  );
}

function projectWorktreeSubagents(
  state: RemoteControlSessionShellState,
  liveMessages: LiveChatMessagesById,
  target: RemoteControlWorktreeTarget,
  isChatTranscriptPending:
    | ((chatId: string | undefined) => boolean)
    | undefined,
  cloud: RemoteControlCloudSubagentInputs | undefined,
): RemoteControlWorktreeSubagents {
  const summaries = openWorktreeChatSummaries(state, target);
  const messagesByChatId = worktreeMessagesByChatId(state, target);
  const treeDataByChatId = new Map<string, RemoteControlSubagentTreeData>();
  const roots = [
    ...summaries.map((summary) => ({
      chatId: summary.chatId,
      title: remoteControlSubagentRootTitle(summary),
    })),
    ...(cloud?.closedRoots ?? []),
  ];
  for (const root of roots) {
    const loaded =
      liveChatMessages(liveMessages.get(root.chatId), target) ??
      messagesByChatId.get(root.chatId) ??
      [];
    const snapshots = cloud?.managedSnapshotsByChatId?.get(root.chatId);
    const messages =
      snapshots === undefined
        ? loaded
        : withCurrentDelegationViews(loaded, snapshots);
    const treeData = projectedTree(
      target,
      root.chatId,
      root.title,
      messages,
      cloud?.taskRowsByChatId?.get(root.chatId),
    );
    if (treeData) treeDataByChatId.set(root.chatId, treeData);
  }

  return {
    rootChats: remoteControlSubagentRootChats({
      summaries,
      treeDataByChatId,
      isTranscriptPending: (chatId) =>
        isChatTranscriptPending?.(chatId) ?? false,
      ...(cloud?.countsByChatId
        ? { countsByChatId: cloud.countsByChatId }
        : {}),
      ...(cloud?.closedRoots ? { closedRoots: cloud.closedRoots } : {}),
    }),
    treeDataByChatId,
    openChatIds: roots.map((root) => root.chatId),
  };
}

const EMPTY_WORKTREE_SUBAGENTS: RemoteControlWorktreeSubagents = {
  rootChats: [],
  treeDataByChatId: new Map(),
  openChatIds: [],
};

interface WorktreeVisibleSnapshot {
  readonly chatMessages: readonly RemoteControlChatMessageView[];
  readonly chatSummaries: readonly RemoteControlChatSummaryEntity[];
  readonly messageArrayIdentities: readonly number[];
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly isChatTranscriptPending:
    | ((chatId: string | undefined) => boolean)
    | undefined;
  readonly cloud: RemoteControlCloudSubagentInputs | undefined;
  readonly result: RemoteControlWorktreeSubagents;
}

/**
 * All root chats of the target worktree with their partial trees. While
 * `isVisible` is false the hook keeps returning the result from the last
 * visible render and does no projection work.
 */
export function useRemoteControlWorktreeSubagents(input: {
  readonly state: RemoteControlSessionShellState;
  readonly target: RemoteControlWorktreeTarget;
  readonly isVisible: boolean;
  readonly isChatTranscriptPending?: (chatId: string | undefined) => boolean;
  /** Cloud worktrees only; must keep its identity while unchanged. */
  readonly cloud?: RemoteControlCloudSubagentInputs;
}): RemoteControlWorktreeSubagents {
  const [lastVisible, setLastVisible] =
    useState<WorktreeVisibleSnapshot | null>(null);
  const chatIds = input.isVisible
    ? openWorktreeChatSummaries(input.state, input.target).map(
        (summary) => summary.chatId,
      )
    : EMPTY_CHAT_IDS;
  const liveMessages = useLiveMessages(chatIds, input.isVisible);
  const liveIdentities = liveMessages.map(messageArrayIdentity);
  useRetainChatThreads(chatIds, input.isVisible);

  if (!input.isVisible) return lastVisible?.result ?? EMPTY_WORKTREE_SUBAGENTS;

  const unchanged =
    lastVisible !== null &&
    lastVisible.chatMessages === input.state.chatMessages &&
    lastVisible.chatSummaries === input.state.chatSummaries &&
    sameMessageArrayIdentities(
      lastVisible.messageArrayIdentities,
      liveIdentities,
    ) &&
    lastVisible.workspaceLocalId === input.target.workspaceLocalId &&
    lastVisible.worktreeLocalId === input.target.worktreeLocalId &&
    lastVisible.isChatTranscriptPending === input.isChatTranscriptPending &&
    lastVisible.cloud === input.cloud;
  if (unchanged && lastVisible) return lastVisible.result;

  const result = projectWorktreeSubagents(
    input.state,
    liveMessagesById(chatIds, liveMessages),
    input.target,
    input.isChatTranscriptPending,
    input.cloud,
  );
  setLastVisible({
    chatMessages: input.state.chatMessages,
    chatSummaries: input.state.chatSummaries,
    messageArrayIdentities: liveIdentities,
    workspaceLocalId: input.target.workspaceLocalId,
    worktreeLocalId: input.target.worktreeLocalId,
    isChatTranscriptPending: input.isChatTranscriptPending,
    cloud: input.cloud,
    result,
  });
  return result;
}

export interface RemoteControlRootChatSubagents {
  /** The open root chat's summary, or undefined when it is not projected. */
  readonly rootSummary: RemoteControlChatSummaryEntity | undefined;
  /** A cloud root shown although its tab is closed. */
  readonly closedRoot?: RemoteControlClosedSubagentRoot;
  /** Partial tree for the root chat, or null when no delegation is loaded. */
  readonly treeData: RemoteControlSubagentTreeData | null;
  /** True when at least one message of the root chat is loaded. */
  readonly messagesLoaded: boolean;
}

const EMPTY_ROOT_CHAT_SUBAGENTS: RemoteControlRootChatSubagents = {
  rootSummary: undefined,
  treeData: null,
  messagesLoaded: false,
};

interface RootVisibleSnapshot {
  readonly chatMessages: readonly RemoteControlChatMessageView[];
  readonly chatSummaries: readonly RemoteControlChatSummaryEntity[];
  readonly messageArrayIdentities: readonly number[];
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly rootChatId: string | undefined;
  readonly cloud: RemoteControlCloudSubagentInputs | undefined;
  readonly result: RemoteControlRootChatSubagents;
}

function projectRootChatSubagents(
  state: RemoteControlSessionShellState,
  liveMessages: LiveChatMessagesById,
  target: RemoteControlWorktreeTarget,
  rootChatId: string | undefined,
  cloud: RemoteControlCloudSubagentInputs | undefined,
): RemoteControlRootChatSubagents {
  if (rootChatId === undefined) return EMPTY_ROOT_CHAT_SUBAGENTS;

  const summary = openWorktreeChatSummaries(state, target).find(
    (candidate) => candidate.chatId === rootChatId,
  );
  const closedRoot =
    summary === undefined
      ? cloud?.closedRoots?.find((root) => root.chatId === rootChatId)
      : undefined;
  const loaded =
    liveChatMessages(liveMessages.get(rootChatId), target) ??
    worktreeMessagesByChatId(state, target).get(rootChatId) ??
    [];
  const snapshots = cloud?.managedSnapshotsByChatId?.get(rootChatId);
  const messages =
    snapshots === undefined
      ? loaded
      : withCurrentDelegationViews(loaded, snapshots);
  const title = summary
    ? remoteControlSubagentRootTitle(summary)
    : closedRoot?.title;
  const treeData =
    title === undefined
      ? null
      : projectedTree(
          target,
          rootChatId,
          title,
          messages,
          cloud?.taskRowsByChatId?.get(rootChatId),
        );
  return {
    rootSummary: summary,
    ...(closedRoot === undefined ? {} : { closedRoot }),
    treeData,
    messagesLoaded: messages.length > 0,
  };
}

/**
 * One root chat's partial tree. While `isVisible` is false the hook keeps
 * returning the result from the last visible render.
 */
export function useRemoteControlRootChatSubagents(input: {
  readonly state: RemoteControlSessionShellState;
  readonly target: RemoteControlWorktreeTarget;
  readonly rootChatId: string | undefined;
  readonly isVisible: boolean;
  /** Cloud worktrees only; must keep its identity while unchanged. */
  readonly cloud?: RemoteControlCloudSubagentInputs;
}): RemoteControlRootChatSubagents {
  const [lastVisible, setLastVisible] = useState<RootVisibleSnapshot | null>(
    null,
  );
  const chatIds =
    input.isVisible && input.rootChatId !== undefined
      ? [input.rootChatId]
      : EMPTY_CHAT_IDS;
  const liveMessages = useLiveMessages(chatIds, input.isVisible);
  const liveIdentities = liveMessages.map(messageArrayIdentity);
  useRetainChatThreads(chatIds, input.isVisible);

  if (!input.isVisible) return lastVisible?.result ?? EMPTY_ROOT_CHAT_SUBAGENTS;

  const unchanged =
    lastVisible !== null &&
    lastVisible.chatMessages === input.state.chatMessages &&
    lastVisible.chatSummaries === input.state.chatSummaries &&
    sameMessageArrayIdentities(
      lastVisible.messageArrayIdentities,
      liveIdentities,
    ) &&
    lastVisible.workspaceLocalId === input.target.workspaceLocalId &&
    lastVisible.worktreeLocalId === input.target.worktreeLocalId &&
    lastVisible.rootChatId === input.rootChatId &&
    lastVisible.cloud === input.cloud;
  if (unchanged && lastVisible) return lastVisible.result;

  const result = projectRootChatSubagents(
    input.state,
    liveMessagesById(chatIds, liveMessages),
    input.target,
    input.rootChatId,
    input.cloud,
  );
  setLastVisible({
    chatMessages: input.state.chatMessages,
    chatSummaries: input.state.chatSummaries,
    messageArrayIdentities: liveIdentities,
    workspaceLocalId: input.target.workspaceLocalId,
    worktreeLocalId: input.target.worktreeLocalId,
    rootChatId: input.rootChatId,
    cloud: input.cloud,
    result,
  });
  return result;
}
