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
import { existsSync } from 'node:fs';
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
import type { DelegationChildRow } from '@canopy/agent-transcript';
import { DELEGATION_TRANSCRIPT_CHAT_LOG } from '@canopy/protocol/delegation';
import type {
  ChatCoreMutation,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { chatChildDeleteFence } from '../lib/chat-child-delete-fence';
import { CreatedArtifacts } from '../lib/chat-transcript-artifacts';
import { ChatTranscriptLog } from '../lib/chat-transcript-log';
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
  scopeSource,
  seededRandom,
  toolMessage,
  treeDigests,
  v2ScopeState,
} from './helpers/chat-delta-journal-harness';
import { format4Scope } from './helpers/chat-format4-scope';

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

describe('CAN-9908 childDeleteFence restore on transaction publication and recovery', () => {
  let root = '';

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'canopy-fence-recovery-'));
  });

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = '';
  });

  function childRow(
    delegationId: string,
    sequence: number,
    text: string,
  ): DelegationChildRow {
    return {
      ...message(`${delegationId}-item-${sequence}`, text),
      parentBlockId: `agent-${delegationId}`,
      delegationSequence: sequence,
      itemRevision: 0,
      final: true,
    };
  }

  async function buildSource(
    scopeId: string,
    chats: Array<{ id: string; text: string }>,
  ): Promise<{
    store: ChatStorageV2;
    tabsFile: Awaited<ReturnType<ChatStateV2Backend['state']>>['tabsFile'];
    archivesFile: Awaited<
      ReturnType<ChatStateV2Backend['state']>
    >['archivesFile'];
  }> {
    const store = await createV2Scope(
      join(root, 'sources'),
      scopeId,
      chats.map((chat) => ({
        id: chat.id,
        messages: [message(`${chat.id}-m1`, chat.text, 'user')],
      })),
    );
    const reader = new ChatStateV2Backend(store);
    try {
      const state = await reader.state();
      return {
        store,
        tabsFile: state.tabsFile,
        archivesFile: state.archivesFile,
      };
    } finally {
      await reader.disposeArtifactMaintenance();
    }
  }

  it.each(['journal', 'transcripts'] as const)(
    're-opens the fence only after in-process recovery completes from a %s failure and stays open across same-mutation-ID replay',
    async (failPoint) => {
      const { store, backend } = await format4Scope(
        join(root, `target-${failPoint}`),
        'scope',
        scopeSource([
          { id: 'keep', messages: [message('k1', 'Keep', 'user')] },
          { id: 'restored', messages: [message('r1', 'Restored', 'user')] },
        ]),
      );
      const source = await buildSource(`src-${failPoint}`, [
        { id: 'restored', text: 'Restored' },
      ]);
      const fence = chatChildDeleteFence(join(store.directory, 'transcripts'));
      try {
        await backend.transact(
          () => [{ type: 'tab.removed', tabId: 'restored' }],
          { source: 'provider', mutationId: 'del-1' },
        );
        await backend.flush();
      } finally {
        backend.releaseJournal();
        await backend.disposeArtifactMaintenance();
      }
      expect(fence.isDeleted('restored')).toBe(true);
      const keepGenBefore = fence.generation('keep');

      const failing = new ChatStateV2Backend(store, {
        deltaJournal: {},
        enableFormat4: true,
        testHooks: {
          storageCheckpoint: (point): Promise<void> =>
            point === failPoint
              ? Promise.reject(new Error(`injected-${failPoint}-failure`))
              : Promise.resolve(),
        },
      });
      try {
        await expect(
          failing.importScope(
            source.store,
            { tabsFile: source.tabsFile, archivesFile: source.archivesFile },
            { merge: true, mutationId: 'restore-m1' },
          ),
        ).rejects.toThrow(`injected-${failPoint}-failure`);
      } finally {
        failing.releaseJournal();
        await failing.disposeArtifactMaintenance();
      }
      // Indexes have not published yet; fence must remain closed until recovery.
      expect(fence.isDeleted('restored')).toBe(true);

      const recovered = new ChatStateV2Backend(store, {
        deltaJournal: {},
        enableFormat4: true,
      });
      try {
        const state = await recovered.state();
        expect(state.tabsFile.tabs.map((tab) => tab.id)).toContain('restored');
        expect(fence.isDeleted('restored')).toBe(false);
        expect(fence.generation('keep')).toBe(keepGenBefore);

        const replay = await recovered.importScope(
          source.store,
          { tabsFile: source.tabsFile, archivesFile: source.archivesFile },
          { merge: true, mutationId: 'restore-m1' },
        );
        expect(replay.applied).toBe(false);
        expect(fence.isDeleted('restored')).toBe(false);

        const target = {
          kind: 'delegation' as const,
          chatId: 'restored',
          delegationId: `after-${failPoint}`,
          runGeneration: 1,
        };
        await recovered.registerTranscriptStream(target);
        const row = childRow(target.delegationId, 1, 'Recovered child');
        await recovered.commitChildStream(target, 'child-m1', [row]);
        const descriptor = await recovered.childStreamDescriptor(target);
        if (!descriptor) throw new Error('Expected child stream descriptor');
        expect(
          await recovered.childStreamMessage(
            target,
            row.id,
            descriptor.streamRevision,
          ),
        ).toEqual(row);

        const legacyRun = { delegationId: 'legacy-1', runGeneration: 1 };
        const legacyItem = {
          id: 'legacy-item-1',
          sequence: 0,
          occurredAt: 1,
          type: 'text',
          text: 'Legacy after recovery',
        } as const;
        await recovered.storage.transcripts.delegations.append(
          'restored',
          legacyRun,
          [legacyItem],
        );
        expect(
          await recovered.storage.transcripts.delegations.read(
            'restored',
            legacyRun,
          ),
        ).toEqual([legacyItem]);

        await recovered.transact(
          () => [{ type: 'tab.removed', tabId: 'restored' }],
          { source: 'provider', mutationId: 'del-2' },
        );
        await recovered.flush();
        expect(fence.isDeleted('restored')).toBe(true);
      } finally {
        recovered.releaseJournal();
        await recovered.disposeArtifactMaintenance();
      }
    },
    30_000,
  );

  it('re-opens on index publication before an indexes-checkpoint failure without double-bumping generation on recovery', async () => {
    const store = await createV2Scope(join(root, 'target-indexes'), 'scope', [
      { id: 'keep', messages: [message('k1', 'Keep', 'user')] },
      { id: 'restored', messages: [message('r1', 'Restored', 'user')] },
    ]);
    const source = await buildSource('src-indexes', [
      { id: 'restored', text: 'Restored' },
    ]);
    const initial = new ChatStateV2Backend(store);
    try {
      await initial.transact(
        () => [{ type: 'tab.removed', tabId: 'restored' }],
        { source: 'provider', mutationId: 'del-idx' },
      );
    } finally {
      await initial.disposeArtifactMaintenance();
    }
    const fence = chatChildDeleteFence(join(store.directory, 'transcripts'));
    expect(fence.isDeleted('restored')).toBe(true);

    const failing = new ChatStateV2Backend(store, {
      testHooks: {
        storageCheckpoint: (point): Promise<void> =>
          point === 'indexes'
            ? Promise.reject(new Error('injected-indexes-failure'))
            : Promise.resolve(),
      },
    });
    try {
      await expect(
        failing.importScope(
          source.store,
          { tabsFile: source.tabsFile, archivesFile: source.archivesFile },
          { merge: true, mutationId: 'restore-idx-m1' },
        ),
      ).rejects.toThrow('injected-indexes-failure');
    } finally {
      await failing.disposeArtifactMaintenance();
    }
    expect(fence.isDeleted('restored')).toBe(false);
    const genAfterPublish = fence.generation('restored');

    const recovered = new ChatStateV2Backend(store);
    try {
      await recovered.state();
      expect(fence.isDeleted('restored')).toBe(false);
      expect(fence.generation('restored')).toBe(genAfterPublish);
      const replay = await recovered.importScope(
        source.store,
        { tabsFile: source.tabsFile, archivesFile: source.archivesFile },
        { merge: true, mutationId: 'restore-idx-m1' },
      );
      expect(replay.applied).toBe(false);
      expect(fence.isDeleted('restored')).toBe(false);
    } finally {
      await recovered.disposeArtifactMaintenance();
    }
  }, 30_000);

  it('keeps fence closed on pre-publication failures and restores live+archived chats in non-merge replace without bumping open parents', async () => {
    const store = await createV2Scope(join(root, 'target-replace'), 'scope', [
      { id: 'replaced', messages: [] },
      { id: 'stay', messages: [] },
      { id: 'restored', messages: [message('r1', 'Restored', 'user')] },
      { id: 'archived', messages: [message('a1', 'Archived', 'user')] },
    ]);
    const source = await buildSource('src-replace', [
      { id: 'stay', text: 'Stay' },
      { id: 'restored', text: 'Restored' },
      { id: 'archived', text: 'Archived' },
    ]);
    const archivedTab = source.tabsFile.tabs.find(
      (tab) => tab.id === 'archived',
    );
    if (!archivedTab) throw new Error('Expected archived tab');
    const importMetadata = {
      tabsFile: {
        ...source.tabsFile,
        activeTabId: 'restored',
        tabs: source.tabsFile.tabs.filter((tab) => tab.id !== 'archived'),
      },
      archivesFile: {
        ...source.archivesFile,
        archived: [
          { tab: archivedTab, archivedAt: '2026-10-01', turnCount: 1 },
        ],
      },
    };
    let failPrepared = false;
    const backend = new ChatStateV2Backend(store, {
      testHooks: {
        storageCheckpoint: (point): Promise<void> =>
          failPrepared && point === 'prepared'
            ? Promise.reject(new Error('injected-prepared-failure'))
            : Promise.resolve(),
      },
    });
    const fence = chatChildDeleteFence(join(store.directory, 'transcripts'));
    try {
      await backend.transact(
        () => [
          { type: 'tab.removed', tabId: 'restored' },
          { type: 'tab.removed', tabId: 'archived' },
        ],
        { source: 'provider', mutationId: 'del-both' },
      );
      expect(fence.isDeleted('restored')).toBe(true);
      expect(fence.isDeleted('archived')).toBe(true);
      const stayGenBefore = fence.generation('stay');

      await expect(
        backend.importScope(source.store, importMetadata, {
          merge: false,
          mutationId: 'abort-before-publish',
          beforePublish: (): void => {
            throw new Error('abort-before-publish');
          },
        }),
      ).rejects.toThrow('abort-before-publish');
      expect(fence.isDeleted('restored')).toBe(true);
      expect(fence.isDeleted('archived')).toBe(true);

      failPrepared = true;
      await expect(
        backend.importScope(source.store, importMetadata, {
          merge: false,
          mutationId: 'abort-prepared',
        }),
      ).rejects.toThrow('injected-prepared-failure');
      failPrepared = false;
      expect(fence.isDeleted('restored')).toBe(true);
      expect(fence.isDeleted('archived')).toBe(true);

      await backend.importScope(source.store, importMetadata, {
        merge: false,
        mutationId: 'replace-ok',
      });
      expect(fence.isDeleted('restored')).toBe(false);
      expect(fence.isDeleted('archived')).toBe(false);
      expect(fence.isDeleted('replaced')).toBe(true);
      expect(fence.isDeleted('stay')).toBe(false);
      expect(fence.generation('stay')).toBe(stayGenBefore);
    } finally {
      await backend.disposeArtifactMaintenance();
    }
  }, 30_000);
});

