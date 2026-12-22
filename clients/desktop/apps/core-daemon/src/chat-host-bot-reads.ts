import { readFile, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  APP_ADVISOR_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  CORE_QUERY_DEFINITIONS,
  ChatHistoryMetaSchema,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { assertNoSymlinkChain, confineChatIndexPaths } from './chat-host-reads';
import { isDaemonWorkflowChatScope } from './chat-host-events';

export const BOT_CHAT_READS = [
  'core.chat.history.list',
  'core.chat.locate',
] as const;

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The chat index could not be read.',
    retry: { kind: 'same_request', delayMs: 1000 },
  });
}

async function present(
  root: string,
  parts: string[],
  kind: 'file' | 'directory' = 'file',
): Promise<boolean> {
  return assertNoSymlinkChain(root, parts, kind, await realpath(root));
}

// Never acquire the Work Entry writer or migrate a legacy Bot scope. Missing
// files are an empty scope. A legacy-only scope needs its migration owner.
async function indexes(
  root: string,
  projectId: string,
  entryId: string,
): ReturnType<typeof readCommittedChatIndexes> {
  if (!isValidId(entryId) || isDaemonWorkflowChatScope(projectId, entryId))
    throw unavailable();
  const base = ['app-workspaces', projectId];
  const file = entryId + '.json';
  const paths = {
    tabs: join(root, ...base, 'chats', file),
    archives: join(root, ...base, 'chat-archives', file),
    journal: join(root, ...base, 'chat-journals', entryId + '.jsonl'),
  };
  await confineChatIndexPaths(root, 'app-workspaces', projectId, paths.tabs);
  const read = await readCommittedChatIndexes(paths);
  if (
    !read &&
    ((await present(root, [...base, 'chats', file])) ||
      (await present(root, [...base, 'chat-archives', file])) ||
      (await present(root, [...base, 'chat-journals', entryId + '.jsonl'])))
  )
    throw unavailable();
  return read;
}

async function locate(
  root: string,
  projectId: string,
  chatId: string,
): Promise<CanopyQueryResult<'core.chat.locate'>> {
  const path = ['app-workspaces', projectId, 'work-entries.json'];
  const missing = { worktreeId: null, archivedInWorktreeId: null };
  if (!(await present(root, path))) return missing;
  const registry: unknown = JSON.parse(
    await readFile(join(root, ...path), 'utf8'),
  );
  if (
    !registry ||
    typeof registry !== 'object' ||
    !('version' in registry) ||
    registry.version !== 1 ||
    !('entries' in registry) ||
    !Array.isArray(registry.entries)
  )
    throw unavailable();
  const ids: string[] = registry.entries.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== 'object' ||
      !('id' in entry) ||
      !isValidId(entry.id) ||
      !('createdAt' in entry) ||
      typeof entry.createdAt !== 'string' ||
      ('title' in entry && typeof entry.title !== 'string')
    )
      throw unavailable();
    return entry.id;
  });
  const ordered = ids.includes(chatId)
    ? [chatId, ...ids.filter((id) => id !== chatId)]
    : ids;
  let archivedInWorktreeId: string | null = null;
  for (const entry of ordered) {
    const read = await indexes(root, projectId, entry);
    if (read?.live.tabs.some((tab) => tab.id === chatId))
      return { worktreeId: entry, archivedInWorktreeId: null };
    if (
      !archivedInWorktreeId &&
      read?.archive.archived.some((item) => item.tab.id === chatId)
    )
      archivedInWorktreeId = entry;
  }
  return { worktreeId: null, archivedInWorktreeId };
}

async function history(
  root: string,
  projectId: string,
  worktreeId: string,
): Promise<CanopyQueryResult<'core.chat.history.list'>> {
  const path = ['workspaces', projectId, 'chat-history'];
  const chats: CanopyQueryResult<'core.chat.history.list'>['chats'] = [];
  if (await present(root, path, 'directory')) {
    for (const entry of await readdir(join(root, ...path), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory() || !isValidId(entry.name)) continue;
      const meta = [...path, entry.name, 'meta.json'];
      if (!(await present(root, meta))) continue;
      try {
        const parsed = ChatHistoryMetaSchema.safeParse(
          JSON.parse(await readFile(join(root, ...meta), 'utf8')),
        );
        if (parsed.success && parsed.data.id === entry.name)
          chats.push(parsed.data);
      } catch {
        // The desktop list skips an unreadable metadata file independently.
      }
    }
  }
  const seen = new Set(chats.map((chat) => chat.id));
  const read = await indexes(root, projectId, worktreeId);
  for (const { tab, archivedAt } of read?.archive.archived ?? []) {
    if (seen.has(tab.id)) continue;
    const at = tab.transcript.lastMessageAt;
    const date = at === undefined ? undefined : new Date(at);
    const parsed = ChatHistoryMetaSchema.safeParse({
      id: tab.id,
      title: tab.title,
      customTitle: tab.customTitle,
      description: tab.description ?? tab.title,
      createdAt: tab.createdAt,
      messageCount:
        tab.transcript.messageCount ?? tab.transcript.committedMessageCount,
      ...(date && Number.isFinite(date.getTime())
        ? { lastMessageAt: date.toISOString() }
        : {}),
      pluginSelections: tab.pluginSelections,
      providerType: tab.providerType,
      archived: true,
      archivedAt,
      sharedRun: tab.sharedRun,
    });
    if (parsed.success) chats.push(parsed.data);
  }
  const timestamp = (chat: (typeof chats)[number]): number =>
    Date.parse(chat.archivedAt ?? chat.lastMessageAt ?? chat.createdAt) || 0;
  chats.sort((a, b) => timestamp(b) - timestamp(a));
  return { chats };
}

export function createBotChatReadsModule(
  root: string,
  ownership: readonly StorageOwnershipRow[],
  ready: () => boolean,
): RuntimeModule {
  // `core.chat.locate` stays Bot-only. History lists any Cowork project's
  // home scope (CAN-9908): a daemon-owned build has no main reader for it.
  function admit(id: string, botOnly: boolean): void {
    if (!isValidId(id) || (botOnly && !isBotProjectId(id)))
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: botOnly
          ? 'Only Bot history is served here.'
          : 'This chat history is not served here.',
        retry: { kind: 'never' },
      });
    if (!ready()) throw unavailable();
  }
  return defineRuntimeModule({
    name: 'core.daemon.bot-chat-reads',
    plane: 'core',
    definitions: {
      queries: {
        'core.chat.locate': CORE_QUERY_DEFINITIONS['core.chat.locate'],
        'core.chat.history.list':
          CORE_QUERY_DEFINITIONS['core.chat.history.list'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.chat.locate': async ({ scope, chatId }) => {
          admit(scope.workspaceId, true);
          if (
            !isValidId(chatId) ||
            scope.worktreeId !== undefined ||
            scope.chatId !== undefined ||
            scope.organizationId !== undefined
          )
            throw unavailable();
          try {
            return await locate(root, scope.workspaceId, chatId);
          } catch {
            throw unavailable();
          }
        },
        'core.chat.history.list': async ({ projectId, worktreeId }) => {
          admit(projectId, false);
          if (
            worktreeId !==
              (projectId === APP_ADVISOR_PROJECT_ID
                ? 'global'
                : COWORK_HOME_WORKTREE_ID) ||
            !evaluateStorageWrite('chat_history_legacy', 'daemon', ownership)
              .allowed
          )
            throw unavailable();
          try {
            return await history(root, projectId, worktreeId);
          } catch {
            throw unavailable();
          }
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
