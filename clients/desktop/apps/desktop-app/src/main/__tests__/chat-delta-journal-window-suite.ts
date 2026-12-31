import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyChatIndexDelta,
  diffChatIndexes,
  type DescribedIndexes,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/index-delta';
import { readDeltaJournal } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/replay';
import {
  ChatDeltaJournalWriter,
  promoteToDeltaJournal,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import type { ChatStorageV2 } from '../lib/chat-storage-v2';
import {
  createV2Scope,
  message,
  seededRandom,
} from './helpers/chat-delta-journal-harness';

const AS_DAEMON = { writerPrincipal: 'daemon' } as const;
const WINDOW = 4096;

type Segment = { k: [number, number] } | { v: string };

const ids = (from: number, count: number): string[] =>
  Array.from({ length: count }, (_, index) => `event-${from + index}`);

const indexes = (mutationIds: readonly string[]): DescribedIndexes => ({
  live: { tabs: [] },
  archive: { archived: [] },
  recovery: { mutationIds },
});

function fullComparison(
  previous: readonly string[],
  next: readonly string[],
): object | undefined {
  if (JSON.stringify(previous) === JSON.stringify(next)) return undefined;
  const positions = new Map<string, number[]>();
  previous.forEach((id, index) => {
    positions.set(id, [...(positions.get(id) ?? []), index]);
  });
  const segments: Segment[] = [];
  for (const id of next) {
    const index = positions.get(id)?.shift();
    const last = segments[segments.length - 1];
    if (index === undefined) segments.push({ v: id });
    else if (last && 'k' in last && last.k[0] + last.k[1] === index)
      last.k[1] += 1;
    else segments.push({ k: [index, 1] });
  }
  return { c: { mutationIds: { a: segments } } };
}

const LISTS: [name: string, previous: string[], next: string[]][] = [
  ['a full window that moves by one', ids(0, 64), ids(1, 64)],
  ['a window that only grows', ids(0, 8), ids(0, 9)],
  ['a move of 16', ids(0, 64), ids(16, 64)],
  ['a move of 17', ids(0, 64), ids(17, 64)],
  ['nothing kept', ids(0, 4), ids(10, 4)],
  ['a repeated id that is kept', ['a', 'b', 'b'], ['b', 'b', 'c']],
  ['an id lost from the middle', ['a', 'b', 'c'], ['a', 'c', 'd']],
];

export function registerChatDeltaJournalWindowSuite(): void {
  describe('CAN-9913: remembered event ids in a journal record', () => {
    const expectFullComparison = (previous: string[], next: string[]): void => {
      const delta = diffChatIndexes(indexes(previous), indexes(next));
      expect(JSON.stringify(delta.recovery)).toBe(
        JSON.stringify(fullComparison(previous, next)),
      );
      expect(applyChatIndexDelta(indexes(previous), delta).recovery).toEqual({
        mutationIds: next,
      });
    };

    it.each(LISTS)('records %s as the full comparison does', (_, from, to) => {
      expectFullComparison(from, to);
    });

    it('records random lists as the full comparison does', () => {
      const random = seededRandom(9913);
      const list = (length: number, kinds: number): string[] =>
        Array.from(
          { length: Math.floor(random() * length) },
          () => `event-${Math.floor(random() * kinds)}`,
        );
      for (let round = 0; round < 2_000; round += 1) {
        const kinds = 1 + Math.floor(random() * 12);
        const previous = list(9, kinds);
        const next =
          random() < 0.5
            ? list(9, kinds)
            : [...previous.slice(Math.floor(random() * 4)), ...list(4, kinds)];
        expectFullComparison(previous, next);
      }
    });
  });

  describe('CAN-9913: commits to an open chat journal', () => {
    let root: string;
    let store: ChatStorageV2;
    let writer: ChatDeltaJournalWriter;
    type Indexes = ReturnType<ChatDeltaJournalWriter['indexes']>;

    const nextIndexes = (change: (next: Indexes) => void): Indexes => {
      const next = structuredClone(writer.indexes());
      next.live.revision += 1;
      next.archive.revision = next.live.revision;
      change(next);
      return next;
    };

    const save = async (next: Indexes): Promise<void> => {
      const { applied } = await writer.commit({
        expectedRevision: writer.revision,
        next,
        writes: [],
        mutationIds: next.recovery.mutationIds.slice(-1),
      });
      expect(applied).toBe(true);
    };

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'chat-delta-journal-window-'));
      store = await createV2Scope(
        root,
        'scope',
        [
          { id: 'kept', messages: [message('m-1', 'hello', 'user')] },
          { id: 'other', messages: [message('m-2', 'hello', 'user')] },
        ],
        'daemon',
      );
      await promoteToDeltaJournal(store, AS_DAEMON);
      writer = await ChatDeltaJournalWriter.open(store, AS_DAEMON);
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('stores one new id for a full window and reads the window back', async () => {
      const windows = [ids(0, WINDOW), ids(1, WINDOW)];
      for (const mutationIds of windows)
        await save(
          nextIndexes((next) => {
            next.recovery.mutationIds = mutationIds;
          }),
        );

      const { records } = await readDeltaJournal(store.directory, 'scope');
      expect(records[records.length - 1]?.delta.recovery).toEqual(
        fullComparison(windows[0], windows[1]),
      );
      const reopened = await ChatDeltaJournalWriter.open(store, AS_DAEMON);
      expect(reopened.indexes().recovery.mutationIds).toEqual(windows[1]);
    });

    it.each<[name: string, change: (next: Indexes) => void]>([
      [
        'an open chat has an unknown transcript format',
        (next): void => {
          Reflect.set(next.live.tabs[0].transcript, 'format', 'unfinished');
        },
      ],
      [
        'an open chat has no transcript',
        (next): void => {
          Reflect.deleteProperty(next.live.tabs[0], 'transcript');
        },
      ],
      [
        'a chat being archived has an unknown transcript format',
        (next): void => {
          const [tab] = next.live.tabs.splice(1, 1);
          Reflect.set(tab.transcript, 'format', 'unfinished');
          next.archive.archived.push({
            tab,
            archivedAt: '2026-12-25T00:00:00.000Z',
            turnCount: 1,
          });
        },
      ],
    ])('refuses a commit when %s', async (_name, change) => {
      const before = await readDeltaJournal(store.directory, 'scope');
      const next = nextIndexes((draft) => {
        draft.recovery.mutationIds = ['refused'];
        change(draft);
      });

      await expect(save(next)).rejects.toThrow(
        'Invalid or duplicate chat index entry',
      );

      expect(await readDeltaJournal(store.directory, 'scope')).toEqual(before);
      await save(
        nextIndexes((draft) => {
          draft.recovery.mutationIds = ['accepted'];
        }),
      );
      expect(writer.indexes().recovery.mutationIds).toEqual(['accepted']);
    });
  });
}
