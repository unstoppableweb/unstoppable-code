/**
 * The chat store core lives in core-runtime and flushes directories only
 * through the flush its host installed (CAN-6995 S6b-2). Electron main
 * installs the desktop's fsyncDirectory from every old-path store module, so
 * the store is never reached before the port is installed, and a store with
 * no flush installed promotes nothing and reports no success.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import {
  ChatStorageDirectorySyncConflictError,
  ChatStorageDirectorySyncUnavailableError,
  fsyncDirectory,
  installChatStorageDirectorySync,
} from '@canopy/core-runtime/node/chat/storage/directory-sync';
import { resetChatStorageDirectorySyncForTests } from '@canopy/core-runtime/node/chat/storage/directory-sync-testing';
import {
  ChatStorageV2,
  type ChatMigrationEntry,
  type ChatMigrationSource,
} from '../lib/chat-storage-v2';

const REPO = join(__dirname, '..', '..', '..', '..', '..');
const DESKTOP_LIB = join(REPO, 'apps/desktop-app/src/main/lib');
const CORE_STORE = join(REPO, 'packages/core-runtime/src/node/chat/storage');
const CORE_STORE_SPEC = '@canopy/core-runtime/node/chat/storage/';
const PORT_MODULES = new Set([
  'directory-sync',
  'directory-sync-state',
  'directory-sync-testing',
  'transcript-projection',
  'documents',
]);

function scopeSource(chatId: string): () => Promise<ChatMigrationSource> {
  return () =>
    Promise.resolve({
      revision: 0,
      index: { activeTabId: chatId, runtimeByChatId: {} },
      recovery: {
        receipts: [],
        mutationIds: [],
        removedTabIds: [],
        removedArchiveEntryIds: [],
        removedMessageIds: [],
      },
      chats: (async function* (): AsyncGenerator<ChatMigrationEntry> {
        yield await Promise.resolve({
          metadata: { id: chatId, title: chatId, createdAt: '2026-11-18' },
          messages: (async function* (): AsyncGenerator<PersistedChatMessage> {
            yield await Promise.resolve({
              id: 'm1',
              role: 'user',
              timestamp: 1,
              blocks: [{ type: 'text', text: 'hello' }],
            });
          })(),
        });
      })(),
    });
}

const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  '__tests__',
  '__scratch__',
  'out',
  'dist',
  '.next',
  'generated',
]);

async function sourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.'))
        files.push(...(await sourceFiles(path)));
    } else if (
      entry.isFile() &&
      /\.tsx?$/.test(entry.name) &&
      !/\.(d|test)\.tsx?$/.test(entry.name)
    )
      files.push(path);
  }
  return files;
}

// Reading every production source under apps/ and packages/ exceeds Jest's
// default 5 s on a loaded CI shard, so this case has its own budget.
const REPO_SCAN_TIMEOUT_MS = 60_000;
const SOURCE_READ_CONCURRENCY = 16;

describe('chat storage host ports (CAN-6995)', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-storage-host-ports-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe('the directory flush port', () => {
    afterEach(() => {
      resetChatStorageDirectorySyncForTests();
    });

    it('refuses every flush with a typed error while nothing is installed', async () => {
      resetChatStorageDirectorySyncForTests();
      await expect(fsyncDirectory(root)).rejects.toBeInstanceOf(
        ChatStorageDirectorySyncUnavailableError,
      );
    });

    it('installs once: the same function again is a no-op, a different one throws', async () => {
      resetChatStorageDirectorySyncForTests();
      const flushed: string[] = [];
      const flush = (path: string): Promise<void> => {
        flushed.push(path);
        return Promise.resolve();
      };
      installChatStorageDirectorySync(flush);
      expect(() => installChatStorageDirectorySync(flush)).not.toThrow();
      expect(() =>
        installChatStorageDirectorySync(() => Promise.resolve()),
      ).toThrow(ChatStorageDirectorySyncConflictError);
      await fsyncDirectory(root);
      expect(flushed).toEqual([root]);
    });

    it('promotes nothing and reports no success when no flush is installed', async () => {
      resetChatStorageDirectorySyncForTests();
      const store = new ChatStorageV2(root, 'scope');
      await expect(store.migrate(scopeSource('chat'))).rejects.toBeInstanceOf(
        ChatStorageDirectorySyncUnavailableError,
      );
      expect(existsSync(join(root, 'chat-storage-v2', 'scope'))).toBe(false);
      expect(
        existsSync(join(root, 'chat-storage-manifests', 'scope.json')),
      ).toBe(false);
      const left = existsSync(join(root, 'chat-storage-v2'))
        ? await readdir(join(root, 'chat-storage-v2'))
        : [];
      expect(left).toEqual([]);
    });
  });

  it('flushes through the desktop fsyncDirectory when a store is reached through its old path', async () => {
    await jest.isolateModulesAsync(async () => {
      const desktopFlush = await import('../lib/fsync-directory');
      const spy = jest.spyOn(desktopFlush, 'fsyncDirectory');
      const { ChatStorageV2: IsolatedStore } =
        await import('../lib/chat-storage-v2');
      await new IsolatedStore(root, 'scope').migrate(scopeSource('chat'));
      expect(
        existsSync(join(root, 'chat-storage-manifests', 'scope.json')),
      ).toBe(true);
      expect(spy).toHaveBeenCalledWith(join(root, 'chat-storage-v2'));
      spy.mockRestore();
    });
  });

  it('every old-path store module installs the host ports before re-exporting', async () => {
    const coreModules = (await sourceFiles(CORE_STORE))
      .map((path) => relative(CORE_STORE, path).replace(/\.ts$/, ''))
      .filter((module) => !PORT_MODULES.has(module))
      .sort();
    expect(coreModules.length).toBeGreaterThan(30);
    for (const module of coreModules) {
      const shim = join(DESKTOP_LIB, `${module}.ts`);
      const text = await readFile(shim, 'utf8');
      const lines = text.trim().split('\n');
      expect(lines[0]).toMatch(/^import '(\.\.?\/)+chat-storage-host-ports';$/);
      expect(lines.slice(1)).toEqual([
        `export * from '${CORE_STORE_SPEC}${module}';`,
      ]);
    }
  });

  it(
    'no production module reaches the moved store, or the test reset, around the host ports',
    async () => {
      const roots = [join(REPO, 'apps'), join(REPO, 'packages')];
      const paths: string[] = [];
      for (const top of roots)
        for (const path of await sourceFiles(top)) {
          if (path.startsWith(CORE_STORE + sep)) continue;
          paths.push(path);
        }
      const offenders: string[] = [];
      for (
        let start = 0;
        start < paths.length;
        start += SOURCE_READ_CONCURRENCY
      ) {
        const chunk = paths.slice(start, start + SOURCE_READ_CONCURRENCY);
        const reads = await Promise.all(
          chunk.map(
            async (path): Promise<{ path: string; text: string }> => ({
              path,
              text: await readFile(path, 'utf8'),
            }),
          ),
        );
        for (const { path, text } of reads) {
          const rel = relative(REPO, path);
          if (text.includes('directory-sync-testing')) offenders.push(rel);
          if (
            text.includes(CORE_STORE_SPEC) &&
            rel !==
              'apps/desktop-app/src/main/lib/chat-storage-host-ports.ts' &&
            !text.includes("chat-storage-host-ports';")
          )
            offenders.push(rel);
        }
      }
      expect(offenders).toEqual([]);
    },
    REPO_SCAN_TIMEOUT_MS,
  );
});