describe('CAN-9908 deferred childDeleteFence restore on staging and delta-journal commits', () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const dir of roots.splice(0))
      await rm(dir, { recursive: true, force: true });
  });

  const legacyRun = { delegationId: 'legacy-del', runGeneration: 1 };
  const legacyItem = (
    id: string,
    sequence: number,
    text: string,
  ): {
    id: string;
    sequence: number;
    occurredAt: number;
    type: 'text';
    text: string;
  } => ({
    id,
    sequence,
    occurredAt: 10 + sequence,
    type: 'text' as const,
    text,
  });
  const card = (
    id: string,
    delegationId: string,
    transcriptStore: typeof DELEGATION_TRANSCRIPT_CHAT_LOG | 'chat-stream-v2',
  ): PersistedChatMessage => ({
    id,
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
  const childRow = (
    delegationId: string,
    text: string,
  ): DelegationChildRow => ({
    ...message(`${delegationId}-row-1`, text),
    parentBlockId: `delegated-agent-${delegationId}`,
    delegationSequence: 1,
    itemRevision: 0,
    final: true,
  });
  const f4 = { enableFormat4: true, deltaJournal: {} } as const;

  type V2Scope = Awaited<ReturnType<typeof createV2Scope>>;
  type V2StateFiles = Awaited<ReturnType<ChatStateV2Backend['state']>>;
  interface SeededPair {
    sourceStore: V2Scope;
    sourceMessages: PersistedChatMessage[];
    initialLegacy: ReturnType<typeof legacyItem>;
    meta: {
      tabsFile: V2StateFiles['tabsFile'];
      archivesFile: V2StateFiles['archivesFile'];
    };
    destStore: V2Scope;
    dst: ChatStateV2Backend;
    destFence: ReturnType<typeof chatChildDeleteFence>;
    destLog: ChatTranscriptLog;
    streamTarget: {
      kind: 'delegation';
      chatId: string;
      delegationId: string;
      runGeneration: number;
    };
  }

  async function seedPair(
    tag: string,
    shouldFailPrepared?: () => boolean,
  ): Promise<SeededPair> {
    const dir = await mkdtemp(join(tmpdir(), `canopy-fence-defer-${tag}-`));
    roots.push(dir);
    const streamTarget = {
      kind: 'delegation' as const,
      chatId: 'restored',
      delegationId: 'stream-del',
      runGeneration: 1,
    };
    const sourceMessages = [
      message('u1', 'start', 'user', 1),
      card('m-stream', 'stream-del', 'chat-stream-v2'),
      card('m-legacy', 'legacy-del', DELEGATION_TRANSCRIPT_CHAT_LOG),
    ];
    const sourceStore = await createV2Scope(join(dir, 'src'), `src-${tag}`, [
      { id: 'restored', messages: sourceMessages },
    ]);
    const src = new ChatStateV2Backend(sourceStore, f4);
    try {
      await src.load();
      await src.promoteToDeltaJournal();
      await src.promoteToFormat4();
      await src.registerTranscriptStream(streamTarget);
      await src.commitChildStream(streamTarget, 'src-child-1', [
        childRow('stream-del', 'child stream output'),
      ]);
      await src.checkpointPendingJournal();
      await src.flush();
      const initialLegacy = legacyItem('legacy-1', 0, 'legacy child output');
      await new ChatTranscriptLog(
        join(sourceStore.directory, 'transcripts'),
      ).delegations.append('restored', legacyRun, [initialLegacy]);
      const { tabsFile, archivesFile } = await src.state();
      const destStore = await createV2Scope(join(dir, 'dst'), `dst-${tag}`, [
        { id: 'keep', messages: [message('k1', 'keep', 'user', 1)] },
        { id: 'restored', messages: [message('r0', 'old', 'user', 1)] },
      ]);
      const dst = new ChatStateV2Backend(destStore, {
        ...f4,
        ...(shouldFailPrepared
          ? {
              testHooks: {
                storageCheckpoint: (point): Promise<void> =>
                  point === 'prepared' && shouldFailPrepared()
                    ? Promise.reject(new Error('injected-prepared-failure'))
                    : Promise.resolve(),
              },
            }
          : {}),
      });
      await dst.load();
      await dst.promoteToDeltaJournal();
      await dst.promoteToFormat4();
      await dst.transact(() => [{ type: 'tab.removed', tabId: 'restored' }], {
        source: 'import',
        mutationId: `del-${tag}`,
      });
      const destTranscripts = join(destStore.directory, 'transcripts');
      const destFence = chatChildDeleteFence(destTranscripts);
      const destLog = new ChatTranscriptLog(destTranscripts);
      expect(destFence.isDeleted('restored')).toBe(true);
      return {
        sourceStore,
        sourceMessages,
        initialLegacy,
        meta: { tabsFile, archivesFile },
        destStore,
        dst,
        destFence,
        destLog,
        streamTarget,
      };
    } finally {
      src.releaseJournal();
      await src.disposeArtifactMaintenance();
    }
  }

  it('keeps retired fence closed on importScope prepared, beforePublish, and staging aborts with child streams and legacy logs, then reopens once', async () => {
    let failPrepared = false;
    const fx = await seedPair('import', () => failPrepared);
    const retiredGen = fx.destFence.generation('restored');
    const keepGen = fx.destFence.generation('keep');
    const lateItem = legacyItem('late-1', 1, 'must be fenced');
    const postItem = legacyItem('post-1', 1, 'post-publish append');
    const assertStillFenced = async (): Promise<void> => {
      expect(fx.destFence.isDeleted('restored')).toBe(true);
      expect(fx.destFence.generation('restored')).toBe(retiredGen);
      expect(fx.destFence.generation('keep')).toBe(keepGen);
      await fx.destLog.delegations.append('restored', legacyRun, [lateItem]);
      expect(await fx.destLog.delegations.has('restored', legacyRun)).toBe(
        false,
      );
    };
    try {
      failPrepared = true;
      await expect(
        fx.dst.importScope(fx.sourceStore, fx.meta, {
          merge: true,
          mutationId: 'imp-abort-prepared',
        }),
      ).rejects.toThrow('injected-prepared-failure');
      failPrepared = false;
      await assertStillFenced();

      let fenceAtBeforePublish: boolean | undefined;
      await expect(
        fx.dst.importScope(fx.sourceStore, fx.meta, {
          merge: true,
          mutationId: 'imp-abort-bp',
          beforePublish: () => {
            fenceAtBeforePublish = fx.destFence.isDeleted('restored');
            throw new Error('abort-before-publish');
          },
        }),
      ).rejects.toThrow('abort-before-publish');
      expect(fenceAtBeforePublish).toBe(true);
      await assertStillFenced();

      await expect(
        fx.dst.importScope(fx.sourceStore, fx.meta, {
          merge: true,
          mutationId: 'imp-abort-stage',
          throughMessageIds: { restored: 'missing-anchor' },
        }),
      ).rejects.toThrow('Canonical branch message anchor was not found');
      await assertStillFenced();

      const destLegacyPath = fx.destLog.delegations.path('restored', legacyRun);
      let stagedLegacyPresentDuringAbort = false;
      let fenceClosedDuringStaging: boolean | undefined;
      await expect(
        fx.dst.importScope(fx.sourceStore, fx.meta, {
          merge: true,
          mutationId: 'imp-abort-partial-stage',
          transformMessage: (msg) => {
            if (msg.id === 'm-legacy') {
              stagedLegacyPresentDuringAbort = existsSync(destLegacyPath);
              fenceClosedDuringStaging = fx.destFence.isDeleted('restored');
              throw new Error('abort-partial-staging');
            }
            return msg;
          },
        }),
      ).rejects.toThrow('abort-partial-staging');
      expect(stagedLegacyPresentDuringAbort).toBe(true);
      expect(fenceClosedDuringStaging).toBe(true);
      expect(existsSync(destLegacyPath)).toBe(false);
      await assertStillFenced();

      const discarded = new CreatedArtifacts();
      discarded.deferFenceRestore(fx.destFence, 'restored');
      await discarded.discard();
      discarded.applyPublishedFenceRestores();
      await assertStillFenced();

      let fenceBeforeOkPublish: boolean | undefined;
      await fx.dst.importScope(fx.sourceStore, fx.meta, {
        merge: true,
        mutationId: 'imp-ok',
        beforePublish: () => {
          fenceBeforeOkPublish = fx.destFence.isDeleted('restored');
        },
      });
      expect(fenceBeforeOkPublish).toBe(true);
      expect(fx.destFence.isDeleted('restored')).toBe(false);
      expect(fx.destFence.generation('restored')).toBe(retiredGen + 1);
      expect(fx.destFence.generation('keep')).toBe(keepGen);
      expect(await fx.destLog.delegations.read('restored', legacyRun)).toEqual([
        fx.initialLegacy,
      ]);
      await fx.destLog.delegations.append('restored', legacyRun, [postItem]);
      expect(await fx.destLog.delegations.read('restored', legacyRun)).toEqual([
        fx.initialLegacy,
        postItem,
      ]);
      await expect(
        fx.dst.childStreamDescriptor(fx.streamTarget),
      ).resolves.toMatchObject({ target: fx.streamTarget });
      const newChild = { ...fx.streamTarget, delegationId: 'post-child' };
      await fx.dst.registerTranscriptStream(newChild);
      await fx.dst.commitChildStream(newChild, 'post-child-1', [
        childRow('post-child', 'after restore'),
      ]);
      await fx.dst.transact(
        () => [{ type: 'tab.removed', tabId: 'restored' }],
        { source: 'import', mutationId: 'del-again' },
      );
      expect(fx.destFence.isDeleted('restored')).toBe(true);
    } finally {
      fx.dst.releaseJournal();
      await fx.dst.disposeArtifactMaintenance();
    }
  }, 60_000);

  it('reopens fence once on recovery and keeps delta-journal copy fenced on beforePublish abort', async () => {
    const fx = await seedPair('recover');
    const retiredGen = fx.destFence.generation('restored');
    const lateItem = legacyItem('late-fork', 1, 'must stay fenced');
    try {
      await expect(
        fx.dst.importScope(fx.sourceStore, fx.meta, {
          merge: true,
          mutationId: 'imp-post-journal-crash',
          onJournalDurable: () => {
            throw new Error('crash-after-journal');
          },
        }),
      ).rejects.toThrow('crash-after-journal');
      expect(fx.destFence.isDeleted('restored')).toBe(true);
      expect(fx.destFence.generation('restored')).toBe(retiredGen);
      fx.dst.releaseJournal();

      const recovered = new ChatStateV2Backend(fx.destStore, f4);
      try {
        expect(
          (await recovered.state()).tabsFile.tabs.map((t) => t.id),
        ).toContain('restored');
        expect(fx.destFence.isDeleted('restored')).toBe(false);
        expect(fx.destFence.generation('restored')).toBe(retiredGen + 1);
        await recovered.promoteToDeltaJournal();
        await recovered.promoteToFormat4();

        const forkTab = (
          messages: PersistedChatMessage[],
        ): {
          id: string;
          title: string;
          createdAt: string;
          messages: PersistedChatMessage[];
        } => ({
          id: 'forked',
          title: 'forked',
          createdAt: '2026-10-01',
          messages,
        });
        await recovered.transact(
          () => [
            { type: 'tab.created', tab: forkTab([message('f0', 'o', 'user')]) },
          ],
          {
            source: 'import',
            mutationId: 'create-forked',
            fullTranscript: true,
          },
        );
        await recovered.transact(
          () => [{ type: 'tab.removed', tabId: 'forked' }],
          { source: 'import', mutationId: 'del-forked' },
        );
        const forkGen = fx.destFence.generation('forked');
        expect(fx.destFence.isDeleted('forked')).toBe(true);
        const copyMutation = (): ChatCoreMutation[] => [
          {
            type: 'tab.created',
            tab: forkTab(fx.sourceMessages),
            transcriptSourceChatId: 'restored',
            replaceTranscript: true,
          },
        ];
        await expect(
          recovered.transact(copyMutation, {
            source: 'import',
            mutationId: 'fork-abort',
            fullTranscript: true,
            beforePublish: () => {
              throw new Error('journal-before-publish');
            },
          }),
        ).rejects.toThrow('journal-before-publish');
        expect(fx.destFence.isDeleted('forked')).toBe(true);
        expect(fx.destFence.generation('forked')).toBe(forkGen);
        await fx.destLog.delegations.append('forked', legacyRun, [lateItem]);
        expect(await fx.destLog.delegations.has('forked', legacyRun)).toBe(
          false,
        );
        await recovered.transact(copyMutation, {
          source: 'import',
          mutationId: 'fork-ok',
          fullTranscript: true,
        });
        expect(fx.destFence.isDeleted('forked')).toBe(false);
        expect(fx.destFence.generation('forked')).toBe(forkGen + 1);
        expect(await fx.destLog.delegations.read('forked', legacyRun)).toEqual([
          fx.initialLegacy,
        ]);
        const forkedStream = { ...fx.streamTarget, chatId: 'forked' };
        await expect(
          recovered.childStreamDescriptor(forkedStream),
        ).resolves.toMatchObject({ target: forkedStream });
      } finally {
        recovered.releaseJournal();
        await recovered.disposeArtifactMaintenance();
      }
    } finally {
      fx.dst.releaseJournal();
      await fx.dst.disposeArtifactMaintenance();
    }
  }, 60_000);

  it('keeps fence closed on standalone copyRun without CreatedArtifacts and removes unconditional restore()', async () => {
    const fx = await seedPair('standalone-copy');
    const sourceLog = new ChatTranscriptLog(
      join(fx.sourceStore.directory, 'transcripts'),
    );
    const retiredGen = fx.destFence.generation('restored');
    const lateItem = legacyItem('late-standalone', 1, 'must stay fenced');
    const lateRun = { delegationId: 'late-run', runGeneration: 1 };
    try {
      await sourceLog.delegations.copyRun(
        'restored',
        'restored',
        legacyRun,
        fx.destLog.delegations,
      );
      expect(fx.destFence.isDeleted('restored')).toBe(true);
      expect(fx.destFence.generation('restored')).toBe(retiredGen);
      await fx.destLog.delegations.append('restored', legacyRun, [lateItem]);
      expect(await fx.destLog.delegations.read('restored', legacyRun)).toEqual([
        fx.initialLegacy,
      ]);
      await fx.destLog.delegations.append('restored', lateRun, [lateItem]);
      expect(await fx.destLog.delegations.has('restored', lateRun)).toBe(false);
      expect('restore' in fx.destFence).toBe(false);
    } finally {
      fx.dst.releaseJournal();
      await fx.dst.disposeArtifactMaintenance();
    }
  }, 60_000);

  it('reopens retired parent only after delta-journal admit() durability and only for created IDs on writer.open() recovery', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canopy-fence-writer-'));
    roots.push(dir);
    const store = await createV2Scope(dir, 'writer-scope', [
      { id: 'keep', messages: [message('k1', 'keep', 'user', 1)] },
      { id: 'admitted', messages: [message('a1', 'admit', 'user', 1)] },
      { id: 'admit-fail', messages: [message('f1', 'fail', 'user', 1)] },
      { id: 'recovered', messages: [message('r1', 'recover', 'user', 1)] },
    ]);
    await promoteToDeltaJournal(store);
    const fence = chatChildDeleteFence(join(store.directory, 'transcripts'));
    const setupWriter = await ChatDeltaJournalWriter.open(store);
    const base = setupWriter.indexes();
    const tabOf = (id: string): (typeof base.live.tabs)[number] => {
      const tab = base.live.tabs.find((t) => t.id === id);
      if (!tab) throw new Error(`Missing tab ${id}`);
      return structuredClone(tab);
    };
    const runtimeOf = (
      id: string,
    ): (typeof base.live.runtimeByChatId)[string] =>
      structuredClone(base.live.runtimeByChatId[id]);
    const saved = {
      admitted: { tab: tabOf('admitted'), runtime: runtimeOf('admitted') },
      admitFail: {
        tab: tabOf('admit-fail'),
        runtime: runtimeOf('admit-fail'),
      },
      recovered: { tab: tabOf('recovered'), runtime: runtimeOf('recovered') },
    };
    const afterDelete = structuredClone(base);
    afterDelete.live.revision += 1;
    afterDelete.archive.revision = afterDelete.live.revision;
    afterDelete.live.tabs = afterDelete.live.tabs.filter(
      (t) => t.id === 'keep',
    );
    afterDelete.live.activeTabId = 'keep';
    delete afterDelete.live.runtimeByChatId.admitted;
    delete afterDelete.live.runtimeByChatId['admit-fail'];
    delete afterDelete.live.runtimeByChatId.recovered;
    afterDelete.recovery.mutationIds = [
      ...afterDelete.recovery.mutationIds,
      'del-setup',
    ];
    await setupWriter.commit({
      expectedRevision: base.live.revision,
      next: afterDelete,
      writes: [
        { chatId: 'admitted', kind: 'delete' },
        { chatId: 'admit-fail', kind: 'delete' },
        { chatId: 'recovered', kind: 'delete' },
      ],
      mutationIds: ['del-setup'],
    });
    await setupWriter.checkpoint();
    const admittedGen = await fence.retire('admitted');
    const admitFailGen = await fence.retire('admit-fail');
    const recoveredGen = await fence.retire('recovered');

    const withCreated = (
      current: ReturnType<ChatDeltaJournalWriter['indexes']>,
      id: string,
      entry: {
        tab: (typeof saved)['admitted']['tab'];
        runtime: (typeof saved)['admitted']['runtime'];
      },
      mutationId: string,
    ): ReturnType<ChatDeltaJournalWriter['indexes']> => {
      const next = structuredClone(current);
      next.live.revision += 1;
      next.archive.revision = next.live.revision;
      next.live.tabs.push(structuredClone(entry.tab));
      next.live.runtimeByChatId[id] = structuredClone(entry.runtime);
      next.recovery.mutationIds = [...next.recovery.mutationIds, mutationId];
      return next;
    };

    let releaseWrite: (() => void) | undefined;
    let enteredWrite: (() => void) | undefined;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const writeEntered = new Promise<void>((resolve) => {
      enteredWrite = resolve;
    });
    const admitWriter = await ChatDeltaJournalWriter.open(store, {
      onBoundary: async (point) => {
        if (point === 'record-written') {
          enteredWrite?.();
          await writeGate;
        }
      },
    });
    const admitCreated = new CreatedArtifacts();
    admitCreated.deferFenceRestore(fence, 'admitted');
    const admission = await admitWriter.admit({
      expectedRevision: admitWriter.indexes().live.revision,
      next: withCreated(
        admitWriter.indexes(),
        'admitted',
        saved.admitted,
        'admit-ok',
      ),
      writes: [
        {
          chatId: 'admitted',
          kind: 'replace',
          messages: [message('a2', 'reborn', 'user', 2)],
        },
      ],
      mutationIds: ['admit-ok'],
      created: admitCreated,
    });
    expect(admission.result.applied).toBe(true);
    await writeEntered;
    expect(fence.isDeleted('admitted')).toBe(true);
    expect(fence.generation('admitted')).toBe(admittedGen);
    releaseWrite?.();
    await admission.durable;
    expect(fence.isDeleted('admitted')).toBe(false);
    expect(fence.generation('admitted')).toBe(admittedGen + 1);
    await admitWriter.checkpoint();

    const crashWriter = await ChatDeltaJournalWriter.open(store, {
      onBoundary: (point) =>
        point === 'record-synced'
          ? Promise.reject(new Error('crash-after-sync'))
          : Promise.resolve(),
    });
    await expect(
      crashWriter.commit({
        expectedRevision: crashWriter.indexes().live.revision,
        next: withCreated(
          crashWriter.indexes(),
          'recovered',
          saved.recovered,
          'recover-1',
        ),
        writes: [
          {
            chatId: 'recovered',
            kind: 'replace',
            messages: [message('r2', 'recovered', 'user', 2)],
          },
        ],
        mutationIds: ['recover-1'],
      }),
    ).rejects.toThrow('crash-after-sync');
    expect(fence.isDeleted('recovered')).toBe(true);
    expect(fence.generation('recovered')).toBe(recoveredGen);
    const keepRetiredGen = await fence.retire('keep');

    const reopened = await ChatDeltaJournalWriter.open(store);
    expect(reopened.indexes().live.tabs.map((t) => t.id)).toContain(
      'recovered',
    );
    expect(fence.isDeleted('recovered')).toBe(false);
    expect(fence.generation('recovered')).toBe(recoveredGen + 1);
    expect(fence.isDeleted('keep')).toBe(true);
    expect(fence.generation('keep')).toBe(keepRetiredGen);

    await reopened.checkpoint();
    expect(fence.isDeleted('recovered')).toBe(false);
    expect(fence.generation('recovered')).toBe(recoveredGen + 1);
    expect(fence.isDeleted('keep')).toBe(true);
    expect(fence.generation('keep')).toBe(keepRetiredGen);

    const failAdmitWriter = await ChatDeltaJournalWriter.open(store, {
      onBoundary: (point) =>
        point === 'record-written'
          ? Promise.reject(new Error('admit-sync-failure'))
          : Promise.resolve(),
    });
    const failAdmission = await failAdmitWriter.admit({
      expectedRevision: failAdmitWriter.indexes().live.revision,
      next: withCreated(
        failAdmitWriter.indexes(),
        'admit-fail',
        saved.admitFail,
        'admit-fail-1',
      ),
      writes: [
        {
          chatId: 'admit-fail',
          kind: 'replace',
          messages: [message('f2', 'fail', 'user', 2)],
        },
      ],
      mutationIds: ['admit-fail-1'],
    });
    await expect(failAdmission.durable).rejects.toThrow('admit-sync-failure');
    expect(fence.isDeleted('admit-fail')).toBe(true);
    expect(fence.generation('admit-fail')).toBe(admitFailGen);
  }, 60_000);

  it('restores retired parent fence from marker.fromRevision before journal rotation on interrupted publishing checkpoint resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canopy-fence-pub-resume-'));
    roots.push(dir);
    const scopeId = 'pub-resume-scope';
    const store = await createV2Scope(dir, scopeId, [
      { id: 'keep', messages: [message('k1', 'keep', 'user', 1)] },
      { id: 'pub-survive', messages: [message('ps1', 'ps', 'user', 1)] },
      { id: 'pub-deleted', messages: [message('pd1', 'pd', 'user', 1)] },
      { id: 'rot-survive', messages: [message('rs1', 'rs', 'user', 1)] },
      { id: 'rot-deleted', messages: [message('rd1', 'rd', 'user', 1)] },
    ]);
    await promoteToDeltaJournal(store);
    const fence = chatChildDeleteFence(join(store.directory, 'transcripts'));
    const setupWriter = await ChatDeltaJournalWriter.open(store);
    const base = setupWriter.indexes();
    type WriterIndexes = ReturnType<ChatDeltaJournalWriter['indexes']>;
    type SavedChat = {
      tab: WriterIndexes['live']['tabs'][number];
      runtime: WriterIndexes['live']['runtimeByChatId'][string];
    };
    const savedOf = (id: string): SavedChat => {
      const tab = base.live.tabs.find((t) => t.id === id);
      if (!tab) throw new Error(`Missing tab ${id}`);
      return {
        tab: structuredClone(tab),
        runtime: structuredClone(base.live.runtimeByChatId[id]),
      };
    };
    const saved = {
      pubSurvive: savedOf('pub-survive'),
      pubDeleted: savedOf('pub-deleted'),
      rotSurvive: savedOf('rot-survive'),
      rotDeleted: savedOf('rot-deleted'),
    };
    const withCreated = (
      current: WriterIndexes,
      id: string,
      entry: SavedChat,
      mutationId: string,
    ): WriterIndexes => {
      const next = structuredClone(current);
      next.live.revision += 1;
      next.archive.revision = next.live.revision;
      next.live.tabs.push(structuredClone(entry.tab));
      next.live.runtimeByChatId[id] = structuredClone(entry.runtime);
      next.recovery.mutationIds = [...next.recovery.mutationIds, mutationId];
      return next;
    };
    const withDeleted = (
      current: WriterIndexes,
      ids: readonly string[],
      mutationId: string,
    ): WriterIndexes => {
      const drop = new Set(ids);
      const next = structuredClone(current);
      next.live.revision += 1;
      next.archive.revision = next.live.revision;
      next.live.tabs = next.live.tabs.filter((t) => !drop.has(t.id));
      next.live.activeTabId = 'keep';
      for (const id of ids) delete next.live.runtimeByChatId[id];
      next.recovery.mutationIds = [...next.recovery.mutationIds, mutationId];
      return next;
    };

    const removeIds = [
      'pub-survive',
      'pub-deleted',
      'rot-survive',
      'rot-deleted',
    ] as const;
    await setupWriter.commit({
      expectedRevision: base.live.revision,
      next: withDeleted(base, removeIds, 'del-setup'),
      writes: removeIds.map((chatId) => ({ chatId, kind: 'delete' as const })),
      mutationIds: ['del-setup'],
    });
    await setupWriter.checkpoint();

    const commitCreateAndDelete = async (
      writer: ChatDeltaJournalWriter,
      surviveId: string,
      surviveSaved: SavedChat,
      deletedId: string,
      deletedSaved: SavedChat,
      tag: string,
    ): Promise<void> => {
      await writer.commit({
        expectedRevision: writer.indexes().live.revision,
        next: withCreated(
          writer.indexes(),
          surviveId,
          surviveSaved,
          `${tag}-create-s`,
        ),
        writes: [
          {
            chatId: surviveId,
            kind: 'replace',
            messages: [message(`${tag}-s2`, 'reborn', 'user', 2)],
          },
        ],
        mutationIds: [`${tag}-create-s`],
      });
      await writer.commit({
        expectedRevision: writer.indexes().live.revision,
        next: withCreated(
          writer.indexes(),
          deletedId,
          deletedSaved,
          `${tag}-create-d`,
        ),
        writes: [
          {
            chatId: deletedId,
            kind: 'replace',
            messages: [message(`${tag}-d2`, 'ephemeral', 'user', 2)],
          },
        ],
        mutationIds: [`${tag}-create-d`],
      });
      await writer.commit({
        expectedRevision: writer.indexes().live.revision,
        next: withDeleted(writer.indexes(), [deletedId], `${tag}-del-d`),
        writes: [{ chatId: deletedId, kind: 'delete' }],
        mutationIds: [`${tag}-del-d`],
      });
    };

    // 1) Crash at checkpoint-publishing-marked with still-retired parents, then resume.
    const markWriter = await ChatDeltaJournalWriter.open(store, {
      onBoundary: (point) =>
        point === 'checkpoint-publishing-marked'
          ? Promise.reject(new Error('crash-publishing-marked'))
          : Promise.resolve(),
    });
    await commitCreateAndDelete(
      markWriter,
      'pub-survive',
      saved.pubSurvive,
      'pub-deleted',
      saved.pubDeleted,
      'pub',
    );
    const keepGen = await fence.retire('keep');
    const pubSurviveGen = await fence.retire('pub-survive');
    await fence.retire('pub-deleted');
    await expect(markWriter.checkpoint()).rejects.toThrow(
      'crash-publishing-marked',
    );
    const pubDeletedGen = fence.generation('pub-deleted');
    expect(fence.isDeleted('pub-survive')).toBe(true);
    expect(fence.generation('pub-survive')).toBe(pubSurviveGen);
    expect(fence.isDeleted('pub-deleted')).toBe(true);
    expect(fence.isDeleted('keep')).toBe(true);
    expect(fence.generation('keep')).toBe(keepGen);

    const resumed = await ChatDeltaJournalWriter.open(store);
    expect(resumed.indexes().live.tabs.map((t) => t.id)).toContain(
      'pub-survive',
    );
    expect(resumed.indexes().live.tabs.map((t) => t.id)).not.toContain(
      'pub-deleted',
    );
    expect(fence.isDeleted('pub-survive')).toBe(false);
    expect(fence.generation('pub-survive')).toBe(pubSurviveGen + 1);
    expect(fence.isDeleted('pub-deleted')).toBe(true);
    expect(fence.generation('pub-deleted')).toBe(pubDeletedGen);
    expect(fence.isDeleted('keep')).toBe(true);
    expect(fence.generation('keep')).toBe(keepGen);

    // 2) Crash at checkpoint-publishing-marked, then crash resume at
    // checkpoint-journal-rotated (erasing create records), then reopen.
    const markWriter2 = await ChatDeltaJournalWriter.open(store, {
      onBoundary: (point) =>
        point === 'checkpoint-publishing-marked'
          ? Promise.reject(new Error('crash-publishing-marked-2'))
          : Promise.resolve(),
    });
    await commitCreateAndDelete(
      markWriter2,
      'rot-survive',
      saved.rotSurvive,
      'rot-deleted',
      saved.rotDeleted,
      'rot',
    );
    const rotSurviveGen = await fence.retire('rot-survive');
    await fence.retire('rot-deleted');
    await expect(markWriter2.checkpoint()).rejects.toThrow(
      'crash-publishing-marked-2',
    );
    const rotDeletedGen = fence.generation('rot-deleted');
    expect(fence.isDeleted('rot-survive')).toBe(true);
    expect(fence.generation('rot-survive')).toBe(rotSurviveGen);
    expect(fence.isDeleted('rot-deleted')).toBe(true);

    let reopenedAtIndexesPublished = false;
    await expect(
      ChatDeltaJournalWriter.open(store, {
        onBoundary: (point) => {
          if (point === 'checkpoint-indexes-published')
            reopenedAtIndexesPublished = !fence.isDeleted('rot-survive');
          return point === 'checkpoint-journal-rotated'
            ? Promise.reject(new Error('crash-journal-rotated'))
            : Promise.resolve();
        },
      }),
    ).rejects.toThrow('crash-journal-rotated');
    expect(reopenedAtIndexesPublished).toBe(true);
    expect((await readDeltaJournal(store.directory, scopeId)).records).toEqual(
      [],
    );
    expect(fence.isDeleted('rot-survive')).toBe(false);
    expect(fence.generation('rot-survive')).toBe(rotSurviveGen + 1);
    expect(fence.isDeleted('rot-deleted')).toBe(true);
    expect(fence.generation('rot-deleted')).toBe(rotDeletedGen);
    expect(fence.isDeleted('keep')).toBe(true);
    expect(fence.generation('keep')).toBe(keepGen);

    const reopened = await ChatDeltaJournalWriter.open(store);
    expect(reopened.indexes().live.tabs.map((t) => t.id)).toContain(
      'rot-survive',
    );
    expect(reopened.indexes().live.tabs.map((t) => t.id)).not.toContain(
      'rot-deleted',
    );
    expect(fence.isDeleted('rot-survive')).toBe(false);
    expect(fence.generation('rot-survive')).toBe(rotSurviveGen + 1);
    expect(fence.isDeleted('rot-deleted')).toBe(true);
    expect(fence.generation('rot-deleted')).toBe(rotDeletedGen);
    expect(fence.isDeleted('keep')).toBe(true);
    expect(fence.generation('keep')).toBe(keepGen);
    const lease = fence.acquire('rot-survive');
    expect(lease).toBeDefined();
    lease?.release();
    expect(fence.acquire('rot-deleted')).toBeUndefined();
    expect(fence.acquire('keep')).toBeUndefined();
  }, 60_000);
});
