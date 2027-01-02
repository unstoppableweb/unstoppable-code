import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedWorktreeChat(options) {
  const {
    userDataDir,
    workspaceId,
    worktreeId,
    filePath: resolvedPath,
    providerType,
    status,
    tabs = [],
    pendingQuestions,
    pendingApprovals,
    activeTabId,
    lastActiveEditableChatId,
    exclusive = false,
  } = options ?? {};

  if (!userDataDir) {
    throw new Error('seedWorktreeChat requires userDataDir');
  }
  if (!workspaceId) {
    throw new Error('seedWorktreeChat requires workspaceId');
  }
  if (!worktreeId) {
    throw new Error('seedWorktreeChat requires worktreeId');
  }
  if (
    resolvedPath !== undefined &&
    (typeof resolvedPath !== 'string' || resolvedPath.trim() === '')
  ) {
    throw new Error('seedWorktreeChat filePath must be a non-empty string');
  }

  const staleDefault =
    status === 'stale'
      ? { droppedMessageText: 'Seeded dropped message' }
      : status;

  const normalizedTabs = tabs.map((tab, index) =>
    normalizeTab(tab, index, providerType, staleDefault),
  );

  const resolvedActiveTabId = activeTabId ?? normalizedTabs[0]?.id ?? '';

  const file = {
    version: 1,
    tabs: normalizedTabs,
    activeTabId: resolvedActiveTabId,
    ...(lastActiveEditableChatId ? { lastActiveEditableChatId } : {}),
    ...(pendingQuestions ? { pendingQuestions } : {}),
    ...(pendingApprovals ? { pendingApprovals } : {}),
  };

  const filePath =
    resolvedPath ??
    path.join(
      userDataDir,
      'workspaces',
      workspaceId,
      'chats',
      `${worktreeId}.json`,
    );

  writeJson(filePath, file, { exclusive });
  return { filePath, file };
}

function normalizeTab(tab, index, providerType, staleDefault) {
  const id = tab.id ?? `seeded-chat-${index + 1}`;

  const messages =
    tab.messages ??
    (tab.blocks
      ? [
          {
            id: `${id}-assistant-1`,
            role: 'assistant',
            blocks: tab.blocks,
            timestamp: Date.parse('2026-04-10T12:00:00.000Z'),
          },
        ]
      : []);

  const {
    blocks: _ignoredBlocks,
    id: _ignoredId,
    title: _ignoredTitle,
    createdAt: _ignoredCreatedAt,
    messages: _ignoredMessages,
    ...rest
  } = tab;

  return {
    ...rest,
    id,
    title: tab.title ?? `Seeded Chat ${index + 1}`,
    createdAt: tab.createdAt ?? '2026-04-10T12:00:00.000Z',
    messages,
    ...(providerType && !tab.providerType ? { providerType } : {}),
    ...(staleDefault && !tab.staleSessionDetected
      ? { staleSessionDetected: staleDefault }
      : {}),
  };
}
