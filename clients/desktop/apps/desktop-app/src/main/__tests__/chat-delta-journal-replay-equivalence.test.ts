import { constants, existsSync } from 'node:fs';
import fs, {
  appendFile,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import { chatChildDeleteFence } from '@canopy/core-runtime/node/chat/storage/chat-child-delete-fence';
import { CheckpointWorkerSession } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/checkpoint-worker';
import {
  LIVE_INDEX_SEGMENTS_DIRECTORY,
  openLiveIndexSegmentLoader,
  readDeltaJournal,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/replay';
import {
  ChatDeltaJournalWriter,
  demoteFromDeltaJournal,
  promoteToDeltaJournal,
  type DeltaJournalBoundary,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import type {
  ChatCoreMutation,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { DELEGATION_TRANSCRIPT_CHAT_LOG } from '@canopy/protocol/delegation';
import '../lib/chat-storage-host-ports';
import {
  ChatDeltaJournalIntegrityError,
  DELTA_CHECKPOINT_STAGED_SUFFIX,
  DELTA_JOURNAL_FILE_NAME,
  encodeDeltaJournalFrame,
} from '../lib/chat-delta-journal/format';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { CreatedArtifacts } from '@canopy/core-runtime/node/chat/storage/chat-transcript-artifacts';
import { ChatTranscriptLog } from '../lib/chat-transcript-log';
import type { CopiedChatFiles } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { CanonicalChatState } from '@canopy/core-runtime/node/chat/state/services/chat-state-reducer';
import {
  ChatStateV2Backend,
  type V2MutationOptions,
} from '../services/chat-state-v2-backend';
import {
  cloneScope,
  createV2Scope,
  journalOnlyFile,
  message,
  pick,
  publishArtifacts,
  readPopulatedCache,
  recordV2Commits,
  replayedScopeState,
  seededRandom,
  toolMessage,
  treeDigests,
  TRICKY_TEXT,
  v2ScopeState,
} from './helpers/chat-delta-journal-harness';
import { copiedChatFiles } from './helpers/copied-chat-files';
import type { V2Commit } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';

type Indexes = ReturnType<ChatDeltaJournalWriter['indexes']>;
type Writes = Parameters<ChatDeltaJournalWriter['commit']>[0]['writes'];
type WriterOptions = Parameters<typeof ChatDeltaJournalWriter.open>[1];

const DAEMON = { writerPrincipal: 'daemon' } as const;
const smallPieces = {
  ...DAEMON,
  liveIndexSegmentation: {
    maxActiveTabs: 3,
    maxActiveBytes: 8 * 1024,
    maxArchivedSegmentTabs: 3,
    maxArchivedSegmentBytes: 64 * 1024,
  },
};
const crashAt = (boundary: DeltaJournalBoundary): WriterOptions => ({
  ...smallPieces,
  onBoundary: (point) =>
    point === boundary
      ? Promise.reject(new Error(`crash at ${point}`))
      : Promise.resolve(),
});

type Point = Parameters<
  NonNullable<
    NonNullable<
      ConstructorParameters<typeof ChatStateV2Backend>[1]
    >['testHooks']
  >['storageCheckpoint'] & {}
>[0];

let root = '';
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chat-delta-journal-'));
});
afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const opened: ChatStateV2Backend[] = [];
afterEach(async () => {
  for (const backend of opened.splice(0)) {
    backend.releaseJournal();
    await backend.disposeArtifactMaintenance();
  }
});
async function openBackend(
  store: ChatStorageV2,
  {
    journaled = true,
    promote = journaled,
    fail,
  }: {
    journaled?: boolean;
    promote?: boolean;
    fail?: () => Point | undefined;
  } = {},
): Promise<ChatStateV2Backend> {
  const backend = new ChatStateV2Backend(store, {
    ...DAEMON,
    ...(journaled ? { enableFormat4: true, deltaJournal: {} } : {}),
    testHooks: {
      storageCheckpoint: (point): Promise<void> =>
        point === fail?.()
          ? Promise.reject(new Error(`crash at ${point}`))
          : Promise.resolve(),
    },
  });
  opened.push(backend);
  await backend.load();
  if (promote) {
    await backend.promoteToDeltaJournal();
    await backend.promoteToFormat4();
  }
  return backend;
}

async function edit(
  writer: ChatDeltaJournalWriter,
  change: (next: Indexes) => void,
  writes: Writes = [],
): Promise<Indexes> {
  const current = writer.indexes();
  const next = structuredClone(current);
  next.live.revision += 1;
  next.archive.revision = next.live.revision;
  const mutationIds = [`edit-${next.live.revision}`];
  next.recovery.mutationIds = [...next.recovery.mutationIds, ...mutationIds];
  change(next);
  const { applied } = await writer.commit({
    expectedRevision: current.live.revision,
    next,
    writes,
    mutationIds,
  });
  expect(applied).toBe(true);
  return next;
}

async function journaledChats(
  count: number,
  titleBytes = 0,
): Promise<ChatStorageV2> {
  const store = await createV2Scope(
    root,
    'scope',
    Array.from({ length: count }, (_, index) => ({
      id: `chat-${index}`,
      messages: [message(`m-${index}`, `hello ${index}`, 'user', index + 1)],
    })),
    'daemon',
  );
  if (titleBytes) {
    const { live } = await store.indexes();
    for (const tab of live.tabs) {
      tab.title = tab.id + 'x'.repeat(titleBytes);
      live.runtimeByChatId[tab.id] = { status: 'idle', queuedMessageIds: [] };
    }
    await writeFile(
      join(store.directory, 'live-index.json'),
      JSON.stringify(live),
    );
  }
  await promoteToDeltaJournal(store, DAEMON);
  return store;
}

interface Command {
  options: Omit<V2MutationOptions, 'source' | 'mutationId'>;
  build: (current: CanonicalChatState) => ChatCoreMutation[];
}

function commands(random: () => number): {
  next: (prefix: string) => string;
  choose: (state: CanonicalChatState) => Command;
} {
  let ordinal = 0;
  const deleted: string[] = [];
  const streaming = new Map<string, string[]>();
  const next = (prefix: string): string => `${prefix}${++ordinal}`;
  const body = (
    id: string,
    role: PersistedChatMessage['role'] = 'assistant',
  ): PersistedChatMessage =>
    role === 'assistant' && random() < 0.15
      ? toolMessage(id, `output ${id} 🌲\n`.repeat(5000))
      : message(id, random() < 0.2 ? TRICKY_TEXT : `text ${id}`, role, ordinal);
  const onTab = (
    chatId: string,
    build: (tab: PersistedChatTab) => ChatCoreMutation[],
    options: Command['options'] = {},
  ): Command => ({
    options: { chatIds: [chatId], ...options },
    build: ({ tabsFile }) => {
      const tab = tabsFile.tabs.find(({ id }) => id === chatId);
      return tab ? build(tab) : [];
    },
  });
  const plain = (...mutations: ChatCoreMutation[]): Command => ({
    options: {},
    build: () => mutations,
  });

  const choose = (state: CanonicalChatState): Command => {
    const live = state.tabsFile.tabs.map(({ id }) => id);
    const archived = state.archivesFile.archived.map(({ tab }) => tab.id);
    const busy = live.filter((id) => streaming.has(id));
    const idle = live.filter((id) => !streaming.has(id));
    const create = (): Command => {
      const reused = random() < 0.4 ? deleted.pop() : undefined;
      const id = reused ?? next('c');
      const messages = Array.from({ length: Math.floor(random() * 3) }, () =>
        body(next('m'), 'user'),
      );
      const tab = { id, title: id, createdAt: '2026-10-01', messages };
      return {
        ...plain({ type: 'tab.created', tab }),
        options: { chatIds: [id] },
      };
    };
    const choices: [
      weight: number,
      from: string[],
      make: (chatId: string) => Command,
    ][] = [
      [10, ['new'], create],
      [
        12,
        idle,
        (chatId) => {
          const prompt = next('p');
          streaming.set(chatId, []);
          return plain(
            {
              type: 'runtime.patched',
              chatId,
              runtime: {
                status: 'streaming',
                queuedMessageIds: [],
                activeTurn: { userMessageId: prompt, startedAt: 5 },
              },
            },
            { type: 'message.upserted', chatId, message: body(prompt, 'user') },
          );
        },
      ],
      [
        20,
        busy,
        (chatId) => {
          const active = streaming.get(chatId) ?? [];
          const id =
            active.length && random() < 0.4 ? pick(random, active) : next('a');
          if (!active.includes(id)) active.push(id);
          return plain({ type: 'message.upserted', chatId, message: body(id) });
        },
      ],
      [
        8,
        busy,
        (chatId) => {
          streaming.delete(chatId);
          const runtime = { status: 'idle' as const, queuedMessageIds: [] };
          return plain({ type: 'runtime.patched', chatId, runtime });
        },
      ],
      [
        8,
        idle,
        (chatId) => {
          const amend = random() < 0.4;
          const fresh = next('u');
          return onTab(chatId, ({ messages }) => {
            const target =
              amend && messages.length ? pick(random, messages) : undefined;
            const changed = target
              ? message(target.id, `amended ${fresh}`, target.role, 3)
              : body(fresh);
            return [{ type: 'message.upserted', chatId, message: changed }];
          });
        },
      ],
      [
        6,
        live,
        (chatId) =>
          onTab(chatId, ({ messages }) => {
            if (!messages.length) return [];
            const { id } = pick(random, messages);
            const active = streaming.get(chatId);
            if (active)
              streaming.set(
                chatId,
                active.filter((each) => each !== id),
              );
            return [{ type: 'message.removed', chatId, messageId: id }];
          }),
      ],
      [
        6,
        live,
        (chatId) => ({
          ...plain({
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: { title: next('title '), unread: random() < 0.5 },
          }),
          options: {
            commandResult: {
              commandId: next('command-'),
              outcome: 'applied',
              entityId: chatId,
            },
          },
        }),
      ],
      [
        8,
        live.slice(1),
        (chatId) => {
          const extra = random() < 0.3 ? [body(next('x'))] : [];
          const turnCount = Math.floor(random() * 5);
          streaming.delete(chatId);
          return onTab(chatId, (tab) => [
            { type: 'tab.removed', tabId: chatId },
            {
              type: 'archive.upserted',
              entry: {
                tab: { ...tab, messages: [...tab.messages, ...extra] },
                archivedAt: '2026-10-01',
                turnCount,
              },
            },
          ]);
        },
      ],
      [
        6,
        archived,
        (chatId) => ({
          options: { chatIds: [chatId] },
          build: ({ archivesFile }) =>
            archivesFile.archived
              .filter(({ tab }) => tab.id === chatId)
              .flatMap(({ tab }): ChatCoreMutation[] => [
                { type: 'archive.removed', archiveEntryId: chatId, chatId },
                { type: 'tab.created', tab },
                { type: 'tab.active_changed', activeTabId: chatId },
              ]),
        }),
      ],
      [
        4,
        live.slice(1),
        (chatId) => {
          streaming.delete(chatId);
          deleted.push(chatId);
          return plain({ type: 'tab.removed', tabId: chatId });
        },
      ],
      [
        5,
        idle,
        (chatId) => {
          const added = body(next('n'));
          return onTab(
            chatId,
            ({ messages }) => {
              const kept = messages.filter(() => random() < 0.7);
              return [
                {
                  type: 'messages.replaced',
                  chatId,
                  messages: [...kept, added],
                  removedMessageIds: messages
                    .filter((each) => !kept.includes(each))
                    .map(({ id }) => id),
                },
              ];
            },
            { fullTranscript: true },
          );
        },
      ],
      [
        3,
        archived,
        (chatId) =>
          plain({
            type: 'archive.read_state_changed',
            archiveEntryId: chatId,
            chatId,
            unread: random() < 0.5,
          }),
      ],
      [
        4,
        live,
        (activeTabId) => plain({ type: 'tab.active_changed', activeTabId }),
      ],
    ];
    const possible = choices.filter(([, from]) => from.length > 0);
    let roll =
      random() * possible.reduce((total, [weight]) => total + weight, 0);
    for (const [weight, from, make] of possible) {
      roll -= weight;
      if (roll < 0) return make(pick(random, from));
    }
    return create();
  };
  return { next, choose };
}

async function tearTail(
  random: () => number,
  store: ChatStorageV2,
): Promise<void> {
  const journal = await readDeltaJournal(store.directory, 'scope');
  const { frame } = encodeDeltaJournalFrame({
    type: 'commit',
    v: 1,
    prev: journal.lastDigest,
    fromRevision: journal.lastRevision,
    toRevision: journal.lastRevision + 1,
    mutationIds: ['torn'],
    delta: {},
    transcripts: [],
  });
  const length = 1 + Math.floor(random() * 300);
  await appendFile(
    join(store.directory, DELTA_JOURNAL_FILE_NAME),
    pick(random, [
      frame.subarray(0, 1 + Math.floor(random() * (frame.length - 1))),
      Buffer.alloc(length),
      Buffer.from(Array.from({ length }, () => Math.floor(random() * 256))),
    ]),
  );
}

describe('saving chats as a journal of changes', () => {
  it.each<[number, WriterOptions]>([
    [11, DAEMON],
    [23, DAEMON],
    [37, DAEMON],
    [41, DAEMON],
    [59, DAEMON],
    [9870, smallPieces],
  ])(
    'reads back the same chats after any mix of changes, restarts and torn writes (seed %i)',
    async (seed, options) => {
      const open = fs.open;
      jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        handle.sync = (): Promise<void> => Promise.resolve();
        return handle;
      });
      jest.useFakeTimers({
        now: new Date('2026-10-01T12:00:00.000Z'),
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
      const random = seededRandom(seed);
      const { next, choose } = commands(random);
      const v2 = await createV2Scope(
        join(root, 'v2'),
        'scope',
        [
          {
            id: 'c0',
            messages: [message('m0', 'hi', 'user'), message('m1', TRICKY_TEXT)],
          },
          { id: 'sibling', messages: [message('m2', 'sibling', 'user')] },
        ],
        'daemon',
      );
      const journal = await cloneScope(v2, join(root, 'journal'), 'scope');
      await promoteToDeltaJournal(journal, DAEMON);
      const journalSize = async (): Promise<number> =>
        (await stat(join(journal.directory, DELTA_JOURNAL_FILE_NAME))).size;
      let writer = await ChatDeltaJournalWriter.open(journal, options);
      const backend = new ChatStateV2Backend(v2, DAEMON);
      await backend.load();
      const recorder = recordV2Commits(backend.storage, []);
      const mutationIds: string[] = [];
      let journaled = 0;
      try {
        for (let step = 0; step < 28; step += 1) {
          const { options: how, build } = choose(await backend.state());
          const retried = mutationIds.length > 0 && random() < 0.05;
          const mutationId = retried
            ? pick(random, mutationIds)
            : next('mutation-');
          mutationIds.push(mutationId);
          await backend.transact(build, {
            ...how,
            source: 'automation',
            mutationId,
          });
          for (const commit of recorder.commits.splice(0)) {
            if (
              writer.checkpointRequiredFor(
                commit.writes.map(({ chatId }) => chatId),
              )
            )
              await writer.checkpoint();
            await publishArtifacts(v2, journal);
            expect((await writer.commit(commit)).applied).toBe(true);
            journaled += 1;
          }
          const event = random();
          if (event < 0.2) await writer.checkpoint();
          else if (event < 0.32)
            writer = await ChatDeltaJournalWriter.open(journal, options);
          else if (event < 0.42) {
            const size = await journalSize();
            await tearTail(random, journal);
            expect(await replayedScopeState(journal)).toEqual(
              await v2ScopeState(v2),
            );
            writer = await ChatDeltaJournalWriter.open(journal, options);
            expect(await journalSize()).toBe(size);
          }
          const expected = await v2ScopeState(v2);
          expect(await replayedScopeState(journal)).toEqual(expected);
          for (const [chatId, chat] of Object.entries(expected.chats)) {
            const rows = [
              await writer.committedMessages(chatId),
              await writer.activeMessages(chatId),
            ].map((messages) => messages.map((row) => JSON.stringify(row)));
            expect(rows).toEqual([chat.committed, chat.active]);
          }
        }
        await writer.checkpoint();
        expect(await replayedScopeState(journal)).toEqual(
          await v2ScopeState(v2),
        );
        if (options === DAEMON)
          expect(
            await treeDigests(
              journal.directory,
              (path) => journalOnlyFile(path) || readPopulatedCache(path),
            ),
          ).toEqual(await treeDigests(v2.directory, readPopulatedCache));
        expect(journaled).toBeGreaterThanOrEqual(14);
      } finally {
        recorder.stop();
      }
    },
    240_000,
  );

  it('does not save a change that stopped being valid while it waited for the file', async () => {
    const store = await journaledChats(1);
    const writer = await ChatDeltaJournalWriter.open(store, DAEMON);
    const path = join(store.directory, DELTA_JOURNAL_FILE_NAME);
    const before = await readFile(path);
    let valid = true;
    const open = fs.open;
    jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const [opened, flags] = args;
      if (
        opened === path &&
        (flags === 'r+' ||
          (typeof flags === 'number' && (flags & constants.O_RDWR) !== 0))
      )
        valid = false;
      return open(...args);
    });
    const current = writer.indexes();
    const next = structuredClone(current);
    next.live.revision += 1;
    next.archive.revision = next.live.revision;
    next.live.tabs[0].planMode = true;
    next.recovery.mutationIds = [...next.recovery.mutationIds, 'guarded'];
    await expect(
      writer.commit({
        expectedRevision: current.live.revision,
        next,
        writes: [],
        mutationIds: ['guarded'],
        preparePublish: () =>
          valid
            ? Promise.resolve()
            : Promise.reject(new Error('The editor changed.')),
      }),
    ).rejects.toThrow('The editor changed.');
    expect(await readFile(path)).toEqual(before);
  });

  it('keeps a message sent twice only once, also after agent work, a crash and a checkpoint', async () => {
    await journaledChats(1);
    const store = new ChatStorageV2(root, 'scope', undefined, {
      maxManifestVersion: 4,
    });
    const target = {
      kind: 'delegation',
      chatId: 'chat-0',
      delegationId: 'agent',
      runGeneration: 1,
    } as const;
    const send = async (
      backend: ChatStateV2Backend,
      id: string,
      additionalMutationIds: string[] = [],
    ): Promise<boolean> => {
      const { applied } = await backend.transact(
        () => [
          {
            type: 'message.upserted',
            chatId: 'chat-0',
            message: message(id, 'Ship it', 'user'),
          },
        ],
        {
          source: 'renderer-command',
          mutationId: 'sent-once',
          additionalMutationIds,
        },
      );
      return applied;
    };
    const first = await openBackend(store);
    const later = Array.from({ length: 4095 }, (_, index) => `later-${index}`);
    expect(await send(first, 'sent', later)).toBe(true);
    await first.registerTranscriptStream(target);
    await first.updateChildStreamCardState(target, 0, {
      version: 1,
      status: 'running',
      resultIndex: null,
      error: null,
      usage: null,
      workspaceRevision: null,
      workspaceDiscarded: false,
      stopOutcome: null,
      controlOutcome: null,
      attribution: null,
      capabilitySummary: null,
      nestedChildSummary: null,
      partialPreview: 'Half done',
      finalPreview: null,
    });
    first.releaseJournal();

    for (const saved of ['by the crash', 'by a checkpoint']) {
      const restarted = await openBackend(store, { promote: false });
      expect({ saved, applied: await send(restarted, 'again') }).toEqual({
        saved,
        applied: false,
      });
      const { tabsFile } = await restarted.state({
        chatIds: ['chat-0'],
        fullTranscript: true,
      });
      expect(tabsFile.tabs[0].messages.map(({ id }) => id)).toEqual([
        'm-0',
        'sent',
      ]);
      expect(await restarted.childStreamDescriptor(target)).toMatchObject({
        cardState: { status: 'running', partialPreview: 'Half done' },
      });
      await restarted.checkpointPendingJournal();
      restarted.releaseJournal();
    }
  });
});

