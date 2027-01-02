import type * as FsPromises from 'node:fs/promises';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import '../lib/chat-storage-host-ports';
import {
  DelegationRegistryStore,
  registrySnapshotDigest,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/delegation-registry-store';
import { DELEGATION_REGISTRY_MAX_CACHED_DELEGATIONS } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import type {
  DelegationRegistryCheckpoint,
  DelegationRegistryJournalEffect,
} from '../lib/chat-delta-journal/delegation-registry-api';

const mockFsFaults: {
  crashRename?: (to: string) => 'before' | 'after' | undefined;
} = {};
jest.mock('node:fs/promises', () => {
  const actual: typeof FsPromises = jest.requireActual('node:fs/promises');
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      const crash = mockFsFaults.crashRename?.(to);
      if (crash !== 'before') await actual.rename(from, to);
      if (crash) throw new Error(`simulated crash ${crash} rename`);
    },
  };
});

const chatId = 'chat-crash';
const delegationIds = ['first', 'second', 'third'];

function generation(delegationId: string): DelegationRegistryJournalEffect {
  return {
    kind: 'delegation-generation',
    identity: { chatId, delegationId },
    entry: {
      version: 1,
      kind: 'generation',
      chatId,
      delegationId,
      runGeneration: 1,
      createdAt: 10,
      store: 'stream',
      origin: { kind: 'launch' },
      executionMode: 'background',
    },
  };
}

function result(delegationId: string): DelegationRegistryJournalEffect {
  return {
    kind: 'delegation-result',
    target: { kind: 'delegation', chatId, delegationId, runGeneration: 1 },
    entry: {
      version: 1,
      kind: 'result',
      resultIndex: 1,
      runGeneration: 1,
      settlementKey: `settlement-${delegationId}`,
      settlementDigest: 'b'.repeat(64),
      outcome: { status: 'completed', finishedAt: 20 },
      answer: {
        kind: 'body',
        role: 'final',
        byteLength: 5,
        encoding: 'utf8',
        sha256: 'a'.repeat(64),
        ref: {
          version: 1,
          artifactId: `answer-${delegationId}`,
          byteLength: 5,
          sha256: 'a'.repeat(64),
          encoding: 'utf-8',
          mediaType: 'text/plain',
        },
      },
      settlement: {
        streamRevision: 2,
        contentRevision: 2,
        finalItemCount: 0,
        finalItemsDigest: 'c'.repeat(64),
      },
    },
  };
}

const results = delegationIds.map(result);

async function highWaters(
  store: DelegationRegistryStore,
  ids: readonly string[] = delegationIds,
): Promise<DelegationRegistryCheckpoint[]> {
  const checkpoints: DelegationRegistryCheckpoint[] = [];
  for (const delegationId of ids)
    checkpoints.push(await store.highWater({ chatId, delegationId }));
  return checkpoints;
}

async function manifestRevision(root: string): Promise<number> {
  const value: unknown = JSON.parse(
    await readFile(
      join(root, 'delegations', chatId, 'registry', 'manifest.json'),
      'utf8',
    ),
  );
  const revision: unknown =
    typeof value === 'object' && value !== null
      ? Reflect.get(value, 'revision')
      : undefined;
  if (typeof revision !== 'number') throw new Error('Unreadable manifest');
  return revision;
}

