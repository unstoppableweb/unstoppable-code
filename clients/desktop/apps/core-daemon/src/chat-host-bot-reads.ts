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
import { ChatScopePathEscapeError } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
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
import { UNREADABLE_ARCHIVED_CHATS_ID } from '@canopy/protocol/canopy-core/core/chat/history-archive';
import {
  assertNoSymlinkChain,
  confineChatIndexPaths,
  DerivedChatStorageConfinementTransientError,
} from './chat-host-reads';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import {
  readLegacyArchivedChats,
  type LegacyArchivedChats,
} from './chat-host-legacy-archives';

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

async function indexes(
  root: string,
  projectId: string,
  entryId: string,
): ReturnType<typeof readCommittedChatIndexes> {
  if (!isValidId(entryId) || isDaemonWorkflowChatScope(projectId, entryId))
    throw unavailable();
  const namespace = isBotProjectId(projectId) ? 'app-workspaces' : 'workspaces';
  const base = [namespace, projectId];
  const file = entryId + '.json';
  const paths = {
    tabs: join(root, ...base, 'chats', file),
    archives: join(root, ...base, 'chat-archives', file),
    journal: join(root, ...base, 'chat-journals', entryId + '.jsonl'),
  };
  await confineChatIndexPaths(root, namespace, projectId, paths.tabs);
  const read = await readCommittedChatIndexes(paths);
  if (
    !read &&
    isBotProjectId(projectId) &&
    ((await present(root, [...base, 'chats', file])) ||
      (await present(root, [...base, 'chat-archives', file])) ||
      (await present(root, [...base, 'chat-journals', entryId + '.jsonl'])))
  )
    throw unavailable();
  return read;
}

interface CoworkArchives {
  readonly committed: Awaited<ReturnType<typeof indexes>>;
  readonly legacy: LegacyArchivedChats['chats'];
  readonly unreadable: boolean;
}

async function coworkArchives(
  root: string,
  projectId: string,
  entryId: string,
): Promise<CoworkArchives> {
  try {
    let committed = await indexes(root, projectId, entryId);
    if (committed) return { committed, legacy: [], unreadable: false };
    const workspace = join(root, 'workspaces', projectId);
    const legacy = await readLegacyArchivedChats({
      tabs: join(workspace, 'chats', `${entryId}.json`),
      archives: join(workspace, 'chat-archives', `${entryId}.json`),
      journal: join(workspace, 'chat-journals', `${entryId}.jsonl`),
    });
    committed = await indexes(root, projectId, entryId);
    if (committed) return { committed, legacy: [], unreadable: false };
    return { committed, legacy: legacy.chats, unreadable: !legacy.complete };
  } catch (error) {
    if (
      error instanceof ChatScopePathEscapeError ||
      error instanceof DerivedChatStorageConfinementTransientError
    )
      throw error;
    return { committed: null, legacy: [], unreadable: true };
  }
}

type ChatRow = CanopyQueryResult<'core.chat.history.list'>['chats'][number];

const OPTIONAL_ROW_FIELDS = [
  'title',
  'customTitle',
  'messageCount',
  'lastMessageAt',
  'pluginSelections',
  'providerType',
  'archivedAt',
  'sharedRun',
] as const;

function coworkRow(
  id: string,
  stored: Record<string, unknown>,
): ChatRow | undefined {
  const row: Record<string, unknown> = { ...stored };
  for (const field of OPTIONAL_ROW_FIELDS)
    if (!ChatHistoryMetaSchema.shape[field].safeParse(row[field]).success)
      delete row[field];
  const text = (value: unknown, fallback: string): string =>
    typeof value === 'string' ? value : fallback;
  return ChatHistoryMetaSchema.safeParse({
    ...row,
    id,
    description: text(row.description, text(row.title, 'Archived chat')),
    createdAt: text(
      row.createdAt,
      text(row.archivedAt, new Date().toISOString()),
    ),
    archived: true,
  }).data;
}