describe('splitting a long chat list into smaller files', () => {
  const reopened = async (
    store: ChatStorageV2,
    options: WriterOptions = smallPieces,
  ): Promise<Indexes> =>
    (await ChatDeltaJournalWriter.open(store, options)).indexes();
  const listFile = async (store: ChatStorageV2): Promise<string> =>
    readFile(join(store.directory, 'live-index.json'), 'utf8');

  it('splits a large index on the checkpoint worker with default limits', async (): Promise<void> => {
    const store = await journaledChats(500, 20_000);
    expect((await listFile(store)).length).toBeGreaterThan(9 * 1024 * 1024);
    const writer = await ChatDeltaJournalWriter.open(store, DAEMON);
    await edit(writer, ({ live }): void => {
      live.tabs[0].title = 'Renamed';
    });
    const segments = jest.spyOn(
      CheckpointWorkerSession.prototype,
      'writeArchivedSegment',
    );
    const indexes = jest.spyOn(
      CheckpointWorkerSession.prototype,
      'writeStagedIndex',
    );
    const migrated = await writer.checkpoint();
    expect(segments).toHaveBeenCalled();
    expect(indexes).toHaveBeenCalledTimes(3);
    for (const result of [...segments.mock.results, ...indexes.mock.results]) {
      expect(result.type).toBe('return');
      await expect(result.value).resolves.toBeDefined();
    }
    expect(migrated.live.tabs).toHaveLength(500);
    expect((await listFile(store)).length).toBeLessThan(2 * 1024 * 1024);
    expect(await reopened(store, DAEMON)).toEqual(migrated);
  }, 120_000);

  it.each(['on its own thread', 'in process after that thread fails'])(
    'splits an old chat list %s, rewrites only what changed and joins it again',
    async (how) => {
      if (how.startsWith('in process'))
        for (const method of [
          'writeArchivedSegment',
          'writeStagedIndex',
        ] as const)
          jest
            .spyOn(CheckpointWorkerSession.prototype, method)
            .mockRejectedValue(new Error('worker heap limit'));
      const store = await journaledChats(12);
      const writer = await ChatDeltaJournalWriter.open(store, smallPieces);
      await edit(writer, ({ live }) => {
        live.tabs[0].title = 'Renamed';
      });
      await writer.checkpoint();
      expect(await listFile(store)).toContain('liveIndexSegments');
      const pieces = join(store.directory, LIVE_INDEX_SEGMENTS_DIRECTORY);
      const written = async (): Promise<Record<string, bigint>> => {
        const loader = await openLiveIndexSegmentLoader(
          store.directory,
          'scope',
        );
        return Object.fromEntries(
          await Promise.all(
            loader.segmentDescriptors.map(async ({ id }) => {
              const info = await stat(join(pieces, `${id}.json`), {
                bigint: true,
              });
              return [id, info.mtimeNs] as const;
            }),
          ),
        );
      };
      const before = await written();
      expect(Object.keys(before).length).toBeGreaterThanOrEqual(3);
      const loader = await openLiveIndexSegmentLoader(store.directory, 'scope');
      const [cold] = loader.segmentDescriptors[0].tabIds;
      await expect(loader.getTab(cold)).resolves.toMatchObject({ id: cold });

      await edit(writer, ({ live }) => {
        live.tabs[0].title = 'Renamed again';
      });
      await writer.checkpoint();
      expect(await written()).toEqual(before);

      const queuedMessageIds = Array.from(
        { length: 2_000 },
        (_, i) => `q-${i}`,
      );
      await edit(writer, ({ live }) => {
        live.runtimeByChatId[cold] = { status: 'idle', queuedMessageIds };
      });
      await writer.checkpoint();
      expect((await listFile(store)).length).toBeLessThan(16 * 1024);
      const segment = (
        await openLiveIndexSegmentLoader(store.directory, 'scope')
      ).segmentDescriptors[0];
      expect(segment.tabIds.length).toBeGreaterThan(0);
      const segmentPath = join(pieces, `${segment.id}.json`);
      expect((await stat(segmentPath)).isFile()).toBe(true);
      const expected = await edit(writer, ({ live }): void => {
        for (const tab of live.tabs) {
          if (tab.id === cold || segment.tabIds.includes(tab.id))
            tab.title = 'Woken';
        }
      });
      const compacted = await writer.checkpoint();
      await expect(stat(segmentPath)).rejects.toMatchObject({ code: 'ENOENT' });
      for (const id of segment.tabIds)
        expect(
          compacted.live.tabs.find((tab): boolean => tab.id === id)?.title,
        ).toBe('Woken');
      expect(await reopened(store)).toEqual(expected);
      expect(await store.indexes()).toEqual(expected);

      const last = await ChatDeltaJournalWriter.open(store, smallPieces);
      expect(await demoteFromDeltaJournal(store, { writer: last })).toBe(true);
      expect(await listFile(store)).not.toContain('liveIndexSegments');
      await expect(stat(pieces)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await store.indexes()).toEqual(expected);
    },
    60_000,
  );

  it.each<[DeltaJournalBoundary, boolean]>([
    ['checkpoint-transcripts-applied', false],
    ['checkpoint-live-segments-written', false],
    ['checkpoint-metadata-staged', false],
    ['checkpoint-publishing-marked', false],
    ['checkpoint-publishing-marked', true],
    ['checkpoint-indexes-published', false],
    ['checkpoint-journal-rotated', false],
  ])(
    'loses nothing in a crash at %s (list file already renamed: %s)',
    async (boundary, renamed) => {
      const store = await journaledChats(12);
      const writer = await ChatDeltaJournalWriter.open(
        store,
        crashAt(boundary),
      );
      const expected = await edit(writer, ({ live }) => {
        live.tabs[0].title = 'Recent';
        live.tabs[5].title = 'Older';
      });
      await expect(writer.checkpoint()).rejects.toThrow(`crash at ${boundary}`);
      const list = join(store.directory, 'live-index.json');
      if (renamed)
        await rename(`${list}${DELTA_CHECKPOINT_STAGED_SUFFIX}`, list);

      const recovered = await ChatDeltaJournalWriter.open(store, smallPieces);
      expect(recovered.indexes()).toEqual(expected);
      await recovered.checkpoint();
      expect(await reopened(store)).toEqual(expected);
    },
    60_000,
  );

  it('ignores half-written leftovers but refuses a damaged piece of the list', async () => {
    const store = await journaledChats(10);
    const writer = await ChatDeltaJournalWriter.open(store, smallPieces);
    await edit(writer, ({ live }) => {
      live.tabs[0].title = 'Saved before the split';
    });
    await writer.checkpoint();
    const expected = await edit(writer, ({ live }) => {
      live.tabs[0].title = 'Saved after the split';
    });
    const pieces = join(store.directory, LIVE_INDEX_SEGMENTS_DIRECTORY);
    const leftovers = [
      join(store.directory, `live-index.json${DELTA_CHECKPOINT_STAGED_SUFFIX}`),
      join(
        pieces,
        'seg-000099-0123456789abcdef.json.11111111-2222-3333-4444-555555555555.tmp',
      ),
    ];
    for (const path of leftovers) await writeFile(path, '{"partial');
    expect(await reopened(store)).toEqual(expected);
    for (const path of leftovers)
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });

    const loader = await openLiveIndexSegmentLoader(store.directory, 'scope');
    await writeFile(
      join(pieces, `${loader.segmentDescriptors[0].id}.json`),
      'damaged',
    );
    await expect(reopened(store)).rejects.toBeInstanceOf(
      ChatDeltaJournalIntegrityError,
    );
  }, 60_000);
});

