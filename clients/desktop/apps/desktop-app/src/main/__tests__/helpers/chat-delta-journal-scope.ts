import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ChatCoreMutation,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { ChatStorageV2 } from '../../lib/chat-storage-v2';
import {
  ChatStateV2Repository,
  type ChatStateV2RepositoryOptions,
} from '../../services/chat-state-v2-repository';
import type { ChatScopeKey } from '../../services/chat-state-contracts';

const openRepositories = new Set<ChatStateV2Repository>();

export function drainAfterTest(
  repository: ChatStateV2Repository,
): ChatStateV2Repository {
  openRepositories.add(repository);
  return repository;
}

export async function drainOpenRepositories(): Promise<void> {
  const repositories = Array.from(openRepositories);
  openRepositories.clear();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(repositories.map((repository) => repository.drainAll())),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 10_000);
    }),
  ]);
  clearTimeout(timer);
}

export function repositoryAt(
  root: string,
  options: ChatStateV2RepositoryOptions = {},
): ChatStateV2Repository {
  return drainAfterTest(
    new ChatStateV2Repository({
      resolvePaths: (scope: ChatScopeKey) => ({
        tabs: join(root, 'chats', `${scope.worktreeId}.json`),
        archives: join(root, 'chat-archives', `${scope.worktreeId}.json`),
        journal: join(root, 'chat-journals', `${scope.worktreeId}.jsonl`),
      }),
      ...options,
    }),
  );
}

export function storeAt(root: string, scopeId: string): ChatStorageV2 {
  return new ChatStorageV2(root, scopeId);
}

export function text(
  id: string,
  body: string,
  role: PersistedChatMessage['role'] = 'assistant',
  timestamp = 1,
): PersistedChatMessage {
  return { id, role, timestamp, blocks: [{ type: 'text', text: body }] };
}

export function toolResult(
  id: string,
  output: string,
  timestamp = 2,
): PersistedChatMessage {
  return {
    id,
    role: 'user',
    timestamp,
    blocks: [
      {
        type: 'tool_result',
        toolUseId: `${id}-tool`,
        toolName: 'shell',
        output,
        isError: false,
      },
    ],
  };
}

export function streaming(
  chatId: string,
  userMessageId: string,
): ChatCoreMutation {
  return {
    type: 'runtime.patched',
    chatId,
    runtime: {
      status: 'streaming',
      queuedMessageIds: [],
      activeTurn: { userMessageId, startedAt: 5 },
    },
  };
}

export function idle(chatId: string): ChatCoreMutation {
  return {
    type: 'runtime.patched',
    chatId,
    runtime: { status: 'idle', queuedMessageIds: [] },
  };
}

export function upsert(
  chatId: string,
  message: PersistedChatMessage,
): ChatCoreMutation {
  return { type: 'message.upserted', chatId, message };
}

export async function journalBytes(store: ChatStorageV2): Promise<number> {
  try {
    return (await stat(join(store.directory, 'delta-journal.log'))).size;
  } catch {
    return 0;
  }
}

export async function manifestVersion(
  store: ChatStorageV2,
): Promise<number | undefined> {
  try {
    const value: unknown = JSON.parse(
      await readFile(store.manifestPath, 'utf8'),
    );
    return typeof value === 'object' && value !== null && 'version' in value
      ? Number(Reflect.get(value, 'version'))
      : undefined;
  } catch {
    return undefined;
  }
}

export async function journalFiles(store: ChatStorageV2): Promise<string[]> {
  try {
    return (await readdir(store.directory))
      .filter((name) => name.startsWith('delta-'))
      .sort();
  } catch {
    return [];
  }
}
