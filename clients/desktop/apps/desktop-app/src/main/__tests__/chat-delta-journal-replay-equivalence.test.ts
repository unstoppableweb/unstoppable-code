/**
 * Property test: checkpoint + journal replay equals the version 2 state.
 *
 * For each fixed seed, a random sequence of chat commands runs against the
 * real version 2 backend. Every storage transaction it commits is journaled,
 * with the same inputs, in a promoted copy of the starting scope, while
 * checkpoints, restarts and torn tails happen at random points. After every
 * step the replayed state (exact index bytes plus every chat's committed and
 * active rows) must equal the version 2 files; after the final checkpoint
 * every file must be byte-identical.
 *
 * Seeds and iteration counts are fixed and bounded so the suite's time stays
 * flat. Longer randomized runs are on demand only: set
 * `DELTA_JOURNAL_PROPERTY_SEEDS` to a comma-separated list of seeds.
 */
import fs, {
  appendFile,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ChatCoreMutation,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  ChatDeltaJournalIntegrityError,
  DELTA_CHECKPOINT_MARKER_NAME,
  DELTA_CHECKPOINT_STAGED_SUFFIX,
  DELTA_JOURNAL_FILE_NAME,
  encodeDeltaJournalFrame,
} from '../lib/chat-delta-journal/format';
import {
  LIVE_INDEX_SEGMENTS_DIRECTORY,
  LIVE_INDEX_SEGMENT_FORMAT,
  openLiveIndexSegmentLoader,
  readDeltaJournal,
} from '../lib/chat-delta-journal/replay';
import { CheckpointWorkerSession } from '../lib/chat-delta-journal/checkpoint-worker';
import {
  ChatDeltaJournalWriter,
  demoteFromDeltaJournal,
  promoteToDeltaJournal,
  type DeltaJournalBoundary,
  type LiveIndexSegmentationOptions,
} from '../lib/chat-delta-journal/writer';
import {
  type ChatStorageV2,
  assertChatStorageIndexes,
} from '../lib/chat-storage-v2';
import { openReplayedChatScope } from '../lib/chat-delta-journal/reader';
import {
  ChatStateV2Backend,
  type V2MutationOptions,
} from '../services/chat-state-v2-backend';
import type { CanonicalChatState } from '../services/chat-state-reducer';
import {
  TRICKY_TEXT,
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
  v2ScopeState,
} from './helpers/chat-delta-journal-harness';

const STEPS = 28;
const SEEDS = (process.env.DELTA_JOURNAL_PROPERTY_SEEDS ?? '11,23,37,41,59')
  .split(',')
  .map(Number);

interface Command {
  label: string;
  options: Omit<V2MutationOptions, 'source' | 'mutationId'>;
  build: (current: CanonicalChatState) => ChatCoreMutation[];
}

interface Model {
  random: () => number;
  ordinal: number;
  streaming: Map<string, string[]>;
  deleted: string[];
  mutationIds: string[];
}

function next(model: Model, prefix: string): string {
  model.ordinal += 1;
  return `${prefix}${model.ordinal}`;
}

function randomMessage(
  model: Model,
  id: string,
  role: PersistedChatMessage['role'],
): PersistedChatMessage {
  if (role === 'assistant' && model.random() < 0.15)
    return toolMessage(id, `output ${id} 🌲\n`.repeat(5000));
  return message(
    id,
    model.random() < 0.2 ? `${TRICKY_TEXT} ${id}` : `text ${id}`,
    role,
    model.ordinal,
  );
}

function liveTab(
  current: CanonicalChatState,
  chatId: string,
): PersistedChatTab | undefined {
  return current.tabsFile.tabs.find((tab) => tab.id === chatId);
}

