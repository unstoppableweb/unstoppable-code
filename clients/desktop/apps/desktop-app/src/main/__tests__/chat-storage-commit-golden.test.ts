import { createHash } from 'node:crypto';
import {
  existsSync,
  fstatSync,
  renameSync,
  statSync,
  type StatOptions,
} from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CHAT_STORAGE_WRITER_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import * as workCounters from '@canopy/core-runtime/node/chat/chat-storage-activity';
import * as cooperativeJson from '@canopy/core-runtime/node/chat/storage/cooperative-json';
import {
  ChatStorageDirectorySyncConflictError,
  fsyncDirectory,
  ChatStorageDirectorySyncUnavailableError,
  installChatStorageDirectorySync,
} from '@canopy/core-runtime/node/chat/storage/directory-sync';
import { resetChatStorageDirectorySyncForTests } from '@canopy/core-runtime/node/chat/storage/directory-sync-testing';
import type { ChatTurnLaunchAttemptsView } from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';
import { isPersistedChatTab } from '@canopy/core-runtime/node/chat/storage/persisted-chat-tab-validation';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import { serializeVisibleReadMessage } from '@canopy/desktop-shared/lib/chat-history-serialization';
import type {
  ChatCoreMutation,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import * as botEntryGuard from '../bots/bot-entry-guard';
import {
  chatScopeWriterLockPath,
  releaseChatScopeWriterLock,
} from '../lib/chat-delta-journal/writer-lock';
import { chatHostDiagnosticsPort } from '../lib/chat-host-ports/diagnostics';
import { repositoryPort } from '../lib/chat-host-ports/repository';
import { workspacePort } from '../lib/chat-host-ports/workspace';
import '../lib/chat-storage-host-ports';
import { ChatStorageTransactions } from '@canopy/core-runtime/node/chat/storage/chat-storage-transactions';
import {
  ChatStorageV2,
  type ChatMigrationEntry,
  type ChatMigrationSource,
} from '../lib/chat-storage-v2';
import * as directorySync from '../lib/fsync-directory';
import {
  chatVisualStagingPublicationGeneration,
  chatVisualStagingScopesMarkerExists,
  removeChatVisualStagingScopesMarker,
  resetChatVisualStagingScopesMarkerForTests,
  withChatVisualStagingScopesMarker,
} from '@canopy/core-runtime/node/chat/state/lib/visual-staging-scopes-marker';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import {
  ChatStateV2Repository,
  type ChatStateV2RepositoryOptions,
} from '../services/chat-state-v2-repository';
import { registerChatDeltaJournalWindowSuite } from './chat-delta-journal-window-suite';
import { registerChatStreamedEventsDaemonSuite } from './chat-streamed-events-daemon-suite';
import { copiedChatFiles } from './helpers/copied-chat-files';

const FIXTURE = join(__dirname, 'fixtures', 'chat-storage-commit-golden.json');
const RECORD = process.env.RECORD_CHAT_STORAGE_GOLDEN === '1';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const VERBATIM_BYTES = 4096;
jest.setTimeout(60_000);

const HOST = join(
  __dirname,
  '../../../../../packages/core-runtime/src/node/chat/host',
);
const SCOPE = { projectId: 'project', worktreeId: 'scope' };
const TRICKY_TEXT =
  'quote " backslash \\ tab \t newline \n nul \u0000 bell \u0007 ' +
  'line-sep \u2028 para-sep \u2029 emoji 🌲👩‍💻 cjk 漢字 accent é ' +
  'lone-high \ud800 lone-low \udc00 slash / del \u007f';
const REFUSED = { name: 'StorageWriteRefusedError' };
const LOCKED = { code: 'WRITER_UNAVAILABLE' };
const DAEMON = { writerPrincipal: 'daemon' } as const;
const APP_OWNS_CHATS = {
  ownershipRows: STORAGE_OWNERSHIP.filter(
    ({ id }) => !CHAT_STORAGE_WRITER_NAMESPACES.some((owned) => owned === id),
  ),
};

interface GoldenFile {
  bytes: number;
  sha256: string;
  text?: string;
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
const upsert = (
  chatId: string,
  row: PersistedChatMessage,
): ChatCoreMutation => ({ type: 'message.upserted', chatId, message: row });

function scopeSource(
  chats: { id: string; messages: PersistedChatMessage[] }[],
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
        for (const { id, messages } of chats)
          yield await Promise.resolve({
            metadata: { id, title: id, createdAt: '2026-09-05' },
            messages:
              (async function* (): AsyncGenerator<PersistedChatMessage> {
                for (const row of messages) yield await Promise.resolve(row);
              })(),
          });
      })(),
    });
}
const oneChat = scopeSource([
  { id: 'chat', messages: [message('m1', 'hello', 'user')] },
]);

