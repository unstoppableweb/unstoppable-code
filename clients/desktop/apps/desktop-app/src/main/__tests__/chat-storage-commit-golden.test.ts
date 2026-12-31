import { createHash } from 'node:crypto';
import ts from 'typescript';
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
import { basename, dirname, join, relative, sep } from 'node:path';
import type {
  ChatCoreMutation,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import * as workCounters from '@canopy/core-runtime/node/chat/chat-storage-activity';
import {
  resetWorkCounters,
  snapshotWorkCounters,
} from '@canopy/desktop-shared/node/work-counters';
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
import { registerChatDeltaJournalWindowSuite } from './chat-delta-journal-window-suite';
import { registerChatStreamedEventsDaemonSuite } from './chat-streamed-events-daemon-suite';
import { copiedChatFiles } from './helpers/copied-chat-files';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
} from '@canopy/core-runtime/storage';
import { CHAT_STORAGE_WRITER_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import { isErrnoException, isRecord } from '../lib/type-guards';
import {
  existsSync,
  fstatSync,
  renameSync,
  statSync,
  type StatOptions,
} from 'node:fs';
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
import { registerWorkspaceTypes } from '@canopy/core-runtime/node/workspace/workspace-registry';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { PLAN_EXPLORE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import * as chatArchives from '../lib/chat-archives';
import * as codeReviewAdmission from '../lib/code-review-storage-admission';
import { workspacePort } from '../lib/chat-host-ports/workspace';
import type { RepositoryPort } from '@canopy/core-runtime/node/chat/host/repository';
import * as labsChoice from '@canopy/core-platform/local-sandbox/labs-choice';
import * as sandboxSettings from '@canopy/core-platform/local-sandbox/settings';
import { LocalSandboxStateError as HostLocalSandboxStateError } from '@canopy/core-platform/local-sandbox/store';
import * as ruleRevisions from '../approvals/rule-revisions';
import * as desktopSandboxStore from '../lib/desktop-local-sandbox-store';
import { repositoryPort } from '../lib/chat-host-ports/repository';
import * as paths from '../lib/paths';
import { chatHostDiagnosticsPort } from '../lib/chat-host-ports/diagnostics';
import type { ChatHostDiagnosticsPort } from '@canopy/core-runtime/node/chat/host/diagnostics';
import * as botEntryGuard from '../bots/bot-entry-guard';
import * as primaryChat from '../bots/primary-chat';
import * as usageLimitedChats from '../lib/usage-limited-chats-registry';
import * as pluginSelectionsNormalization from '@canopy/execution-engine/lib/plugin-selections-normalization';
import * as desktopSharedTypes from '@canopy/desktop-shared/types';
import * as delegationActivity from '@canopy/core-runtime/node/agent/session';
import * as mainProcessLogging from '../lib/main-process-logging';
import { isCustomBotProject as protocolIsCustomBotProject } from '@canopy/protocol/chat-targets';
import * as resolveWorktree from '../lib/resolve-worktree';
import * as workspacePersistence from '../lib/workspace-persistence';
import * as chatStateJournal from '../lib/chat-state-journal';
import { VisualStagingStoreImpl } from '@canopy/core-runtime/node/chat/state/lib/visual-staging';
import {
  chatVisualStagingPublicationGeneration,
  chatVisualStagingScopesMarkerExists,
  chatVisualStagingScopesMarkerPath,
  removeChatVisualStagingScopesMarker,
  resetChatVisualStagingScopesMarkerForTests,
  withChatVisualStagingScopesMarker,
} from '../lib/visual-staging-scopes-marker';
import * as legacyChatInputShim from '../lib/legacy-chat-input';
import * as legacyChatInput from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-input';
import * as chatStateSnapshotsShim from '../lib/chat-state-snapshots';
import * as chatStateSnapshots from '@canopy/core-runtime/node/chat/state/lib/chat-state-snapshots';
import { isPersistedChatTab as desktopIsPersistedChatTab } from '../lib/chat-tabs-reader';
import { isPersistedChatTab } from '@canopy/core-runtime/node/chat/storage/persisted-chat-tab-validation';
const { getDataDir } = paths;

const FIXTURE = join(__dirname, 'fixtures', 'chat-storage-commit-golden.json');
const RECORD = process.env.RECORD_CHAT_STORAGE_GOLDEN === '1';
const AS_DAEMON = { writerPrincipal: 'daemon' } as const;
const CHAT_WRITER_ROW_IDS = new Set<string>(CHAT_STORAGE_WRITER_NAMESPACES);
const IN_PROCESS = {
  ownershipRows: STORAGE_OWNERSHIP.filter(
    ({ id }) => !CHAT_WRITER_ROW_IDS.has(id),
  ),
};
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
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

function isFileHandle(value: unknown): value is FileHandle {
  return isRecord(value) && typeof value.stat === 'function';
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

  it('I2 P2-b keeps a main-hosted claim recoverable as the attempt ledger fills', async () => {
    const store = new ChatStorageV2(root, 'scope');
    await store.migrate(
      scopeSource([{ id: 'chat', messages: [] }]),
      undefined,
      AS_DAEMON,
    );
    const backend = new ChatStateV2Backend(store, AS_DAEMON);
    await backend.load();
    const claim = {
      host: 'electron_main',
      launchRequestId: 'launch',
      intentDigest: 'digest',
      turnRunId: 'held',
    } as const;
    const remoteBridge = {
      controllerDeviceId: 'controller',
      bridgeId: 12,
      ownerInstance: '9ed70fe0-b2a0-4b6a-9e90-d5dd7271101a',
    };
    await backend.transact(
      (_state, _revision, tx) => {
        const ledger = tx.turnLaunchAttempts;
        if (!ledger) throw new Error('Expected the recovery ledger');
        const attempt = { chatId: 'chat', eventNamespace: 'chat' };
        ledger.put({
          ...attempt,
          attemptRef: 'held',
          messageId: 'first',
          admissionGeneration: 1,
          state: 'accepted',
          claim,
          remoteBridge,
        });
        for (let generation = 2; generation <= 65; generation += 1) {
          ledger.put({
            ...attempt,
            attemptRef: 'later-' + generation,
            messageId: 'message-' + generation,
            admissionGeneration: generation,
            state: 'stopped',
          });
        }
        return [];
      },
      { source: 'renderer-command', mutationId: 'fill', chatIds: ['chat'] },
    );
    const restored = new ChatStateV2Backend(
      new ChatStorageV2(root, 'scope'),
      AS_DAEMON,
    );
    await restored.load();
    await restored.transact(
      (_state, _revision, tx) => {
        const ledger = tx.turnLaunchAttempts;
        expect(ledger?.find('held')).toMatchObject({
          state: 'accepted',
          claim,
          remoteBridge,
        });
        expect(ledger?.find('later-2')).toBeUndefined();
        expect(ledger?.find('later-65')).toBeDefined();
        return [];
      },
      {
        source: 'renderer-command',
        mutationId: 'read-back',
        chatIds: ['chat'],
      },
    );
  });

  it('restores exact file identities and visible references from a committed transcript', async () => {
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
    await store.migrate(
      scopeSource([{ id: 'chat', messages: [] }]),
      undefined,
      AS_DAEMON,
    );
    const backend = new ChatStateV2Backend(store, AS_DAEMON);
    await backend.load();
    await backend.transact(
      () => [{ type: 'message.upserted', chatId: 'chat', message: prompt }],
      {
        source: 'renderer-command',
        mutationId: 'file-prompt',
        chatIds: ['chat'],
      },
    );

    const restored = new ChatStateV2Backend(
      new ChatStorageV2(root, 'scope'),
      AS_DAEMON,
    );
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

  it('commits a repeated large tool output while an identical copy replaces its artifact', async () => {
    const output = 'deterministic large tool output\n'.repeat(4_096);
    const readTurn = (id: string): PersistedChatMessage => ({
      id,
      role: 'assistant',
      timestamp: 1,
      blocks: [
        {
          type: 'tool_use',
          toolUseId: `${id}-tool`,
          toolName: 'Read',
          input: '{"file_path":"large.txt"}',
        },
        {
          type: 'tool_result',
          toolUseId: `${id}-tool`,
          toolName: 'Read',
          output,
          isError: false,
        },
      ],
    });
    const commit = (
      backend: ChatStateV2Backend,
      id: string,
    ): ReturnType<ChatStateV2Backend['transact']> =>
      backend.transact(
        () => [
          { type: 'message.upserted', chatId: 'chat', message: readTurn(id) },
        ],
        { source: 'renderer-command', mutationId: id, chatIds: ['chat'] },
      );
    const store = new ChatStorageV2(root, 'scope');
    await store.migrate(
      scopeSource([{ id: 'chat', messages: [] }]),
      undefined,
      AS_DAEMON,
    );
    const first = new ChatStateV2Backend(store, AS_DAEMON);
    await first.load();
    await commit(first, 'first-read');

    const artifacts: string[] = [];
    for await (const path of files(root))
      if (
        path.includes(`${sep}tool-output${sep}`) &&
        !basename(path).startsWith('.')
      )
        artifacts.push(path);
    expect(artifacts).toHaveLength(1);
    const [artifact] = artifacts;
    const copy = join(dirname(artifact), '.identical-copy');
    await copyFile(artifact, copy);
    let replaceOnStat: number | undefined = (await stat(artifact)).ino;
    let replacedBy: number | undefined;
    let reopened = false;
    const probe = await open(artifact, 'r');
    const handlePrototype: unknown = Object.getPrototypeOf(probe);
    await probe.close();
    if (!isFileHandle(handlePrototype))
      throw new Error('Missing file handle prototype');
    jest.spyOn(handlePrototype, 'stat').mockImplementation(function (
      this: FileHandle,
      options?: StatOptions,
    ) {
      const info = fstatSync(this.fd, options);
      const ino = Number(info.ino);
      if (replaceOnStat !== undefined && ino === replaceOnStat) {
        replaceOnStat = undefined;
        renameSync(copy, artifact);
        replacedBy = statSync(artifact).ino;
      } else if (replacedBy !== undefined && ino === replacedBy) {
        reopened = true;
      }
      return Promise.resolve(info);
    });

    const second = new ChatStateV2Backend(
      new ChatStorageV2(root, 'scope'),
      AS_DAEMON,
    );
    await second.load();
    await commit(second, 'second-read');
    expect(replaceOnStat).toBeUndefined();
    expect(reopened).toBe(true);

    const restored = new ChatStateV2Backend(
      new ChatStorageV2(root, 'scope'),
      AS_DAEMON,
    );
    await restored.load();
    const page = await restored.page('chat');
    expect(page.messages.map((row) => row.id)).toEqual([
      'first-read',
      'second-read',
    ]);
    await copyFile(artifact, copy);
    replaceOnStat = (await stat(artifact)).ino;
    replacedBy = undefined;
    reopened = false;
    const reopenedAfterRead: boolean[] = [];
    for (const row of page.messages) {
      const result = row.blocks.find((block) => block.type === 'tool_result');
      if (result?.type !== 'tool_result' || !result.fullOutputRef)
        throw new Error('Missing stored tool output');
      let text = '';
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const part = await restored.toolOutput(
          'chat',
          row.id,
          result.toolUseId,
          result.fullOutputRef,
          offset,
          65_536,
        );
        reopenedAfterRead.push(reopened);
        text += part.text;
        offset = part.nextOffset;
      }
      expect(text).toBe(output);
    }
    expect(replaceOnStat).toBeUndefined();
    expect(reopenedAfterRead[0]).toBe(true);
  });

  it('writes byte-identical files, in the same order, with the same syncs', async () => {
    const store = new ChatStorageV2(root, 'scope');
    const display = (path: string): string => {
      const base = path.startsWith(root) ? relative(root, path) : path;
      return normalize(base.split(sep).join('/'));
    };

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
      undefined,
      AS_DAEMON,
    );
    await step('migrated');

    const backend = new ChatStateV2Backend(store, AS_DAEMON);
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
      undefined,
      AS_DAEMON,
    );
    const metadata = await new ChatStateV2Backend(source, AS_DAEMON).state();
    await backend.importScope(source, copiedChatFiles(metadata), {
      merge: true,
      mutationId: 'import-1',
    });
    await step('merged import');

    const interrupted = new ChatStorageTransactions(
      store,
      (point) =>
        point === 'journal'
          ? Promise.reject(new Error('interrupt'))
          : Promise.resolve(),
      AS_DAEMON,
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
      AS_DAEMON,
    ).load();
    await step('recovered');

    const actual: Golden = { writes, syncs, steps, tree: await tree() };
    if (RECORD) {
      await writeFile(FIXTURE, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }
    const expected: unknown = JSON.parse(await readFile(FIXTURE, 'utf8'));
    if (!isGolden(expected)) throw new Error('Invalid golden fixture');
    expect(actual.syncs).toEqual(expected.syncs);
    expect(actual.writes).toEqual(expected.writes);
    expect(actual.tree).toEqual(expected.tree);
    expect(actual.steps).toEqual(expected.steps);
  }, 60_000);
});

describe('CAN-9199 S10: chat writer principal option', () => {
  it('admits backend writes under the given principal, electron_main by default', async () => {
    const root = await mkdtemp(join(tmpdir(), 'chat-writer-principal-'));
    try {
      await new ChatStorageV2(root, 'scope').migrate(
        scopeSource([{ id: 'chat', messages: [] }]),
        undefined,
        IN_PROCESS,
      );
      const write = async (backend: ChatStateV2Backend): Promise<void> => {
        await backend.load();
        await backend.transact(
          () => [
            {
              type: 'message.upserted',
              chatId: 'chat',
              message: message('m1', 'Go', 'user'),
            },
          ],
          {
            source: 'renderer-command',
            mutationId: 'writer-principal',
            chatIds: ['chat'],
          },
        );
      };

      await expect(
        write(
          new ChatStateV2Backend(new ChatStorageV2(root, 'scope'), {
            ...IN_PROCESS,
            writerPrincipal: 'daemon',
          }),
        ),
      ).rejects.toBeInstanceOf(StorageWriteRefusedError);
      const untouched = new ChatStateV2Backend(
        new ChatStorageV2(root, 'scope'),
        IN_PROCESS,
      );
      await untouched.load();
      expect((await untouched.page('chat')).totalMessages).toBe(0);

      await write(
        new ChatStateV2Backend(new ChatStorageV2(root, 'scope'), IN_PROCESS),
      );
      const written = new ChatStateV2Backend(
        new ChatStorageV2(root, 'scope'),
        IN_PROCESS,
      );
      await written.load();
      expect((await written.page('chat')).totalMessages).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses repository writes and legacy migration when writerPrincipal is daemon under unflipped rows', async () => {
    const { ChatStateV2Repository } =
      await import('../services/chat-state-v2-repository');
    const workspacePortModule =
      await import('../lib/chat-host-ports/workspace');
    const root = await mkdtemp(join(tmpdir(), 'chat-repo-principal-'));
    const scope = {
      projectId: 'project-principal',
      worktreeId: 'wt-principal',
    };
    const tabsPath = join(root, 'chat-tabs.json');
    const archivesPath = join(root, 'chat-archives.json');
    const journalPath = join(root, 'chat-state-journal.jsonl');
    const v2Dir = ChatStorageV2.fromLegacyPaths({
      tabs: tabsPath,
      archives: archivesPath,
      journal: journalPath,
    }).directory;

    const tabsSpy = jest
      .spyOn(workspacePortModule.workspacePort, 'resolveChatTabsFilePath')
      .mockReturnValue(tabsPath);
    const archivesSpy = jest
      .spyOn(workspacePortModule.workspacePort, 'resolveChatArchivesFilePath')
      .mockReturnValue(archivesPath);
    const journalSpy = jest
      .spyOn(workspacePortModule.workspacePort, 'resolveChatJournalFilePath')
      .mockReturnValue(journalPath);
    const dataDirSpy = jest
      .spyOn(workspacePortModule.workspacePort, 'getDataDir')
      .mockReturnValue(root);
    const worktreesSpy = jest
      .spyOn(
        workspacePortModule.workspacePort,
        'readWorkspaceWorktreesDetailed',
      )
      .mockResolvedValue({
        authority: 'ok',
        worktrees: [
          {
            uuid: scope.worktreeId,
            storageKey: scope.worktreeId,
            createdAt: '2026-11-17T00:00:00.000Z',
          },
        ],
      });
    try {
      const markerPath = join(root, 'chat-visual-staging-scopes.json');
      const coworkStagingDir = join(
        root,
        'workspaces',
        'cowork-unserved',
        'chat-storage-v2',
        'wt-1',
        'visual-staging',
      );
      const coworkStagedFile = join(coworkStagingDir, 'stale.bin');
      await mkdir(coworkStagingDir, { recursive: true });
      await writeFile(coworkStagedFile, 'keep-cowork', 'utf8');
      await writeFile(markerPath, JSON.stringify({ version: 1 }), 'utf8');
      await writeFile(
        tabsPath,
        JSON.stringify({
          version: 1,
          revision: 1,
          activeTabId: 'legacy-1',
          tabs: [
            {
              id: 'legacy-1',
              title: 'Legacy',
              createdAt: '2026-11-17T00:00:00.000Z',
              messages: [],
            },
          ],
        }),
        'utf8',
      );
      const daemonRepo = new ChatStateV2Repository({
        ...IN_PROCESS,
        writerPrincipal: 'daemon',
      });
      let migrationError: unknown;
      try {
        await daemonRepo.getState(scope);
      } catch (error) {
        migrationError = error;
      }
      const cause =
        migrationError instanceof Error
          ? Reflect.get(migrationError, 'cause')
          : undefined;
      expect(
        migrationError instanceof StorageWriteRefusedError
          ? migrationError
          : cause,
      ).toBeInstanceOf(StorageWriteRefusedError);
      expect(existsSync(v2Dir)).toBe(false);
      await daemonRepo.drainAll();
      expect(existsSync(coworkStagedFile)).toBe(true);
      expect(existsSync(markerPath)).toBe(true);

      const desktopRepo = new ChatStateV2Repository(IN_PROCESS);
      const loaded = await desktopRepo.getState(scope);
      expect(loaded.tabsFile.tabs.map((tab) => tab.id)).toEqual(['legacy-1']);
      await desktopRepo.drainAll();

      const scopeStagedDir = join(v2Dir, 'visual-staging');
      const scopeStagedFile = join(scopeStagedDir, 'orphaned.bin');
      await mkdir(scopeStagedDir, { recursive: true });
      await writeFile(scopeStagedFile, 'keep-scope', 'utf8');
      await writeFile(markerPath, JSON.stringify({ version: 1 }), 'utf8');

      const daemonWriteRepo = new ChatStateV2Repository({
        ...IN_PROCESS,
        writerPrincipal: 'daemon',
      });
      await expect(daemonWriteRepo.getState(scope)).rejects.toThrow();
      await expect(
        daemonWriteRepo.transact(
          scope,
          [
            {
              type: 'tab.created',
              tab: {
                id: 'daemon-blocked',
                title: 'Blocked',
                createdAt: '2026-11-17T00:00:00.000Z',
                messages: [],
              },
            },
          ],
          { source: 'renderer-command', mutationId: 'daemon-blocked' },
        ),
      ).rejects.toThrow();
      await daemonWriteRepo.drainAll();
      expect(existsSync(scopeStagedFile)).toBe(true);
      expect(existsSync(coworkStagedFile)).toBe(true);
      expect(existsSync(markerPath)).toBe(true);

      const verifyRepo = new ChatStateV2Repository(IN_PROCESS);
      const after = await verifyRepo.getState(scope);
      expect(after.tabsFile.tabs.map((tab) => tab.id)).toEqual(['legacy-1']);
      await verifyRepo.drainAll();
    } finally {
      tabsSpy.mockRestore();
      archivesSpy.mockRestore();
      journalSpy.mockRestore();
      dataDirSpy.mockRestore();
      worktreesSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not promote, remove retained legacy files, or reclaim artifacts on load when writerPrincipal is daemon under unflipped rows', async () => {
    const { ChatStateV2Repository } =
      await import('../services/chat-state-v2-repository');
    const workspacePortModule =
      await import('../lib/chat-host-ports/workspace');
    const root = await mkdtemp(join(tmpdir(), 'chat-repo-readonly-load-'));
    const v2Scope = { projectId: 'project-ro', worktreeId: 'wt-v2' };
    const f4Scope = { projectId: 'project-ro', worktreeId: 'wt-f4' };
    const pathsFor = (
      worktreeId: string,
    ): { tabs: string; archives: string; journal: string } => ({
      tabs: join(root, 'chats', `${worktreeId}.json`),
      archives: join(root, 'chat-archives', `${worktreeId}.json`),
      journal: join(root, 'chat-journals', `${worktreeId}.jsonl`),
    });
    const tabsSpy = jest
      .spyOn(workspacePortModule.workspacePort, 'resolveChatTabsFilePath')
      .mockImplementation(
        (_projectId, worktreeId) => pathsFor(worktreeId).tabs,
      );
    const archivesSpy = jest
      .spyOn(workspacePortModule.workspacePort, 'resolveChatArchivesFilePath')
      .mockImplementation(
        (_projectId, worktreeId) => pathsFor(worktreeId).archives,
      );
    const journalSpy = jest
      .spyOn(workspacePortModule.workspacePort, 'resolveChatJournalFilePath')
      .mockImplementation(
        (_projectId, worktreeId) => pathsFor(worktreeId).journal,
      );
    const dataDirSpy = jest
      .spyOn(workspacePortModule.workspacePort, 'getDataDir')
      .mockReturnValue(root);
    const worktreesSpy = jest
      .spyOn(
        workspacePortModule.workspacePort,
        'readWorkspaceWorktreesDetailed',
      )
      .mockResolvedValue({
        authority: 'ok',
        worktrees: [
          {
            uuid: v2Scope.worktreeId,
            storageKey: v2Scope.worktreeId,
            createdAt: '2026-11-17T00:00:00.000Z',
          },
          {
            uuid: f4Scope.worktreeId,
            storageKey: f4Scope.worktreeId,
            createdAt: '2026-11-17T00:00:00.000Z',
          },
        ],
      });
    try {
      const v2Paths = pathsFor(v2Scope.worktreeId);
      const v2Store = ChatStorageV2.fromLegacyPaths(v2Paths);
      await v2Store.migrate(
        scopeSource([
          { id: 'chat-v2', messages: [message('m1', 'hello v2', 'user')] },
        ]),
        undefined,
        IN_PROCESS,
      );
      expect(await v2Store.format()).toBe('v2');
      const v2OrphanArtifact = join(
        v2Store.directory,
        'transcripts',
        'tool-output',
        'chat-v2',
        `sha256-v1-${'a'.repeat(64)}.txt`,
      );
      await mkdir(dirname(v2OrphanArtifact), { recursive: true });
      await writeFile(v2OrphanArtifact, 'unreferenced-v2', 'utf8');

      const daemonV2Repo = new ChatStateV2Repository({
        ...IN_PROCESS,
        writerPrincipal: 'daemon',
        enableFormat4: true,
      });
      const v2Loaded = await daemonV2Repo.getState(v2Scope);
      expect(v2Loaded.tabsFile.tabs.map((tab) => tab.id)).toEqual(['chat-v2']);
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      await daemonV2Repo.drainAll();
      expect(await v2Store.format()).toBe('v2');
      expect(existsSync(v2OrphanArtifact)).toBe(true);

      const f4Paths = pathsFor(f4Scope.worktreeId);
      await mkdir(dirname(f4Paths.tabs), { recursive: true });
      const legacyTabsPayload = JSON.stringify({
        version: 1,
        revision: 1,
        activeTabId: 'chat-f4',
        tabs: [
          {
            id: 'chat-f4',
            title: 'Format 4 Chat',
            createdAt: '2026-11-17T00:00:00.000Z',
            messages: [message('m1', 'hello f4', 'user')],
          },
        ],
      });
      await writeFile(f4Paths.tabs, legacyTabsPayload, 'utf8');
      const desktopF4Repo = new ChatStateV2Repository({
        ...IN_PROCESS,
        enableFormat4: true,
        format4Promotion: (): boolean => true,
      });
      await desktopF4Repo.getState(f4Scope);
      await desktopF4Repo.drainAll();
      const f4Store = ChatStorageV2.fromLegacyPaths(f4Paths);
      expect(await f4Store.format()).toBe('v4');
      const f4Manifest = JSON.parse(
        await readFile(f4Store.manifestPath, 'utf8'),
      ) as Record<string, unknown>;
      delete f4Manifest.journal;
      await writeFile(f4Store.manifestPath, JSON.stringify(f4Manifest), 'utf8');
      expect(await f4Store.format()).toBe('v4');
      expect(await f4Store.journalFile()).toBeUndefined();
      await writeFile(f4Paths.tabs, legacyTabsPayload, 'utf8');
      const f4OrphanArtifact = join(
        f4Store.directory,
        'transcripts',
        'tool-output',
        'chat-f4',
        `sha256-v1-${'b'.repeat(64)}.txt`,
      );
      await mkdir(dirname(f4OrphanArtifact), { recursive: true });
      await writeFile(f4OrphanArtifact, 'unreferenced-f4', 'utf8');
      const delegationsDir = join(
        f4Store.directory,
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
      await writeFile(orphanDelegationRegistryPath, orphanRegistryText, 'utf8');
      const orphanDelegationFile = orphanDelegationRegistryPath;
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

      const daemonF4Repo = new ChatStateV2Repository({
        ...IN_PROCESS,
        writerPrincipal: 'daemon',
        enableFormat4: true,
      });
      const f4Loaded = await daemonF4Repo.getState(f4Scope);
      expect(f4Loaded.tabsFile.tabs.map((tab) => tab.id)).toEqual(['chat-f4']);
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      expect(await daemonF4Repo.evictScope(f4Scope)).toBe(true);
      await daemonF4Repo.getState(f4Scope);
      await daemonF4Repo.drainAll();
      expect(existsSync(f4Paths.tabs)).toBe(true);
      expect(existsSync(f4OrphanArtifact)).toBe(true);
      expect(existsSync(orphanDelegationFile)).toBe(true);
      expect(await readFile(streamCatalogPath, 'utf8')).toBe(catalogWithOrphan);

      const { STORAGE_OWNERSHIP } =
        await import('@canopy/core-runtime/storage');
      const { AGENT_HOST_NAMESPACES } =
        await import('@canopy/core-runtime/node/agent/hosting');
      const daemonFlippedRows = [
        ...STORAGE_OWNERSHIP.filter(
          (row) => !new Set<string>(AGENT_HOST_NAMESPACES).has(row.id),
        ),
        ...AGENT_HOST_NAMESPACES.map((id) => ({
          id,
          transitionOwner: 'daemon' as const,
          currentWriters: ['daemon' as const],
          schemaVersion: 1,
          backupPolicy: 'required_before_flip' as const,
        })),
      ];
      const deniedElectronRepo = new ChatStateV2Repository({
        writerPrincipal: 'electron_main',
        ownershipRows: daemonFlippedRows,
        enableFormat4: true,
      });
      const electronLoaded = await deniedElectronRepo.getState(f4Scope);
      expect(electronLoaded.tabsFile.tabs.map((tab) => tab.id)).toEqual([
        'chat-f4',
      ]);
      expect(await deniedElectronRepo.evictScope(f4Scope)).toBe(true);
      await deniedElectronRepo.getState(f4Scope);
      await deniedElectronRepo.drainAll();
      expect(existsSync(f4Paths.tabs)).toBe(true);
      expect(existsSync(f4OrphanArtifact)).toBe(true);
      expect(existsSync(orphanDelegationFile)).toBe(true);
      expect(await readFile(streamCatalogPath, 'utf8')).toBe(catalogWithOrphan);

      await new ChatStateV2Backend(f4Store, IN_PROCESS).flush();
      expect(existsSync(orphanDelegationDir)).toBe(false);
      expect(
        JSON.parse(await readFile(streamCatalogPath, 'utf8')),
      ).toMatchObject({ parents: {} });
      const admittedRepo = new ChatStateV2Repository({
        ...IN_PROCESS,
        enableFormat4: true,
      });
      await admittedRepo.getState(f4Scope);
      for (let i = 0; i < 10 && existsSync(f4OrphanArtifact); i += 1) {
        await new Promise<void>((resolveTick) => setTimeout(resolveTick, 20));
      }
      await admittedRepo.drainAll();
      expect(existsSync(f4Paths.tabs)).toBe(false);
      expect(existsSync(f4OrphanArtifact)).toBe(false);
    } finally {
      tabsSpy.mockRestore();
      archivesSpy.mockRestore();
      journalSpy.mockRestore();
      dataDirSpy.mockRestore();
      worktreesSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('forwards writerPrincipal and ownershipRows from ChatStorageTransactions.recover() on interrupted v2 migration', async () => {
    const { STORAGE_OWNERSHIP } = await import('@canopy/core-runtime/storage');
    const { AGENT_HOST_NAMESPACES } =
      await import('@canopy/core-runtime/node/agent/hosting');
    const root = await mkdtemp(join(tmpdir(), 'chat-tx-recover-admission-'));
    try {
      const legacyTabs = join(root, 'chats', 'scope.json');
      await mkdir(dirname(legacyTabs), { recursive: true });
      await writeFile(legacyTabs, '{"version":1,"tabs":[]}', 'utf8');
      const store = new ChatStorageV2(root, 'scope', [
        legacyTabs,
        join(root, 'chat-archives', 'scope.json'),
        join(root, 'chat-journals', 'scope.jsonl'),
      ]);
      await expect(
        store.migrate(
          scopeSource([
            { id: 'chat-1', messages: [message('m1', 'hello', 'user')] },
          ]),
          (point) =>
            point === 'manifest'
              ? Promise.reject(new Error('interrupted after manifest'))
              : Promise.resolve(),
          IN_PROCESS,
        ),
      ).rejects.toThrow('interrupted after manifest');
      expect(existsSync(legacyTabs)).toBe(true);

      const daemonUnflipped = new ChatStorageTransactions(store, undefined, {
        ...IN_PROCESS,
        writerPrincipal: 'daemon',
      });
      await expect(daemonUnflipped.load()).rejects.toBeInstanceOf(
        StorageWriteRefusedError,
      );
      expect(existsSync(legacyTabs)).toBe(true);
      const manifestBefore = JSON.parse(
        await readFile(store.manifestPath, 'utf8'),
      ) as { cleanupComplete?: boolean };
      expect(manifestBefore.cleanupComplete).toBe(false);

      const daemonFlippedRows = [
        ...STORAGE_OWNERSHIP.filter(
          (row) => !new Set<string>(AGENT_HOST_NAMESPACES).has(row.id),
        ),
        ...AGENT_HOST_NAMESPACES.map((id) => ({
          id,
          transitionOwner: 'daemon' as const,
          currentWriters: ['daemon' as const],
          schemaVersion: 1,
          backupPolicy: 'required_before_flip' as const,
        })),
      ];
      const electronUnderDaemonRows = new ChatStorageTransactions(
        store,
        undefined,
        {
          writerPrincipal: 'electron_main',
          ownershipRows: daemonFlippedRows,
        },
      );
      await expect(electronUnderDaemonRows.load()).rejects.toMatchObject({
        name: 'StorageWriteRefusedError',
        reason: 'daemon_owned',
      });
      expect(existsSync(legacyTabs)).toBe(true);

      const daemonFlipped = new ChatStorageTransactions(store, undefined, {
        writerPrincipal: 'daemon',
        ownershipRows: daemonFlippedRows,
      });
      const recovered = await daemonFlipped.load();
      expect(recovered.live.tabs.map((tab) => tab.id)).toEqual(['chat-1']);
      expect(existsSync(legacyTabs)).toBe(false);
      const manifestAfter = JSON.parse(
        await readFile(store.manifestPath, 'utf8'),
      ) as { cleanupComplete?: boolean };
      expect(manifestAfter.cleanupComplete).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('acquires the cross-process scope writer lock before initial migration and interrupted cleanup writes', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const {
      acquireChatScopeWriterLock,
      ChatScopeWriterLockError,
      chatScopeWriterLockPath,
      releaseChatScopeWriterLock,
    } = await import('../lib/chat-delta-journal/writer-lock');
    const root = await mkdtemp(join(tmpdir(), 'chat-migrate-writer-lock-'));
    const openForeignLock = (
      lockPath: string,
    ): InstanceType<typeof DatabaseSync> => {
      const db = new DatabaseSync(lockPath);
      try {
        db.exec('PRAGMA locking_mode = EXCLUSIVE');
        db.exec('BEGIN EXCLUSIVE');
        db.exec('COMMIT');
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    };
    const initStore = new ChatStorageV2(root, 'scope-initial');
    const resumeStore = new ChatStorageV2(root, 'scope-resume', [
      join(root, 'chats', 'scope-resume.json'),
      join(root, 'chat-archives', 'scope-resume.json'),
      join(root, 'chat-journals', 'scope-resume.jsonl'),
    ]);
    try {
      await acquireChatScopeWriterLock(initStore.directory);
      await releaseChatScopeWriterLock(initStore.directory);
      const initLockPath = await chatScopeWriterLockPath(initStore.directory);
      let sourceCalls = 0;
      const baseSource = scopeSource([
        { id: 'chat-init', messages: [message('m1', 'hello', 'user')] },
      ]);
      const countedSource = (): ReturnType<typeof baseSource> => {
        sourceCalls += 1;
        return baseSource();
      };
      const initHolder = openForeignLock(initLockPath);
      try {
        await expect(
          initStore.migrate(countedSource, undefined, AS_DAEMON),
        ).rejects.toMatchObject({
          name: ChatScopeWriterLockError.name,
          code: 'WRITER_UNAVAILABLE',
        });
        expect(sourceCalls).toBe(0);
        expect(existsSync(initStore.directory)).toBe(false);
        expect(existsSync(initStore.manifestPath)).toBe(false);
      } finally {
        initHolder.close();
      }
      await initStore.migrate(countedSource, undefined, AS_DAEMON);
      expect(sourceCalls).toBe(1);
      expect(
        (
          JSON.parse(await readFile(initStore.manifestPath, 'utf8')) as {
            cleanupComplete?: boolean;
          }
        ).cleanupComplete,
      ).toBe(true);

      const legacyTabs = join(root, 'chats', 'scope-resume.json');
      await mkdir(dirname(legacyTabs), { recursive: true });
      await writeFile(legacyTabs, '{"version":1,"tabs":[]}', 'utf8');
      await expect(
        resumeStore.migrate(
          scopeSource([
            { id: 'chat-resume', messages: [message('m2', 'world', 'user')] },
          ]),
          (point) =>
            point === 'manifest'
              ? Promise.reject(new Error('interrupted after manifest'))
              : Promise.resolve(),
          AS_DAEMON,
        ),
      ).rejects.toThrow('interrupted after manifest');
      expect(existsSync(legacyTabs)).toBe(true);
      await releaseChatScopeWriterLock(resumeStore.directory);

      const resumeLockPath = await chatScopeWriterLockPath(
        resumeStore.directory,
      );
      const resumeHolder = openForeignLock(resumeLockPath);
      try {
        await expect(
          resumeStore.migrate(
            () => {
              throw new Error('must not rebuild source');
            },
            undefined,
            AS_DAEMON,
          ),
        ).rejects.toMatchObject({
          name: ChatScopeWriterLockError.name,
          code: 'WRITER_UNAVAILABLE',
        });
        expect(existsSync(legacyTabs)).toBe(true);
        expect(
          (
            JSON.parse(await readFile(resumeStore.manifestPath, 'utf8')) as {
              cleanupComplete?: boolean;
            }
          ).cleanupComplete,
        ).toBe(false);
      } finally {
        resumeHolder.close();
      }

      await resumeStore.migrate(
        () => {
          throw new Error('must not rebuild source');
        },
        undefined,
        AS_DAEMON,
      );
      expect(existsSync(legacyTabs)).toBe(false);
      expect(
        (
          JSON.parse(await readFile(resumeStore.manifestPath, 'utf8')) as {
            cleanupComplete?: boolean;
          }
        ).cleanupComplete,
      ).toBe(true);
    } finally {
      await releaseChatScopeWriterLock(initStore.directory);
      await releaseChatScopeWriterLock(resumeStore.directory);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('acquires the cross-process scope writer lock before visual-staging initialize sweeps on an already-migrated scope', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const {
      ChatScopeWriterLockError,
      chatScopeWriterLockPath,
      releaseChatScopeWriterLock,
    } = await import('../lib/chat-delta-journal/writer-lock');
    const { ChatStateV2Repository } =
      await import('../services/chat-state-v2-repository');
    const root = await mkdtemp(join(tmpdir(), 'chat-visual-staging-lock-'));
    const scopeId = 'scope-visual-lock';
    const store = new ChatStorageV2(root, scopeId);
    const visualDir = join(store.directory, 'visual-staging');
    const straySidecar = join(visualDir, 'not-a-valid-visual-id!.json');
    const openForeignLock = (
      lockPath: string,
    ): InstanceType<typeof DatabaseSync> => {
      const db = new DatabaseSync(lockPath);
      try {
        db.exec('PRAGMA locking_mode = EXCLUSIVE');
        db.exec('BEGIN EXCLUSIVE');
        db.exec('COMMIT');
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    };
    const makeRepo = (): InstanceType<typeof ChatStateV2Repository> =>
      new ChatStateV2Repository({
        ...AS_DAEMON,
        enableFormat4: false,
        resolvePaths: () => ({
          tabs: join(root, 'chats', `${scopeId}.json`),
          archives: join(root, 'chat-archives', `${scopeId}.json`),
          journal: join(root, 'chat-journals', `${scopeId}.jsonl`),
        }),
      });
    try {
      await store.migrate(
        scopeSource([
          { id: 'chat-visual', messages: [message('m1', 'hello', 'user')] },
        ]),
        undefined,
        AS_DAEMON,
      );
      await mkdir(visualDir, { recursive: true });
      await writeFile(straySidecar, '{"invalid":true}', 'utf8');
      await releaseChatScopeWriterLock(store.directory);

      const lockPath = await chatScopeWriterLockPath(store.directory);
      const holder = openForeignLock(lockPath);
      const repo = makeRepo();
      try {
        try {
          let caught: unknown;
          try {
            await repo.getState({ projectId: 'p1', worktreeId: 'w1' });
          } catch (error) {
            caught = error;
          }
          const cause =
            caught instanceof Error ? Reflect.get(caught, 'cause') : undefined;
          expect(cause).toMatchObject({
            name: ChatScopeWriterLockError.name,
            code: 'WRITER_UNAVAILABLE',
          });
          expect(existsSync(straySidecar)).toBe(true);
        } finally {
          holder.close();
        }

        const snap = await repo.getState({
          projectId: 'p1',
          worktreeId: 'w1',
        });
        expect(snap.tabsFile.tabs.map((tab) => tab.id)).toEqual([
          'chat-visual',
        ]);
        expect(existsSync(straySidecar)).toBe(false);
      } finally {
        await repo.drainAll();
      }
    } finally {
      await releaseChatScopeWriterLock(store.directory);
      await rm(root, { recursive: true, force: true });
    }
  });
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
    'document-types',
  ]);
  const READ_ONLY_MODULES = new Set([
    'chat-storage-read',
    'persisted-chat-message-validation',
  ]);
  const PORT_FREE_MODULES: ReadonlySet<string> = new Set(['confined-fs']);
  const DAEMON_ONLY_MODULES = new Set([
    'bundle-staging',
    'chats-held-in-project',
    'import-staging',
    'portable-chat-transfer',
    'scope-deletion-records',
  ]);
  const RETIRED_SHIMS: ReadonlySet<string> = new Set([
    'adhoc-copy-baseline',
    'chat-artifact-references',
    'chat-child-delete-fence',
    'chat-delta-journal/backend-policy',
    'chat-delta-journal/checkpoint-anchors',
    'chat-delta-journal/checkpoint-worker',
    'chat-delta-journal/child-overlay',
    'chat-delta-journal/delegation-registry-owner',
    'chat-delta-journal/delegation-registry-reader',
    'chat-delta-journal/delegation-registry-store',
    'chat-delta-journal/group-commit',
    'chat-delta-journal/index-delta',
    'chat-delta-journal/journal-summary',
    'chat-delta-journal/live-index-segments',
    'chat-delta-journal/materialize',
    'chat-delta-journal/reader',
    'chat-delta-journal/replay',
    'chat-delta-journal/stream-closure-copy',
    'chat-delta-journal/stream-registry',
    'chat-delta-journal/stream-registry-read',
    'chat-delta-journal/transcript-overlay',
    'chat-delta-journal/writer',
    'chat-sealed-artifact-file',
    'chat-storage-backup',
    'chat-storage-indexes',
    'chat-transcript-files',
    'chat-writer-authority',
    'child-stream-sequence-index',
    'command-output-spools',
    'cooperative-json',
    'portable-chat-capture',
    'portable-chat-filter',
    'transcript-performance',
    'transcript-stream-paths',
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
    await new ChatStorageV2(root, 'scope').migrate(
      oneChat,
      undefined,
      AS_DAEMON,
    );
    expect(existsSync(join(root, 'chat-storage-manifests', 'scope.json'))).toBe(
      true,
    );
    expect(spy).toHaveBeenCalledWith(join(root, 'chat-storage-v2'));
  });

  it('every remaining old-path store module installs the host ports before re-exporting, and a retired one stays gone', async () => {
    const coreModules = (await sourceFiles(CORE_STORE))
      .map((path) =>
        relative(CORE_STORE, path).split(sep).join('/').replace(/\.ts$/, ''),
      )
      .filter(
        (module) =>
          !PORT_MODULES.has(module) &&
          !READ_ONLY_MODULES.has(module) &&
          !PORT_FREE_MODULES.has(module) &&
          !DAEMON_ONLY_MODULES.has(module),
      )
      .sort();
    expect(coreModules.length).toBeGreaterThan(30);
    for (const module of [...DAEMON_ONLY_MODULES, ...PORT_FREE_MODULES]) {
      await expect(
        readFile(join(CORE_STORE, `${module}.ts`), 'utf8'),
      ).resolves.toBeDefined();
      await expect(
        readFile(join(DESKTOP_LIB, `${module}.ts`), 'utf8'),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    }
    for (const module of RETIRED_SHIMS) {
      expect(coreModules).toContain(module);
      expect(existsSync(join(DESKTOP_LIB, `${module}.ts`))).toBe(false);
    }
    for (const module of coreModules) {
      if (RETIRED_SHIMS.has(module)) continue;
      const shim = join(DESKTOP_LIB, `${module}.ts`);
      const text = await readFile(shim, 'utf8');
      const lines = text.trim().split('\n');
      expect(lines[0]).toMatch(/^import '(\.\.?\/)+chat-storage-host-ports';$/);
      expect(lines.slice(1)).toEqual([
        `export * from '${CORE_STORE_SPEC}${module}';`,
      ]);
    }
  });

  const PURE_SHARED_PACKAGE = /^@canopy\/(?:protocol|agent-transcript)(?:\/|$)/;
  const READ_ONLY_ALLOWED_IMPORTS: Readonly<
    Record<string, ReadonlySet<string>>
  > = {
    'chat-storage-read': new Set([
      'packages/core-runtime/src/node/chat/storage/chat-storage-v2',
    ]),
    'persisted-chat-message-validation': new Set([
      'packages/core-runtime/src/node/type-guards',
    ]),
  };

  interface ModuleLoad {
    specifier: string;
    timing: 'erased' | 'evaluated' | 'elidable' | 'lazy' | 'named';
  }

  function declarationTiming(
    node: ts.ImportDeclaration | ts.ExportDeclaration,
  ): ModuleLoad['timing'] {
    if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) return 'erased';
      return node.exportClause && ts.isNamedExports(node.exportClause)
        ? 'elidable'
        : 'evaluated';
    }
    const clause = node.importClause;
    if (!clause) return 'evaluated';
    const bindings = clause.namedBindings;
    const namesOnlyTypes =
      !clause.name &&
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 &&
      bindings.elements.every(({ isTypeOnly }) => isTypeOnly);
    return clause.isTypeOnly || namesOnlyTypes ? 'erased' : 'elidable';
  }

  function collectModuleLoads(filePath: string, text: string): ModuleLoad[] {
    const found: ModuleLoad[] = [];
    const source = ts.createSourceFile(
      filePath,
      text,
      ts.ScriptTarget.Latest,
      false,
    );
    const literal = (expr: ts.Expression | undefined): string =>
      expr &&
      (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr))
        ? expr.text
        : '<dynamic>';
    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        found.push({
          specifier: node.moduleSpecifier.text,
          timing: source.statements.some((statement) => statement === node)
            ? declarationTiming(node)
            : 'erased',
        });
        return;
      }
      if (ts.isImportTypeNode(node) || ts.isLiteralTypeNode(node)) return;
      if (ts.isModuleDeclaration(node)) {
        if (node.body) visit(node.body);
        return;
      }
      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        found.push({
          specifier: literal(node.moduleReference.expression),
          timing: node.isTypeOnly ? 'erased' : 'elidable',
        });
        return;
      }
      if (
        (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) &&
        node.text.startsWith(CORE_STORE_SPEC)
      )
        found.push({ specifier: node.text, timing: 'named' });
      else if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (
          callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) &&
            (callee.text === 'require' ||
              callee.text === 'getBuiltinModule')) ||
          (ts.isPropertyAccessExpression(callee) &&
            (callee.name.text === 'require' ||
              callee.name.text === 'getBuiltinModule'))
        )
          found.push({
            specifier: literal(node.arguments[0]),
            timing: 'lazy',
          });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }

  function collectModuleSpecifiers(filePath: string, text: string): string[] {
    return collectModuleLoads(filePath, text)
      .filter(({ timing }) => timing !== 'named')
      .map(({ specifier }) => specifier);
  }

  function canonicalModuleTarget(fromFile: string, specifier: string): string {
    const raw = specifier.startsWith('.')
      ? relative(REPO, join(dirname(fromFile), specifier))
          .split(sep)
          .join('/')
      : specifier.startsWith('@canopy/core-runtime/')
        ? `packages/core-runtime/src/${specifier.slice('@canopy/core-runtime/'.length)}`
        : specifier;
    return raw.replace(/\.(?:[cm]?[jt]sx?)$/, '').replace(/\/index$/, '');
  }

  function findDisallowedReadOnlyImports(
    module: string,
    filePath: string,
    text: string,
  ): string[] {
    const allowed = READ_ONLY_ALLOWED_IMPORTS[module];
    const offenders: string[] = [];
    for (const specifier of collectModuleSpecifiers(filePath, text)) {
      const target = canonicalModuleTarget(filePath, specifier);
      const isPurePackage =
        PURE_SHARED_PACKAGE.test(target) &&
        !target.includes('..') &&
        !target.includes('\\');
      if (!isPurePackage && !allowed?.has(target))
        offenders.push(`${module}: ${specifier} -> ${target}`);
    }
    return offenders;
  }

  it('every READ_ONLY_MODULES entry imports no fs, db, or storage-port modules', async () => {
    const offenders: string[] = [];
    for (const module of READ_ONLY_MODULES) {
      const filePath = join(CORE_STORE, `${module}.ts`);
      offenders.push(
        ...findDisallowedReadOnlyImports(
          module,
          filePath,
          await readFile(filePath, 'utf8'),
        ),
      );
    }
    const typeGuardsPath = join(
      REPO,
      'packages/core-runtime/src/node/type-guards.ts',
    );
    expect(
      collectModuleSpecifiers(
        typeGuardsPath,
        await readFile(typeGuardsPath, 'utf8'),
      ),
    ).toEqual([]);
    expect(offenders).toEqual([]);

    const probe = [
      "import /* comment */ 'node:fs';",
      'void import(`node:fs/promises`);',
      "void require('node:sqlite');",
      "void process.getBuiltinModule('fs');",
      "export * from '../../../storage/index.js';",
      "import './chat-storage-transactions.js';",
      "import './chat-writer-authority';",
      "import '../search/schema';",
      "import '@canopy/core-runtime/node/chat/search/indexer';",
      "import './chat-storage-v2';",
      'void import(dynamicSpecifier);',
    ].join('\n');
    expect(
      findDisallowedReadOnlyImports(
        'persisted-chat-message-validation',
        join(CORE_STORE, 'persisted-chat-message-validation.ts'),
        probe,
      ),
    ).toHaveLength(11);
  });

  it('a PORT_FREE_MODULES entry loads no host port, directly or through its imports', async () => {
    const loaded = async (module: string): Promise<string[]> => {
      const seen = new Set<string>();
      const visit = async (target: string): Promise<void> => {
        if (seen.has(target)) return;
        seen.add(target);
        const filePath = join(REPO, `${target}.ts`);
        const text = await readFile(filePath, 'utf8');
        for (const { specifier, timing } of collectModuleLoads(
          filePath,
          text,
        )) {
          const next = canonicalModuleTarget(filePath, specifier);
          if (
            timing === 'erased' ||
            /^node:(?:fs|fs\/promises|path)$/.test(next) ||
            (PURE_SHARED_PACKAGE.test(next) && !next.includes('..'))
          )
            continue;
          expect(next).toMatch(/^packages\/core-runtime\/src\//);
          await visit(next);
        }
      };
      await visit(`packages/core-runtime/src/node/chat/storage/${module}`);
      return [...seen].sort();
    };
    expect([...PORT_FREE_MODULES]).toEqual(['confined-fs']);
    await expect(loaded('confined-fs')).resolves.toEqual([
      'packages/core-runtime/src/node/chat/host/workspace/chat-scope-paths',
      'packages/core-runtime/src/node/chat/storage/confined-fs',
      'packages/core-runtime/src/node/identifiers',
    ]);
  });

  const ARCHIVE_HELPER_ENTRY =
    'packages/execution-engine/src/node/archive/daemon-host/entry.ts';
  const HOST_PORT_INSTALLERS: ReadonlySet<string> = new Set([
    'apps/desktop-app/src/main/lib/chat-storage-host-ports.ts',
    'apps/core-daemon/src/chat-host-ports.ts',
    ARCHIVE_HELPER_ENTRY,
  ]);
  const STORE_PORT_INSTALLS = [
    'installChatStorageDirectorySync',
    'installChatTranscriptProjection',
    'installChatScopeRootResolver',
  ];

  function installsStorePortsOnLoad(filePath: string, text: string): boolean {
    const called = ts
      .createSourceFile(filePath, text, ts.ScriptTarget.Latest, false)
      .statements.map((statement) =>
        ts.isExpressionStatement(statement) &&
        ts.isCallExpression(statement.expression) &&
        ts.isIdentifier(statement.expression.expression)
          ? statement.expression.expression.text
          : '',
      );
    return STORE_PORT_INSTALLS.every((install) => called.includes(install));
  }

  function findStoreLoadsBeforeInstall(
    filePath: string,
    text: string,
    loadTimeInstallers: ReadonlySet<string>,
  ): string[] {
    const storeRoot = canonicalModuleTarget(filePath, CORE_STORE_SPEC);
    const loads = collectModuleLoads(filePath, text).map((load) => ({
      ...load,
      target: canonicalModuleTarget(filePath, load.specifier),
    }));
    const installedAt = loads.findIndex(
      ({ timing, target }) =>
        timing === 'evaluated' && loadTimeInstallers.has(`${target}.ts`),
    );
    return loads
      .filter(
        ({ timing, target }, index) =>
          timing !== 'erased' &&
          `${target}/`.startsWith(storeRoot) &&
          !READ_ONLY_MODULES.has(target.slice(storeRoot.length)) &&
          !PORT_FREE_MODULES.has(target.slice(storeRoot.length)) &&
          (installedAt === -1 ||
            (timing !== 'lazy' && timing !== 'named' && index < installedAt)),
      )
      .map(
        ({ specifier }) =>
          `${relative(REPO, filePath).split(sep).join('/')}: loads ${specifier} before a module that installs the chat storage host ports`,
      );
  }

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
      const loadTimeInstallers = new Set<string>();
      for (const installer of HOST_PORT_INSTALLERS) {
        const path = join(REPO, installer);
        if (installsStorePortsOnLoad(path, await readFile(path, 'utf8')))
          loadTimeInstallers.add(installer);
      }
      expect([...loadTimeInstallers]).toEqual([
        'apps/desktop-app/src/main/lib/chat-storage-host-ports.ts',
        ARCHIVE_HELPER_ENTRY,
      ]);
      const helperEntry = await readFile(
        join(REPO, ARCHIVE_HELPER_ENTRY),
        'utf8',
      );
      const helperStart = helperEntry.indexOf('\nstartArchiveIoWorker(');
      expect(helperStart).toBeGreaterThan(-1);
      for (const install of STORE_PORT_INSTALLS) {
        const installed = helperEntry.indexOf(`\n${install}(`);
        expect(installed).toBeGreaterThan(-1);
        expect(installed).toBeLessThan(helperStart);
      }
      const offenders: string[] = [];
      for (
        let start = 0;
        start < paths.length;
        start += SOURCE_READ_CONCURRENCY
      ) {
        const chunk = paths.slice(start, start + SOURCE_READ_CONCURRENCY);
        const reads = await Promise.all(
          chunk.map(async (path): Promise<{ path: string; text: string }> => ({
            path,
            text: await readFile(path, 'utf8'),
          })),
        );
        for (const { path, text } of reads) {
          const rel = relative(REPO, path).split(sep).join('/');
          if (text.includes('directory-sync-testing')) offenders.push(rel);
          if (
            text.includes('chat/storage') &&
            !rel.startsWith('packages/core-runtime/') &&
            !HOST_PORT_INSTALLERS.has(rel)
          )
            offenders.push(
              ...findStoreLoadsBeforeInstall(path, text, loadTimeInstallers),
            );
        }
      }
      expect(offenders).toEqual([]);

      const install = "import './chat-storage-host-ports';";
      const store = `import { a } from '${CORE_STORE_SPEC}chat-storage-v2';`;
      const loadsEarly = (...lines: string[]): boolean =>
        findStoreLoadsBeforeInstall(
          join(DESKTOP_LIB, 'probe.ts'),
          lines.join('\n'),
          loadTimeInstallers,
        ).length > 0;
      expect(loadsEarly(install, store)).toBe(false);
      expect(loadsEarly(`// ${install}`, store)).toBe(true);
      expect(loadsEarly(store, install)).toBe(true);
      const portFree = `import { b } from '${CORE_STORE_SPEC}confined-fs';`;
      expect(loadsEarly(portFree)).toBe(false);
      expect(loadsEarly(portFree, store)).toBe(true);
    },
    REPO_SCAN_TIMEOUT_MS,
  );

  describe('the chat scope root resolver', () => {
    it('installs once: a second live resolver throws a typed error and never replaces it; a stale handle clears nothing', async () => {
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
  });

  describe('the directory flush port', () => {
    afterEach(() => {
      resetChatStorageDirectorySyncForTests();
      installChatStorageDirectorySync((directoryPath: string): Promise<void> =>
        directorySync.fsyncDirectory(directoryPath),
      );
    });

    it('refuses every flush with a typed error while nothing is installed', async () => {
      resetChatStorageDirectorySyncForTests();
      await expect(fsyncDirectory(root)).rejects.toBeInstanceOf(
        ChatStorageDirectorySyncUnavailableError,
      );
    });

    it('installs once and releases by identity: holders are counted, a stale handle clears nothing', async () => {
      resetChatStorageDirectorySyncForTests();
      const flushed: string[] = [];
      const flush = (path: string): Promise<void> => {
        flushed.push(path);
        return Promise.resolve();
      };
      const release = installChatStorageDirectorySync(flush);
      const joined = installChatStorageDirectorySync(flush);
      expect(() =>
        installChatStorageDirectorySync(() => Promise.resolve()),
      ).toThrow(ChatStorageDirectorySyncConflictError);
      await fsyncDirectory(root);
      expect(flushed).toEqual([root]);
      release();
      release();
      await fsyncDirectory(root);
      expect(flushed).toEqual([root, root]);
      joined();
      await expect(fsyncDirectory(root)).rejects.toBeInstanceOf(
        ChatStorageDirectorySyncUnavailableError,
      );
      const next: string[] = [];
      const releaseNext = installChatStorageDirectorySync(
        (path: string): Promise<void> => {
          next.push(path);
          return Promise.resolve();
        },
      );
      release();
      joined();
      await fsyncDirectory(root);
      expect(next).toEqual([root]);
      releaseNext();
    });

    it('a never-called handle of a cleared installation cannot uninstall a later one of the same value', async () => {
      resetChatStorageDirectorySyncForTests();
      const flushed: string[] = [];
      const flush = (path: string): Promise<void> => {
        flushed.push(path);
        return Promise.resolve();
      };
      const stale = installChatStorageDirectorySync(flush);
      resetChatStorageDirectorySyncForTests();
      const current = installChatStorageDirectorySync(flush);
      stale();
      await fsyncDirectory(root);
      expect(flushed).toEqual([root]);
      current();
      await expect(fsyncDirectory(root)).rejects.toBeInstanceOf(
        ChatStorageDirectorySyncUnavailableError,
      );
    });

    it('promotes nothing and reports no success when no flush is installed', async () => {
      resetChatStorageDirectorySyncForTests();
      const store = new ChatStorageV2(root, 'scope');
      await expect(
        store.migrate(oneChat, undefined, AS_DAEMON),
      ).rejects.toBeInstanceOf(ChatStorageDirectorySyncUnavailableError);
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

describe('CAN-9199: repository host port (sandbox and approval state)', () => {
  const HOST_REPOSITORY = join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    '..',
    'packages/core-runtime/src/node/chat/host/repository',
  );

  interface RepositoryPortModule {
    REPOSITORY_PORT_MEMBERS: readonly (keyof RepositoryPort)[];
    installRepositoryPort: (port: RepositoryPort) => void;
    readDesktopLocalSandboxEnabled: RepositoryPort['readDesktopLocalSandboxEnabled'];
    resolveLocalSandboxDisposition: RepositoryPort['resolveLocalSandboxDisposition'];
    createDesktopLocalSandboxStore: RepositoryPort['createDesktopLocalSandboxStore'];
    LocalSandboxStateError: RepositoryPort['LocalSandboxStateError'];
    markChatApprovalStateChanged: RepositoryPort['markChatApprovalStateChanged'];
    guardBotStorage: RepositoryPort['guardBotStorage'];
    isTombstonedBotPrimaryScope: RepositoryPort['isTombstonedBotPrimaryScope'];
    isRegistryPrimaryChat: RepositoryPort['isRegistryPrimaryChat'];
    hasShutdownRecordForTurn: RepositoryPort['hasShutdownRecordForTurn'];
    normalizeLegacyPluginSelections: RepositoryPort['normalizeLegacyPluginSelections'];
    inferLegacyExecutionHarness: RepositoryPort['inferLegacyExecutionHarness'];
    RepositoryPortUnavailableError: new () => Error;
    RepositoryPortConflictError: new () => Error;
  }

  interface RepositoryPortTestingModule {
    resetRepositoryPortForTests: () => void;
  }

  async function portModules(): Promise<{
    port: RepositoryPortModule;
    reset: () => void;
  }> {
    const port = (await import(
      join(HOST_REPOSITORY, 'port')
    )) as RepositoryPortModule;
    const testing = (await import(
      join(HOST_REPOSITORY, 'port-testing')
    )) as RepositoryPortTestingModule;
    return { port, reset: testing.resetRepositoryPortForTests };
  }

  const chat = { projectId: 'project', worktreeId: 'worktree', chatId: 'chat' };

  afterEach(async () => {
    jest.restoreAllMocks();
    const { port, reset } = await portModules();
    reset();
    port.installRepositoryPort(repositoryPort);
  });

  it('installs exactly the listed members', async () => {
    const { port } = await portModules();
    expect([...port.REPOSITORY_PORT_MEMBERS].sort()).toEqual(
      Object.keys(repositoryPort).sort(),
    );
  });

  it('forwards each call to the desktop module, looked up on every call', async () => {
    const { port } = await portModules();
    const store = { trusted: { bindOwner: jest.fn() } };
    const enabled = jest
      .spyOn(labsChoice, 'readDesktopLocalSandboxEnabled')
      .mockResolvedValue(true);
    const disposition = jest
      .spyOn(sandboxSettings, 'resolveLocalSandboxDisposition')
      .mockReturnValue('refused');
    const create = jest
      .spyOn(desktopSandboxStore, 'createDesktopLocalSandboxStore')
      .mockReturnValue(
        store as unknown as ReturnType<
          typeof desktopSandboxStore.createDesktopLocalSandboxStore
        >,
      );
    const mark = jest
      .spyOn(ruleRevisions, 'markChatApprovalStateChanged')
      .mockReturnValue(undefined);
    await expect(port.readDesktopLocalSandboxEnabled('/data')).resolves.toBe(
      true,
    );
    expect(port.resolveLocalSandboxDisposition(true, 'worktree')).toBe(
      'refused',
    );
    expect(port.createDesktopLocalSandboxStore('/data')).toBe(store);
    port.markChatApprovalStateChanged(chat);
    expect(enabled).toHaveBeenCalledWith('/data');
    expect(disposition).toHaveBeenCalledWith(true, 'worktree');
    expect(create).toHaveBeenCalledWith('/data');
    expect(mark).toHaveBeenCalledWith(chat);
  });

  it('forwards the Bot and legacy migration members to the desktop modules, looked up on every call', async () => {
    const { port } = await portModules();
    const botProject = 'bot--01jzzzzzzzzzzzzzzzzzzzzzzz';
    const targets = ['/bots/home/chats', '/bots/home/chats/tabs.json'];
    const guard = jest
      .spyOn(botEntryGuard, 'guardBotStorage')
      .mockResolvedValue(undefined);
    const tombstoned = jest
      .spyOn(primaryChat, 'isTombstonedBotPrimaryScope')
      .mockReturnValue(true);
    const registryPrimary = jest
      .spyOn(primaryChat, 'isRegistryPrimaryChat')
      .mockReturnValue(true);
    const shutdown = jest
      .spyOn(usageLimitedChats, 'hasShutdownRecordForTurn')
      .mockResolvedValue(true);
    const selections = {
      collectionIds: ['collection'],
      skillRefs: [],
      pluginRefs: [],
    };
    const normalize = jest
      .spyOn(pluginSelectionsNormalization, 'normalizePluginSelections')
      .mockReturnValue(selections);
    const infer = jest
      .spyOn(desktopSharedTypes, 'inferLegacyExecutionHarness')
      .mockReturnValue('codex');
    await expect(port.guardBotStorage(botProject, targets)).resolves.toBe(
      undefined,
    );
    expect(port.isTombstonedBotPrimaryScope(botProject, 'home')).toBe(true);
    expect(port.isRegistryPrimaryChat(botProject, 'home', 'tab')).toBe(true);
    await expect(port.hasShutdownRecordForTurn('chat', 'user')).resolves.toBe(
      true,
    );
    expect(port.normalizeLegacyPluginSelections({ bundleIds: ['b'] })).toBe(
      selections,
    );
    expect(
      port.inferLegacyExecutionHarness({
        providerType: 'codex',
        hasStarted: true,
      }),
    ).toBe('codex');
    expect(guard).toHaveBeenCalledWith(botProject, targets);
    expect(tombstoned).toHaveBeenCalledWith(botProject, 'home');
    expect(registryPrimary).toHaveBeenCalledWith(botProject, 'home', 'tab');
    expect(shutdown).toHaveBeenCalledWith('chat', 'user');
    expect(normalize).toHaveBeenCalledWith({ bundleIds: ['b'] });
    expect(infer).toHaveBeenCalledWith({
      providerType: 'codex',
      hasStarted: true,
    });
  });

  it('keeps the Bot storage refusal: a rejected guard rejects through the port', async () => {
    const { port } = await portModules();
    const refusal = new Error('Bot folder reaches through a link');
    jest.spyOn(botEntryGuard, 'guardBotStorage').mockRejectedValue(refusal);
    await expect(
      port.guardBotStorage('bot--01jzzzzzzzzzzzzzzzzzzzzzzz', ['/x']),
    ).rejects.toBe(refusal);
  });

  it('moves isCustomBotProject to the protocol, and the Bot entry guard re-exports it', () => {
    expect(botEntryGuard.isCustomBotProject).toBe(protocolIsCustomBotProject);
    expect(protocolIsCustomBotProject('bot--01jzzzzzzzzzzzzzzzzzzzzzzz')).toBe(
      true,
    );
    expect(protocolIsCustomBotProject('app-advisor')).toBe(false);
    expect(protocolIsCustomBotProject('bot--not-a-ulid')).toBe(false);
    expect(protocolIsCustomBotProject('project')).toBe(false);
  });

  it('keeps the host error class identity through new and instanceof', async () => {
    const { port } = await portModules();
    const cause = new Error('cause');
    const thrown = new port.LocalSandboxStateError(
      'sandbox_worktree_required',
      'The chat worktree is not registered.',
      cause,
    );
    expect(Object.getPrototypeOf(thrown)).toBe(
      HostLocalSandboxStateError.prototype,
    );
    expect(thrown).toBeInstanceOf(HostLocalSandboxStateError);
    expect(thrown).toBeInstanceOf(port.LocalSandboxStateError);
    expect(thrown.code).toBe('sandbox_worktree_required');
    expect(thrown.message).toBe('The chat worktree is not registered.');
    expect(thrown.cause).toBe(cause);
    const hostThrown = new HostLocalSandboxStateError(
      'invalid_sandbox_state',
      'Invalid.',
    );
    expect(hostThrown).toBeInstanceOf(port.LocalSandboxStateError);
    expect(new Error('other')).not.toBeInstanceOf(port.LocalSandboxStateError);
  });

  it('refuses every member with a typed error while no repository port is installed', async () => {
    const { port, reset } = await portModules();
    const enabled = jest.spyOn(labsChoice, 'readDesktopLocalSandboxEnabled');
    reset();
    await expect(
      port.readDesktopLocalSandboxEnabled('/data'),
    ).rejects.toBeInstanceOf(port.RepositoryPortUnavailableError);
    expect(() => port.resolveLocalSandboxDisposition(true, 'worktree')).toThrow(
      port.RepositoryPortUnavailableError,
    );
    expect(() => port.createDesktopLocalSandboxStore('/data')).toThrow(
      port.RepositoryPortUnavailableError,
    );
    expect(
      () =>
        new port.LocalSandboxStateError('invalid_sandbox_state', 'Invalid.'),
    ).toThrow(port.RepositoryPortUnavailableError);
    const hostThrown = new HostLocalSandboxStateError(
      'invalid_sandbox_state',
      'Invalid.',
    );
    expect(() => hostThrown instanceof port.LocalSandboxStateError).toThrow(
      port.RepositoryPortUnavailableError,
    );
    expect(() => port.markChatApprovalStateChanged(chat)).toThrow(
      port.RepositoryPortUnavailableError,
    );
    const guard = jest.spyOn(botEntryGuard, 'guardBotStorage');
    await expect(
      port.guardBotStorage('bot--01jzzzzzzzzzzzzzzzzzzzzzzz', ['/x']),
    ).rejects.toBeInstanceOf(port.RepositoryPortUnavailableError);
    expect(() => port.isTombstonedBotPrimaryScope('project', 'home')).toThrow(
      port.RepositoryPortUnavailableError,
    );
    expect(() => port.isRegistryPrimaryChat('project', 'home', 'tab')).toThrow(
      port.RepositoryPortUnavailableError,
    );
    await expect(
      port.hasShutdownRecordForTurn('chat', 'user'),
    ).rejects.toBeInstanceOf(port.RepositoryPortUnavailableError);
    expect(() => port.normalizeLegacyPluginSelections({})).toThrow(
      port.RepositoryPortUnavailableError,
    );
    expect(() =>
      port.inferLegacyExecutionHarness({ hasStarted: true }),
    ).toThrow(port.RepositoryPortUnavailableError);
    expect(enabled).not.toHaveBeenCalled();
    expect(guard).not.toHaveBeenCalled();
  });

  it('installs once: the same port again is a no-op, a different one throws', async () => {
    const { port, reset } = await portModules();
    reset();
    port.installRepositoryPort(repositoryPort);
    expect(() => port.installRepositoryPort(repositoryPort)).not.toThrow();
    expect(() => port.installRepositoryPort({ ...repositoryPort })).toThrow(
      port.RepositoryPortConflictError,
    );
    const mark = jest
      .spyOn(ruleRevisions, 'markChatApprovalStateChanged')
      .mockReturnValue(undefined);
    port.markChatApprovalStateChanged(chat);
    expect(mark).toHaveBeenCalledTimes(1);
  });

  it('exports only the installer from the package path', async () => {
    const index =
      await import('@canopy/core-runtime/node/chat/host/repository');
    expect(Object.keys(index).sort()).toEqual(['installRepositoryPort']);
  });
});

describe('CAN-9199: chat host diagnostics port (warnings and delegation liveness)', () => {
  const HOST_DIAGNOSTICS = join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    '..',
    'packages/core-runtime/src/node/chat/host/diagnostics',
  );

  interface DiagnosticsPortModule {
    CHAT_HOST_DIAGNOSTICS_PORT_MEMBERS: readonly (keyof ChatHostDiagnosticsPort)[];
    installChatHostDiagnosticsPort: (port: ChatHostDiagnosticsPort) => void;
    warn: ChatHostDiagnosticsPort['warn'];
    hasLiveDelegations: ChatHostDiagnosticsPort['hasLiveDelegations'];
    ChatHostDiagnosticsPortUnavailableError: new () => Error;
    ChatHostDiagnosticsPortConflictError: new () => Error;
  }

  interface DiagnosticsPortTestingModule {
    resetChatHostDiagnosticsPortForTests: () => void;
  }

  async function portModules(): Promise<{
    port: DiagnosticsPortModule;
    reset: () => void;
  }> {
    const port = (await import(
      join(HOST_DIAGNOSTICS, 'port')
    )) as DiagnosticsPortModule;
    const testing = (await import(
      join(HOST_DIAGNOSTICS, 'port-testing')
    )) as DiagnosticsPortTestingModule;
    return { port, reset: testing.resetChatHostDiagnosticsPortForTests };
  }

  async function settled(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    const { port, reset } = await portModules();
    reset();
    port.installChatHostDiagnosticsPort(chatHostDiagnosticsPort);
  });

  it('installs exactly the listed members', async () => {
    const { port } = await portModules();
    expect([...port.CHAT_HOST_DIAGNOSTICS_PORT_MEMBERS].sort()).toEqual(
      Object.keys(chatHostDiagnosticsPort).sort(),
    );
  });

  it('forwards warnings to the main-process log, with and without detail', async () => {
    const { port } = await portModules();
    const logged = jest
      .spyOn(mainProcessLogging, 'logMainProcessWarn')
      .mockReturnValue(undefined);
    const detail = { code: 'EIO' };
    port.warn('[chat] first');
    port.warn('[chat] second', detail);
    await settled();
    expect(logged.mock.calls).toEqual([
      ['[chat] first'],
      ['[chat] second', detail],
    ]);
  });

  it('never throws from a warning, even when the log host fails', async () => {
    const { port } = await portModules();
    jest
      .spyOn(mainProcessLogging, 'logMainProcessWarn')
      .mockImplementation(() => {
        throw new Error('log host down');
      });
    expect(() => port.warn('[chat] lost')).not.toThrow();
    await settled();
  });

  it('answers delegation liveness from the desktop activity registry, looked up on every call', async () => {
    const { port } = await portModules();
    const live = jest
      .spyOn(delegationActivity, 'hasLiveDelegations')
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    expect(port.hasLiveDelegations('project/worktree/chat')).toBe(true);
    expect(port.hasLiveDelegations()).toBe(false);
    expect(live.mock.calls).toEqual([['project/worktree/chat'], []]);
  });

  it('reports no live delegates only from real activity: a running delegate is live', async () => {
    const { port } = await portModules();
    const sessionKey = 'project/worktree/chat-diagnostics-golden';
    expect(port.hasLiveDelegations(sessionKey)).toBe(false);
    delegationActivity.setDelegationActivity('golden-owner', sessionKey, 1);
    try {
      expect(port.hasLiveDelegations(sessionKey)).toBe(true);
      expect(port.hasLiveDelegations()).toBe(true);
      expect(port.hasLiveDelegations('project/worktree/other')).toBe(false);
    } finally {
      delegationActivity.setDelegationActivity('golden-owner', sessionKey, 0);
    }
    expect(port.hasLiveDelegations(sessionKey)).toBe(false);
  });

  it('refuses every member with a typed error while no diagnostics port is installed', async () => {
    const { port, reset } = await portModules();
    const live = jest.spyOn(delegationActivity, 'hasLiveDelegations');
    reset();
    expect(() => port.warn('[chat] dropped')).toThrow(
      port.ChatHostDiagnosticsPortUnavailableError,
    );
    expect(() => port.hasLiveDelegations('project/worktree/chat')).toThrow(
      port.ChatHostDiagnosticsPortUnavailableError,
    );
    expect(live).not.toHaveBeenCalled();
  });

  it('installs once: the same port again is a no-op, a different one throws', async () => {
    const { port, reset } = await portModules();
    reset();
    port.installChatHostDiagnosticsPort(chatHostDiagnosticsPort);
    expect(() =>
      port.installChatHostDiagnosticsPort(chatHostDiagnosticsPort),
    ).not.toThrow();
    expect(() =>
      port.installChatHostDiagnosticsPort({ ...chatHostDiagnosticsPort }),
    ).toThrow(port.ChatHostDiagnosticsPortConflictError);
  });

  it('moved delegation recovery reaches the host only through the repository entry installers', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'chat-delegation-recovery-'));
    try {
      await jest.isolateModulesAsync(async () => {
        const isolatedPaths = await import('../lib/paths');
        const isolatedActivity =
          await import('@canopy/core-runtime/node/agent/session');
        const isolatedLogging = await import('../lib/main-process-logging');
        const worktreeDataDir = jest
          .spyOn(isolatedPaths, 'getWorktreeDataDir')
          .mockReturnValue(dataDir);
        const live = jest.spyOn(isolatedActivity, 'hasLiveDelegations');
        const logged = jest
          .spyOn(isolatedLogging, 'logMainProcessWarn')
          .mockReturnValue(undefined);
        await import('../services/chat-state-v2-repository');
        const recovery =
          await import('@canopy/core-runtime/node/chat/delegation/recovery');
        const scope = { projectId: 'project', worktreeId: 'worktree' };

        await expect(
          recovery.hasDelegationRecoveryRecords(scope),
        ).resolves.toBe(false);
        await expect(
          recovery.loadDelegationRecoveryRecords(scope),
        ).resolves.toEqual([]);
        await expect(
          stat(join(dataDir, 'delegation', 'runs')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        expect(worktreeDataDir.mock.calls).toEqual([
          ['project', 'worktree'],
          ['project', 'worktree'],
        ]);

        await mkdir(join(dataDir, 'delegation'), { recursive: true });
        await writeFile(join(dataDir, 'delegation', 'runs'), '');
        await expect(
          recovery.loadDelegationRecoveryRecords(scope),
        ).resolves.toEqual([]);
        await settled();
        expect(logged.mock.calls).toEqual([
          [
            '[delegation] Unable to recover retained child transcript',
            expect.anything(),
          ],
        ]);
        expect(live).not.toHaveBeenCalled();
      });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('exports only the installer from the package path', async () => {
    const index =
      await import('@canopy/core-runtime/node/chat/host/diagnostics');
    expect(Object.keys(index).sort()).toEqual([
      'installChatHostDiagnosticsPort',
    ]);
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
    WORKSPACE_PORT_MEMBERS: readonly (keyof WorkspacePort)[];
    installWorkspacePort: (port: WorkspacePort) => void;
    toArchivedChatSummary: WorkspacePort['toArchivedChatSummary'];
    readChatArchivesFileForIndex: WorkspacePort['readChatArchivesFileForIndex'];
    resolveChatTabsFilePath: WorkspacePort['resolveChatTabsFilePath'];
    resolveChatArchivesFilePath: WorkspacePort['resolveChatArchivesFilePath'];
    resolveChatJournalFilePath: WorkspacePort['resolveChatJournalFilePath'];
    getDataDir: WorkspacePort['getDataDir'];
    getWorktreeDir: WorkspacePort['getWorktreeDir'];
    getWorktreeDataDir: WorkspacePort['getWorktreeDataDir'];
    isWorkspaceWorktreeRecentlyRemoved: WorkspacePort['isWorkspaceWorktreeRecentlyRemoved'];
    resolveRegisteredChatWorktree: WorkspacePort['resolveRegisteredChatWorktree'];
    noteCodeReviewNamespaceEffect: WorkspacePort['noteCodeReviewNamespaceEffect'];
    ensureCodeReviewNamespaceQualification: WorkspacePort['ensureCodeReviewNamespaceQualification'];
    refreshWorkEntrySummaryStamp: WorkspacePort['refreshWorkEntrySummaryStamp'];
    readWorkspaceWorktreesDetailed: WorkspacePort['readWorkspaceWorktreesDetailed'];
    WorkspacePortUnavailableError: new () => Error;
    WorkspacePortConflictError: new () => Error;
  }

  interface WorkspacePortTestingModule {
    resetWorkspacePortForTests: () => void;
  }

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
    expect([...port.WORKSPACE_PORT_MEMBERS].sort()).toEqual(
      Object.keys(workspacePort).sort(),
    );
    expect(port.WORKSPACE_PORT_MEMBERS).toHaveLength(14);

    const summarize = jest
      .spyOn(chatArchives, 'toArchivedChatSummary')
      .mockReturnValue(summary);
    const read = jest
      .spyOn(chatArchives, 'readChatArchivesFileForIndex')
      .mockResolvedValue(archives);
    const resolveTabs = jest
      .spyOn(resolveWorktree, 'resolveChatTabsFilePath')
      .mockReturnValue('/tabs');
    const resolveArchives = jest
      .spyOn(resolveWorktree, 'resolveChatArchivesFilePath')
      .mockReturnValue('/archives');
    const resolveJournal = jest
      .spyOn(resolveWorktree, 'resolveChatJournalFilePath')
      .mockReturnValue('/journal');
    const dataDir = jest.spyOn(paths, 'getDataDir').mockReturnValue('/data');
    const worktreeDir = jest
      .spyOn(paths, 'getWorktreeDir')
      .mockReturnValue('/data/workspaces/project/worktrees/worktree');
    const worktreeDataDir = jest
      .spyOn(paths, 'getWorktreeDataDir')
      .mockReturnValue('/data/workspaces/project/worktree-data/worktree');
    const recentlyRemoved = jest
      .spyOn(workspacePersistence, 'isWorkspaceWorktreeRecentlyRemoved')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const registeredTarget = { projectId: 'real-proj', worktreeId: 'real-wt' };
    const resolveRegistered = jest
      .spyOn(resolveWorktree, 'resolveRegisteredChatWorktree')
      .mockReturnValue(registeredTarget);
    const noteEffect = jest
      .spyOn(codeReviewAdmission, 'noteCodeReviewNamespaceEffect')
      .mockImplementation(() => undefined);
    const qualificationFailure =
      new codeReviewAdmission.CodeReviewNamespaceQualificationError(
        'unresolved',
      );
    const ensureQualification = jest
      .spyOn(codeReviewAdmission, 'ensureCodeReviewNamespaceQualification')
      .mockResolvedValue(qualificationFailure);
    const coworkWorkEntries = await import('../lib/cowork-work-entries');
    const refreshStamp = jest
      .spyOn(coworkWorkEntries, 'refreshWorkEntrySummaryStamp')
      .mockResolvedValue(undefined);
    const detailedResult: Awaited<
      ReturnType<typeof workspacePersistence.readWorkspaceWorktreesDetailed>
    > = {
      worktrees: [
        {
          uuid: '00000000-0000-4000-8000-000000000001',
          displayName: 'wt-1',
          storageKey: 'legacy-wt-1',
          branchName: 'main',
          createdAt: '2026-12-10T00:00:00.000Z',
        },
      ],
      authority: 'ok',
    };
    const readWorktrees = jest
      .spyOn(workspacePersistence, 'readWorkspaceWorktreesDetailed')
      .mockResolvedValue(detailedResult);
    const rotation = { previousMtimeNs: '10', mtimeNs: '20' };

    expect(port.toArchivedChatSummary(entry, 7)).toBe(summary);
    await expect(
      port.readChatArchivesFileForIndex('project', 'worktree'),
    ).resolves.toBe(archives);
    expect(port.resolveChatTabsFilePath('project', 'worktree')).toBe('/tabs');
    expect(port.resolveChatArchivesFilePath('project', 'worktree')).toBe(
      '/archives',
    );
    expect(port.resolveChatJournalFilePath('project', 'worktree')).toBe(
      '/journal',
    );
    expect(port.getDataDir()).toBe('/data');
    expect(port.getWorktreeDir('project', 'worktree')).toBe(
      '/data/workspaces/project/worktrees/worktree',
    );
    expect(port.getWorktreeDataDir('project', 'worktree')).toBe(
      '/data/workspaces/project/worktree-data/worktree',
    );
    expect(port.isWorkspaceWorktreeRecentlyRemoved('project', 'worktree')).toBe(
      false,
    );
    expect(
      port.isWorkspaceWorktreeRecentlyRemoved(
        'project',
        'worktree',
        '2026-12-10T00:00:00.000Z',
      ),
    ).toBe(true);
    expect(port.resolveRegisteredChatWorktree('project', 'worktree')).toBe(
      registeredTarget,
    );
    port.noteCodeReviewNamespaceEffect('cold_load');
    await expect(port.ensureCodeReviewNamespaceQualification()).resolves.toBe(
      qualificationFailure,
    );
    await expect(
      port.ensureCodeReviewNamespaceQualification(true),
    ).resolves.toBe(qualificationFailure);
    await expect(
      port.refreshWorkEntrySummaryStamp('project', 'entry-1', rotation),
    ).resolves.toBeUndefined();
    const readDetailed = await port.readWorkspaceWorktreesDetailed('ws-1', {
      persistRemovalCleanup: false,
    });
    expect(readDetailed).toBe(detailedResult);
    expect(readDetailed.worktrees).toBe(detailedResult.worktrees);

    expect(summarize).toHaveBeenCalledWith(entry, 7);
    expect(read).toHaveBeenCalledWith('project', 'worktree');
    expect(resolveTabs).toHaveBeenCalledWith('project', 'worktree');
    expect(resolveArchives).toHaveBeenCalledWith('project', 'worktree');
    expect(resolveJournal).toHaveBeenCalledWith('project', 'worktree');
    expect(dataDir).toHaveBeenCalledTimes(1);
    expect(worktreeDir).toHaveBeenCalledWith('project', 'worktree');
    expect(worktreeDataDir).toHaveBeenCalledWith('project', 'worktree');
    expect(recentlyRemoved).toHaveBeenNthCalledWith(1, 'project', 'worktree');
    expect(recentlyRemoved).toHaveBeenNthCalledWith(
      2,
      'project',
      'worktree',
      '2026-12-10T00:00:00.000Z',
    );
    expect(resolveRegistered).toHaveBeenCalledWith('project', 'worktree');
    expect(noteEffect).toHaveBeenCalledWith('cold_load');
    expect(ensureQualification).toHaveBeenNthCalledWith(1);
    expect(ensureQualification).toHaveBeenNthCalledWith(2, true);
    expect(refreshStamp).toHaveBeenCalledWith('project', 'entry-1', rotation);
    expect(readWorktrees).toHaveBeenCalledWith('ws-1', {
      persistRemovalCleanup: false,
    });
  });

  it('keeps cowork-work-entries as a lazy dynamic import in the desktop workspace port installer', async () => {
    const installerSource = await readFile(
      join(
        REPO_ROOT,
        'apps/desktop-app/src/main/lib/chat-host-ports/workspace.ts',
      ),
      'utf8',
    );
    expect(installerSource).not.toMatch(
      /^\s*import\s+(?!type\b)[^('"\n]*from\s+['"]\.\.\/cowork-work-entries['"]/m,
    );
    expect(installerSource).toMatch(
      /import\(['"]\.\.\/cowork-work-entries['"]\)/,
    );
  });

  it('refuses every read with a typed error while no workspace port is installed', async () => {
    const { port, reset } = await portModules();
    reset();
    const dataDir = jest.spyOn(paths, 'getDataDir');
    const worktreeDir = jest.spyOn(paths, 'getWorktreeDir');
    const worktreeDataDir = jest.spyOn(paths, 'getWorktreeDataDir');
    const recentlyRemoved = jest.spyOn(
      workspacePersistence,
      'isWorkspaceWorktreeRecentlyRemoved',
    );
    const resolveRegistered = jest.spyOn(
      resolveWorktree,
      'resolveRegisteredChatWorktree',
    );
    const noteEffect = jest.spyOn(
      codeReviewAdmission,
      'noteCodeReviewNamespaceEffect',
    );
    const ensureQualification = jest.spyOn(
      codeReviewAdmission,
      'ensureCodeReviewNamespaceQualification',
    );
    const coworkWorkEntries = await import('../lib/cowork-work-entries');
    const refreshStamp = jest.spyOn(
      coworkWorkEntries,
      'refreshWorkEntrySummaryStamp',
    );
    const readWorktrees = jest.spyOn(
      workspacePersistence,
      'readWorkspaceWorktreesDetailed',
    );

    expect(() => port.toArchivedChatSummary(entry, 7)).toThrow(
      port.WorkspacePortUnavailableError,
    );
    await expect(
      port.readChatArchivesFileForIndex('project', 'worktree'),
    ).rejects.toBeInstanceOf(port.WorkspacePortUnavailableError);
    expect(() => port.resolveChatTabsFilePath('project', 'worktree')).toThrow(
      port.WorkspacePortUnavailableError,
    );
    expect(() =>
      port.resolveChatArchivesFilePath('project', 'worktree'),
    ).toThrow(port.WorkspacePortUnavailableError);
    expect(() =>
      port.resolveChatJournalFilePath('project', 'worktree'),
    ).toThrow(port.WorkspacePortUnavailableError);
    expect(() => port.getDataDir()).toThrow(port.WorkspacePortUnavailableError);
    expect(() => port.getWorktreeDir('project', 'worktree')).toThrow(
      port.WorkspacePortUnavailableError,
    );
    expect(() => port.getWorktreeDataDir('project', 'worktree')).toThrow(
      port.WorkspacePortUnavailableError,
    );
    expect(() =>
      port.isWorkspaceWorktreeRecentlyRemoved('project', 'worktree'),
    ).toThrow(port.WorkspacePortUnavailableError);

    expect(dataDir).not.toHaveBeenCalled();
    expect(worktreeDir).not.toHaveBeenCalled();
    expect(worktreeDataDir).not.toHaveBeenCalled();
    expect(recentlyRemoved).not.toHaveBeenCalled();
    expect(() =>
      port.resolveRegisteredChatWorktree('project', 'worktree'),
    ).toThrow(port.WorkspacePortUnavailableError);
    expect(() => port.noteCodeReviewNamespaceEffect('mutation')).toThrow(
      port.WorkspacePortUnavailableError,
    );
    await expect(
      port.ensureCodeReviewNamespaceQualification(),
    ).rejects.toBeInstanceOf(port.WorkspacePortUnavailableError);
    await expect(
      port.refreshWorkEntrySummaryStamp('project', 'entry-1', {
        previousMtimeNs: '1',
        mtimeNs: '2',
      }),
    ).rejects.toBeInstanceOf(port.WorkspacePortUnavailableError);
    await expect(
      port.readWorkspaceWorktreesDetailed('ws-1', {
        persistRemovalCleanup: false,
      }),
    ).rejects.toBeInstanceOf(port.WorkspacePortUnavailableError);

    expect(resolveRegistered).not.toHaveBeenCalled();
    expect(noteEffect).not.toHaveBeenCalled();
    expect(ensureQualification).not.toHaveBeenCalled();
    expect(refreshStamp).not.toHaveBeenCalled();
    expect(readWorktrees).not.toHaveBeenCalled();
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
  type PortInstaller = 'workspace' | 'repository' | 'diagnostics';
  const INSTALL_FIRST_CONSUMERS: Readonly<
    Record<
      string,
      {
        entry: string;
        installers: readonly [PortInstaller, ...PortInstaller[]];
      }
    >
  > = {
    'packages/core-runtime/src/node/chat/state/services/chat-state-v2-repository.ts':
      {
        entry: 'apps/desktop-app/src/main/services/chat-state-v2-repository.ts',
        installers: ['workspace', 'repository'],
      },
    'packages/core-runtime/src/node/chat/state/lib/visual-staging-scopes-marker.ts':
      {
        entry: 'apps/desktop-app/src/main/lib/visual-staging-scopes-marker.ts',
        installers: ['workspace'],
      },
    'packages/core-runtime/src/node/chat/state/lib/legacy-chat-migration.ts': {
      entry: 'apps/desktop-app/src/main/services/chat-state-v2-repository.ts',
      installers: ['repository', 'diagnostics'],
    },
    'packages/core-runtime/src/node/chat/storage/chat-storage-v2.ts': {
      entry: 'apps/desktop-app/src/main/services/chat-state-v2-repository.ts',
      installers: ['diagnostics'],
    },
    'packages/core-runtime/src/node/chat/state/services/chat-transcript-rewrite-diagnostics.ts':
      {
        entry:
          'apps/desktop-app/src/main/services/chat-transcript-rewrite-diagnostics.ts',
        installers: ['diagnostics'],
      },
    'packages/core-runtime/src/node/chat/delegation/recovery.ts': {
      entry: 'apps/desktop-app/src/main/services/chat-state-v2-repository.ts',
      installers: ['workspace', 'diagnostics'],
    },
  };
  const HOST_REPOSITORY = join(
    REPO_ROOT,
    'packages/core-runtime/src/node/chat/host/repository',
  );
  const HOST_DIAGNOSTICS = join(
    REPO_ROOT,
    'packages/core-runtime/src/node/chat/host/diagnostics',
  );
  const REPOSITORY_PORT_MODULES = [
    'port',
    'labs-choice',
    'local-sandbox-store',
    'local-sandbox-settings',
    'desktop-local-sandbox-store',
    'rule-revisions',
  ];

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
    'no production module imports a host port reset, or its state outside the port',
    async () => {
      const offenders: string[] = [];
      for (const family of [
        HOST_WORKSPACE,
        HOST_REPOSITORY,
        HOST_DIAGNOSTICS,
      ]) {
        const reset = join(family, 'port-testing');
        const state = join(family, 'port-state');
        const stateOwners = new Set([
          join(family, 'port.ts'),
          join(family, 'port-testing.ts'),
        ]);
        for (const { path, targets } of await productionImports()) {
          if (
            targets.includes(reset) ||
            (targets.includes(state) && !stateOwners.has(path))
          )
            offenders.push(relative(REPO_ROOT, path).split(sep).join('/'));
        }
      }
      expect(offenders).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );

  it(
    'no production module reaches a host port around its installer',
    async () => {
      const guarded = new Map([
        [join(HOST_WORKSPACE, 'port'), HOST_WORKSPACE],
        [join(HOST_WORKSPACE, 'chat-archives'), HOST_WORKSPACE],
        [join(HOST_WORKSPACE, 'chat-paths'), HOST_WORKSPACE],
        [join(HOST_WORKSPACE, 'paths'), HOST_WORKSPACE],
        [join(HOST_WORKSPACE, 'code-review-storage-admission'), HOST_WORKSPACE],
        [join(HOST_WORKSPACE, 'cowork-work-entries'), HOST_WORKSPACE],
        [join(HOST_WORKSPACE, 'workspace-persistence'), HOST_WORKSPACE],
        ...REPOSITORY_PORT_MODULES.map((module): [string, string] => [
          join(HOST_REPOSITORY, module),
          HOST_REPOSITORY,
        ]),
        [join(HOST_DIAGNOSTICS, 'port'), HOST_DIAGNOSTICS],
      ]);
      const offenders: string[] = [];
      const reached = new Map<string, Set<string>>();
      for (const { path, targets } of await productionImports()) {
        const families = targets.flatMap((target) => {
          const family = guarded.get(target);
          return family !== undefined && family !== dirname(path)
            ? [basename(family)]
            : [];
        });
        if (families.length === 0) continue;
        const rel = relative(REPO_ROOT, path).split(sep).join('/');
        if (!(rel in INSTALL_FIRST_CONSUMERS)) offenders.push(rel);
        const seen = reached.get(rel) ?? new Set<string>();
        for (const family of families) seen.add(family);
        reached.set(rel, seen);
      }
      expect(offenders).toEqual([]);
      expect(
        Object.entries(INSTALL_FIRST_CONSUMERS).map(
          ([rel, { installers }]) => ({
            rel,
            installers: [...installers].sort(),
          }),
        ),
      ).toEqual(
        Object.keys(INSTALL_FIRST_CONSUMERS).map((rel) => ({
          rel,
          installers: [...(reached.get(rel) ?? [])].sort(),
        })),
      );
      for (const { entry: rel, installers } of Object.values(
        INSTALL_FIRST_CONSUMERS,
      )) {
        const text = await readFile(join(REPO_ROOT, rel), 'utf8');
        const prefix =
          dirname(join(REPO_ROOT, rel)) ===
          join(REPO_ROOT, 'apps/desktop-app/src/main/lib')
            ? String.raw`\.\/`
            : String.raw`(\.\.?\/)+lib\/`;
        const CHAT_HOST_PORT_INSTALLER = new RegExp(
          String.raw`^import '${prefix}chat-host-ports\/[a-z0-9-]+';$`,
        );
        const leadingInstallers: string[] = [];
        for (const line of text.split(/\r?\n/)) {
          if (!CHAT_HOST_PORT_INSTALLER.test(line)) break;
          leadingInstallers.push(line);
        }
        expect({
          rel,
          leadingInstallers,
          missingInstallers: installers.filter(
            (installer) =>
              !leadingInstallers.some((line) =>
                new RegExp(
                  String.raw`^import '${prefix}chat-host-ports\/${installer}';$`,
                ).test(line),
              ),
          ),
        }).toMatchObject({
          rel,
          missingInstallers: [],
        });
      }
    },
    SCAN_TIMEOUT_MS,
  );
});

describe('CAN-9199: workspace port path-resolution paths golden', () => {
  const WKSP_ID = 'ws-456';
  const PROJ_ID = 'proj-123';
  const WT_ID = 'wt-abc';
  const COWORK_WS_ID = 'cowork-ws-123';
  const PLAN_ID = 'plan-123';
  const CODE_REVIEW_SCOPE_KEY = 'proj-123--wt-abc';
  const SEALED_SCOPE_ID = 'wf-00000000-0000-0000-0000-000000000001';

  beforeEach(() => {
    registerWorkspaceTypes(new Map([[WKSP_ID, 'single-repo']]));
  });

  afterEach(() => {
    registerWorkspaceTypes(new Map());
  });

  it.each<[label: string, pId: string, wId: string]>([
    ['regular worktree', PROJ_ID, WT_ID],
    ['workspace', WKSP_ID, WT_ID],
    ['standalone/cowork sentinel', STANDALONE_CHAT_PROJECT_ID, COWORK_WS_ID],
    ['plan-explore', PLAN_EXPLORE_CHAT_PROJECT_ID, PLAN_ID],
    ['code-review', CODE_REVIEW_CHAT_PROJECT_ID, CODE_REVIEW_SCOPE_KEY],
    ['sealed workflow', PIPELINE_EDITOR_PROJECT_ID, SEALED_SCOPE_ID],
  ])(
    'port resolves %s paths the same as the desktop resolve-worktree function',
    (_label, pId, wId) => {
      const direct = {
        tabs: resolveWorktree.resolveChatTabsFilePath(pId, wId),
        archives: resolveWorktree.resolveChatArchivesFilePath(pId, wId),
        journal: resolveWorktree.resolveChatJournalFilePath(pId, wId),
      };
      const dataDir = getDataDir();
      expect(direct.tabs.startsWith(dataDir + sep)).toBe(true);
      expect(direct.archives.startsWith(dataDir + sep)).toBe(true);
      expect(direct.journal.startsWith(dataDir + sep)).toBe(true);
      expect(workspacePort.resolveChatTabsFilePath(pId, wId)).toBe(direct.tabs);
      expect(workspacePort.resolveChatArchivesFilePath(pId, wId)).toBe(
        direct.archives,
      );
      expect(workspacePort.resolveChatJournalFilePath(pId, wId)).toBe(
        direct.journal,
      );
    },
  );
});

describe('CAN-9199: queue, messaging, remote control and turn-edges host ports', () => {
  const HOST = join(
    __dirname,
    '..',
    '..',
    '..',
    '..',
    '..',
    'packages/core-runtime/src/node/chat/host',
  );
  type Forwarder = (...args: unknown[]) => unknown;
  type PortModule = Record<string, unknown> & {
    QueuePortUnavailableError: new () => Error;
    installQueuePort: (port: unknown) => void;
    ChatInputDeliveryCoordinator: new (...args: unknown[]) => object;
  };
  interface PortFamily {
    name: string;
    dir: string;
    prefix: string;
    members: string;
  }
  interface PortParts {
    members: readonly string[];
    install: (port: unknown) => void;
    Unavailable: new () => Error;
    Conflict: new () => Error;
  }
  const QUEUE: PortFamily = {
    name: 'queue',
    dir: 'queue',
    prefix: 'Queue',
    members: 'QUEUE',
  };
  const FAMILIES: PortFamily[] = [
    QUEUE,
    {
      name: 'messaging',
      dir: 'messaging',
      prefix: 'Messaging',
      members: 'MESSAGING',
    },
    {
      name: 'remote control',
      dir: 'remote',
      prefix: 'Remote',
      members: 'REMOTE',
    },
    {
      name: 'turn edges',
      dir: 'turn-edges',
      prefix: 'TurnEdges',
      members: 'TURN_EDGES',
    },
  ];

  async function load(family: PortFamily): Promise<{
    port: PortModule;
    reset: () => void;
  }> {
    const port = (await import(join(HOST, family.dir, 'port'))) as PortModule;
    const testing = (await import(
      join(HOST, family.dir, 'port-testing')
    )) as Record<string, (() => void) | undefined>;
    const reset = testing[`reset${family.prefix}PortForTests`];
    if (reset === undefined) throw new Error(`${family.dir} has no reset`);
    return { port, reset };
  }

  function parts(family: PortFamily, port: PortModule): PortParts {
    return {
      members: port[`${family.members}_PORT_MEMBERS`] as readonly string[],
      install: port[`install${family.prefix}Port`] as (port: unknown) => void,
      Unavailable: port[
        `${family.prefix}PortUnavailableError`
      ] as new () => Error,
      Conflict: port[`${family.prefix}PortConflictError`] as new () => Error,
    };
  }

  function fakePort(members: readonly string[]): Record<string, jest.Mock> {
    return Object.fromEntries(
      members.map((member) => [member, jest.fn(() => `result:${member}`)]),
    );
  }

  async function settle(call: () => unknown): Promise<unknown> {
    try {
      return await call();
    } catch (error) {
      return error;
    }
  }

  afterEach(async () => {
    for (const family of FAMILIES) (await load(family)).reset();
  });

  describe.each(FAMILIES)('$name port', (family) => {
    it('refuses every member with a typed error while no port is installed', async () => {
      const { port } = await load(family);
      const { members, Unavailable } = parts(family, port);
      expect(members.length).toBeGreaterThan(0);
      for (const member of members) {
        const call = port[member] as Forwarder;
        await expect(settle(() => call('a'))).resolves.toBeInstanceOf(
          Unavailable,
        );
      }
    });

    it('installs once: the same port again is a no-op, a different one throws', async () => {
      const { port } = await load(family);
      const { members, install, Conflict } = parts(family, port);
      const fake = fakePort(members);
      install(fake);
      expect(() => install(fake)).not.toThrow();
      expect(() => install({ ...fake })).toThrow(Conflict);
    });

    it('forwards every member, with its arguments, to the installed port', async () => {
      const { port } = await load(family);
      const { members, install } = parts(family, port);
      const fake = fakePort(members);
      install(fake);
      for (const member of members) {
        const call = port[member] as Forwarder;
        const args = ['a', 'b', 'c', 'd', 'e', 'f'].slice(0, call.length);
        await expect(Promise.resolve(call(...args))).resolves.toBe(
          `result:${member}`,
        );
        expect(fake[member]).toHaveBeenCalledWith(...args);
      }
    });
  });

  describe('input delivery coordinator class port', () => {
    const args = [
      'repository',
      'sessionFor',
      'authorize',
      'onPickup',
      'cwd',
      'ingress',
    ];
    class HostCoordinator {
      readonly received: unknown[];
      constructor(...received: unknown[]) {
        this.received = received;
      }
    }

    it('answers instanceof with false, and refuses construction, while no port is installed', async () => {
      const { port } = await load(QUEUE);
      const Coordinator = port.ChatInputDeliveryCoordinator;
      expect(new HostCoordinator() instanceof Coordinator).toBe(false);
      expect({} instanceof Coordinator).toBe(false);
      expect(() => new Coordinator(...args)).toThrow(
        port.QueuePortUnavailableError,
      );
    });

    it('constructs the installed class and matches instanceof both ways', async () => {
      const { port } = await load(QUEUE);
      const Coordinator = port.ChatInputDeliveryCoordinator;
      port.installQueuePort({
        ...fakePort(port.QUEUE_PORT_MEMBERS as readonly string[]),
        ChatInputDeliveryCoordinator: HostCoordinator,
      });
      const coordinator = new Coordinator(...args);
      expect(coordinator).toBeInstanceOf(HostCoordinator);
      expect((coordinator as HostCoordinator).received).toEqual(args);
      expect(coordinator instanceof Coordinator).toBe(true);
      expect(new HostCoordinator() instanceof Coordinator).toBe(true);
      expect({} instanceof Coordinator).toBe(false);
    });
  });
});

describe('CAN-9199 S6: moved repository leaf modules use installed host ports', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-s6-leaves-golden-'));
    resetChatVisualStagingScopesMarkerForTests();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    resetChatVisualStagingScopesMarkerForTests();
    const { installWorkspacePort } = (await import(
      join(
        __dirname,
        '..',
        '..',
        '..',
        '..',
        '..',
        'packages/core-runtime/src/node/chat/host/workspace/port',
      )
    )) as { installWorkspacePort: (port: WorkspacePort) => void };
    const { resetWorkspacePortForTests } = (await import(
      join(
        __dirname,
        '..',
        '..',
        '..',
        '..',
        '..',
        'packages/core-runtime/src/node/chat/host/workspace/port-testing',
      )
    )) as { resetWorkspacePortForTests: () => void };
    resetWorkspacePortForTests();
    installWorkspacePort(workspacePort);
    resetChatStorageDirectorySyncForTests();
    installChatStorageDirectorySync((directoryPath: string): Promise<void> =>
      directorySync.fsyncDirectory(directoryPath),
    );
    await rm(root, { recursive: true, force: true });
  });

  it('visual-staging-scopes-marker forwards getDataDir and fsyncDirectory through ports and fails closed when uninstalled', async () => {
    const dataDirSpy = jest.spyOn(paths, 'getDataDir').mockReturnValue(root);
    const flushSpy = jest.spyOn(directorySync, 'fsyncDirectory');

    expect(chatVisualStagingScopesMarkerPath()).toBe(
      join(root, 'chat-visual-staging-scopes.json'),
    );
    expect(dataDirSpy).toHaveBeenCalledTimes(1);

    await withChatVisualStagingScopesMarker(() => Promise.resolve('ok'));
    expect(await chatVisualStagingScopesMarkerExists()).toBe(true);
    expect(flushSpy).toHaveBeenCalledWith(root);

    const generation = chatVisualStagingPublicationGeneration();
    await expect(removeChatVisualStagingScopesMarker(generation)).resolves.toBe(
      true,
    );
    expect(await chatVisualStagingScopesMarkerExists()).toBe(false);

    const workspacePortModule = (await import(
      join(
        __dirname,
        '..',
        '..',
        '..',
        '..',
        '..',
        'packages/core-runtime/src/node/chat/host/workspace/port',
      )
    )) as { WorkspacePortUnavailableError: new () => Error };
    const { resetWorkspacePortForTests } = (await import(
      join(
        __dirname,
        '..',
        '..',
        '..',
        '..',
        '..',
        'packages/core-runtime/src/node/chat/host/workspace/port-testing',
      )
    )) as { resetWorkspacePortForTests: () => void };
    resetWorkspacePortForTests();

    expect(() => chatVisualStagingScopesMarkerPath()).toThrow(
      workspacePortModule.WorkspacePortUnavailableError,
    );
    await expect(
      withChatVisualStagingScopesMarker(() => Promise.resolve('nope')),
    ).rejects.toBeInstanceOf(workspacePortModule.WorkspacePortUnavailableError);

    resetChatVisualStagingScopesMarkerForTests();
    resetChatStorageDirectorySyncForTests();
    await expect(
      withChatVisualStagingScopesMarker(() => Promise.resolve('nope'), root),
    ).rejects.toBeInstanceOf(ChatStorageDirectorySyncUnavailableError);
  });

  it('chat-state-journal and visual-staging forward fsyncDirectory through directory-sync and clean up aborted temp writes', async () => {
    const flushSpy = jest.spyOn(directorySync, 'fsyncDirectory');
    await chatStateJournal.fsyncDirectory(root);
    expect(flushSpy).toHaveBeenCalledWith(root);

    const targetPath = join(root, 'journal.json');
    await expect(
      chatStateJournal.writeSyncedJsonTemp(
        targetPath,
        { ok: true },
        { shouldAbort: () => true },
      ),
    ).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);

    resetChatStorageDirectorySyncForTests();
    await expect(chatStateJournal.fsyncDirectory(root)).rejects.toBeInstanceOf(
      ChatStorageDirectorySyncUnavailableError,
    );

    const stagingDir = join(root, 'scope-1', 'visual-staging');
    const store = new VisualStagingStoreImpl(stagingDir);
    await expect(
      store.stage(
        { chatId: 'chat-1' },
        {
          visualId: 'vis_00000000-0000-0000-0000-000000000000',
          html: '<p>hello</p>',
          title: 'Test visual',
          maxHeight: 300,
        },
      ),
    ).rejects.toBeInstanceOf(ChatStorageDirectorySyncUnavailableError);
  });
});

describe('CAN-9199 S7a: legacy chat readers moved into core-runtime', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-s7a-legacy-readers-golden-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('desktop old paths re-export the core-runtime bindings unchanged', () => {
    expect(Object.keys(legacyChatInputShim).sort()).toEqual(
      Object.keys(legacyChatInput).sort(),
    );
    expect(legacyChatInputShim.LegacyChatInput).toBe(
      legacyChatInput.LegacyChatInput,
    );
    expect(legacyChatInputShim.LegacyMessageList).toBe(
      legacyChatInput.LegacyMessageList,
    );
    expect(Object.keys(chatStateSnapshotsShim).sort()).toEqual(
      Object.keys(chatStateSnapshots).sort(),
    );
    for (const name of Object.keys(chatStateSnapshots) as Array<
      keyof typeof chatStateSnapshots
    >)
      expect(chatStateSnapshotsShim[name]).toBe(chatStateSnapshots[name]);
    expect(desktopIsPersistedChatTab).toBe(isPersistedChatTab);
  });

  it('isPersistedChatTab keeps the desktop validation rules', () => {
    const tab = {
      id: 'chat',
      title: 'Chat',
      createdAt: '2026-12-10',
      messages: [message('m1', 'hello', 'user')],
    };
    expect(isPersistedChatTab(tab)).toBe(true);
    expect(isPersistedChatTab({ ...tab, executionHarness: 'codex' })).toBe(
      true,
    );
    expect(isPersistedChatTab({ ...tab, executionHarness: 'unknown' })).toBe(
      false,
    );
    expect(isPersistedChatTab({ ...tab, messages: [{ id: 'bad' }] })).toBe(
      false,
    );
    expect(
      isPersistedChatTab({ ...tab, trackedPlanImplementation: { bad: 1 } }),
    ).toBe(false);
    expect(isPersistedChatTab({ ...tab, createdAt: 1 })).toBe(false);
  });

  it('streams a legacy snapshot and journal through the moved reader and repairs duplicates', async () => {
    const snapshotPath = join(root, 'chat-tabs.json');
    const rows = [
      message('m1', TRICKY_TEXT, 'user'),
      message('m2', 'second'),
      message('m1', 'replayed duplicate'),
    ];
    await writeFile(
      snapshotPath,
      JSON.stringify({
        version: 1,
        activeTabId: 'chat',
        tabs: [
          {
            id: 'chat',
            title: 'Chat',
            createdAt: '2026-12-10',
            messages: rows,
          },
          { id: 'chat', title: 'Twin', createdAt: '2026-12-10', messages: [] },
        ],
      }),
    );
    const journalPath = join(root, 'chat-journal.jsonl');
    const record = {
      v: 1,
      revision: 1,
      mutationId: 'mutation-1',
      occurredAt: '2026-12-10T00:00:00.000Z',
      source: 'provider',
      mutations: [{ type: 'messages', messages: [message('m3', 'journal')] }],
    };
    await writeFile(journalPath, `${JSON.stringify(record)}\n\n`);

    const scratch = join(root, 'scratch');
    const input = await legacyChatInputShim.LegacyChatInput.create(scratch);
    try {
      const value = await input.snapshot(snapshotPath);
      expect(chatStateSnapshots.isChatTabsSnapshot(value)).toBe(true);
      if (!chatStateSnapshots.isChatTabsSnapshot(value))
        throw new Error('unreachable');
      const [first] = value.tabs;
      expect(first.messages).toEqual([]);
      const list = input.messages(first.messages);
      expect(list.duplicateIds).toBe(true);
      const spilled: PersistedChatMessage[] = [];
      for await (const row of list.iterate()) spilled.push(row);
      expect(spilled).toEqual([rows[2], rows[1]]);
      expect(await list.last()).toEqual(rows[1]);

      const repaired = chatStateSnapshots.repairLegacySnapshots(value, {
        version: 1,
        archived: [],
      });
      expect(repaired.repaired).toBe(true);
      expect(repaired.tabsFile.tabs.map((tab) => tab.title)).toEqual(['Chat']);

      const records = [];
      for await (const entry of input.journal(journalPath))
        records.push({ entry, origin: input.origin(entry) });
      expect(records).toHaveLength(1);
      expect(input.fingerprint(records[0].entry)).toMatch(/^[0-9a-f]{64}$/);
      const journalRows: PersistedChatMessage[] = [];
      const mutation: unknown = records[0].entry.mutations[0];
      if (!isRecord(mutation) || !Array.isArray(mutation.messages))
        throw new Error('expected a messages mutation');
      for await (const row of input.messages(mutation.messages).iterate())
        journalRows.push(row);
      expect(journalRows).toEqual([message('m3', 'journal')]);
      expect(records[0].origin).toEqual({
        offset: 0,
        length: Buffer.byteLength(`${JSON.stringify(record)}\n`),
      });

      await expect(
        input.spill({ id: 'bad' } as unknown as PersistedChatMessage),
      ).rejects.toThrow('Invalid legacy transcript message');
    } finally {
      await input.close();
    }
    expect(await readdir(scratch)).toEqual([]);
  });
});

describe('core-runtime chat backend leaves (CAN-9199 S5a)', () => {
  afterEach(() => {
    resetWorkCounters();
    workCounters.resetChatStorageActivityForTests();
  });

  it('records mutations and index clones into the shared chat-storage work counters and scope activity', () => {
    resetWorkCounters();
    workCounters.resetChatStorageActivityForTests();

    const scopeDir = '/synthetic-root/chat-storage-v2/scope-s5a';
    workCounters.recordChatStorageMutations(3, scopeDir);
    workCounters.recordChatStorageIndexClone();

    const snapshot = snapshotWorkCounters();
    expect(snapshot.chatStorage.mutations).toBe(3);
    expect(snapshot.chatStorage.indexClones).toBe(1);

    const activity = workCounters.takeChatStorageActivity();
    expect(activity?.total.mutations).toBe(3);
    expect(activity?.scopes).toHaveLength(1);
    expect(activity?.scopes[0]?.activity.mutations).toBe(3);
  });
});

registerChatStreamedEventsDaemonSuite();
registerChatDeltaJournalWindowSuite();