/** One random command against the scope's current metadata. */
function chooseCommand(model: Model, metadata: CanonicalChatState): Command {
  const random = model.random;
  const live = metadata.tabsFile.tabs.map((tab) => tab.id);
  const archived = metadata.archivesFile.archived.map((entry) => entry.tab.id);
  const idle = live.filter((id) => !model.streaming.has(id));
  const streaming = live.filter((id) => model.streaming.has(id));
  const roll = random();
  if (roll < 0.1 || live.length === 0) {
    const id =
      model.deleted.length && random() < 0.4
        ? pick(random, model.deleted)
        : next(model, 'c');
    model.deleted = model.deleted.filter((candidate) => candidate !== id);
    const messages = Array.from({ length: Math.floor(random() * 3) }, (_, i) =>
      randomMessage(model, next(model, 'm'), i % 2 ? 'assistant' : 'user'),
    );
    return {
      label: 'create',
      options: { chatIds: [id] },
      build: (): ChatCoreMutation[] => [
        {
          type: 'tab.created',
          tab: { id, title: id, createdAt: '2026-10-01', messages },
        },
      ],
    };
  }
  if (roll < 0.22 && idle.length) {
    const chatId = pick(random, idle);
    const prompt = next(model, 'p');
    model.streaming.set(chatId, []);
    return {
      label: 'start turn',
      options: {},
      build: (): ChatCoreMutation[] => [
        {
          type: 'runtime.patched',
          chatId,
          runtime: {
            status: 'streaming',
            queuedMessageIds: [],
            activeTurn: { userMessageId: prompt, startedAt: 5 },
          },
        },
        {
          type: 'message.upserted',
          chatId,
          message: message(prompt, `prompt ${prompt}`, 'user', model.ordinal),
        },
      ],
    };
  }
  if (roll < 0.42 && streaming.length) {
    const chatId = pick(random, streaming);
    const active = model.streaming.get(chatId) ?? [];
    const id =
      active.length && random() < 0.4 ? pick(random, active) : next(model, 'a');
    if (!active.includes(id)) active.push(id);
    const body = randomMessage(model, id, 'assistant');
    return {
      label: 'stream',
      options: {},
      build: (): ChatCoreMutation[] => [
        { type: 'message.upserted', chatId, message: body },
      ],
    };
  }
  if (roll < 0.5 && streaming.length) {
    const chatId = pick(random, streaming);
    model.streaming.delete(chatId);
    return {
      label: 'end turn',
      options: {},
      build: (): ChatCoreMutation[] => [
        {
          type: 'runtime.patched',
          chatId,
          runtime: { status: 'idle', queuedMessageIds: [] },
        },
      ],
    };
  }
  if (roll < 0.58 && idle.length) {
    const chatId = pick(random, idle);
    const amend = random() < 0.4;
    const fresh = next(model, 'u');
    return {
      label: amend ? 'amend committed' : 'append idle',
      options: { chatIds: [chatId] },
      build: (current): ChatCoreMutation[] => {
        const existing = liveTab(current, chatId)?.messages ?? [];
        const target =
          amend && existing.length ? pick(random, existing) : undefined;
        return [
          {
            type: 'message.upserted',
            chatId,
            message: target
              ? message(target.id, `amended ${fresh}`, target.role, 3)
              : randomMessage(model, fresh, 'assistant'),
          },
        ];
      },
    };
  }
  if (roll < 0.64 && live.length) {
    const chatId = pick(random, live);
    return {
      label: 'remove message',
      options: { chatIds: [chatId] },
      build: (current): ChatCoreMutation[] => {
        const existing = liveTab(current, chatId)?.messages ?? [];
        if (!existing.length) return [];
        const target = pick(random, existing);
        const active = model.streaming.get(chatId);
        if (active)
          model.streaming.set(
            chatId,
            active.filter((id) => id !== target.id),
          );
        return [{ type: 'message.removed', chatId, messageId: target.id }];
      },
    };
  }
  if (roll < 0.7 && live.length) {
    const chatId = pick(random, live);
    const ordinal = next(model, 'r');
    return {
      label: 'metadata with receipt',
      options: {
        commandResult: {
          commandId: `command-${ordinal}`,
          outcome: 'applied',
          entityId: chatId,
        },
      },
      build: (): ChatCoreMutation[] => [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: { title: `title ${ordinal}`, unread: random() < 0.5 },
        },
      ],
    };
  }
  if (roll < 0.78 && live.length > 1) {
    const chatId = pick(random, live);
    const extra =
      random() < 0.3
        ? randomMessage(model, next(model, 'x'), 'assistant')
        : undefined;
    const turnCount = Math.floor(random() * 5);
    model.streaming.delete(chatId);
    return {
      label: 'archive',
      options: { chatIds: [chatId] },
      build: (current): ChatCoreMutation[] => {
        const tab = liveTab(current, chatId);
        if (!tab) return [];
        return [
          { type: 'tab.removed', tabId: chatId },
          {
            type: 'archive.upserted',
            entry: {
              tab: extra ? { ...tab, messages: [...tab.messages, extra] } : tab,
              archivedAt: '2026-10-01',
              turnCount,
            },
          },
        ];
      },
    };
  }
  if (roll < 0.84 && archived.length) {
    const chatId = pick(random, archived);
    return {
      label: 'restore',
      options: { chatIds: [chatId] },
      build: (current): ChatCoreMutation[] => {
        const entry = current.archivesFile.archived.find(
          (candidate) => candidate.tab.id === chatId,
        );
        if (!entry) return [];
        return [
          { type: 'archive.removed', archiveEntryId: chatId, chatId },
          { type: 'tab.created', tab: entry.tab },
          { type: 'tab.active_changed', activeTabId: chatId },
        ];
      },
    };
  }
  if (roll < 0.88 && live.length > 1) {
    const chatId = pick(random, idle.length ? idle : live);
    model.streaming.delete(chatId);
    model.deleted.push(chatId);
    return {
      label: 'delete',
      options: {},
      build: (): ChatCoreMutation[] => [{ type: 'tab.removed', tabId: chatId }],
    };
  }
  if (roll < 0.93 && idle.length) {
    const chatId = pick(random, idle);
    const added = randomMessage(model, next(model, 'n'), 'assistant');
    return {
      label: 'replace messages',
      options: { chatIds: [chatId], fullTranscript: true },
      build: (current): ChatCoreMutation[] => {
        const existing = liveTab(current, chatId)?.messages ?? [];
        const kept = existing.filter(() => random() < 0.7);
        const keptIds = new Set(kept.map((row) => row.id));
        return [
          {
            type: 'messages.replaced',
            chatId,
            messages: [...kept, added],
            removedMessageIds: existing
              .map((row) => row.id)
              .filter((id) => !keptIds.has(id)),
          },
        ];
      },
    };
  }
  if (roll < 0.96 && archived.length) {
    const chatId = pick(random, archived);
    return {
      label: 'archive read state',
      options: {},
      build: (): ChatCoreMutation[] => [
        {
          type: 'archive.read_state_changed',
          archiveEntryId: chatId,
          chatId,
          unread: random() < 0.5,
        },
      ],
    };
  }
  const chatId = pick(random, live);
  return {
    label: 'select chat',
    options: {},
    build: (): ChatCoreMutation[] => [
      { type: 'tab.active_changed', activeTabId: chatId },
    ],
  };
}

async function tearTail(
  random: () => number,
  store: ChatStorageV2,
): Promise<void> {
  const path = join(store.directory, DELTA_JOURNAL_FILE_NAME);
  const journal = await readDeltaJournal(store.directory, 'scope');
  const kind = random();
  if (kind < 0.4) {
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
    await appendFile(
      path,
      frame.subarray(0, 1 + Math.floor(random() * (frame.length - 1))),
    );
  } else if (kind < 0.7)
    await appendFile(path, Buffer.alloc(1 + Math.floor(random() * 300)));
  else
    await appendFile(
      path,
      Buffer.from(
        Array.from({ length: 1 + Math.floor(random() * 300) }, () =>
          Math.floor(random() * 256),
        ),
      ),
    );
}