async function publishedHighWaters(root: string): Promise<number[]> {
  const registry = join(root, 'delegations', chatId, 'registry');
  const values: number[] = [];
  for (const entry of await readdir(registry, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const head: unknown = JSON.parse(
      await readFile(join(registry, entry.name, 'head.json'), 'utf8'),
    );
    const highWater: unknown =
      typeof head === 'object' && head !== null
        ? Reflect.get(head, 'highWater')
        : undefined;
    if (typeof highWater === 'number') values.push(highWater);
  }
  return values.sort();
}

async function expectRecovered(
  root: string,
  expected: readonly DelegationRegistryJournalEffect[] = results,
): Promise<void> {
  const reader = new DelegationRegistryStore(root);
  for (const effect of expected) {
    if (effect.kind !== 'delegation-result') continue;
    const { delegationId } = effect.target;
    await expect(
      reader.result({ chatId, delegationId, resultIndex: 1 }),
    ).resolves.toEqual(effect.entry);
    await expect(
      reader.highWater({ chatId, delegationId }),
    ).resolves.toMatchObject({ highWater: 2 });
  }
}

const isHead = (to: string): boolean => to.endsWith(`${sep}head.json`);
const crashPoints = {
  staging: {
    matches: (to: string): boolean =>
      !to.endsWith(`${sep}manifest.json`) && !isHead(to),
    nth: 1,
    crash: 'before',
  },
  manifest: {
    matches: (to: string): boolean => to.endsWith(`${sep}manifest.json`),
    nth: 1,
    crash: 'before',
  },
  'first head': { matches: isHead, nth: 1, crash: 'before' },
  'second head': { matches: isHead, nth: 2, crash: 'before' },
  'completed last head': { matches: isHead, nth: 3, crash: 'after' },
} as const;
type CrashPoint = keyof typeof crashPoints;
const crashPointNames: CrashPoint[] = [
  'staging',
  'manifest',
  'first head',
  'second head',
  'completed last head',
];
const expectedImage: Record<
  CrashPoint,
  { advanced: number; manifestAdvanced: boolean }
> = {
  staging: { advanced: 0, manifestAdvanced: false },
  manifest: { advanced: 0, manifestAdvanced: false },
  'first head': { advanced: 0, manifestAdvanced: true },
  'second head': { advanced: 1, manifestAdvanced: true },
  'completed last head': { advanced: 3, manifestAdvanced: true },
};

function armCrash(point: CrashPoint, root: string): void {
  const { matches, nth, crash } = crashPoints[point];
  const under = `${root}${sep}`;
  let seen = 0;
  let crashed = false;
  mockFsFaults.crashRename = (to): 'before' | 'after' | undefined => {
    if (!to.startsWith(under)) return undefined;
    if (crashed) return 'before';
    if (!matches(to) || ++seen !== nth) return undefined;
    crashed = true;
    return crash;
  };
}

const CRASH_IMAGE_TIMEOUT_MS = 30_000;

async function crashImage(
  root: string,
  point: CrashPoint,
): Promise<{ before: string; beforeRevision: number }> {
  const writer = new DelegationRegistryStore(root);
  await writer.append(chatId, delegationIds.map(generation));
  await writer.checkpointChat(await highWaters(writer));
  const before = await registrySnapshotDigest(root, chatId);
  const beforeRevision = await manifestRevision(root);
  await writer.append(chatId, results);
  const checkpoints = await highWaters(writer);
  armCrash(point, root);
  await expect(writer.checkpointChat(checkpoints)).rejects.toThrow(
    `simulated crash ${crashPoints[point].crash} rename`,
  );
  mockFsFaults.crashRename = undefined;
  return { before, beforeRevision };
}

afterEach(() => {
  mockFsFaults.crashRename = undefined;
});

describe('chat registry checkpoint crash images', () => {
  let clean: string;
  let cleanDigest: string;

  beforeAll(async () => {
    clean = await mkdtemp(join(tmpdir(), 'registry-crash-clean-'));
    const writer = new DelegationRegistryStore(clean);
    await writer.append(chatId, delegationIds.map(generation));
    await writer.checkpointChat(await highWaters(writer));
    await writer.append(chatId, results);
    await writer.checkpointChat(await highWaters(writer));
    cleanDigest = await registrySnapshotDigest(clean, chatId);
  }, CRASH_IMAGE_TIMEOUT_MS);

  afterAll(async () => {
    await rm(clean, { recursive: true, force: true });
  });

  it.each(crashPointNames)(
    'recovers a checkpoint stopped at the %s rename',
    async (point) => {
      const root = await mkdtemp(join(tmpdir(), 'registry-crash-'));
      try {
        const { before, beforeRevision } = await crashImage(root, point);
        const advanced = (await publishedHighWaters(root)).filter(
          (highWater) => highWater > 1,
        ).length;
        const manifestAdvanced =
          (await manifestRevision(root)) > beforeRevision;
        expect({ advanced, manifestAdvanced }).toEqual(expectedImage[point]);
        if (advanced > 0) expect(manifestAdvanced).toBe(true);

        const recovered = new DelegationRegistryStore(root);
        await recovered.append(chatId, results);
        await recovered.checkpointChat(await highWaters(recovered));
        await expectRecovered(root);
        const digest = await registrySnapshotDigest(root, chatId);
        expect(digest).not.toBe(before);
        if (point === 'staging') expect(digest).toBe(cleanDigest);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    CRASH_IMAGE_TIMEOUT_MS,
  );
});

describe('chat registry checkpoint of many delegated tasks', () => {
  it('saves and reads back more tasks than it keeps in memory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'registry-many-'));
    try {
      const ids = Array.from(
        { length: DELEGATION_REGISTRY_MAX_CACHED_DELEGATIONS + 1 },
        (_, index) => `task-${index}`,
      );
      const finished = ids.map(result);
      const writer = new DelegationRegistryStore(root);
      await writer.append(chatId, [...ids.map(generation), ...finished]);
      await writer.checkpointChat(await highWaters(writer, ids));
      await expectRecovered(root, finished);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