const noMessages = scopeSource([{ id: 'chat', messages: [] }]);

const normalize = (text: string): string => text.replace(UUID, '<uuid>');
function describeBytes(bytes: Buffer): GoldenFile {
  const text = normalize(bytes.toString('utf8'));
  return {
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(text).digest('hex'),
    ...(bytes.byteLength <= VERBATIM_BYTES ? { text } : {}),
  };
}
async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile() && !/\.lock(-journal)?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}
async function put(path: string, content: string | object): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
  return path;
}

const isFileHandle = (value: unknown): value is FileHandle =>
  typeof value === 'object' && value !== null && 'stat' in value;

describe('stored chats', () => {
  let root: string;
  const opened: ChatStateV2Repository[] = [];
  const scopes = new Set<string>();
  const holders = new Set<DatabaseSync>();

  const legacyPaths = (): {
    tabs: string;
    archives: string;
    journal: string;
  } => ({
    tabs: join(root, 'chats', 'scope.json'),
    archives: join(root, 'chat-archives', 'scope.json'),
    journal: join(root, 'chat-journals', 'scope.jsonl'),
  });
  function storeAt(): ChatStorageV2 {
    const store = ChatStorageV2.fromLegacyPaths(legacyPaths());
    scopes.add(store.directory);
    return store;
  }
  function repository(
    options: ChatStateV2RepositoryOptions = {},
  ): ChatStateV2Repository {
    const created = new ChatStateV2Repository({
      resolvePaths: legacyPaths,
      ...DAEMON,
      ...options,
    });
    opened.push(created);
    return created;
  }
  const worktreeStillExists = (): void => {
    jest
      .spyOn(workspacePort, 'readWorkspaceWorktreesDetailed')
      .mockResolvedValue({
        authority: 'ok',
        worktrees: [
          {
            uuid: SCOPE.worktreeId,
            storageKey: SCOPE.worktreeId,
            createdAt: '2026-11-17T00:00:00.000Z',
          },
        ],
      });
  };
  async function reopened(): Promise<ChatStateV2Backend> {
    const backend = new ChatStateV2Backend(storeAt(), DAEMON);
    await backend.load();
    return backend;
  }
  async function bytesOnDisk(): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const path of await filesUnder(root))
      found[relative(root, path)] = (await readFile(path)).toString('base64');
    return found;
  }
  async function lockedByAnotherProcess(
    store: ChatStorageV2,
  ): Promise<() => void> {
    await releaseChatScopeWriterLock(store.directory);
    const path = await chatScopeWriterLockPath(store.directory);
    await mkdir(dirname(path), { recursive: true });
    const holder = new DatabaseSync(path);
    holders.add(holder);
    holder.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    return () => {
      holders.delete(holder);
      holder.close();
    };
  }
  async function reasonFor(run: Promise<unknown>): Promise<unknown> {
    const error: unknown = await run.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    return error instanceof Error && error.cause ? error.cause : error;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-storage-golden-'));
  });
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    for (const holder of holders) holder.close();
    holders.clear();
    await Promise.allSettled(opened.splice(0).map((each) => each.drainAll()));
    for (const scope of scopes) await releaseChatScopeWriterLock(scope);
    scopes.clear();
    await rm(root, { recursive: true, force: true });
  });

  it('keeps every referenced file apart after a restart, whatever its name', async () => {
    const references = [
      ['A.ts', 'A.ts'],
      ['a.ts', 'a.ts'],
      ['資料/雪🌲.ts', '雪🌲.ts'],
      ["folder with spaces/it's here.ts", "it's here.ts"],
      ['literal/name.ts', 'name.ts'],
      ...(process.platform === 'win32'
        ? []
        : [
            ['literal\\name.ts', 'literal\\name.ts'],
            ['colon:name.ts', 'colon:name.ts'],
          ]),
    ].map(([displayPath = '', label = ''], index) => ({
      label,
      reference: {
        displayPath,
        absolutePath: join(root, String(index), displayPath),
      },
    }));
    for (const { reference } of references)
      await put(reference.absolutePath, reference.displayPath);
    const prompt: PersistedChatMessage = {
      ...message('file-prompt', '', 'user'),
      blocks: [
        { type: 'text', text: 'Inspect these files.' },
        {
          type: 'file_references',
          references: references.map(({ reference }) => reference),
        },
      ],
    };
    await storeAt().migrate(noMessages, undefined, DAEMON);
    await (
      await reopened()
    ).transact(() => [upsert('chat', prompt)], {
      source: 'renderer-command',
      mutationId: 'file-prompt',
      chatIds: ['chat'],
    });
    const page = await (await reopened()).page('chat');
    expect(page.totalMessages).toBe(1);
    const block = page.messages[0]?.blocks[1];
    if (block?.type !== 'file_references')
      throw new Error('Missing file references');
    expect(
      new Set(block.references.map(({ absolutePath }) => absolutePath)).size,
    ).toBe(references.length);
    for (const [index, reference] of block.references.entries())
      expect(await readFile(reference.absolutePath, 'utf8')).toBe(
        references[index].reference.displayPath,
      );
    expect(page.messages).toEqual([prompt]);
    expect(serializeVisibleReadMessage(page.messages[0])).toMatchObject({
      messageId: 'file-prompt',
      role: 'user',
      timestamp: '1970-01-01T00:00:00.001Z',
      text: `Inspect these files.\n\n${references.map(({ label }) => `[file] ${label}`).join('\n')}`,
      truncated: false,
    });
  });

  it('can still recover a running turn after 64 later ones have started and stopped', async () => {
    await storeAt().migrate(noMessages, undefined, DAEMON);
    const running = {
      state: 'accepted',
      claim: {
        host: 'electron_main',
        launchRequestId: 'launch',
        intentDigest: 'digest',
        turnRunId: 'held',
      },
      remoteBridge: {
        controllerDeviceId: 'controller',
        bridgeId: 12,
        ownerInstance: '9ed70fe0-b2a0-4b6a-9e90-d5dd7271101a',
      },
    } as const;
    const withLedger = async (
      mutationId: string,
      use: (ledger: ChatTurnLaunchAttemptsView) => void,
    ): Promise<void> => {
      const backend = await reopened();
      await backend.transact(
        (_state, _revision, { turnLaunchAttempts }) => {
          if (!turnLaunchAttempts) throw new Error('Expected the ledger');
          use(turnLaunchAttempts);
          return [];
        },
        { source: 'renderer-command', mutationId, chatIds: ['chat'] },
      );
    };
    await withLedger('fill', (ledger) => {
      for (let generation = 1; generation <= 65; generation += 1)
        ledger.put({
          chatId: 'chat',
          eventNamespace: 'chat',
          attemptRef: `turn-${generation}`,
          messageId: `message-${generation}`,
          admissionGeneration: generation,
          ...(generation === 1 ? running : { state: 'stopped' }),
        });
    });
    await withLedger('read', (ledger) => {
      expect(ledger.find('turn-1')).toMatchObject(running);
      expect(ledger.find('turn-2')).toBeUndefined();
      expect(ledger.find('turn-65')).toBeDefined();
    });
  });

  it('saves and reads a large tool output while an identical copy takes its file’s place', async () => {
    const output = 'deterministic large tool output\n'.repeat(4_096);
    await storeAt().migrate(noMessages, undefined, DAEMON);
    const commit = async (id: string): Promise<void> => {
      const backend = await reopened();
      await backend.transact(
        () => [
          upsert('chat', {
            ...message(id, ''),
            blocks: [
              {
                type: 'tool_result',
                toolUseId: `${id}-tool`,
                toolName: 'Read',
                output,
                isError: false,
              },
            ],
          }),
        ],
        { source: 'renderer-command', mutationId: id, chatIds: ['chat'] },
      );
    };
    await commit('first');
    const [artifact = '', ...others] = (await filesUnder(root)).filter((path) =>
      path.includes(`${sep}tool-output${sep}`),
    );
    expect(others).toEqual([]);

    const handle = await open(artifact, 'r');
    const prototype: unknown = Object.getPrototypeOf(handle);
    await handle.close();
    if (!isFileHandle(prototype)) throw new Error('Expected a file handle');
    let replaced: number | undefined;
    let replacement: number | undefined;
    let readReplacement = false;
    jest.spyOn(prototype, 'stat').mockImplementation(function (
      this: FileHandle,
      options?: StatOptions,
    ) {
      const info = fstatSync(this.fd, options);
      if (Number(info.ino) === replaced) {
        replaced = undefined;
        renameSync(join(root, 'copy'), artifact);
        replacement = statSync(artifact).ino;
      } else if (Number(info.ino) === replacement) readReplacement = true;
      return Promise.resolve(info);
    });
    const replaceWhenOpened = async (): Promise<void> => {
      replacement = undefined;
      readReplacement = false;
      await copyFile(artifact, join(root, 'copy'));
      replaced = (await stat(artifact)).ino;
    };

    await replaceWhenOpened();
    await commit('second');
    expect(replaced).toBeUndefined();
    expect(readReplacement).toBe(true);
    const restored = await reopened();
    const { messages } = await restored.page('chat');
    expect(messages.map(({ id }) => id)).toEqual(['first', 'second']);
    await replaceWhenOpened();
    for (const { id, blocks } of messages) {
      const [block] = blocks;
      if (block?.type !== 'tool_result' || !block.fullOutputRef)
        throw new Error('Expected a stored tool output');
      let text = '';
      for (let offset: number | undefined = 0; offset !== undefined;) {
        const part = await restored.toolOutput(
          'chat',
          id,
          block.toolUseId,
          block.fullOutputRef,
          offset,
          65_536,
        );
        expect(readReplacement).toBe(true);
        if (part.nextOffset !== undefined && part.nextOffset <= offset)
          throw new Error('Output did not advance');
        text += part.text;
        offset = part.nextOffset;
      }
      expect(text === output).toBe(true);
      expect(replaced).toBeUndefined();
    }
  });

  it('writes the same bytes in the same order, synced at the same points, through a chat’s whole life', async () => {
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
    const store = new ChatStorageV2(root, 'scope');
    const display = (path: string): string =>
      normalize(
        (path.startsWith(root) ? relative(root, path) : path)
          .split(sep)
          .join('/'),
      );
    const writes: ({ path: string } & GoldenFile)[] = [];
    const syncs: string[] = [];
    const steps: { label: string; tree: string }[] = [];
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
    async function treeAt(
      directory: string,
      result: Record<string, GoldenFile> = {},
    ): Promise<Record<string, GoldenFile>> {
      const entries = await readdir(directory, { withFileTypes: true });
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await treeAt(path, result);
        else result[display(path)] = describeBytes(await readFile(path));
      }
      return result;
    }
    const tree = async (): Promise<Record<string, GoldenFile>> => ({
      ...(await treeAt(store.directory)),
      [display(store.manifestPath)]: describeBytes(
        await readFile(store.manifestPath),
      ),
    });
    const step = async (label: string): Promise<void> => {
      const digest = createHash('sha256').update(JSON.stringify(await tree()));
      steps.push({ label, tree: digest.digest('hex') });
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
      undefined,
      DAEMON,
    );
    await step('migrated');
    const backend = new ChatStateV2Backend(store, DAEMON);
    await backend.load();
    let ordinal = 0;
    const transact = async (
      label: string,
      mutations: Parameters<ChatStateV2Backend['transact']>[0],
      options: Partial<Parameters<ChatStateV2Backend['transact']>[1]> = {},
    ): Promise<void> => {
      ordinal += 1;
      await backend.transact(mutations, {
        source: 'automation',
        mutationId: `mutation-${ordinal}`,
        ...options,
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
      upsert('chat', message('p1', 'prompt é', 'user')),
    ]);
    await transact('active reply', () => [
      upsert('chat', message('a1', TRICKY_TEXT, 'assistant', -0)),
    ]);
    const long = `${TRICKY_TEXT}\n${'long streamed reply 🌲 '.repeat(4096)}`;
    await transact('active reply grows past the native threshold', () => [
      upsert('chat', message('a1', long)),
    ]);
    await transact('externalized tool output', () => [
      upsert('chat', {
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
      }),
    ]);
    await transact('turn finalized', () => [
      {
        type: 'runtime.patched',
        chatId: 'chat',
        runtime: { status: 'idle', queuedMessageIds: [] },
      },
    ]);
    const commandResult = {
      commandId: 'command-6',
      revision: 0,
      outcome: 'applied' as const,
      entityId: 'sibling',
    };
    await transact(
      'metadata-only commit with a receipt',
      () => [
        {
          type: 'tab.metadata_patched',
          tabId: 'sibling',
          patch: { title: 'Sibling ✓', unread: true },
        },
      ],
      { commandResult },
    );
    const fresh = {
      id: 'fresh',
      title: 'Fresh',
      createdAt: '2026-09-30',
      messages: [
        message('f0', 'first', 'user'),
        message('f1', 'nested empties', 'assistant'),
      ],
    };
    await transact(
      'new chat with a transcript',
      () => [{ type: 'tab.created', tab: fresh }],
      { chatIds: ['fresh'] },
    );
    await transact('committed message removed', () => [
      { type: 'message.removed', chatId: 'chat', messageId: 'm2' },
    ]);
    await transact(
      'chat archived',
      ({ tabsFile }) =>
        tabsFile.tabs
          .filter(({ id }) => id === 'sibling')
          .flatMap((tab): ChatCoreMutation[] => [
            { type: 'tab.removed', tabId: 'sibling' },
            {
              type: 'archive.upserted',
              entry: { tab, archivedAt: '2026-09-30', turnCount: 1 },
            },
          ]),
      { chatIds: ['sibling'] },
    );
    await transact('chat deleted', () => [
      { type: 'tab.removed', tabId: 'fresh' },
    ]);

    const elsewhere = await mkdtemp(join(tmpdir(), 'chat-import-source-'));
    const source = new ChatStorageV2(elsewhere, 'import-source');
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
      undefined,
      DAEMON,
    );
    await backend.importScope(
      source,
      copiedChatFiles(await new ChatStateV2Backend(source, DAEMON).state()),
      { merge: true, mutationId: 'import-1' },
    );
    await step('merged import');
    await rm(elsewhere, { recursive: true, force: true });

    const interrupted = new ChatStorageTransactions(
      store,
      (point) =>
        point === 'journal'
          ? Promise.reject(new Error('interrupt'))
          : Promise.resolve(),
      DAEMON,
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
    await new ChatStateV2Backend(
      new ChatStorageV2(root, 'scope'),
      DAEMON,
    ).load();
    await step('recovered');

    const actual = { writes, syncs, steps, tree: await tree() };
    if (RECORD) {
      await writeFile(FIXTURE, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }
    expect(actual).toEqual(JSON.parse(await readFile(FIXTURE, 'utf8')));
  }, 60_000);

  it('moves an old chat file and its journal into storage, keeping each message once', async () => {
    worktreeStillExists();
    const rows = [
      message('m1', TRICKY_TEXT, 'user'),
      message('m2', 'second'),
      message('m1', 'replayed duplicate', 'user'),
    ];
    const tab = { id: 'chat', title: 'Chat', createdAt: '2026-12-10' };
    await put(legacyPaths().tabs, {
      version: 1,
      activeTabId: 'chat',
      tabs: [
        { ...tab, messages: rows },
        { ...tab, title: 'Twin', messages: [] },
      ],
    });
    const record = {
      v: 1,
      revision: 1,
      mutationId: 'mutation-1',
      occurredAt: '2026-12-10T00:00:00.000Z',
      source: 'provider',
      mutations: [upsert('chat', message('m3', 'journal'))],
    };
    await put(legacyPaths().journal, `${JSON.stringify(record)}\n\n`);
    const { tabsFile } = await repository().getState(SCOPE, {
      chatIds: ['chat'],
      fullTranscript: true,
    });
    expect(tabsFile.tabs).toMatchObject([
      { ...tab, messages: [rows[2], rows[1], message('m3', 'journal')] },
    ]);
    expect(await readdir(join(root, 'chat-storage-v2'))).toEqual(['scope']);
    expect(
      (await readdir(root)).filter((name) => name.startsWith('.chat-')),
    ).toEqual([]);
    expect(existsSync(legacyPaths().tabs)).toBe(false);
    expect(existsSync(legacyPaths().journal)).toBe(false);
  });

  it('accepts only whole chats from storage', () => {
    const tab = {
      id: 'chat',
      title: 'Chat',
      createdAt: '2026-12-10',
      messages: [message('m1', 'hello', 'user')],
    };
    for (const [patch, whole] of [
      [{}, true],
      [{ executionHarness: 'codex' }, true],
      [{ executionHarness: 'unknown' }, false],
      [{ messages: [{ id: 'bad' }] }, false],
      [{ trackedPlanImplementation: { bad: 1 } }, false],
      [{ createdAt: 1 }, false],
    ] as const)
      expect([patch, isPersistedChatTab({ ...tab, ...patch })]).toEqual([
        patch,
        whole,
      ]);
  });

  it('lets only the process that owns chats migrate, change, promote or clean them up', async () => {
    worktreeStillExists();
    const { tabs } = legacyPaths();
    const legacy = {
      version: 1,
      revision: 1,
      activeTabId: 'chat',
      tabs: [
        {
          id: 'chat',
          title: 'Chat',
          createdAt: '2026-11-17',
          messages: [message('m1', 'hello', 'user')],
        },
      ],
    };
    const store = storeAt();
    const orphan = join(
      store.directory,
      'transcripts/tool-output/chat',
      `sha256-v1-${'a'.repeat(64)}.txt`,
    );
    const outsiders: ChatStateV2RepositoryOptions[] = [
      { writerPrincipal: undefined, enableFormat4: true },
      { writerPrincipal: 'electron_main', enableFormat4: true },
      { ...APP_OWNS_CHATS, enableFormat4: true },
    ];
    await put(tabs, legacy);
    jest.spyOn(workspacePort, 'getDataDir').mockReturnValue(root);
    await put(
      join(
        root,
        'workspaces',
        'cowork-unserved',
        'chat-storage-v2',
        'wt-1',
        'visual-staging',
        'stale.bin',
      ),
      'keep-cowork',
    );
    await put(join(root, 'chat-visual-staging-scopes.json'), { version: 1 });
    const unmigrated = await bytesOnDisk();
    for (const outsider of outsiders)
      expect(
        await reasonFor(repository(outsider).getState(SCOPE)),
      ).toMatchObject(REFUSED);
    expect(await bytesOnDisk()).toEqual(unmigrated);

    await rm(tabs);
    await store.migrate(oneChat, undefined, DAEMON);
    for (const format of ['v2', 'v4']) {
      if (format === 'v4') {
        const owner = repository({
          enableFormat4: true,
          format4Promotion: () => true,
        });
        await owner.getState(SCOPE);
        await owner.drainAll();
        await put(tabs, legacy);
        const manifest = await readFile(store.manifestPath, 'utf8');
        await put(
          store.manifestPath,
          JSON.stringify({ ...JSON.parse(manifest), journal: undefined }),
        );
        expect(await store.journalFile()).toBeUndefined();
        const delegationsDir = join(
          store.directory,
          'transcripts',
          'delegations',
        );
        const orphanDelegationDir = join(delegationsDir, 'orphan-delegation');
        const orphanDelegationV2Dir = join(orphanDelegationDir, 'v2');
        const orphanDelegationRegistryPath = join(
          orphanDelegationV2Dir,
          'registry.jsonl',
        );
        await mkdir(orphanDelegationV2Dir, { recursive: true });
        const emptySha256 = createHash('sha256').update('').digest('hex');
        const orphanRegistryText = `${JSON.stringify({
          type: 'stream-registry',
          version: 1,
          parentChatId: 'orphan-delegation',
          checkpointRevision: 1,
          entryCount: 0,
          entriesSha256: emptySha256,
        })}\n`;
        await writeFile(
          orphanDelegationRegistryPath,
          orphanRegistryText,
          'utf8',
        );
        const streamCatalogPath = join(delegationsDir, 'stream-catalog.json');
        const catalogWithOrphan = JSON.stringify({
          version: 1,
          checkpointRevision: 1,
          parents: {
            'orphan-delegation': {
              entryCount: 0,
              registrySha256: createHash('sha256')
                .update(orphanRegistryText)
                .digest('hex'),
              registryBytes: Buffer.byteLength(orphanRegistryText, 'utf8'),
            },
          },
        });
        await writeFile(streamCatalogPath, catalogWithOrphan, 'utf8');
      }
      expect(await store.format()).toBe(format);
      await put(orphan, 'unreferenced');
      await put(
        join(store.directory, 'visual-staging', 'orphaned.bin'),
        'keep-scope',
      );
      await put(join(root, 'chat-visual-staging-scopes.json'), { version: 1 });
      const untouched = await bytesOnDisk();
      for (const outsider of outsiders) {
        const reader = repository(outsider);
        const { tabsFile } = await reader.getState(SCOPE);
        expect(tabsFile.tabs.map(({ id }) => id)).toEqual(['chat']);
        await expect(
          reader.transact(SCOPE, [upsert('chat', message('m2', 'no'))], {
            source: 'renderer-command',
            mutationId: 'refused',
          }),
        ).rejects.toThrow();
        await new Promise((resolve) => setImmediate(resolve));
        await reader.evictScope(SCOPE);
        await reader.getState(SCOPE);
        await reader.drainAll();
      }
      expect(await bytesOnDisk()).toEqual(untouched);
    }

    await repository({ enableFormat4: true }).getState(SCOPE);
    for (let tries = 0; tries < 50 && existsSync(orphan); tries += 1)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect([existsSync(tabs), existsSync(orphan)]).toEqual([false, false]);
  });

  it('finishes an interrupted migration only for the process that owns chats, and only while no other holds them', async () => {
    const { tabs } = legacyPaths();
    await put(tabs, { version: 1, tabs: [] });
    const store = storeAt();
    await expect(
      store.migrate(
        oneChat,
        (point) =>
          point === 'manifest'
            ? Promise.reject(new Error('interrupted'))
            : Promise.resolve(),
        DAEMON,
      ),
    ).rejects.toThrow('interrupted');
    const load = (
      admission?: ConstructorParameters<typeof ChatStorageTransactions>[2],
    ): ReturnType<ChatStorageTransactions['load']> =>
      new ChatStorageTransactions(store, undefined, admission).load();
    const release = await lockedByAnotherProcess(store);
    expect(await reasonFor(load(DAEMON))).toMatchObject(LOCKED);
    release();
    for (const [outsider, reason] of [
      [undefined, 'daemon_owned'],
      [{ writerPrincipal: 'electron_main' }, 'daemon_owned'],
      [{ ...DAEMON, ...APP_OWNS_CHATS }, 'unknown_namespace'],
    ] as const)
      expect(await reasonFor(load(outsider))).toMatchObject({
        ...REFUSED,
        reason,
      });
    expect(existsSync(tabs)).toBe(true);
    const { live } = await load(DAEMON);
    expect(live.tabs.map(({ id }) => id)).toEqual(['chat']);
    expect(existsSync(tabs)).toBe(false);
  });

  it('reads no Bot chat when the Bot’s folder reaches through a link', async () => {
    const refusal = new Error('Bot folder reaches through a link');
    const guard = jest
      .spyOn(botEntryGuard, 'guardBotStorage')
      .mockRejectedValue(refusal);
    const projectId = 'bot--01jzzzzzzzzzzzzzzzzzzzzzzz';
    await expect(repository().getState({ ...SCOPE, projectId })).rejects.toBe(
      refusal,
    );
    expect(guard).toHaveBeenCalledWith(
      projectId,
      expect.arrayContaining([legacyPaths().tabs, legacyPaths().journal]),
    );
    expect(await filesUnder(root)).toEqual([]);
  });

  it('starts nothing on chats another running process holds', async () => {
    const store = storeAt();
    const releaseNew = await lockedByAnotherProcess(store);
    await expect(
      store.migrate(oneChat, undefined, DAEMON),
    ).rejects.toMatchObject(LOCKED);
    expect(await filesUnder(root)).toEqual([]);
    releaseNew();
    await store.migrate(oneChat, undefined, DAEMON);

    const stray = await put(
      join(store.directory, 'visual-staging', 'not-a-visual!.json'),
      '{"invalid":true}',
    );
    const release = await lockedByAnotherProcess(store);
    const loading = repository();
    expect(await reasonFor(loading.getState(SCOPE))).toMatchObject(LOCKED);
    expect(existsSync(stray)).toBe(true);
    release();
    const { tabsFile } = await loading.getState(SCOPE);
    expect(tabsFile.tabs.map(({ id }) => id)).toEqual(['chat']);
    expect(existsSync(stray)).toBe(false);
  });

  it('the scope resolver installs once: a second live resolver throws a typed error and never replaces it; a stale handle clears nothing', async () => {
    await jest.isolateModulesAsync(async (): Promise<void> => {
      const codec =
        await import('@canopy/core-runtime/node/chat/storage/chat-scope-file-codec');
      const { WORKFLOW_ASSISTANT_CHAT_ROOT_NAME } =
        await import('@canopy/protocol/chat-targets');
      const scope = 'wf-00000000-0000-4000-8000-000000000000';
      const a = join(root, 'a', WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
      const b = join(root, 'b', WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
      const resolveA = (): string => a;
      const releaseA = codec.installChatScopeRootResolver(resolveA);
      expect(() => codec.installChatScopeRootResolver(() => b)).toThrow(
        codec.ChatScopeRootResolverConflictError,
      );
      expect(codec.isSealedChatScope(a, scope)).toBe(true);
      expect(codec.isSealedChatScope(b, scope)).toBe(false);
      const joinedA = codec.installChatScopeRootResolver(resolveA);
      releaseA();
      releaseA();
      expect(codec.isSealedChatScope(b, scope)).toBe(false);
      joinedA();
      expect(codec.isSealedChatScope(b, scope)).toBe(true);
      const releaseB = codec.installChatScopeRootResolver(() => b);
      releaseA();
      joinedA();
      expect(codec.isSealedChatScope(a, scope)).toBe(false);
      expect(codec.isSealedChatScope(b, scope)).toBe(true);
      releaseB();
    });
  });

  it('stores nothing when folders cannot be synced to disk', async () => {
    resetChatStorageDirectorySyncForTests();
    try {
      await expect(
        storeAt().migrate(oneChat, undefined, DAEMON),
      ).rejects.toBeInstanceOf(ChatStorageDirectorySyncUnavailableError);
      expect(await filesUnder(root)).toEqual([]);
      const flush = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
      const stale = installChatStorageDirectorySync(flush);
      resetChatStorageDirectorySyncForTests();
      const release = installChatStorageDirectorySync(flush);
      const joined = installChatStorageDirectorySync(flush);
      stale();
      expect(() => installChatStorageDirectorySync(jest.fn())).toThrow(
        ChatStorageDirectorySyncConflictError,
      );
      await fsyncDirectory(root);
      release();
      release();
      await fsyncDirectory(root);
      expect(flush.mock.calls).toEqual([[root], [root]]);
      joined();
      await expect(fsyncDirectory(root)).rejects.toBeInstanceOf(
        ChatStorageDirectorySyncUnavailableError,
      );
      const next = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
      const releaseNext = installChatStorageDirectorySync(next);
      joined();
      release();
      await fsyncDirectory(root);
      expect(next.mock.calls).toEqual([[root]]);
      releaseNext();
    } finally {
      resetChatStorageDirectorySyncForTests();
      installChatStorageDirectorySync((path) =>
        directorySync.fsyncDirectory(path),
      );
    }
  });

  it('remembers that visuals may be staged until a sweep that saw every one of them', async () => {
    jest.spyOn(workspacePort, 'getDataDir').mockReturnValue(root);
    resetChatVisualStagingScopesMarkerForTests();
    const stage = (): Promise<unknown> =>
      withChatVisualStagingScopesMarker(() => Promise.resolve());
    await stage();
    const swept = chatVisualStagingPublicationGeneration();
    await stage();
    expect(await removeChatVisualStagingScopesMarker(swept)).toBe(false);
    expect(await chatVisualStagingScopesMarkerExists()).toBe(true);
    expect(
      await removeChatVisualStagingScopesMarker(
        chatVisualStagingPublicationGeneration(),
      ),
    ).toBe(true);
    expect(await chatVisualStagingScopesMarkerExists()).toBe(false);
    resetChatVisualStagingScopesMarkerForTests();
  });

  it.each<[string, string, string, object | undefined]>([
    ['workspace', 'Workspace', 'WORKSPACE', workspacePort],
    ['repository', 'Repository', 'REPOSITORY', repositoryPort],
    [
      'diagnostics',
      'ChatHostDiagnostics',
      'CHAT_HOST_DIAGNOSTICS',
      chatHostDiagnosticsPort,
    ],
    ['queue', 'Queue', 'QUEUE', undefined],
    ['messaging', 'Messaging', 'MESSAGING', undefined],
    ['turn-edges', 'TurnEdges', 'TURN_EDGES', undefined],
  ])(
    'refuses every %s service the app has not provided, and never swaps a provided one',
    async (directory, prefix, constant, provided) => {
      type Call = (...args: unknown[]) => unknown;
      const path = join(HOST, directory, 'port');
      const port = jest.requireActual<Record<string, Call>>(path);
      const members =
        jest.requireActual<Record<string, readonly string[]>>(path)[
          `${constant}_PORT_MEMBERS`
        ] ?? [];
      const reset = jest.requireActual<Record<string, () => void>>(
        `${path}-testing`,
      )[`reset${prefix}PortForTests`];
      const run = (name: string, value: unknown): Promise<unknown> =>
        new Promise((resolve) => resolve(port[name]?.(value)));
      const install = `install${prefix}Port`;
      const calls = members.filter((name) => /^[a-z]/.test(name));
      expect(calls.length).toBeGreaterThan(0);
      reset?.();
      for (const name of calls)
        await expect(run(name, 'a')).rejects.toBeInstanceOf(
          port[`${prefix}PortUnavailableError`],
        );
      const services =
        provided ??
        Object.fromEntries(
          members.map((name) => [
            name,
            jest.fn().mockReturnValue(`result:${name}`),
          ]),
        );
      await run(install, services);
      await run(install, services);
      await expect(run(install, { ...services })).rejects.toBeInstanceOf(
        port[`${prefix}PortConflictError`],
      );
      if (!provided) {
        try {
          for (const name of calls) {
            const forward = port[name];
            if (!forward) throw new Error(`Missing port: ${name}`);
            const args = Array.from(
              { length: forward.length },
              (_, index) => `arg-${index}`,
            );
            expect(await forward(...args)).toBe(`result:${name}`);
            expect(Reflect.get(services, name)).toHaveBeenCalledWith(...args);
          }
        } finally {
          reset?.();
        }
      }
    },
  );
});

registerChatStreamedEventsDaemonSuite();
registerChatDeltaJournalWindowSuite();
