import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { migrateLegacyChatScope } from '../../state/lib/legacy-chat-migration';
import type { ChatStateV2Repository } from '../../state/services/chat-state-v2-repository';
import { promoteToDeltaJournal } from '../chat-delta-journal/writer';
import { releaseChatScopeWriterLock } from '../chat-delta-journal/writer-lock';
import { ChatStorageV2 } from '../chat-storage-v2';

type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type Tab = Extract<Mutation, { type: 'tab.created' }>['tab'];
type ArchiveEntry = Extract<Mutation, { type: 'archive.upserted' }>['entry'];

export const OLD_CHAT_FORMATS = ['v1', 'v2', 'v3'] as const;
export type OldChatFormat = (typeof OLD_CHAT_FORMATS)[number];

const DAEMON_WRITER = { writerPrincipal: 'daemon' } as const;

export async function storedChatFormat(directory: string): Promise<string> {
  const manifestPath = join(
    dirname(dirname(directory)),
    'chat-storage-manifests',
    `${basename(directory)}.json`,
  );
  let text: string;
  try {
    text = await readFile(manifestPath, 'utf8');
  } catch (error) {
    if (Reflect.get(Object(error), 'code') === 'ENOENT') return 'v1';
    throw error;
  }
  const manifest: unknown = JSON.parse(text);
  return `v${String(Reflect.get(Object(manifest), 'version'))}`;
}

export async function saveOldChats(
  directory: string,
  format: OldChatFormat,
  chats: {
    readonly tabs: readonly Tab[];
    readonly archived?: readonly ArchiveEntry[];
  },
): Promise<void> {
  const root = dirname(dirname(directory));
  const key = basename(directory);
  const paths = {
    tabs: join(root, 'chats', `${key}.json`),
    archives: join(root, 'chat-archives', `${key}.json`),
    journal: join(root, 'chat-journals', `${key}.jsonl`),
  };
  await mkdir(dirname(paths.tabs), { recursive: true });
  await writeFile(
    paths.tabs,
    JSON.stringify({
      version: 1,
      revision: 1,
      activeTabId: chats.tabs[0]?.id ?? '',
      tabs: chats.tabs,
    }),
  );
  if (chats.archived) {
    await mkdir(dirname(paths.archives), { recursive: true });
    await writeFile(
      paths.archives,
      JSON.stringify({ version: 1, revision: 1, archived: chats.archived }),
    );
  }
  if (format !== 'v1') {
    const store = ChatStorageV2.fromLegacyPaths(paths, {
      maxManifestVersion: 4,
    });
    try {
      await migrateLegacyChatScope(store, paths, DAEMON_WRITER);
      if (format === 'v3') await promoteToDeltaJournal(store, DAEMON_WRITER);
    } finally {
      await releaseChatScopeWriterLock(store.directory);
    }
  }
  const stored = await storedChatFormat(directory);
  if (stored !== format)
    throw new Error(`Expected ${format} on disk, found ${stored}`);
}