describe('delta journal replay equivalence', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-delta-journal-property-'));
    // Equivalence, not durability, is under test here (the fault-injection
    // suite owns crash behavior), so skip the full-sync syscall itself.
    const open = fs.open;
    jest.spyOn(fs, 'open').mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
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
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('checks the live publication guard after waiting for the journal file', async () => {
    const v2 = await createV2Scope(join(root, 'v2'), 'scope', [
      { id: 'c0', messages: [message('m0', 'hello', 'user')] },
    ]);
    const journal = await cloneScope(v2, join(root, 'journal'), 'scope');
    await promoteToDeltaJournal(journal);
    const writer = await ChatDeltaJournalWriter.open(journal);
    const backend = new ChatStateV2Backend(v2);
    await backend.load();
    const recorder = recordV2Commits(backend.storage, []);
    const opened = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      await backend.transact(
        () => [
          {
            type: 'tab.metadata_patched',
            tabId: 'c0',
            patch: { planMode: true },
          },
        ],
        { source: 'automation', mutationId: 'guarded-setting' },
      );
      const [commit] = recorder.commits;
      if (!commit) throw new Error('Expected a settings commit.');
      await publishArtifacts(v2, journal);
      const journalPath = join(journal.directory, DELTA_JOURNAL_FILE_NAME);
      const originalSize = (await stat(journalPath)).size;
      const open = jest.mocked(fs.open).getMockImplementation();
      if (!open) throw new Error('Expected the journal file spy.');
      jest.mocked(fs.open).mockImplementation(async (path, flags, mode) => {
        if (path === journalPath && flags === 'r+') {
          opened.resolve();
          await release.promise;
        }
        return open(path, flags, mode);
      });
      let routeCurrent = true;
      const pending = writer.commit({
        ...commit,
        preparePublish: (): Promise<void> =>
          routeCurrent
            ? Promise.resolve()
            : Promise.reject(new Error('The editor changed.')),
      });
      await opened.promise;
      routeCurrent = false;
      release.resolve();
      await expect(pending).rejects.toThrow('The editor changed.');
      expect((await stat(journalPath)).size).toBe(originalSize);
    } finally {
      release.resolve();
      recorder.stop();
    }
  });

  it.each(SEEDS)(
    'checkpoint + replay equals the v2 files for seed %i',
    async (seed) => {
      const random = seededRandom(seed);
      const model: Model = {
        random,
        ordinal: 0,
        streaming: new Map(),
        deleted: [],
        mutationIds: [],
      };
      const v2 = await createV2Scope(join(root, 'v2'), 'scope', [
        {
          id: 'c0',
          messages: [
            message('m0', 'hello', 'user'),
            message('m1', TRICKY_TEXT),
          ],
        },
        { id: 'c1', messages: [message('m2', 'sibling', 'user')] },
      ]);
      const journal = await cloneScope(v2, join(root, 'journal'), 'scope');
      await promoteToDeltaJournal(journal);
      let writer = await ChatDeltaJournalWriter.open(journal);
      const backend = new ChatStateV2Backend(v2);
      await backend.load();
      const recorder = recordV2Commits(backend.storage, []);
      const log: string[] = [];
      let journaled = 0;
      try {
        for (let step = 0; step < STEPS; step += 1) {
          const command = chooseCommand(model, await backend.state());
          const retry = model.mutationIds.length > 0 && random() < 0.05;
          const mutationId = retry
            ? pick(random, model.mutationIds)
            : next(model, 'mutation-');
          if (!retry) model.mutationIds.push(mutationId);
          try {
            await backend.transact(command.build, {
              ...command.options,
              source: 'automation',
              mutationId,
            });
            log.push(command.label);
          } catch (error) {
            log.push(
              `${command.label} rejected: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          for (const commit of recorder.commits.splice(0)) {
            if (
              writer.checkpointRequiredFor(commit.writes.map((w) => w.chatId))
            )
              await writer.checkpoint();
            await publishArtifacts(v2, journal);
            expect((await writer.commit(commit)).applied).toBe(true);
            journaled += 1;
          }
          const event = random();
          if (event < 0.2) {
            await writer.checkpoint();
            log.push('checkpoint');
          } else if (event < 0.32) {
            writer = await ChatDeltaJournalWriter.open(journal);
            log.push('restart');
          } else if (event < 0.42) {
            const size = (
              await stat(join(journal.directory, DELTA_JOURNAL_FILE_NAME))
            ).size;
            await tearTail(random, journal);
            expect(await replayedScopeState(journal)).toEqual(
              await v2ScopeState(v2),
            );
            writer = await ChatDeltaJournalWriter.open(journal);
            expect(
              (await stat(join(journal.directory, DELTA_JOURNAL_FILE_NAME)))
                .size,
            ).toBe(size);
            log.push('torn tail');
          }
          const expected = await v2ScopeState(v2);
          const actual = await replayedScopeState(journal);
          if (JSON.stringify(actual) !== JSON.stringify(expected))
            throw new Error(`Seed ${seed} diverged after: ${log.join(' → ')}`);
          for (const [chatId, chat] of Object.entries(expected.chats)) {
            expect(
              (await writer.committedMessages(chatId)).map((row) =>
                JSON.stringify(row),
              ),
            ).toEqual(chat.committed);
            expect(
              (await writer.activeMessages(chatId)).map((row) =>
                JSON.stringify(row),
              ),
            ).toEqual(chat.active);
          }
        }
        await writer.checkpoint();
        expect(
          await treeDigests(
            journal.directory,
            (path) => journalOnlyFile(path) || readPopulatedCache(path),
          ),
        ).toEqual(await treeDigests(v2.directory, readPopulatedCache));
        expect(await replayedScopeState(journal)).toEqual(
          await v2ScopeState(v2),
        );
        if (process.env.DELTA_JOURNAL_PROPERTY_LOG === '1')
          process.stderr.write(`seed ${seed}: ${log.join(' | ')}\n`);
        // The sequence exercised real transactions, not only rejections.
        expect(journaled).toBeGreaterThanOrEqual(STEPS / 2);
      } finally {
        recorder.stop();
      }
    },
    240_000,
  );
});

async function createMonolithicScopeWithTabs(
  root: string,
  scopeId: string,
  tabCount: number,
  extraTitleBytes = 0,
): Promise<ChatStorageV2> {
  const padding = extraTitleBytes > 0 ? 'x'.repeat(extraTitleBytes) : '';
  const chats = Array.from({ length: tabCount }, (_, index) => ({
    id: `chat-${String(index).padStart(4, '0')}`,
    messages: [message(`m-${index}`, `hello ${index}`, 'user', index + 1)],
  }));
  const store = await createV2Scope(root, scopeId, chats);
  if (extraTitleBytes > 0) {
    const livePath = join(store.directory, 'live-index.json');
    const parsed: unknown = JSON.parse(await readFile(livePath, 'utf8'));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('tabs' in parsed) ||
      !Array.isArray(parsed.tabs) ||
      !('runtimeByChatId' in parsed) ||
      typeof parsed.runtimeByChatId !== 'object' ||
      parsed.runtimeByChatId === null
    ) {
      throw new Error('Expected live index shape');
    }
    const runtimeByChatId: Record<string, unknown> = {};
    for (let i = 0; i < parsed.tabs.length; i += 1) {
      const tab: unknown = parsed.tabs[i];
      if (typeof tab === 'object' && tab !== null && 'id' in tab) {
        const id = String(tab.id);
        Object.assign(tab, { title: `${id}-${padding}` });
        runtimeByChatId[id] = {
          status: 'idle',
          queuedMessageIds: [],
        };
      }
    }
    Object.assign(parsed, { runtimeByChatId });
    await writeFile(livePath, JSON.stringify(parsed));
  }
  return store;
}

describe('segmented live-index and off-thread checkpointing (CAN-9870)', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'chat-delta-journal-segmented-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('loads old monolithic format lazily and migrates into immutable segments on checkpoint', async () => {
    const store = await createMonolithicScopeWithTabs(
      join(root, 'old'),
      'scope',
      16,
    );
    await promoteToDeltaJournal(store);

    // Pre-checkpoint: plain old monolithic live-index.json, no segments dir.
    const rawBefore: unknown = JSON.parse(
      await readFile(join(store.directory, 'live-index.json'), 'utf8'),
    );
    expect(rawBefore).not.toHaveProperty('liveIndexSegments');
    await expect(
      stat(join(store.directory, LIVE_INDEX_SEGMENTS_DIRECTORY)),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    const segmentation: LiveIndexSegmentationOptions = {
      maxActiveTabs: 4,
      maxActiveBytes: 64 * 1024,
      maxArchivedSegmentTabs: 4,
      maxArchivedSegmentBytes: 64 * 1024,
    };
    const writer = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
    });
    expect(writer.indexes().live.tabs).toHaveLength(16);

    const beforeIndexes = writer.indexes();
    const nextIndexes = structuredClone(beforeIndexes);
    nextIndexes.live.revision += 1;
    nextIndexes.archive.revision = nextIndexes.live.revision;
    nextIndexes.live.tabs[0].title = 'updated-hot-tab';
    nextIndexes.recovery.mutationIds = [
      ...nextIndexes.recovery.mutationIds,
      'm-migrate-1',
    ];
    expect(
      (
        await writer.commit({
          expectedRevision: beforeIndexes.live.revision,
          next: nextIndexes,
          writes: [],
          mutationIds: ['m-migrate-1'],
        })
      ).applied,
    ).toBe(true);
    const checkpointed = await writer.checkpoint();
    expect(checkpointed.live.tabs).toHaveLength(16);
    expect(checkpointed.live.tabs[0].title).toBe('updated-hot-tab');

    // On disk: live-index.json is now segmented and bounded, with archived
    // segment files under live-index-segments/.
    const rawAfter: unknown = JSON.parse(
      await readFile(join(store.directory, 'live-index.json'), 'utf8'),
    );
    expect(rawAfter).toMatchObject({
      version: 3,
      revision: nextIndexes.live.revision,
      liveIndexSegments: {
        format: LIVE_INDEX_SEGMENT_FORMAT,
      },
    });
    if (
      typeof rawAfter === 'object' &&
      rawAfter !== null &&
      'tabs' in rawAfter &&
      Array.isArray(rawAfter.tabs)
    ) {
      expect(rawAfter.tabs.length).toBeLessThanOrEqual(4);
    }

    // Lazy loader reads zero archived segments until a cold tab is requested,
    // and then loads only the single segment owning that tab.
    const loader = await openLiveIndexSegmentLoader(store.directory, 'scope');
    expect(loader.isSegmented).toBe(true);
    expect(loader.segmentDescriptors.length).toBeGreaterThanOrEqual(3);
    expect(loader.loadedSegmentIds()).toEqual([]);

    const coldSegment = loader.segmentDescriptors[0];
    const coldTabId = coldSegment.tabIds[0];
    const loadedColdTab = await loader.getTab(coldTabId);
    expect(loadedColdTab?.id).toBe(coldTabId);
    expect(loader.loadedSegmentIds()).toEqual([coldSegment.id]);

    // Fresh writer, replay helper, and ChatStorageV2.indexes() all reconstruct
    // the exact canonical indexes in original tab order.
    const reopened = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
    });
    expect(JSON.stringify(reopened.indexes())).toBe(
      JSON.stringify(checkpointed),
    );
    const replayed = await openReplayedChatScope(
      { directory: store.directory, scopeId: 'scope' },
      assertChatStorageIndexes,
    );
    try {
      expect(JSON.stringify(replayed.indexes)).toBe(
        JSON.stringify(checkpointed),
      );
    } finally {
      await replayed.dispose();
    }
    expect(JSON.stringify(await store.indexes())).toBe(
      JSON.stringify(checkpointed),
    );
  });

  it('rolls over segments, preserves immutability on hot writes, compacts dead segments, and demotes cleanly', async () => {
    const store = await createMonolithicScopeWithTabs(
      join(root, 'rollover'),
      'scope',
      12,
    );
    await promoteToDeltaJournal(store);
    const segmentation: LiveIndexSegmentationOptions = {
      maxActiveTabs: 3,
      maxActiveBytes: 64 * 1024,
      maxArchivedSegmentTabs: 3,
      maxArchivedSegmentBytes: 64 * 1024,
    };
    const writer = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
    });

    const commitLiveMutation = async (
      mutationId: string,
      mutate: (next: ReturnType<ChatDeltaJournalWriter['indexes']>) => void,
    ): Promise<void> => {
      const current = writer.indexes();
      const next = structuredClone(current);
      next.live.revision += 1;
      next.archive.revision = next.live.revision;
      next.recovery.mutationIds = [...next.recovery.mutationIds, mutationId];
      mutate(next);
      expect(
        (
          await writer.commit({
            expectedRevision: current.live.revision,
            next,
            writes: [],
            mutationIds: [mutationId],
          })
        ).applied,
      ).toBe(true);
    };

    // Checkpoint 1: triggers initial segment rollover.
    await commitLiveMutation('r-1', (next) => {
      next.live.tabs[0].title = 'active-v1';
    });
    await writer.checkpoint();

    const segmentsDir = join(store.directory, LIVE_INDEX_SEGMENTS_DIRECTORY);
    const segFilesAfter1 = (await readdir(segmentsDir)).sort();
    expect(segFilesAfter1.length).toBeGreaterThanOrEqual(3);
    const segStatsBefore = new Map(
      await Promise.all(
        segFilesAfter1.map(async (name) => {
          const info = await stat(join(segmentsDir, name), { bigint: true });
          return [name, `${info.ino}:${info.mtimeNs}:${info.size}`] as const;
        }),
      ),
    );

    // Checkpoint 2: update ONLY the hot active tab; immutable archived segments
    // must NOT be rewritten on disk.
    await commitLiveMutation('r-2', (next) => {
      next.live.tabs[0].title = 'active-v2';
    });
    await writer.checkpoint();

    const segFilesAfter2 = (await readdir(segmentsDir)).sort();
    expect(segFilesAfter2).toEqual(segFilesAfter1);
    for (const name of segFilesAfter2) {
      const info = await stat(join(segmentsDir, name), { bigint: true });
      expect(`${info.ino}:${info.mtimeNs}:${info.size}`).toBe(
        segStatsBefore.get(name),
      );
    }

    // Checkpoint 3: mutate every tab in the first archived segment so that
    // segment becomes 100% superseded and is pruned after publication.
    const loader = await openLiveIndexSegmentLoader(store.directory, 'scope');
    const doomedSegment = loader.segmentDescriptors[0];
    const doomedIds = new Set(doomedSegment.tabIds);
    await commitLiveMutation('r-3', (next) => {
      for (const tab of next.live.tabs) {
        if (doomedIds.has(tab.id)) tab.title = `promoted-${tab.id}`;
      }
    });
    const afterCompaction = await writer.checkpoint();
    const segFilesAfter3 = await readdir(segmentsDir);
    expect(segFilesAfter3).not.toContain(`${doomedSegment.id}.json`);
    for (const tab of afterCompaction.live.tabs) {
      if (doomedIds.has(tab.id)) expect(tab.title).toBe(`promoted-${tab.id}`);
    }

    // Demotion back to v2 restores plain monolithic live-index.json and removes
    // live-index-segments/.
    expect(await demoteFromDeltaJournal(store, { writer })).toBe(true);
    const demotedLive: unknown = JSON.parse(
      await readFile(join(store.directory, 'live-index.json'), 'utf8'),
    );
    expect(demotedLive).not.toHaveProperty('liveIndexSegments');
    await expect(stat(segmentsDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(JSON.stringify(await store.indexes())).toBe(
      JSON.stringify(afterCompaction),
    );
  });

  it.each<DeltaJournalBoundary>([
    'checkpoint-transcripts-applied',
    'checkpoint-live-segments-written',
    'checkpoint-metadata-staged',
    'checkpoint-publishing-marked',
    'checkpoint-indexes-published',
    'checkpoint-journal-rotated',
  ])(
    'recovers cleanly from a crash at %s during a segmented checkpoint',
    async (crashBoundary) => {
      const store = await createMonolithicScopeWithTabs(
        join(root, `crash-${crashBoundary}`),
        'scope',
        12,
      );
      await promoteToDeltaJournal(store);
      const segmentation: LiveIndexSegmentationOptions = {
        maxActiveTabs: 3,
        maxArchivedSegmentTabs: 3,
      };
      const crashingWriter = await ChatDeltaJournalWriter.open(store, {
        liveIndexSegmentation: segmentation,
        onBoundary: (point) =>
          point === crashBoundary
            ? Promise.reject(new Error(`Simulated crash at ${point}`))
            : Promise.resolve(),
      });

      const current = crashingWriter.indexes();
      const expected = structuredClone(current);
      expected.live.revision += 1;
      expected.archive.revision = expected.live.revision;
      expected.live.tabs[0].title = `survived-${crashBoundary}`;
      expected.live.tabs[5].title = `archived-survived-${crashBoundary}`;
      expected.recovery.mutationIds = [
        ...expected.recovery.mutationIds,
        `mut-${crashBoundary}`,
      ];
      expect(
        (
          await crashingWriter.commit({
            expectedRevision: current.live.revision,
            next: expected,
            writes: [],
            mutationIds: [`mut-${crashBoundary}`],
          })
        ).applied,
      ).toBe(true);

      await expect(crashingWriter.checkpoint()).rejects.toThrow(
        `Simulated crash at ${crashBoundary}`,
      );
      expect(crashingWriter.isOpen()).toBe(false);

      // Reopen recovers either by resuming the publishing checkpoint or
      // replaying the journal from the prior checkpoint.
      const recovered = await ChatDeltaJournalWriter.open(store, {
        liveIndexSegmentation: segmentation,
      });
      expect(recovered.revision).toBe(expected.live.revision);
      expect(recovered.indexes().live.tabs[0].title).toBe(
        `survived-${crashBoundary}`,
      );
      expect(recovered.indexes().live.tabs[5].title).toBe(
        `archived-survived-${crashBoundary}`,
      );
      expect(JSON.stringify(recovered.indexes())).toBe(
        JSON.stringify(expected),
      );
      await recovered.checkpoint();

      // No leftover marker or staged checkpoint files remain.
      await expect(
        stat(join(store.directory, DELTA_CHECKPOINT_MARKER_NAME)),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(
        stat(
          join(
            store.directory,
            `live-index.json${DELTA_CHECKPOINT_STAGED_SUFFIX}`,
          ),
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('recovers from missing marker / partial staged checkpoint files by journal replay and fails closed on corrupt segments', async () => {
    const store = await createMonolithicScopeWithTabs(
      join(root, 'partial-recovery'),
      'scope',
      10,
    );
    await promoteToDeltaJournal(store);
    const segmentation: LiveIndexSegmentationOptions = {
      maxActiveTabs: 3,
      maxArchivedSegmentTabs: 3,
    };

    // Establish an initial segmented checkpoint.
    let writer = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
    });
    const commitStep = async (
      w: ChatDeltaJournalWriter,
      mutationId: string,
      title: string,
    ): Promise<ReturnType<ChatDeltaJournalWriter['indexes']>> => {
      const current = w.indexes();
      const next = structuredClone(current);
      next.live.revision += 1;
      next.archive.revision = next.live.revision;
      next.live.tabs[0].title = title;
      next.recovery.mutationIds = [...next.recovery.mutationIds, mutationId];
      expect(
        (
          await w.commit({
            expectedRevision: current.live.revision,
            next,
            writes: [],
            mutationIds: [mutationId],
          })
        ).applied,
      ).toBe(true);
      return next;
    };

    await commitStep(writer, 'p-1', 'step-1');
    await writer.checkpoint();

    // Commit step 2 (durable in delta-journal.log) without checkpointing, then
    // plant truncated staged checkpoint files and a stale segment `.tmp` file
    // with no checkpoint marker (simulating crash mid-staging).
    const expectedAfter2 = await commitStep(writer, 'p-2', 'step-2-replayed');
    await writeFile(
      join(store.directory, `live-index.json${DELTA_CHECKPOINT_STAGED_SUFFIX}`),
      '{"version":2,"truncated',
    );
    const staleTempSegment = join(
      store.directory,
      LIVE_INDEX_SEGMENTS_DIRECTORY,
      'seg-000099-0123456789abcdef.json.11111111-2222-3333-4444-555555555555.tmp',
    );
    await writeFile(staleTempSegment, '{"partial');

    writer = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
    });
    expect(JSON.stringify(writer.indexes())).toBe(
      JSON.stringify(expectedAfter2),
    );
    await expect(stat(staleTempSegment)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      stat(
        join(
          store.directory,
          `live-index.json${DELTA_CHECKPOINT_STAGED_SUFFIX}`,
        ),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Also simulate a mid-rename crash: stage publishing checkpoint, crash at
    // `checkpoint-publishing-marked`, manually rename ONLY `live-index.json`,
    // and verify recovery finishes renaming archive + recovery indexes.
    const midRenameWriter = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
      onBoundary: (point) =>
        point === 'checkpoint-publishing-marked'
          ? Promise.reject(new Error('Crash mid-publish'))
          : Promise.resolve(),
    });
    const expectedAfter3 = await commitStep(
      midRenameWriter,
      'p-3',
      'step-3-mid-rename',
    );
    await expect(midRenameWriter.checkpoint()).rejects.toThrow(
      'Crash mid-publish',
    );
    await rename(
      join(store.directory, `live-index.json${DELTA_CHECKPOINT_STAGED_SUFFIX}`),
      join(store.directory, 'live-index.json'),
    );
    const recoveredMidRename = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
    });
    expect(JSON.stringify(recoveredMidRename.indexes())).toBe(
      JSON.stringify(expectedAfter3),
    );

    // Corrupt a referenced archived segment on disk -> must fail closed with
    // ChatDeltaJournalIntegrityError (never silently drop tabs).
    const loader = await openLiveIndexSegmentLoader(store.directory, 'scope');
    const firstSeg = loader.segmentDescriptors[0];
    await writeFile(
      join(
        store.directory,
        LIVE_INDEX_SEGMENTS_DIRECTORY,
        `${firstSeg.id}.json`,
      ),
      'corrupted-segment-bytes',
    );
    await expect(ChatDeltaJournalWriter.open(store)).rejects.toBeInstanceOf(
      ChatDeltaJournalIntegrityError,
    );
  });

  it('maintains replay equivalence under randomized commands with aggressive segment rollover', async () => {
    const random = seededRandom(9870);
    const model: Model = {
      random,
      ordinal: 0,
      streaming: new Map(),
      deleted: [],
      mutationIds: [],
    };
    const initialChats = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      messages: [message(`init-m${i}`, `hello ${i}`, 'user', i + 1)],
    }));
    const v2 = await createV2Scope(
      join(root, 'prop-v2'),
      'scope',
      initialChats,
    );
    const journal = await cloneScope(v2, join(root, 'prop-journal'), 'scope');
    await promoteToDeltaJournal(journal);
    const segmentation: LiveIndexSegmentationOptions = {
      maxActiveTabs: 3,
      maxArchivedSegmentTabs: 3,
    };
    let writer = await ChatDeltaJournalWriter.open(journal, {
      liveIndexSegmentation: segmentation,
    });
    const backend = new ChatStateV2Backend(v2);
    await backend.load();
    const recorder = recordV2Commits(backend.storage, []);
    try {
      for (let step = 0; step < 20; step += 1) {
        const command = chooseCommand(model, await backend.state());
        const mutationId = next(model, 'seg-mut-');
        try {
          await backend.transact(command.build, {
            ...command.options,
            source: 'automation',
            mutationId,
          });
        } catch {
          // Rejected mutations are valid in the property sequence.
        }
        for (const commit of recorder.commits.splice(0)) {
          if (writer.checkpointRequiredFor(commit.writes.map((w) => w.chatId)))
            await writer.checkpoint();
          await publishArtifacts(v2, journal);
          expect((await writer.commit(commit)).applied).toBe(true);
        }
        if (step % 4 === 0) await writer.checkpoint();
        if (step % 7 === 0)
          writer = await ChatDeltaJournalWriter.open(journal, {
            liveIndexSegmentation: segmentation,
          });
        expect(await replayedScopeState(journal)).toEqual(
          await v2ScopeState(v2),
        );
      }
      await writer.checkpoint();
      expect(await replayedScopeState(journal)).toEqual(await v2ScopeState(v2));
    } finally {
      recorder.stop();
    }
  }, 120_000);

  it('preserves a large index across off-thread migration, hot checkpoints and restart', async () => {
    // Synthesize a ~10 MB monolithic live-index.json (500 tabs * ~20 KiB each).
    const store = await createMonolithicScopeWithTabs(
      join(root, 'large-index'),
      'scope',
      500,
      20_000,
    );
    await promoteToDeltaJournal(store);

    const originalSize = (await stat(join(store.directory, 'live-index.json')))
      .size;
    expect(originalSize).toBeGreaterThan(9 * 1024 * 1024);

    const writer = await ChatDeltaJournalWriter.open(store);

    // Commit 1: lazy migration of the ~10 MB monolithic index into immutable
    // segments off-thread.
    const current1 = writer.indexes();
    const next1 = structuredClone(current1);
    next1.live.revision += 1;
    next1.archive.revision = next1.live.revision;
    next1.live.tabs[0].title = 'hot-tab-after-migration';
    next1.recovery.mutationIds = [...next1.recovery.mutationIds, 'large-1'];
    expect(
      (
        await writer.commit({
          expectedRevision: current1.live.revision,
          next: next1,
          writes: [],
          mutationIds: ['large-1'],
        })
      ).applied,
    ).toBe(true);

    // The migration must really run on the worker: a silent in-process
    // fallback would still produce identical files.
    const segmentSpy = jest.spyOn(
      CheckpointWorkerSession.prototype,
      'writeArchivedSegment',
    );
    const indexSpy = jest.spyOn(
      CheckpointWorkerSession.prototype,
      'writeStagedIndex',
    );
    const migration = await writer.checkpoint();
    expect(segmentSpy).toHaveBeenCalled();
    expect(indexSpy).toHaveBeenCalledTimes(3);
    for (const result of [
      ...segmentSpy.mock.results,
      ...indexSpy.mock.results,
    ]) {
      expect(result.type).toBe('return');
      await expect(result.value).resolves.toBeDefined();
    }
    expect(migration.live.tabs).toHaveLength(500);
    // Active live-index.json shrank dramatically (< 2 MiB vs > 9 MiB).
    const migratedLiveSize = (
      await stat(join(store.directory, 'live-index.json'))
    ).size;
    expect(migratedLiveSize).toBeLessThan(2 * 1024 * 1024);

    // Record archived segment file stats before the hot-path checkpoint.
    const segmentsDir = join(store.directory, LIVE_INDEX_SEGMENTS_DIRECTORY);
    const segmentFiles = (await readdir(segmentsDir)).sort();
    expect(segmentFiles.length).toBeGreaterThanOrEqual(5);
    const beforeMtimes = new Map(
      await Promise.all(
        segmentFiles.map(
          async (name): Promise<readonly [string, bigint]> => [
            name,
            (await stat(join(segmentsDir, name), { bigint: true })).mtimeNs,
          ],
        ),
      ),
    );

    // Commit 2: hot-path update of 1 active tab; checkpoint must rewrite only
    // the bounded active segment off-thread without blocking the event loop.
    const current2 = writer.indexes();
    const next2 = {
      live: {
        ...current2.live,
        revision: current2.live.revision + 1,
        tabs: current2.live.tabs.map((tab, i) =>
          i === 0 ? { ...tab, title: 'hot-tab-steady-state' } : tab,
        ),
      },
      archive: { ...current2.archive, revision: current2.live.revision + 1 },
      recovery: {
        ...current2.recovery,
        mutationIds: [...current2.recovery.mutationIds, 'large-2'],
      },
    };
    expect(
      (
        await writer.commit({
          expectedRevision: current2.live.revision,
          next: next2,
          writes: [],
          mutationIds: ['large-2'],
        })
      ).applied,
    ).toBe(true);

    await writer.checkpoint();

    // No archived segment file was rewritten during the hot-path checkpoint.
    expect((await readdir(segmentsDir)).sort()).toEqual(segmentFiles);
    for (const name of segmentFiles) {
      const mtime = (await stat(join(segmentsDir, name), { bigint: true }))
        .mtimeNs;
      expect(mtime).toBe(beforeMtimes.get(name));
    }

    // Reopen verifies full durability and exact state.
    const reopened = await ChatDeltaJournalWriter.open(store);
    expect(reopened.indexes().live.tabs).toHaveLength(500);
    expect(reopened.indexes().live.tabs[0].title).toBe('hot-tab-steady-state');
  }, 60_000);

  it('falls back to in-process staging when the checkpoint worker fails', async () => {
    const store = await createMonolithicScopeWithTabs(
      join(root, 'worker-fallback'),
      'scope',
      40,
      2_000,
    );
    await promoteToDeltaJournal(store);
    const writer = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: { maxActiveTabs: 4, maxArchivedSegmentTabs: 4 },
    });
    jest
      .spyOn(CheckpointWorkerSession.prototype, 'writeArchivedSegment')
      .mockRejectedValue(new Error('worker heap limit'));
    jest
      .spyOn(CheckpointWorkerSession.prototype, 'writeStagedIndex')
      .mockRejectedValue(new Error('worker heap limit'));

    const current = writer.indexes();
    const next = structuredClone(current);
    next.live.revision += 1;
    next.archive.revision = next.live.revision;
    next.live.tabs[0].title = 'after-worker-failure';
    next.recovery.mutationIds = [...next.recovery.mutationIds, 'fallback-1'];
    expect(
      (
        await writer.commit({
          expectedRevision: current.live.revision,
          next,
          writes: [],
          mutationIds: ['fallback-1'],
        })
      ).applied,
    ).toBe(true);

    // The checkpoint succeeds and the writer is not poisoned.
    await expect(writer.checkpoint()).resolves.toBeDefined();
    expect(
      (await readdir(join(store.directory, LIVE_INDEX_SEGMENTS_DIRECTORY)))
        .length,
    ).toBeGreaterThan(0);
    const reopened = await ChatDeltaJournalWriter.open(store);
    expect(reopened.indexes().live.tabs).toHaveLength(40);
    expect(reopened.indexes().live.tabs[0].title).toBe('after-worker-failure');
  }, 60_000);

  it('rolls a runtime-only change on an archived tab out of the active segment', async () => {
    const store = await createMonolithicScopeWithTabs(
      join(root, 'runtime-only'),
      'scope',
      12,
      1_000,
    );
    await promoteToDeltaJournal(store);
    const segmentation: LiveIndexSegmentationOptions = {
      maxActiveTabs: 3,
      maxArchivedSegmentTabs: 3,
      maxActiveBytes: 8 * 1024,
    };
    const writer = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
      offThreadCheckpoint: false,
    });
    // A checkpoint with no journal records is a no-op, so commit a change to
    // the newest tab first; the migration then archives the older tabs.
    const seed = writer.indexes();
    const seeded = structuredClone(seed);
    seeded.live.revision += 1;
    seeded.archive.revision = seeded.live.revision;
    seeded.live.tabs[seeded.live.tabs.length - 1].title = 'newest-tab';
    seeded.recovery.mutationIds = [...seeded.recovery.mutationIds, 'seed-1'];
    expect(
      (
        await writer.commit({
          expectedRevision: seed.live.revision,
          next: seeded,
          writes: [],
          mutationIds: ['seed-1'],
        })
      ).applied,
    ).toBe(true);
    await writer.checkpoint();

    const current = writer.indexes();
    const hotId = current.live.tabs[current.live.tabs.length - 1].id;
    const activeIds = async (): Promise<string[]> => {
      const raw: unknown = JSON.parse(
        await readFile(join(store.directory, 'live-index.json'), 'utf8'),
      );
      if (
        typeof raw !== 'object' ||
        raw === null ||
        !('tabs' in raw) ||
        !Array.isArray(raw.tabs)
      )
        throw new Error('Expected live index shape');
      return raw.tabs.map((tab: { id: string }) => tab.id);
    };
    // The precondition: the tab is archived, so the next change is runtime-only.
    const activeBefore = await activeIds();
    const coldId = current.live.tabs.find(
      (tab) => !activeBefore.includes(tab.id),
    )?.id;
    if (coldId === undefined) throw new Error('Expected an archived tab');
    expect(Object.keys(current.live.runtimeByChatId)).toContain(coldId);
    const next = structuredClone(current);
    next.live.revision += 1;
    next.archive.revision = next.live.revision;
    next.live.runtimeByChatId[coldId] = {
      ...next.live.runtimeByChatId[coldId],
      queuedMessageIds: Array.from({ length: 2_000 }, (_, i) => `q-${i}`),
    };
    next.recovery.mutationIds = [...next.recovery.mutationIds, 'runtime-1'];
    expect(
      (
        await writer.commit({
          expectedRevision: current.live.revision,
          next,
          writes: [],
          mutationIds: ['runtime-1'],
        })
      ).applied,
    ).toBe(true);
    await writer.checkpoint();

    // The ~20 KiB runtime entry is archived, not kept in live-index.json.
    const activeSize = (await stat(join(store.directory, 'live-index.json')))
      .size;
    expect(activeSize).toBeLessThan(16 * 1024);
    const reopened = await ChatDeltaJournalWriter.open(store, {
      liveIndexSegmentation: segmentation,
    });
    expect(reopened.indexes().live.runtimeByChatId[coldId]).toEqual(
      next.live.runtimeByChatId[coldId],
    );
    expect(reopened.indexes().live.tabs.map((tab) => tab.id)).toContain(hotId);
    expect(await activeIds()).not.toContain(coldId);
  }, 60_000);
});