function unreadableRow(): ChatRow {
  const title = 'Some archived chats couldn’t be read';
  return {
    id: UNREADABLE_ARCHIVED_CHATS_ID,
    title,
    description: title,
    createdAt: new Date().toISOString(),
    archived: true,
  };
}

function isoTime(at: unknown): string | undefined {
  const date = typeof at === 'number' ? new Date(at) : undefined;
  return date && Number.isFinite(date.getTime())
    ? date.toISOString()
    : undefined;
}

export async function readBotWorkEntryIds(
  root: string,
  projectId: string,
): Promise<string[]> {
  const path = ['app-workspaces', projectId, 'work-entries.json'];
  if (!(await present(root, path))) return [];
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
  return registry.entries.map((entry: unknown): string => {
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
}

async function locate(
  root: string,
  projectId: string,
  chatId: string,
): Promise<CanopyQueryResult<'core.chat.locate'>> {
  const ids = await readBotWorkEntryIds(root, projectId);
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
      } catch {}
    }
  }
  const seen = new Set(chats.map((chat) => chat.id));
  const cowork = isBotProjectId(projectId)
    ? null
    : await coworkArchives(root, projectId, worktreeId);
  const read = cowork
    ? cowork.committed
    : await indexes(root, projectId, worktreeId);
  let unreadable = cowork?.unreadable === true;
  const pushCowork = (id: string, stored: Record<string, unknown>): void => {
    const listed = coworkRow(id, stored);
    if (listed) chats.push(listed);
    else unreadable = true;
  };
  for (const { tab, archivedAt } of read?.archive.archived ?? []) {
    if (seen.has(tab.id)) continue;
    const lastMessageAt = isoTime(tab.transcript.lastMessageAt);
    const row = {
      id: tab.id,
      title: tab.title,
      customTitle: tab.customTitle,
      description: tab.description ?? tab.title,
      createdAt: tab.createdAt,
      messageCount:
        tab.transcript.messageCount ?? tab.transcript.committedMessageCount,
      ...(lastMessageAt === undefined ? {} : { lastMessageAt }),
      pluginSelections: tab.pluginSelections,
      providerType: tab.providerType,
      archived: true,
      archivedAt,
      sharedRun: tab.sharedRun,
    };
    const parsed = ChatHistoryMetaSchema.safeParse(row);
    if (parsed.success) chats.push(parsed.data);
    else if (cowork) pushCowork(tab.id, row);
  }
  for (const chat of cowork?.legacy ?? []) {
    if (seen.has(chat.id)) continue;
    const { tab } = chat;
    pushCowork(chat.id, {
      title: tab.title,
      customTitle: tab.customTitle,
      description: tab.description ?? tab.title,
      createdAt: tab.createdAt,
      messageCount: chat.messageCount,
      lastMessageAt: isoTime(chat.lastMessageAt),
      pluginSelections: tab.pluginSelections,
      providerType: tab.providerType,
      archivedAt: chat.archivedAt,
      sharedRun: tab.sharedRun,
    });
  }
  const timestamp = (chat: (typeof chats)[number]): number =>
    Date.parse(chat.archivedAt ?? chat.lastMessageAt ?? chat.createdAt) || 0;
  chats.sort((a, b) => timestamp(b) - timestamp(a));
  return { chats: unreadable ? [unreadableRow(), ...chats] : chats };
}

export function createBotChatReadsModule(
  root: string,
  ownership: readonly StorageOwnershipRow[],
  ready: () => boolean,
): RuntimeModule {
  function admit(id: string, botOnly: boolean): void {
    if (!isValidId(id) || (botOnly && !isBotProjectId(id)))
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: botOnly
          ? 'Only Bot history is served here.'
          : 'This chat history is not served here.',
        retry: { kind: 'never' },
      });
    if (isDaemonWorkflowChatScope(id, ''))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Workflow assistant chats are not listed here.',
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
