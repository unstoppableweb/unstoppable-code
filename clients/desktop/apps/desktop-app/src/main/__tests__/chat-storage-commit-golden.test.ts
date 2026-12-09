/**
 * Byte-identity golden for the canonical chat-storage write path.
 *
 * A fixed command sequence runs against the real V2 backend on a temporary
 * directory. The test records every JSON file the cooperative writer produced
 * (journal records, pending payloads, index files, sidecars) in write order,
 * every file and directory sync in order, a digest of the scope tree after
 * each step, and the complete final tree. The fixture was recorded from the
 * pre-phase-07 write path, refreshed for CAN-390 conversational-role metadata.
 * Any change to the bytes a commit writes, the
 * order it writes them in, or the syncs it issues fails here.
 *
 * Only non-deterministic identifiers are normalized: random UUIDs (temporary
 * suffixes, transaction and migration ids) become `<uuid>`. `Date` is frozen.
 *
 * Re-record deliberately, and only for an intended format change:
 * `RECORD_CHAT_STORAGE_GOLDEN=1 npm test -- chat-storage-commit-golden`.
 */
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type {
  ChatCoreMutation,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import * as workCounters from '@canopy/core-runtime/node/chat/chat-storage-activity';
import { serializeVisibleReadMessage } from '@canopy/desktop-shared/lib/chat-history-serialization';
import {
  ChatStorageV2,
  type ChatMigrationEntry,
  type ChatMigrationSource,
} from '../lib/chat-storage-v2';
import { ChatStorageTransactions } from '../lib/chat-storage-transactions';
import * as cooperativeJson from '@canopy/core-runtime/node/chat/storage/cooperative-json';
import * as directorySync from '../lib/fsync-directory';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import { isErrnoException, isRecord } from '../lib/type-guards';
import { existsSync } from 'node:fs';
import {
  ChatStorageDirectorySyncConflictError,
  ChatStorageDirectorySyncUnavailableError,
  fsyncDirectory,
  installChatStorageDirectorySync,
} from '@canopy/core-runtime/node/chat/storage/directory-sync';
import { resetChatStorageDirectorySyncForTests } from '@canopy/core-runtime/node/chat/storage/directory-sync-testing';
import type {
  ArchivedChatEntry,
  ArchivedChatSummary,
  ArchivedChatsFile,
} from '@canopy/agent-transcript/chat-state/types';
import type { WorkspacePort } from '@canopy/core-runtime/node/chat/host/workspace';
import * as chatArchives from '../lib/chat-archives';
import { workspacePort } from '../lib/chat-host-ports/workspace';

const FIXTURE = join(__dirname, 'fixtures', 'chat-storage-commit-golden.json');
const RECORD = process.env.RECORD_CHAT_STORAGE_GOLDEN === '1';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Files up to this size are kept verbatim; larger ones by digest. */
const VERBATIM_BYTES = 4096;

interface GoldenFile {
  bytes: number;
  sha256: string;
  text?: string;
}

interface Golden {
  writes: Array<{ path: string } & GoldenFile>;
  syncs: string[];
  steps: Array<{ label: string; tree: string }>;
  tree: Record<string, GoldenFile>;
}

function isGolden(value: unknown): value is Golden {
  return (
    isRecord(value) &&
    Array.isArray(value.writes) &&
    Array.isArray(value.syncs) &&
    Array.isArray(value.steps) &&
    isRecord(value.tree)
  );
}

const message = (
  id: string,
  text: string,
  role: PersistedChatMessage['role'] = 'assistant',
  timestamp = 1,
): PersistedChatMessage => ({
  id,
  role,
  timestamp,
  blocks: [{ type: 'text', text }],
});

/** Escapes, separators, astral and lone surrogates, and control characters. */
const TRICKY_TEXT =
  'quote " backslash \\ tab \t newline \n nul \u0000 bell \u0007 ' +
  'line-sep \u2028 para-sep \u2029 emoji 🌲👩‍💻 cjk 漢字 accent é ' +
  'lone-high \ud800 lone-low \udc00 slash / del \u007f';

function scopeSource(
  chats: Array<{ id: string; messages: PersistedChatMessage[] }>,
): () => Promise<ChatMigrationSource> {
  return () =>
    Promise.resolve({
      revision: 0,
      index: { activeTabId: chats[0].id, runtimeByChatId: {} },
      recovery: {
        receipts: [],
        mutationIds: [],
        removedTabIds: [],
        removedArchiveEntryIds: [],
        removedMessageIds: [],
      },
      chats: (async function* (): AsyncGenerator<ChatMigrationEntry> {
        for (const chat of chats)
          yield await Promise.resolve({
            metadata: { id: chat.id, title: chat.id, createdAt: '2026-09-05' },
            messages:
              (async function* (): AsyncGenerator<PersistedChatMessage> {
                for (const row of chat.messages)
                  yield await Promise.resolve(row);
              })(),
          });
      })(),
    });
}

function normalize(text: string): string {
  return text.replace(UUID, '<uuid>');
}

function describeBytes(bytes: Buffer): GoldenFile {
  const text = normalize(bytes.toString('utf8'));
  return {
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(text).digest('hex'),
    ...(bytes.byteLength <= VERBATIM_BYTES ? { text } : {}),
  };
}

async function* files(root: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else yield path;
  }
}

