import type {
  ChatTabsFile,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { CanopyQueryResult } from '@canopy/protocol/canopy-core';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { daemonTranscriptPage } from '../canopy-runtime/daemon-chat-view';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { desktopChatReader, readChatSnapshot } from './chat-snapshot-reader';
import { readChatTabsFile } from './chat-tabs-reader';
import { validateWorktreeChatScope } from './validation';

const SUMMARY_CHAT_READER = desktopChatReader('worktree-summary');

type SnapshotTab =
  CanopyQueryResult<'core.chat.snapshot.get'>['tabs']['items'][number];

export async function readSummaryChats(
  projectId: string,
  worktreeId: string,
): Promise<ChatTabsFile> {
  if (isChatStateConstructionAdmitted())
    return readChatTabsFile(projectId, worktreeId);
  validateWorktreeChatScope(projectId, worktreeId);
  const { revision, tabs } = await readChatSnapshot(
    { projectId, worktreeId },
    SUMMARY_CHAT_READER,
  );
  return {
    version: 1,
    revision,
    activeTabId: tabs.activeTabId,
    tabs: tabs.items.map(listedChat),
  };
}

function listedChat(item: SnapshotTab): PersistedChatTab {
  const tab: PersistedChatTab = {
    id: item.chatId,
    kind: item.kind,
    title: item.storedTitle ?? item.title,
    createdAt: item.createdAt,
    messages: [],
  };
  if (item.kind === 'file') return tab;
  const { messageCount, userMessageCount } = item.facts ?? {};
  if (messageCount === undefined || userMessageCount === undefined)
    throw new Error('A chat to summarize has no user turn count.');
  return {
    ...tab,
    transcript: {
      format: 'complete-message-jsonl-v1',
      committedMessageCount: messageCount,
      committedByteLength: 0,
      transcriptRevision: item.transcriptRevision ?? 0,
      hasActiveSidecar: false,
      messageCount,
      userMessageCount,
    },
  };
}

export async function readSummaryChatPage(
  projectId: string,
  worktreeId: string,
  chat: PersistedChatTab,
): Promise<PersistedChatTab | undefined> {
  if (isChatStateConstructionAdmitted()) {
    const { tabs } = await readChatTabsFile(projectId, worktreeId, {
      chatIds: [chat.id],
      pageOnly: true,
    });
    return tabs.find((candidate) => candidate.id === chat.id);
  }
  const page = daemonTranscriptPage(
    await getDesktopCanopyRuntime().query(
      'core.chat.transcript.page',
      {
        scope: { workspaceId: projectId, worktreeId, chatId: chat.id },
        view: 'turns',
      },
      { caller: SUMMARY_CHAT_READER },
    ),
  );
  return { ...chat, messages: countedMessages(chat, page) };
}

function countedMessages(
  chat: PersistedChatTab,
  page: ReturnType<typeof daemonTranscriptPage>,
): PersistedChatMessage[] {
  const { messages, latestHumanMessage, messageOrdinals } = page;
  const rows = messages.map((message) => {
    const ordinal = messageOrdinals?.[message.id];
    if (ordinal === undefined)
      throw new Error('A chat to summarize has rows without a position.');
    return { ordinal, message };
  });
  for (const { ordinal, timestamp } of page.hiddenUserMessages ?? [])
    rows.push({
      ordinal,
      message: {
        id: `hidden-prompt-${String(ordinal)}`,
        role: 'user',
        timestamp,
        blocks: [{ type: 'text', text: '' }],
      },
    });
  rows.sort((left, right) => left.ordinal - right.ordinal);
  const listed = chat.transcript?.messageCount ?? 0;
  const firstNew = rows.findIndex(
    ({ ordinal, message }) => message.role === 'user' && ordinal >= listed,
  );
  const counted = (firstNew < 0 ? rows : rows.slice(0, firstNew)).map(
    ({ message }) => message,
  );
  return latestHumanMessage &&
    !messages.some((message) => message.id === latestHumanMessage.id)
    ? [latestHumanMessage, ...counted]
    : counted;
}