describe('late output from the agents of a deleted chat', () => {
  const run = { delegationId: 'logged', runGeneration: 1 };
  const streamed = {
    kind: 'delegation',
    chatId: 'restored',
    delegationId: 'streamed',
    runGeneration: 1,
  } as const;
  const item = (id: string, sequence: number) =>
    ({
      id,
      sequence,
      occurredAt: 10 + sequence,
      type: 'text',
      text: id,
    }) as const;
  const childRow = (delegationId: string): DelegationChildRow => ({
    ...message(`${delegationId}-row`, 'agent output'),
    parentBlockId: `delegated-agent-${delegationId}`,
    delegationSequence: 1,
    itemRevision: 0,
    final: true,
  });
  const card = (
    delegationId: string,
    transcriptStore: typeof DELEGATION_TRANSCRIPT_CHAT_LOG | 'chat-stream-v2',
  ): PersistedChatMessage => ({
    id: `m-${delegationId}`,
    role: 'assistant',
    timestamp: 10,
    blocks: [
      {
        type: 'delegated_agent_call',
        agentBlockId: `delegated-agent-${delegationId}`,
        delegationId,
        runGeneration: 1,
        sequence: 1,
        parentHarnessId: 'claude',
        parentTurnId: 'turn-1',
        parentToolCallId: `tool-${delegationId}`,
        createdAt: 10,
        requestedModelId: 'claude-sonnet-4-6',
        selectedModelId: 'claude-sonnet-4-6',
        runtimeModelId: '',
        targetHarnessId: '',
        description: delegationId,
        prompt: delegationId,
        executionMode: 'foreground',
        transcriptStore,
        status: 'completed',
        finalText: 'Done',
        outputTruncated: false,
      },
    ],
  });
  const messages = [
    message('u1', 'start', 'user'),
    card('streamed', 'chat-stream-v2'),
    card('logged', DELEGATION_TRANSCRIPT_CHAT_LOG),
  ];
  const remove = (
    backend: ChatStateV2Backend,
    ...chatIds: string[]
  ): Promise<unknown> =>
    backend.transact(
      () => chatIds.map((tabId) => ({ type: 'tab.removed', tabId })),
      { source: 'import', mutationId: `delete-${chatIds.join('-')}` },
    );

  async function deletedChat(journaled = true): Promise<{
    source: ChatStorageV2;
    metadata: CopiedChatFiles;
    store: ChatStorageV2;
    fail: { at?: Point };
    backend: ChatStateV2Backend;
    log: ChatTranscriptLog;
    refusesLateOutput: (chatId?: string) => Promise<void>;
    takesOutput: (chatId?: string) => Promise<void>;
  }> {
    const source = await createV2Scope(
      join(root, 'source'),
      'source',
      [
        {
          id: 'restored',
          messages: messages.filter(
            ({ id }) => journaled || id !== 'm-streamed',
          ),
        },
      ],
      'daemon',
    );
    const original = await openBackend(source, { journaled });
    if (journaled) {
      await original.registerTranscriptStream(streamed);
      await original.commitChildStream(streamed, 'child', [
        childRow('streamed'),
      ]);
      await original.checkpointPendingJournal();
      await original.flush();
    }
    const logged = new ChatTranscriptLog(join(source.directory, 'transcripts'));
    await logged.delegations.append('restored', run, [item('kept', 0)]);
    const metadata = copiedChatFiles(await original.state());

    const store = await createV2Scope(
      join(root, 'target'),
      'target',
      [
        {
          id: 'keep',
          messages: journaled ? [message('k1', 'keep', 'user')] : [],
        },
        { id: 'restored', messages: [message('r0', 'old', 'user')] },
      ],
      'daemon',
    );
    const fail: { at?: Point } = {};
    const backend = await openBackend(store, {
      journaled,
      fail: () => fail.at,
    });
    await remove(backend, 'restored');
    const log = new ChatTranscriptLog(join(store.directory, 'transcripts'));
    return {
      source,
      metadata,
      store,
      fail,
      backend,
      log,
      refusesLateOutput: async (chatId = 'restored') => {
        await log.delegations.append(chatId, run, [item('late', 1)]);
        expect(await log.delegations.has(chatId, run)).toBe(false);
      },
      takesOutput: async (chatId = 'restored') => {
        const more = item('more', 1);
        await log.delegations.append(chatId, run, [more]);
        expect(await log.delegations.read(chatId, run)).toEqual([
          item('kept', 0),
          more,
        ]);
      },
    };
  }

  it('is refused until a restore of the chat is really saved, then the output is back', async () => {
    const chat = await deletedChat();
    const { backend, source, metadata, fail } = chat;
    const restore = (
      mutationId: string,
      options: object = {},
    ): Promise<unknown> =>
      backend.importScope(source, metadata, {
        merge: true,
        mutationId,
        ...options,
      });
    const stop = (): never => {
      throw new Error('stopped');
    };
    fail.at = 'prepared';
    await expect(restore('prepared')).rejects.toThrow('crash at prepared');
    delete fail.at;
    await chat.refusesLateOutput();
    const path = chat.log.delegations.path('restored', run);
    const fence = chatChildDeleteFence(
      join(chat.store.directory, 'transcripts'),
    );
    let staged = false;
    for (const [name, options, reason] of [
      ['publish', { beforePublish: stop }, 'stopped'],
      [
        'anchor',
        { throughMessageIds: { restored: 'missing' } },
        'Canonical branch message anchor was not found',
      ],
      [
        'copy',
        {
          transformMessage: (
            each: PersistedChatMessage,
          ): PersistedChatMessage => {
            if (each.id !== 'm-logged') return each;
            staged = existsSync(path) && fence.isDeleted('restored');
            return stop();
          },
        },
        'stopped',
      ],
    ] as const) {
      await expect(restore(name, options)).rejects.toThrow(reason);
      await chat.refusesLateOutput();
    }

    expect(staged).toBe(true);
    expect(existsSync(path)).toBe(false);
    await restore('saved');
    await chat.takesOutput();
    await expect(
      backend.childStreamDescriptor(streamed),
    ).resolves.toMatchObject({ target: streamed });
    await backend.checkpointPendingJournal();
    await backend.flush();
    backend.releaseJournal();
    const restarted = await openBackend(chat.store);
    await expect(
      restarted.childStreamDescriptor(streamed),
    ).resolves.toMatchObject({ target: streamed });
    const later = { ...streamed, delegationId: 'later' };
    await restarted.registerTranscriptStream(later);
    await restarted.commitChildStream(later, 'later', [childRow('later')]);
    await restarted.transact(
      () => [{ type: 'tab.removed', tabId: 'restored' }],
      {
        source: 'import',
        mutationId: 'delete-again',
      },
    );
    await chat.refusesLateOutput();
  }, 60_000);

  it.each<[Point, boolean]>([
    ['journal', true],
    ['transcripts', true],
    ['indexes', false],
  ])(
    'is accepted again after a crash at %s in the middle of a restore, which is finished once',
    async (point, journaled) => {
      const chat = await deletedChat(journaled);
      const restore = (backend: ChatStateV2Backend): Promise<V2Commit> =>
        backend.importScope(chat.source, chat.metadata, {
          merge: true,
          mutationId: 'restore',
        });
      const fence = chatChildDeleteFence(
        join(chat.store.directory, 'transcripts'),
      );
      const keep = fence.generation('keep');
      chat.fail.at = point;
      await expect(restore(chat.backend)).rejects.toThrow(`crash at ${point}`);
      expect(fence.isDeleted('restored')).toBe(journaled);
      const published = fence.generation('restored');
      if (journaled)
        await chat.log.delegations.append('restored', run, [item('late', 1)]);
      chat.backend.releaseJournal();

      const recovered = await openBackend(chat.store, { journaled });
      const { tabsFile } = await recovered.state();
      expect(tabsFile.tabs.map(({ id }) => id).sort()).toEqual([
        'keep',
        'restored',
      ]);
      expect(fence.isDeleted('restored')).toBe(false);
      expect(fence.generation('keep')).toBe(keep);
      const generation = fence.generation('restored');
      if (!journaled) expect(generation).toBe(published);
      expect((await restore(recovered)).applied).toBe(false);
      expect(fence.isDeleted('restored')).toBe(false);
      expect(fence.generation('restored')).toBe(generation);
      await chat.takesOutput();
    },
    60_000,
  );

  it('is refused for a chat a restore replaced, and accepted for live and archived chats it brought back', async () => {
    const { backend, source, metadata, log } = await deletedChat(false);
    const [restored] = metadata.tabsFile.tabs;
    await backend.importScope(
      source,
      {
        tabsFile: { ...metadata.tabsFile, activeTabId: '', tabs: [] },
        archivesFile: {
          ...metadata.archivesFile,
          archived: [{ tab: restored, archivedAt: '2026-10-01', turnCount: 1 }],
        },
      },
      { merge: false, mutationId: 'replace' },
    );
    await log.delegations.append('keep', run, [item('late', 1)]);
    expect(await log.delegations.has('keep', run)).toBe(false);
    await log.delegations.append('restored', run, [item('more', 1)]);
    expect(await log.delegations.read('restored', run)).toHaveLength(2);
  }, 60_000);

  it('is refused for a deleted fork until the chat is forked into it again', async () => {
    const chat = await deletedChat();
    const { backend } = chat;
    await backend.importScope(chat.source, chat.metadata, {
      merge: true,
      mutationId: 'restore',
    });
    const fork = (
      mutationId: string,
      tabMessages: PersistedChatMessage[],
      copy: object = {},
      options: object = {},
    ): Promise<unknown> =>
      backend.transact(
        () => [
          {
            type: 'tab.created',
            tab: {
              id: 'fork',
              title: 'fork',
              createdAt: '2026-10-01',
              messages: tabMessages,
            },
            ...copy,
          },
        ],
        { source: 'import', mutationId, fullTranscript: true, ...options },
      );
    const copy = {
      transcriptSourceChatId: 'restored',
      replaceTranscript: true,
    };
    await fork('first', [message('f0', 'old', 'user')]);
    await remove(backend, 'fork');
    const beforePublish = (): never => {
      throw new Error('stopped');
    };
    await expect(
      fork('stopped', messages, copy, { beforePublish }),
    ).rejects.toThrow('stopped');
    await chat.refusesLateOutput('fork');

    await fork('saved', messages, copy);
    await chat.takesOutput('fork');
    const target = { ...streamed, chatId: 'fork' };
    await expect(backend.childStreamDescriptor(target)).resolves.toMatchObject({
      target,
    });
  }, 60_000);

  it.each([true, false])(
    'opens the fence only after a durable admission (success: %s)',
    async (success): Promise<void> => {
      const store = await journaledChats(2);
      const setup = await ChatDeltaJournalWriter.open(store, DAEMON);
      const saved = structuredClone(setup.indexes());
      const chatId = 'chat-1';
      await edit(
        setup,
        ({ live }): void => {
          live.tabs = live.tabs.filter((tab): boolean => tab.id !== chatId);
          live.activeTabId = 'chat-0';
          Reflect.deleteProperty(live.runtimeByChatId, chatId);
        },
        [{ kind: 'delete', chatId }],
      );
      await setup.checkpoint();
      const fence = chatChildDeleteFence(join(store.directory, 'transcripts'));
      const retired = await fence.retire(chatId);
      const reached = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      const writer = await ChatDeltaJournalWriter.open(store, {
        ...DAEMON,
        onBoundary: async (point): Promise<void> => {
          if (point !== 'record-written') return;
          reached.resolve();
          await held.promise;
          if (!success) throw new Error('admit-sync-failure');
        },
      });
      const next = structuredClone(writer.indexes());
      const expectedRevision = next.live.revision;
      next.live.revision += 1;
      next.archive.revision = next.live.revision;
      next.live.tabs = saved.live.tabs;
      next.live.runtimeByChatId = saved.live.runtimeByChatId;
      next.recovery.mutationIds = [...next.recovery.mutationIds, 'admit'];
      const created = new CreatedArtifacts();
      if (success) created.deferFenceRestore(fence, chatId);
      const admission = await writer.admit({
        next,
        expectedRevision,
        created,
        mutationIds: ['admit'],
        writes: [
          {
            chatId,
            kind: 'replace',
            messages: [message('new', 'again', 'user', 2)],
          },
        ],
      });
      try {
        expect(admission.result.applied).toBe(true);
        await Promise.race([reached.promise, admission.durable]);
        expect(fence.isDeleted(chatId)).toBe(true);
        expect(fence.generation(chatId)).toBe(retired);
      } finally {
        held.resolve();
        if (success) await admission.durable;
        else
          await expect(admission.durable).rejects.toThrow('admit-sync-failure');
      }
      expect(fence.isDeleted(chatId)).toBe(!success);
      expect(fence.generation(chatId)).toBe(retired + Number(success));
    },
    60_000,
  );

  it.each<DeltaJournalBoundary>([
    'record-written',
    'record-synced',
    'checkpoint-publishing-marked',
    'checkpoint-journal-rotated',
  ])(
    'follows what was saved when the app stops at %s',
    async (boundary) => {
      const store = await journaledChats(3);
      const fence = chatChildDeleteFence(join(store.directory, 'transcripts'));
      const [keep, back, gone] = ['chat-0', 'chat-1', 'chat-2'];
      const setup = await ChatDeltaJournalWriter.open(store, DAEMON);
      const saved = structuredClone(setup.indexes());
      const drop =
        (ids: string[]) =>
        (next: Indexes): void => {
          next.live.tabs = next.live.tabs.filter(({ id }) => !ids.includes(id));
          next.live.activeTabId = keep;
          for (const id of ids)
            Reflect.deleteProperty(next.live.runtimeByChatId, id);
        };
      const create = (
        writer: ChatDeltaJournalWriter,
        chatId: string,
      ): Promise<Indexes> =>
        edit(
          writer,
          ({ live }) => {
            live.tabs.push(
              ...saved.live.tabs.filter(({ id }) => id === chatId),
            );
            live.runtimeByChatId[chatId] = saved.live.runtimeByChatId[chatId];
          },
          [
            {
              chatId,
              kind: 'replace',
              messages: [message(`${chatId}-new`, 'again', 'user', 2)],
            },
          ],
        );
      await edit(
        setup,
        drop([back, gone]),
        [back, gone].map((chatId) => ({ chatId, kind: 'delete' })),
      );
      await setup.checkpoint();
      for (const chatId of [back, gone]) await fence.retire(chatId);

      let retired = fence.generation(back);
      const writer = await ChatDeltaJournalWriter.open(
        store,
        crashAt(boundary),
      );
      const work = async (): Promise<void> => {
        await create(writer, gone);
        await edit(writer, drop([gone]), [{ chatId: gone, kind: 'delete' }]);
        await create(writer, back);
        retired = await fence.retire(back);
        await fence.retire(gone);
        await writer.checkpoint();
      };
      const crashed = boundary.startsWith('record')
        ? create(writer, back)
        : work();
      await expect(crashed).rejects.toThrow(`crash at ${boundary}`);
      if (boundary.startsWith('record'))
        expect(fence.isDeleted(back)).toBe(true);
      await fence.retire(keep);
      if (boundary === 'checkpoint-publishing-marked') {
        await expect(
          ChatDeltaJournalWriter.open(
            store,
            crashAt('checkpoint-indexes-published'),
          ),
        ).rejects.toThrow('crash at checkpoint-indexes-published');
        expect(
          (await readDeltaJournal(store.directory, 'scope')).records.length,
        ).toBeGreaterThan(0);
        expect(fence.isDeleted(back)).toBe(false);
        expect(fence.generation(back)).toBe(retired + 1);
        expect(fence.isDeleted(gone)).toBe(true);
        await expect(
          ChatDeltaJournalWriter.open(
            store,
            crashAt('checkpoint-journal-rotated'),
          ),
        ).rejects.toThrow('crash at checkpoint-journal-rotated');
        expect(
          (await readDeltaJournal(store.directory, 'scope')).records,
        ).toEqual([]);
        expect(fence.generation(back)).toBe(retired + 1);
      }

      const recovered = await ChatDeltaJournalWriter.open(store, DAEMON);
      const live = recovered.indexes().live.tabs.map(({ id }) => id);
      expect(live).toContain(back);
      expect(live).not.toContain(gone);
      expect([keep, back, gone].map((id) => fence.isDeleted(id))).toEqual([
        true,
        false,
        true,
      ]);
      expect(fence.generation(back)).toBe(retired + 1);
    },
    60_000,
  );
});