describe('chat storage commit golden', () => {
  let root: string;
  let sourceRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-storage-golden-'));
    sourceRoot = await mkdtemp(join(tmpdir(), 'chat-storage-golden-source-'));
    jest.useFakeTimers({
      now: new Date('2026-09-30T12:00:00.000Z'),
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
        'queueMicrotask',
        'hrtime',
        'performance',
      ],
    });
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
    await rm(sourceRoot, { recursive: true, force: true });
  });

  it('restores exact file identities and visible references from a committed transcript', async () => {
    // Probe the real temporary volume, not the OS default: insensitive volumes
    // cannot represent both targets. Keep all other names covered there.
    await writeFile(join(sourceRoot, 'A.ts'), 'upper-case target\n', {
      flag: 'wx',
    });
    let caseSensitive = true;
    try {
      await writeFile(join(sourceRoot, 'a.ts'), 'lower-case target\n', {
        flag: 'wx',
      });
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
      expect(await readFile(join(sourceRoot, 'a.ts'), 'utf8')).toBe(
        'upper-case target\n',
      );
      caseSensitive = false;
    }
    const fixtures = [
      { path: 'A.ts', label: 'A.ts', bytes: 'upper-case target\n' },
      ...(caseSensitive
        ? [{ path: 'a.ts', label: 'a.ts', bytes: 'lower-case target\n' }]
        : []),
      { path: '資料/雪🌲.ts', label: '雪🌲.ts', bytes: 'Unicode target\n' },
      {
        path: "folder with spaces/it's here.ts",
        label: "it's here.ts",
        bytes: 'spaces and apostrophe target\n',
      },
      { path: 'literal/name.ts', label: 'name.ts', bytes: 'nested target\n' },
      // Win32 treats backslash as a separator and colon as a stream delimiter;
      // neither can represent these literal POSIX filenames.
      ...(process.platform === 'win32'
        ? []
        : [
            {
              path: 'literal\\name.ts',
              label: 'literal\\name.ts',
              bytes: 'literal backslash target\n',
            },
            {
              path: 'colon:name.ts',
              label: 'colon:name.ts',
              bytes: 'literal colon target\n',
            },
          ]),
    ];
    for (const fixture of fixtures) {
      const path = join(sourceRoot, fixture.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, fixture.bytes);
    }
    const references = fixtures.map((fixture) => ({
      displayPath: fixture.path,
      absolutePath: join(sourceRoot, fixture.path),
    }));
    const prompt: PersistedChatMessage = {
      ...message('file-prompt', 'Inspect these files.', 'user'),
      blocks: [
        { type: 'text', text: 'Inspect these files.' },
        { type: 'file_references', references },
      ],
    };
    const store = new ChatStorageV2(root, 'scope');
    await store.migrate(scopeSource([{ id: 'chat', messages: [] }]));
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    await backend.transact(
      () => [{ type: 'message.upserted', chatId: 'chat', message: prompt }],
      {
        source: 'renderer-command',
        mutationId: 'file-prompt',
        chatIds: ['chat'],
      },
    );

    // Neither the backend nor the transcript reader may retain the writer's
    // in-memory message: a new storage owner must recover the committed row.
    const restored = new ChatStateV2Backend(new ChatStorageV2(root, 'scope'));
    await restored.load();
    const page = await restored.page('chat');
    expect(page.totalMessages).toBe(1);
    expect(page.messages).toEqual([prompt]);
    const row = page.messages[0];
    if (!row) throw new Error('Missing restored file-reference prompt');
    const block = row.blocks.find((entry) => entry.type === 'file_references');
    if (!block || block.type !== 'file_references')
      throw new Error('Missing restored file references');
    expect(block.references).toEqual(references);
    expect(
      new Set(block.references.map((entry) => entry.absolutePath)).size,
    ).toBe(fixtures.length);
    for (const [index, reference] of block.references.entries()) {
      expect(await readFile(reference.absolutePath)).toEqual(
        Buffer.from(fixtures[index].bytes),
      );
    }
    expect(serializeVisibleReadMessage(row)).toEqual({
      messageId: 'file-prompt',
      role: 'user',
      timestamp: '1970-01-01T00:00:00.001Z',
      text: `Inspect these files.\n\n${fixtures.map((fixture) => `[file] ${fixture.label}`).join('\n')}`,
      truncated: false,
    });
  });

  it('writes byte-identical files, in the same order, with the same syncs', async () => {
    const store = new ChatStorageV2(root, 'scope');
    const display = (path: string): string => {
      const base = path.startsWith(root) ? relative(root, path) : path;
      return normalize(base.split(sep).join('/'));
    };

    // Payload files are removed once their commit applies, so record every
    // cooperative write as it lands.
    const writes: Golden['writes'] = [];
    const write = cooperativeJson.writeJsonValuesCooperatively;
    jest
      .spyOn(cooperativeJson, 'writeJsonValuesCooperatively')
      .mockImplementation(async (path, values, options) => {
        const bytes = await write(path, values, options);
        if (path.startsWith(root))
          writes.push({
            path: display(path),
            ...describeBytes(await readFile(path)),
          });
        return bytes;
      });
    const syncs: string[] = [];
    const recordFileSync = workCounters.recordChatStorageFileSync;
    jest
      .spyOn(workCounters, 'recordChatStorageFileSync')
      .mockImplementation((path) => {
        if (path.startsWith(root)) syncs.push(`file ${display(path)}`);
        recordFileSync(path);
      });
    const syncDirectory = directorySync.fsyncDirectory;
    jest
      .spyOn(directorySync, 'fsyncDirectory')
      .mockImplementation(async (directory) => {
        if (directory.startsWith(root))
          syncs.push(`directory ${display(directory)}`);
        await syncDirectory(directory);
      });

    const tree = async (): Promise<Record<string, GoldenFile>> => {
      const result: Record<string, GoldenFile> = {};
      for await (const path of files(store.directory))
        result[display(path)] = describeBytes(await readFile(path));
      result[display(store.manifestPath)] = describeBytes(
        await readFile(store.manifestPath),
      );
      return result;
    };
    const steps: Golden['steps'] = [];
    const step = async (label: string): Promise<void> => {
      steps.push({
        label,
        tree: createHash('sha256')
          .update(JSON.stringify(await tree()))
          .digest('hex'),
      });
    };

    await store.migrate(
      scopeSource([
        {
          id: 'chat',
          messages: [
            message('m0', 'hello', 'user'),
            message('m1', TRICKY_TEXT),
            message('m2', 'large timestamp', 'assistant', 1e21),
          ],
        },
        { id: 'sibling', messages: [message('s0', 'sibling', 'user')] },
      ]),
    );
    await step('migrated');

    const backend = new ChatStateV2Backend(store);
    await backend.load();
    let mutationOrdinal = 0;
    const transact = async (
      label: string,
      build: (
        current: Awaited<ReturnType<ChatStateV2Backend['state']>>,
      ) => ChatCoreMutation[],
      options: {
        chatIds?: string[];
        fullTranscript?: boolean;
        receipt?: boolean;
      } = {},
    ): Promise<void> => {
      mutationOrdinal += 1;
      // Retain the legacy input key order covered by the byte-for-byte golden.
      const commandResult = options.receipt
        ? ({
            commandId: `command-${mutationOrdinal}`,
            revision: 0,
            outcome: 'applied' as const,
            entityId: 'sibling',
          } satisfies NonNullable<
            Parameters<ChatStateV2Backend['transact']>[1]['commandResult']
          > & { revision: number })
        : undefined;
      await backend.transact((current) => build(current), {
        source: 'automation',
        mutationId: `mutation-${mutationOrdinal}`,
        ...(options.chatIds ? { chatIds: options.chatIds } : {}),
        ...(options.fullTranscript ? { fullTranscript: true } : {}),
        ...(commandResult ? { commandResult } : {}),
      });
      await step(label);
    };

    await transact('prompt appended while streaming', () => [
      {
        type: 'runtime.patched',
        chatId: 'chat',
        runtime: {
          status: 'streaming',
          queuedMessageIds: [],
          activeTurn: { userMessageId: 'p1', startedAt: 5 },
        },
      },
      {
        type: 'message.upserted',
        chatId: 'chat',
        message: message('p1', 'prompt é', 'user'),
      },
    ]);
    await transact('active reply', () => [
      {
        type: 'message.upserted',
        chatId: 'chat',
        message: message('a1', TRICKY_TEXT, 'assistant', -0),
      },
    ]);
    await transact('active reply grows past the native threshold', () => [
      {
        type: 'message.upserted',
        chatId: 'chat',
        message: message(
          'a1',
          `${TRICKY_TEXT}\n${'long streamed reply 🌲 '.repeat(4096)}`,
        ),
      },
    ]);
    await transact('externalized tool output', () => [
      {
        type: 'message.upserted',
        chatId: 'chat',
        message: {
          id: 't1',
          role: 'assistant',
          timestamp: 2,
          blocks: [
            {
              type: 'tool_result',
              toolUseId: 't1-tool',
              toolName: 'shell',
              output: 'tool output 🌲\n'.repeat(6000),
              isError: false,
            },
          ],
        },
      },
    ]);
    await transact('turn finalized', () => [
      {
        type: 'runtime.patched',
        chatId: 'chat',
        runtime: { status: 'idle', queuedMessageIds: [] },
      },
    ]);
    await transact(
      'metadata-only commit with a receipt',
      () => [
        {
          type: 'tab.metadata_patched',
          tabId: 'sibling',
          patch: { title: 'Sibling ✓', unread: true },
        },
      ],
      { receipt: true },
    );
    await transact(
      'new chat with a transcript',
      () => [
        {
          type: 'tab.created',
          tab: {
            id: 'fresh',
            title: 'Fresh',
            createdAt: '2026-09-30',
            messages: [
              message('f0', 'first', 'user'),
              message('f1', 'nested empties', 'assistant'),
            ],
          },
        },
      ],
      { chatIds: ['fresh'] },
    );
    await transact('committed message removed', () => [
      { type: 'message.removed', chatId: 'chat', messageId: 'm2' },
    ]);
    await transact(
      'chat archived',
      (current) => {
        const sibling = current.tabsFile.tabs.find(
          (tab) => tab.id === 'sibling',
        );
        if (!sibling) throw new Error('Missing sibling');
        return [
          { type: 'tab.removed', tabId: 'sibling' },
          {
            type: 'archive.upserted',
            entry: { tab: sibling, archivedAt: '2026-09-30', turnCount: 1 },
          },
        ];
      },
      { chatIds: ['sibling'] },
    );
    await transact('chat deleted', () => [
      { type: 'tab.removed', tabId: 'fresh' },
    ]);

    const source = new ChatStorageV2(sourceRoot, 'import-source');
    await source.migrate(
      scopeSource([
        {
          id: 'imported',
          messages: [
            message('i0', 'imported prompt', 'user'),
            message('i1', TRICKY_TEXT),
          ],
        },
      ]),
    );
    const metadata = await new ChatStateV2Backend(source).state();
    await backend.importScope(
      source,
      { tabsFile: metadata.tabsFile, archivesFile: metadata.archivesFile },
      { merge: true, mutationId: 'import-1' },
    );
    await step('merged import');

    // A commit interrupted after its journal record published, then recovered
    // by a new owner.
    const interrupted = new ChatStorageTransactions(store, (point) =>
      point === 'journal'
        ? Promise.reject(new Error('interrupt'))
        : Promise.resolve(),
    );
    const next = await interrupted.load();
    next.live.tabs[0].title = 'Recovered title';
    next.live.revision = next.archive.revision = next.live.revision + 1;
    await expect(
      interrupted.commit(next.live.revision - 1, next, [
        {
          chatId: 'chat',
          kind: 'append',
          messages: [message('r1', 'recovered row', 'user')],
        },
      ]),
    ).rejects.toThrow('interrupt');
    await step('journal published, apply interrupted');
    await new ChatStateV2Backend(new ChatStorageV2(root, 'scope')).load();
    await step('recovered');

    const actual: Golden = { writes, syncs, steps, tree: await tree() };
    if (RECORD) {
      await writeFile(FIXTURE, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }
    const expected: unknown = JSON.parse(await readFile(FIXTURE, 'utf8'));
    if (!isGolden(expected)) throw new Error('Invalid golden fixture');
    // Compare the parts separately so a failure names what diverged.
    expect(actual.syncs).toEqual(expected.syncs);
    expect(actual.writes).toEqual(expected.writes);
    expect(actual.tree).toEqual(expected.tree);
    expect(actual.steps).toEqual(expected.steps);
  }, 60_000);
});

describe('CAN-9199: chat storage host ports (S6b-2 Q1)', () => {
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
  const SKIPPED_DIRECTORIES = new Set([
    'node_modules',
    '__tests__',
    '__scratch__',
    'out',
    'dist',
    '.next',
    'generated',
  ]);
  // Reading every production source under apps/ and packages/ exceeds Jest's
  // default 5 s on a loaded CI shard, so this case has its own budget.
  const REPO_SCAN_TIMEOUT_MS = 60_000;
  const SOURCE_READ_CONCURRENCY = 16;

  async function sourceFiles(directory: string): Promise<string[]> {
    const found: string[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.'))
          found.push(...(await sourceFiles(path)));
      } else if (
        entry.isFile() &&
        /\.tsx?$/.test(entry.name) &&
        !/\.(d|test)\.tsx?$/.test(entry.name)
      )
        found.push(path);
    }
    return found;
  }

  const oneChat = scopeSource([
    { id: 'chat', messages: [message('m1', 'hello', 'user')] },
  ]);
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-storage-host-ports-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('flushes through the desktop fsyncDirectory when a store is reached through its old path', async () => {
    const spy = jest.spyOn(directorySync, 'fsyncDirectory');
    await new ChatStorageV2(root, 'scope').migrate(oneChat);
    expect(existsSync(join(root, 'chat-storage-manifests', 'scope.json'))).toBe(
      true,
    );
    expect(spy).toHaveBeenCalledWith(join(root, 'chat-storage-v2'));
  });

  it('every old-path store module installs the host ports before re-exporting', async () => {
    const coreModules = (await sourceFiles(CORE_STORE))
      .map((path) =>
        relative(CORE_STORE, path).split(sep).join('/').replace(/\.ts$/, ''),
      )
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
          const rel = relative(REPO, path).split(sep).join('/');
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

  // Stays last: the old-path flush case above must see the production
  // install, not the test wrapper this describe re-installs.
  describe('the directory flush port', () => {
    afterEach(() => {
      // The desktop installs an anonymous wrapper, so restore an equivalent
      // one for whatever runs after this file's last case.
      resetChatStorageDirectorySyncForTests();
      installChatStorageDirectorySync(
        (directoryPath: string): Promise<void> =>
          directorySync.fsyncDirectory(directoryPath),
      );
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
      await expect(store.migrate(oneChat)).rejects.toBeInstanceOf(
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
});

describe('CAN-9199: workspace host port (chat archives)', () => {
  const HOST_WORKSPACE = join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    '..',
    'packages/core-runtime/src/node/chat/host/workspace',
  );

  interface WorkspacePortModule {
    installWorkspacePort: (port: WorkspacePort) => void;
    toArchivedChatSummary: WorkspacePort['toArchivedChatSummary'];
    readChatArchivesFileForIndex: WorkspacePort['readChatArchivesFileForIndex'];
    WorkspacePortUnavailableError: new () => Error;
    WorkspacePortConflictError: new () => Error;
  }

  interface WorkspacePortTestingModule {
    resetWorkspacePortForTests: () => void;
  }

  // The port module is not a package path, so it loads from its file, as the
  // installed port does through the package index.
  async function portModules(): Promise<{
    port: WorkspacePortModule;
    reset: () => void;
  }> {
    const port = (await import(
      join(HOST_WORKSPACE, 'port')
    )) as WorkspacePortModule;
    const testing = (await import(
      join(HOST_WORKSPACE, 'port-testing')
    )) as WorkspacePortTestingModule;
    return { port, reset: testing.resetWorkspacePortForTests };
  }

  const entry = {
    tab: { id: 'chat' },
    archivedAt: '2026-12-07T00:00:00.000Z',
    turnCount: 1,
  } as unknown as ArchivedChatEntry;
  const summary: ArchivedChatSummary = {
    chatId: 'chat',
    title: 'Chat',
    turnCount: 1,
    archivedAt: '2026-12-07T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    restorable: true,
    unread: false,
  };
  const archives: ArchivedChatsFile = { version: 1, archived: [] };

  afterEach(async () => {
    jest.restoreAllMocks();
    const { port, reset } = await portModules();
    reset();
    port.installWorkspacePort(workspacePort);
  });

  it('forwards each read to the desktop module, looked up on every call', async () => {
    const { port } = await portModules();
    const summarize = jest
      .spyOn(chatArchives, 'toArchivedChatSummary')
      .mockReturnValue(summary);
    const read = jest
      .spyOn(chatArchives, 'readChatArchivesFileForIndex')
      .mockResolvedValue(archives);
    expect(port.toArchivedChatSummary(entry, 7)).toBe(summary);
    await expect(
      port.readChatArchivesFileForIndex('project', 'worktree'),
    ).resolves.toBe(archives);
    expect(summarize).toHaveBeenCalledWith(entry, 7);
    expect(read).toHaveBeenCalledWith('project', 'worktree');
  });

  it('refuses every read with a typed error while no workspace port is installed', async () => {
    const { port, reset } = await portModules();
    reset();
    expect(() => port.toArchivedChatSummary(entry, 7)).toThrow(
      port.WorkspacePortUnavailableError,
    );
    await expect(
      port.readChatArchivesFileForIndex('project', 'worktree'),
    ).rejects.toBeInstanceOf(port.WorkspacePortUnavailableError);
  });

  it('installs once: the same port again is a no-op, a different one throws', async () => {
    const { port, reset } = await portModules();
    reset();
    port.installWorkspacePort(workspacePort);
    expect(() => port.installWorkspacePort(workspacePort)).not.toThrow();
    expect(() => port.installWorkspacePort({ ...workspacePort })).toThrow(
      port.WorkspacePortConflictError,
    );
    const summarize = jest
      .spyOn(chatArchives, 'toArchivedChatSummary')
      .mockReturnValue(summary);
    expect(port.toArchivedChatSummary(entry, 7)).toBe(summary);
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it('exports only the installer from the package path', async () => {
    const index = await import('@canopy/core-runtime/node/chat/host/workspace');
    expect(Object.keys(index).sort()).toEqual(['installWorkspacePort']);
  });

  const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');
  const SCAN_SKIPPED_DIRECTORIES = new Set([
    'node_modules',
    '__tests__',
    '__scratch__',
    'out',
    'dist',
    '.next',
    'generated',
  ]);
  const SCAN_TIMEOUT_MS = 60_000;
  const SCAN_READ_CONCURRENCY = 16;
  const IMPORT_SPECIFIER = /\b(?:from|import)\s*\(?\s*['"]([^'"\n]+)['"]/g;
  const CORE_RUNTIME_SPEC = '@canopy/core-runtime/';
  const CORE_RUNTIME_SRC = join(REPO_ROOT, 'packages/core-runtime/src');
  // A consumer moved behind the port joins this list in the commit that makes
  // its old-path module import the workspace installer first.
  const INSTALL_FIRST_CONSUMERS: string[] = [];

  async function productionSources(directory: string): Promise<string[]> {
    const found: string[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (
          !SCAN_SKIPPED_DIRECTORIES.has(entry.name) &&
          !entry.name.startsWith('.')
        )
          found.push(...(await productionSources(path)));
      } else if (
        entry.isFile() &&
        /\.tsx?$/.test(entry.name) &&
        !/\.(d|test)\.tsx?$/.test(entry.name)
      )
        found.push(path);
    }
    return found;
  }

  interface ModuleImports {
    path: string;
    targets: string[];
  }

  let productionImportsOnce: Promise<ModuleImports[]> | undefined;

  // Import targets of every production module, without extension: relative
  // specifiers, and core-runtime subpaths resolved to their sources as the
  // tsconfig paths map them.
  function productionImports(): Promise<ModuleImports[]> {
    productionImportsOnce ??= (async (): Promise<ModuleImports[]> => {
      const paths = [
        ...(await productionSources(join(REPO_ROOT, 'apps'))),
        ...(await productionSources(join(REPO_ROOT, 'packages'))),
      ];
      const found: ModuleImports[] = [];
      for (
        let start = 0;
        start < paths.length;
        start += SCAN_READ_CONCURRENCY
      ) {
        const chunk = paths.slice(start, start + SCAN_READ_CONCURRENCY);
        found.push(
          ...(await Promise.all(
            chunk.map(async (path): Promise<ModuleImports> => {
              const text = await readFile(path, 'utf8');
              const targets: string[] = [];
              for (const match of text.matchAll(IMPORT_SPECIFIER)) {
                const specifier = match[1];
                if (specifier?.startsWith('.'))
                  targets.push(
                    join(dirname(path), specifier).replace(/\.(tsx?|js)$/, ''),
                  );
                else if (specifier?.startsWith(CORE_RUNTIME_SPEC))
                  targets.push(
                    join(
                      CORE_RUNTIME_SRC,
                      specifier.slice(CORE_RUNTIME_SPEC.length),
                    ).replace(/\.(tsx?|js)$/, ''),
                  );
              }
              return { path, targets };
            }),
          )),
        );
      }
      return found;
    })();
    return productionImportsOnce;
  }

  it(
    'no production module imports the port reset, or the port state outside the port',
    async () => {
      const reset = join(HOST_WORKSPACE, 'port-testing');
      const state = join(HOST_WORKSPACE, 'port-state');
      const stateOwners = new Set([
        join(HOST_WORKSPACE, 'port.ts'),
        join(HOST_WORKSPACE, 'port-testing.ts'),
      ]);
      const offenders: string[] = [];
      for (const { path, targets } of await productionImports()) {
        if (
          targets.includes(reset) ||
          (targets.includes(state) && !stateOwners.has(path))
        )
          offenders.push(relative(REPO_ROOT, path).split(sep).join('/'));
      }
      expect(offenders).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );

  it(
    'no production module reaches the workspace port around its installer',
    async () => {
      const guarded = new Set([
        join(HOST_WORKSPACE, 'port'),
        join(HOST_WORKSPACE, 'chat-archives'),
      ]);
      const offenders: string[] = [];
      for (const { path, targets } of await productionImports()) {
        if (dirname(path) === HOST_WORKSPACE) continue;
        if (!targets.some((target) => guarded.has(target))) continue;
        const rel = relative(REPO_ROOT, path).split(sep).join('/');
        if (!INSTALL_FIRST_CONSUMERS.includes(rel)) offenders.push(rel);
      }
      expect(offenders).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );
});
