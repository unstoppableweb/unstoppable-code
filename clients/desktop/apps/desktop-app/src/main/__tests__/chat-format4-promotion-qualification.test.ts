/**
 * Format 4 promotion qualification (CAN-6191, for the CAN-6189 switch).
 *
 * Promotion is one way, so before any build promotes a scope this suite pins:
 * a load crashed at every promotion boundary reopens with every acknowledged
 * row; a build with promotion off (every stable release so far, and any build
 * after a stop) keeps a promoted or half-promoted scope as it is; the
 * rollback round trip, where a promoting build's scope is read, written and
 * checkpointed with promotion off and then reopened by the promoting build;
 * and an older reader refusing a promoted scope without changing a byte.
 * test:platform-services runs it on Linux, macOS and Windows.
 */
import { randomUUID } from 'node:crypto';
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { ChatStorageNewerFormatError } from '../lib/chat-delta-journal/format';
import {
  ChatDeltaJournalWriter,
  promoteToFormat4Journal,
} from '../lib/chat-delta-journal/writer';
import type { DeltaJournalBoundary } from '../lib/chat-delta-journal/writer';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  releaseChatScopeWriterLock,
} from '../lib/chat-delta-journal/writer-lock';
import * as writerModule from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import * as journalReader from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/replay';
import {
  parseStreamCatalog,
  streamCatalogPath,
  streamRegistryPaths,
} from '../lib/chat-delta-journal/stream-registry';
import { delegationStreamKey } from '../lib/transcript-stream-paths';
import {
  ChatStorageBackupError,
  backupChatStorage,
  restoreChatStorageBackup,
  type ChatStorageRestoreOptions,
} from '@canopy/core-runtime/node/chat/storage/chat-storage-backup';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import { ChatStateV2Repository } from '../services/chat-state-v2-repository';
import type { ChatStateV2RepositoryOptions } from '../services/chat-state-v2-repository';
import { snapshotFormat4Files } from './helpers/chat-format4-scope';
import { message, scopeSource } from './helpers/chat-delta-journal-harness';
import {
  drainAfterTest,
  drainOpenRepositories,
  streaming,
} from './helpers/chat-delta-journal-scope';

// Real syncs dominate: 79% of case time is F_FULLFSYNC on macOS, about 5x slower on the CI runner (CAN-6971).
jest.setTimeout(60_000);

const scope = { projectId: 'project', worktreeId: 'scope' };

const pathsAt = (
  root: string,
): { tabs: string; archives: string; journal: string } => ({
  tabs: join(root, 'chats', 'scope.json'),
  archives: join(root, 'chat-archives', 'scope.json'),
  journal: join(root, 'chat-journals', 'scope.jsonl'),
});

/** The options each kind of build passes, minus host probes. */
const PROMOTING: ChatStateV2RepositoryOptions = {
  enableFormat4: true,
  deltaJournalIncrementalStreamMetadata: true,
};
const PROMOTION_OFF: ChatStateV2RepositoryOptions = {};

let root: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'format4-qualification-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await drainOpenRepositories();
  try {
    await releaseWriterLocksUnder(root);
  } finally {
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * CAN-6995: a scope's writer lock stays open until the process exits, and on
 * Windows an open lock file makes removing the test root fail EBUSY. Every
 * writer is drained by now, so release each lock taken under `dir`
 * (`<anchor>/chat-storage-writer-locks/<scope>.lock` guards
 * `<anchor>/chat-storage-v2/<scope>`).
 */
async function releaseWriterLocksUnder(dir: string): Promise<void> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith('.lock') ||
      basename(entry.parentPath) !== CHAT_SCOPE_WRITER_LOCKS_DIRECTORY
    )
      continue;
    await releaseChatScopeWriterLock(
      join(
        dirname(entry.parentPath),
        'chat-storage-v2',
        basename(entry.name, '.lock'),
      ),
    );
  }
}

function repository(
  options: ChatStateV2RepositoryOptions,
  at = root,
): ChatStateV2Repository {
  return drainAfterTest(
    new ChatStateV2Repository({
      resolvePaths: () => pathsAt(at),
      deltaJournalIdleCheckpointMs: 60_000,
      ...options,
    }),
  );
}

/** A format 3 (delta journal) scope with one chat, as stable builds leave it. */
async function seed(
  at = root,
): Promise<{ store: ChatStorageV2; backend: ChatStateV2Backend }> {
  const store = ChatStorageV2.fromLegacyPaths(pathsAt(at));
  await store.migrate(
    scopeSource([
      { id: 'chat', messages: [message('initial', 'Initial', 'user')] },
    ]),
  );
  const backend = new ChatStateV2Backend(store, {
    enableFormat4: true,
    deltaJournal: {},
  });
  await backend.promoteToDeltaJournal();
  return { store, backend };
}

function delegate(
  delegationId: string,
  runGeneration: number,
): {
  kind: 'delegation';
  chatId: string;
  delegationId: string;
  runGeneration: number;
} {
  return { kind: 'delegation', chatId: 'chat', delegationId, runGeneration };
}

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

describe('promotion crash images', () => {
  const boundaries: DeltaJournalBoundary[] = [
    'checkpoint-transcripts-applied',
    'checkpoint-metadata-staged',
    'checkpoint-publishing-marked',
    'checkpoint-indexes-published',
    'checkpoint-journal-rotated',
    'marker-removed',
    'catalog-temp-written',
    'catalog-temp-synced',
    'segment-temp-written',
    'segment-temp-synced',
    'segment-renamed',
    'segment-directory-synced',
    'manifest-temp-written',
    'manifest-temp-synced',
    'manifest-published',
    'manifest-directory-synced',
    'writer-reopened',
  ];
  const faults = [...boundaries, 'verify', 'v1-cleanup', 'reopen'] as const;
  const publishedFaults: ReadonlySet<string> = new Set([
    'manifest-published',
    'manifest-directory-synced',
    'writer-reopened',
    'v1-cleanup',
    'reopen',
  ]);

  /** A child written after publication survives later loads unchanged. */
  async function retainPostPublicationChild(
    target: ChatStateV2Repository,
    at: string,
  ): Promise<void> {
    const child = delegate('child', 1);
    await target.openChildStream(scope, child);
    const row = childRow('child', 1, 'Child after publication');
    await target.commitChildStream(scope, child, 'child-row', [row]);
    await target.flushScope(scope);
    const descriptor = await target.openChildStream(scope, child);
    const catalog = streamCatalogPath(
      join(ChatStorageV2.fromLegacyPaths(pathsAt(at)).directory, 'transcripts'),
    );
    const before = await readFile(catalog);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const later = repository(PROMOTING, at);
      expect(await later.openChildStream(scope, child)).toEqual(descriptor);
      expect(
        await later.getChildStreamMessage(
          scope,
          child,
          row.id,
          descriptor.streamRevision,
        ),
      ).toEqual(row);
      expect(await readFile(catalog)).toEqual(before);
    }
  }

  it.each(faults)(
    'a load crashed at %s reopens with every acknowledged row, twice',
    async (fault) => {
      const live = join(root, 'live');
      const crash = join(root, 'crash');
      const { store, backend } = await seed(live);
      await backend.transact(
        () => [
          streaming('chat', 'initial'),
          {
            type: 'message.upserted',
            chatId: 'chat',
            message: message('pending', 'Pending v3 row'),
          },
        ],
        { source: 'provider', mutationId: 'pending' },
      );
      expect(backend.pendingJournalRecords()).toBe(1);
      backend.releaseJournal();
      let injected = false;
      let promoting = false;
      let retired: ChatDeltaJournalWriter | undefined;
      const promote = writerModule.promoteToFormat4Journal;
      jest
        .spyOn(writerModule, 'promoteToFormat4Journal')
        .mockImplementation(async (selected, options) => {
          promoting = true;
          retired = options?.writer;
          return promote(selected, options);
        });
      // The image is taken at the fault, before recovery can repair it.
      const stop = async (): Promise<void> => {
        injected = true;
        await cp(live, crash, { recursive: true });
        throw new Error(`fault:${fault}`);
      };
      const read = journalReader.readDeltaJournal;
      jest
        .spyOn(journalReader, 'readDeltaJournal')
        .mockImplementation(async (...args) => {
          if (
            fault === 'verify' &&
            promoting &&
            !injected &&
            retired &&
            !retired.isOpen()
          )
            await stop();
          return read(...args);
        });
      const remove = fs.rm;
      jest.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
        if (
          fault === 'v1-cleanup' &&
          promoting &&
          !injected &&
          path === join(store.directory, 'delta-journal.log')
        )
          await stop();
        return remove(path, options);
      });
      const open = ChatDeltaJournalWriter.open.bind(ChatDeltaJournalWriter);
      jest
        .spyOn(ChatDeltaJournalWriter, 'open')
        .mockImplementation(async (selected, options) => {
          if (
            fault === 'reopen' &&
            promoting &&
            !injected &&
            (await selected.format()) === 'v4'
          )
            await stop();
          return open(selected, options);
        });

      const target = repository(
        {
          ...PROMOTING,
          deltaJournalOnBoundary: async (point) => {
            if (!injected && point === fault) await stop();
          },
        },
        live,
      );
      const state = await target.getState(scope, {
        chatIds: ['chat'],
        fullTranscript: true,
      });
      expect(injected).toBe(true);
      expect(target.getLifecycle(scope)).toBe('ready');
      const published = publishedFaults.has(fault);
      expect(await store.format()).toBe(published ? 'v4' : 'v3');
      expect(state.tabsFile.tabs[0]?.messages.map((row) => row.id)).toEqual([
        'initial',
        'pending',
      ]);
      expect(await target.getRevision(scope)).toBe(1);
      if (!retired) throw new Error('Promotion did not receive its old writer');
      expect(retired.isOpen()).toBe(false);
      await expect(
        retired.commit({
          expectedRevision: 1,
          next: await store.indexes(),
          writes: [],
          mutationIds: ['stale'],
        }),
      ).rejects.toThrow();
      await target.transact(
        scope,
        [
          {
            type: 'message.upserted',
            chatId: 'chat',
            message: message('continued', 'Continued', 'user'),
          },
        ],
        { source: 'provider', mutationId: 'continued' },
      );
      expect(await target.getRevision(scope)).toBe(2);

      // The crash image itself, opened with promotion off, has every
      // acknowledged row and keeps the format it reached.
      jest.restoreAllMocks();
      const imageStore = ChatStorageV2.fromLegacyPaths(pathsAt(crash));
      const image = repository(PROMOTION_OFF, crash);
      const imageState = await image.getState(scope, {
        chatIds: ['chat'],
        fullTranscript: true,
      });
      expect(await image.getRevision(scope)).toBe(1);
      expect(
        imageState.tabsFile.tabs[0]?.messages.map((row) => row.id),
      ).toEqual(['initial', 'pending']);
      expect(await imageStore.format()).toBe(published ? 'v4' : 'v3');
      if (published) {
        await retainPostPublicationChild(target, live);
        await retainPostPublicationChild(image, crash);
      }
      // Fresh promoting repositories resume the image, twice.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const resumed = repository(PROMOTING, crash);
        await resumed.getState(scope);
        expect(await imageStore.format()).toBe('v4');
        expect(await resumed.getRevision(scope)).toBe(published ? 3 : 1);
      }
    },
  );
});

describe('promotion off keeps a promoted or half-promoted scope as it is', () => {
  it('a format 3 scope stays format 3 when promotion is off', async () => {
    const { store } = await seed();
    await repository(PROMOTION_OFF).getState(scope);
    expect(await store.format()).toBe('v3');
  });

  it('removes an empty unpublished format 4 segment but keeps the catalog', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    await expect(
      promoteToFormat4Journal(store, {
        onBoundary: (point) =>
          point === 'manifest-temp-written'
            ? Promise.reject(new Error('before-publication'))
            : Promise.resolve(),
      }),
    ).rejects.toThrow('before-publication');
    const segment = join(store.directory, 'delta-journal-v2.log');
    const catalog = streamCatalogPath(join(store.directory, 'transcripts'));
    expect((await readFile(segment)).length).toBeGreaterThan(0);
    const catalogBefore = await readFile(catalog);
    await repository(PROMOTION_OFF).getState(scope);
    await expect(readFile(segment)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await store.format()).toBe('v3');
    expect(await readFile(catalog)).toEqual(catalogBefore);
  });

  it.each(['nonempty', 'torn', 'selected v4'] as const)(
    'keeps %s journal evidence and never deletes the catalog',
    async (kind) => {
      const { store, backend } = await seed();
      backend.releaseJournal();
      const selectedV1 = await readFile(
        join(store.directory, 'delta-journal.log'),
      );
      await expect(
        promoteToFormat4Journal(store, {
          onBoundary: (point) =>
            point === 'manifest-temp-written'
              ? Promise.reject(new Error('stop'))
              : Promise.resolve(),
        }),
      ).rejects.toThrow('stop');
      const v2 = join(store.directory, 'delta-journal-v2.log');
      if (kind === 'torn') {
        await writeFile(
          v2,
          Buffer.concat([await readFile(v2), Buffer.from('CDJ1')]),
        );
      } else if (kind === 'nonempty') {
        const other = await seed(join(root, 'other'));
        other.backend.releaseJournal();
        const writer = await promoteToFormat4Journal(other.store);
        const current = writer.indexes();
        await writer.commit({
          expectedRevision: 0,
          next: {
            live: { ...current.live, revision: 1 },
            archive: { ...current.archive, revision: 1 },
            recovery: { ...current.recovery, mutationIds: ['evidence'] },
          },
          writes: [],
          mutationIds: ['evidence'],
        });
        await writeFile(
          v2,
          await readFile(join(other.store.directory, 'delta-journal-v2.log')),
        );
      } else {
        await promoteToFormat4Journal(store);
        await writeFile(join(store.directory, 'delta-journal.log'), selectedV1);
      }
      const selected =
        kind === 'selected v4'
          ? v2
          : join(store.directory, 'delta-journal.log');
      const selectedBefore = await readFile(selected);
      const v2Before = await readFile(v2);
      const catalog = streamCatalogPath(join(store.directory, 'transcripts'));
      const catalogBefore = await readFile(catalog);
      await repository(PROMOTION_OFF).getState(scope);
      expect(await readFile(selected)).toEqual(selectedBefore);
      expect(await readFile(v2)).toEqual(v2Before);
      expect(await readFile(catalog)).toEqual(catalogBefore);
      if (kind === 'selected v4')
        await expect(
          readFile(join(store.directory, 'delta-journal.log')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );
});

describe('rollback round trip', () => {
  const delegates = ['first', 'second', 'third'];

  async function rows(
    target: ChatStateV2Repository,
    child: ReturnType<typeof delegate>,
  ): Promise<readonly DelegationChildRow[]> {
    const descriptor = await target.getChildStreamState(scope, child);
    if (!descriptor) throw new Error(`No stream for ${child.delegationId}`);
    const page = await target.getChildStreamPage(
      scope,
      child,
      descriptor.streamRevision,
      undefined,
      100,
    );
    return page.rows;
  }

  it('a promoting build’s scope is read, written and checkpointed with promotion off, then reopened by the promoting build', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    const transcripts = join(store.directory, 'transcripts');
    const written = new Map<string, DelegationChildRow[]>();
    const commit = async (
      target: ChatStateV2Repository,
      child: ReturnType<typeof delegate>,
      sequence: number,
    ): Promise<void> => {
      const key = `${child.delegationId}/${child.runGeneration}`;
      const row = childRow(
        child.delegationId,
        sequence,
        `${key} item ${sequence} 🌲 漢字`,
      );
      await target.commitChildStream(scope, child, `${key}-${sequence}`, [row]);
      written.set(key, [...(written.get(key) ?? []), row]);
    };
    const expectEveryStream = async (
      target: ChatStateV2Repository,
    ): Promise<void> => {
      for (const [key, expected] of written) {
        const [delegationId = '', generation = '0'] = key.split('/');
        expect({
          key,
          rows: await rows(target, delegate(delegationId, Number(generation))),
        }).toEqual({ key, rows: expected });
      }
    };

    // The promoting build promotes on load, then writes three streams across
    // two checkpoints; only the first changes in the second, so the other
    // descriptors keep the earlier checkpoint's stamp (incremental metadata).
    const promoting = repository(PROMOTING);
    await promoting.getState(scope);
    expect(await store.format()).toBe('v4');
    for (const id of delegates) {
      await promoting.openChildStream(scope, delegate(id, 1));
      await commit(promoting, delegate(id, 1), 0);
    }
    await promoting.flushScope(scope);
    await commit(promoting, delegate('first', 1), 1);
    await promoting.flushScope(scope);
    await promoting.drainAll();
    const catalog = parseStreamCatalog(
      await readFile(streamCatalogPath(transcripts)),
    );
    const stamps = await Promise.all(
      delegates.map(async (id) => {
        const descriptor: unknown = JSON.parse(
          await readFile(
            streamRegistryPaths(
              transcripts,
              'chat',
              delegationStreamKey(delegate(id, 1)),
            ).descriptor,
            'utf8',
          ),
        );
        const stamp: unknown =
          typeof descriptor === 'object' && descriptor !== null
            ? Reflect.get(descriptor, 'checkpointRevision')
            : undefined;
        return stamp;
      }),
    );
    expect(stamps[0]).toBe(catalog.checkpointRevision);
    for (const stamp of stamps.slice(1))
      expect(stamp).toBeLessThan(catalog.checkpointRevision);

    // A build with promotion off (v1.18.0 and v1.19.0 ship that way) reads
    // everything, writes the parent and a follow-up generation's stream, and
    // checkpoints. The scope stays format 4.
    const rollback = repository(PROMOTION_OFF);
    await expectEveryStream(rollback);
    expect(await rollback.hasMessage(scope, 'chat', 'initial')).toBe(true);
    await rollback.transact(
      scope,
      [
        {
          type: 'message.upserted',
          chatId: 'chat',
          message: message('during-rollback', 'Written with promotion off'),
        },
      ],
      { source: 'provider', mutationId: 'during-rollback' },
    );
    await rollback.openChildStream(scope, delegate('first', 2));
    await commit(rollback, delegate('first', 2), 0);
    await commit(rollback, delegate('second', 1), 1);
    await rollback.flushScope(scope);
    await expectEveryStream(rollback);
    await rollback.drainAll();
    expect(await store.format()).toBe('v4');

    // The promoting build reopens it, reads every stream and both parent
    // writes, and keeps writing.
    const again = repository(PROMOTING);
    await expectEveryStream(again);
    expect(await again.hasMessage(scope, 'chat', 'during-rollback')).toBe(true);
    await commit(again, delegate('third', 1), 1);
    await again.flushScope(scope);
    await again.drainAll();

    // And a second rollback reads the result.
    const second = repository(PROMOTION_OFF);
    await expectEveryStream(second);
    expect(await store.format()).toBe('v4');
  });
});

describe('the new production defaults are inert while promotion is off (CAN-6192)', () => {
  /** Production options before CAN-6192: no format 4 handling, full restaging. */
  const BEFORE: ChatStateV2RepositoryOptions = {};
  /** Production options after CAN-6192, with the promotion flag off. */
  const AFTER: ChatStateV2RepositoryOptions = {
    enableFormat4: true,
    deltaJournalIncrementalStreamMetadata: true,
    format4Promotion: () => false,
  };

  /** Loads, writes, checkpoints, asks spawn readiness and reopens the scope. */
  async function exercise(
    options: ChatStateV2RepositoryOptions,
    at: string,
  ): Promise<void> {
    const target = repository(options, at);
    await target.getState(scope, { chatIds: ['chat'], fullTranscript: true });
    await target.transact(
      scope,
      [
        streaming('chat', 'initial'),
        {
          type: 'message.upserted',
          chatId: 'chat',
          message: message('reply', 'A reply 🌲 漢字'),
        },
      ],
      { source: 'provider', mutationId: 'reply' },
    );
    await target.transact(
      scope,
      [
        {
          type: 'tab.metadata_patched',
          tabId: 'chat',
          patch: { title: 'Renamed' },
        },
      ],
      { source: 'provider', mutationId: 'rename' },
    );
    await target.generationStoreReadiness(scope);
    await target.flushScope(scope);
    await target.transact(
      scope,
      [
        {
          type: 'message.upserted',
          chatId: 'chat',
          message: message('after-checkpoint', 'After the checkpoint'),
        },
      ],
      { source: 'provider', mutationId: 'after-checkpoint' },
    );
    await target.generationStoreReadiness(scope);
    await target.drainAll();
    const reopened = repository(options, at);
    await reopened.getState(scope, { chatIds: ['chat'], fullTranscript: true });
    await reopened.flushScope(scope);
    await reopened.drainAll();
  }

  async function contents(at: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const file of await snapshotFormat4Files(at))
      files[file.path] = file.sha256;
    return files;
  }

  it('a format 3 scope ends with byte-identical files under the old and new defaults', async () => {
    // Only the clock is fixed, so the files' timestamps match; timers and IO
    // stay real.
    jest.useFakeTimers({
      now: 1_800_000_000_000,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'requestAnimationFrame',
        'cancelAnimationFrame',
        'requestIdleCallback',
        'cancelIdleCallback',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    const base = join(root, 'base');
    const { backend } = await seed(base);
    backend.releaseJournal();
    const before = join(root, 'before');
    const after = join(root, 'after');
    await cp(base, before, { recursive: true });
    await cp(base, after, { recursive: true });

    await exercise(BEFORE, before);
    await exercise(AFTER, after);

    const expected = await contents(before);
    expect(await contents(after)).toEqual(expected);
    expect(await ChatStorageV2.fromLegacyPaths(pathsAt(after)).format()).toBe(
      'v3',
    );
    // Neither the format 4 journal nor any stream metadata exists, so the
    // incremental metadata writer had nothing to write.
    for (const path of Object.keys(expected)) {
      expect(path).not.toMatch(/delta-journal-v2\.log$/);
      expect(path).not.toMatch(/transcripts\/delegations\//);
    }
  });

  it('never attempts a promotion, so the failed-promotion retry path cannot start', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    const promote = jest.spyOn(writerModule, 'promoteToFormat4Journal');
    const target = repository(AFTER);
    await target.getState(scope);
    for (let index = 0; index < 3; index += 1) {
      await target.transact(
        scope,
        [
          {
            type: 'message.upserted',
            chatId: 'chat',
            message: message(`turn-${index}`, 'Activity', 'user'),
          },
        ],
        { source: 'provider', mutationId: `turn-${index}` },
      );
      expect(await target.generationStoreReadiness(scope)).toEqual({
        formatVersion: 3,
        enableFormat4: true,
        promotes: false,
      });
    }
    await target.flushScope(scope);
    expect(promote).not.toHaveBeenCalled();
    expect(await store.format()).toBe('v3');
  });
});

describe('the promotion stop switch (CAN-6192)', () => {
  /** The options a normal build passes, with the flag under the test's control. */
  function switched(flag: { on: boolean }): ChatStateV2RepositoryOptions {
    return { ...PROMOTING, format4Promotion: () => flag.on };
  }

  it('with the switch off a format 3 scope stays format 3 and its spawns stay legacy', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    const target = repository(switched({ on: false }));
    await target.getState(scope);
    expect(await store.format()).toBe('v3');
    expect(await target.generationStoreReadiness(scope)).toEqual({
      formatVersion: 3,
      enableFormat4: true,
      promotes: false,
    });
    expect(await store.format()).toBe('v3');
  });

  it('with the switch on a format 3 scope promotes on load', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    const target = repository(switched({ on: true }));
    await target.getState(scope);
    expect(await store.format()).toBe('v4');
    expect(await target.generationStoreReadiness(scope)).toMatchObject({
      formatVersion: 4,
    });
  });

  it('turning the switch off keeps a promoted scope in format 4 with stream generations', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    const flag = { on: true };
    const promoting = repository(switched(flag));
    await promoting.getState(scope);
    await promoting.openChildStream(scope, delegate('first', 1));
    await promoting.commitChildStream(scope, delegate('first', 1), 'first-0', [
      childRow('first', 0, 'Before the switch went off'),
    ]);
    await promoting.flushScope(scope);
    await promoting.drainAll();
    expect(await store.format()).toBe('v4');

    flag.on = false;
    const stopped = repository(switched(flag));
    expect(await stopped.generationStoreReadiness(scope)).toMatchObject({
      formatVersion: 4,
      enableFormat4: true,
    });
    await stopped.openChildStream(scope, delegate('first', 2));
    const after = childRow('first', 0, 'After the switch went off');
    const committed = await stopped.commitChildStream(
      scope,
      delegate('first', 2),
      'first-2-0',
      [after],
    );
    await stopped.flushScope(scope);
    expect(
      await stopped.getChildStreamMessage(
        scope,
        delegate('first', 2),
        after.id,
        committed.descriptor.streamRevision,
      ),
    ).toEqual(after);
    expect(await store.format()).toBe('v4');
  });

  it('turning the switch off while a failed promotion’s retry is due stops reconciling until it is back on', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    let attempts = 0;
    const flag = { on: true };
    const target = repository({
      ...switched(flag),
      deltaJournalPromotionRetryMs: 10,
      deltaJournalOnBoundary: (point) => {
        if (point === 'catalog-temp-written') {
          attempts += 1;
          if (attempts === 1) return Promise.reject(new Error('first-fault'));
        }
        return Promise.resolve();
      },
    });
    await target.getState(scope);
    expect(attempts).toBe(1);
    expect(await store.format()).toBe('v3');

    // The retry's backoff passes and the scope sees activity, so the retry is
    // due, but the switch is now off. Cap the reconciliation loop so a
    // regression fails here instead of spinning forever.
    flag.on = false;
    now += 10;
    const wantsRepromotion: unknown = Reflect.get(
      ChatStateV2Backend.prototype,
      'wantsRepromotion',
    );
    if (typeof wantsRepromotion !== 'function')
      throw new Error('wantsRepromotion is missing');
    let asked = 0;
    jest
      .spyOn(ChatStateV2Backend.prototype, 'wantsRepromotion')
      .mockImplementation(function (this: ChatStateV2Backend): boolean {
        asked += 1;
        if (asked > 200) return false;
        const due: unknown = Reflect.apply(wantsRepromotion, this, []);
        return due === true;
      });
    for (let index = 0; index < 2; index += 1) {
      await target.transact(
        scope,
        [
          {
            type: 'message.upserted',
            chatId: 'chat',
            message: message(`off-${index}`, 'While the switch is off', 'user'),
          },
        ],
        { source: 'provider', mutationId: `off-${index}` },
      );
      await target.getRevision(scope);
    }
    // The runaway loop queues itself after each reconcile, so give it real
    // time to show.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(asked).toBeLessThan(20);
    expect(attempts).toBe(1);
    expect(await store.format()).toBe('v3');

    // Back on, the kept retry runs at the next activity.
    flag.on = true;
    await target.transact(
      scope,
      [
        {
          type: 'message.upserted',
          chatId: 'chat',
          message: message('on-again', 'The switch is back on', 'user'),
        },
      ],
      { source: 'provider', mutationId: 'on-again' },
    );
    await target.getRevision(scope);
    expect(attempts).toBe(2);
    expect(await store.format()).toBe('v4');
  });

  it('turning the switch on promotes a loaded format 3 scope at its next spawn, not only after a reload', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    const flag = { on: false };
    const target = repository(switched(flag));
    await target.getState(scope);
    expect(await store.format()).toBe('v3');
    flag.on = true;
    expect(await target.generationStoreReadiness(scope)).toEqual({
      formatVersion: 4,
      enableFormat4: true,
      promotes: false,
    });
    expect(await store.format()).toBe('v4');
  });
});

describe('an older reader refuses a promoted scope', () => {
  it('a format 3 reader refuses with a newer-format error and changes no byte', async () => {
    const { store, backend } = await seed();
    backend.releaseJournal();
    const promoting = repository(PROMOTING);
    await promoting.getState(scope);
    await promoting.openChildStream(scope, delegate('first', 1));
    await promoting.commitChildStream(scope, delegate('first', 1), 'first-0', [
      childRow('first', 0, 'Before the downgrade'),
    ]);
    await promoting.flushScope(scope);
    await promoting.drainAll();
    expect(await store.format()).toBe('v4');

    const before = await snapshotFormat4Files(root);
    const older = ChatStorageV2.fromLegacyPaths(pathsAt(root), {
      maxManifestVersion: 3,
    });
    const reader = new ChatStateV2Backend(older, { deltaJournal: {} });
    await expect(reader.load()).rejects.toBeInstanceOf(
      ChatStorageNewerFormatError,
    );
    reader.releaseJournal();
    await reader.disposeArtifactMaintenance();
    expect(await snapshotFormat4Files(root)).toEqual(before);
  });
});

describe('CAN-7167 chat storage backup and restore', () => {
  const rows: StorageOwnershipRow[] = [
    {
      id: 'chat_storage_v2',
      transitionOwner: 'legacy',
      currentWriters: ['electron_main'],
      schemaVersion: 2,
      backupPolicy: 'required_before_flip',
      backupShape: 'namespace_backup',
    },
    {
      id: 'chat_storage_manifests',
      transitionOwner: 'legacy',
      currentWriters: ['electron_main'],
      schemaVersion: 1,
      backupPolicy: 'required_before_flip',
      backupShape: 'namespace_backup',
    },
  ];
  const plenty = (): Promise<number> =>
    Promise.resolve(Number.MAX_SAFE_INTEGER);
  const host = (
    dataRoot: string,
  ): Omit<ChatStorageRestoreOptions, 'acceptNewerLoss'> => ({
    dataRoot,
    isOutsideCheckouts: (): boolean => true,
    syncDirectory: (): Promise<'flushed'> => Promise.resolve('flushed'),
    flushRequiresWriteHandle: process.platform === 'win32',
    quiesce: <T>(operation: () => Promise<T>): Promise<T> => operation(),
    freeBytes: plenty,
    ownership: rows,
  });
  const person = { confirmedBy: 'person' as const, log: (): void => undefined };

  /** The chat store's files under `at`, by content only. */
  async function chatBytes(
    at: string,
  ): Promise<Array<{ path: string; size: number; sha256: string }>> {
    const files: Array<{ path: string; size: number; sha256: string }> = [];
    for (const folder of ['chat-storage-v2', 'chat-storage-manifests'])
      for (const { path, size, sha256 } of await snapshotFormat4Files(
        join(at, folder),
      ).catch(() => []))
        files.push({ path: `${folder}/${path}`, size, sha256 });
    return files;
  }

  /** A promoted format 4 scope with one delegation stream, settled on disk. */
  async function promotedScope(at: string): Promise<void> {
    const { backend } = await seed(at);
    backend.releaseJournal();
    const promoting = repository(PROMOTING, at);
    await promoting.getState(scope);
    await promoting.openChildStream(scope, delegate('kept', 1));
    await promoting.commitChildStream(scope, delegate('kept', 1), 'kept-0', [
      childRow('kept', 0, 'Kept by the backup'),
    ]);
    await promoting.flushScope(scope);
    await promoting.drainAll();
  }

  it('a restore at the original path brings back every row, byte for byte', async () => {
    await promotedScope(root);
    const before = await chatBytes(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
      freeBytes: plenty,
    });
    expect(records.map((record) => record.namespaceId)).toEqual([
      'chat_storage_v2',
      'chat_storage_manifests',
    ]);
    await rm(join(root, 'chat-storage-manifests'), {
      recursive: true,
      force: true,
    });
    await writeFile(
      join(root, 'chat-storage-v2', 'scope', 'live-index.json'),
      'damaged',
    );
    const result = await restoreChatStorageBackup(records, {
      ...host(root),
      acceptNewerLoss: person,
    });
    expect(result.restored).toEqual([
      'chat-storage-v2',
      'chat-storage-manifests',
    ]);
    expect(await chatBytes(root)).toEqual(before);
    const reopened = repository(PROMOTING);
    const state = await reopened.getState(scope, {
      chatIds: ['chat'],
      fullTranscript: true,
    });
    expect(reopened.getLifecycle(scope)).toBe('ready');
    expect(state.tabsFile.tabs[0]?.messages.map((row) => row.id)).toEqual([
      'initial',
    ]);
    const descriptor = await reopened.openChildStream(
      scope,
      delegate('kept', 1),
    );
    expect(
      await reopened.getChildStreamMessage(
        scope,
        delegate('kept', 1),
        'kept-item-0',
        descriptor.streamRevision,
      ),
    ).toEqual(childRow('kept', 0, 'Kept by the backup'));
  });

  it('a scope moved with a pending format 4 marker fails closed, and a restore into another data root refuses', async () => {
    const live = join(root, 'live');
    const moved = join(root, 'moved');
    await promotedScope(live);
    let taken = false;
    const crashing = repository(
      {
        ...PROMOTING,
        deltaJournalOnBoundary: async (point) => {
          if (!taken && point === 'checkpoint-publishing-marked') {
            taken = true;
            await cp(live, moved, {
              recursive: true,
              filter: (src) =>
                basename(src) !== CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
            });
            throw new Error('fault:checkpoint-publishing-marked');
          }
        },
      },
      live,
    );
    await crashing.getState(scope);
    await crashing.commitChildStream(scope, delegate('kept', 1), 'kept-1', [
      childRow('kept', 1, 'Staged when the scope moved'),
    ]);
    await crashing.flushScope(scope).catch(() => undefined);
    await drainOpenRepositories();
    expect(taken).toBe(true);
    const image = await chatBytes(moved);
    const reopened = repository(PROMOTING, moved);
    await expect(reopened.getState(scope)).rejects.toThrow(
      'Invalid checkpoint metadata path or digest',
    );
    expect(reopened.getLifecycle(scope)).toBe('recovery_error');
    await drainOpenRepositories();
    expect(await chatBytes(moved)).toEqual(image);

    const original = join(root, 'original');
    const elsewhere = join(root, 'elsewhere');
    await promotedScope(original);
    const records = await backupChatStorage({
      ...host(original),
      name: 'before-flip',
      freeBytes: plenty,
    });
    await cp(original, elsewhere, {
      recursive: true,
      filter: (src) => basename(src) !== CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
    });
    await rm(join(elsewhere, 'chat-storage-manifests'), {
      recursive: true,
      force: true,
    });
    const untouched = await chatBytes(elsewhere);
    await expect(
      restoreChatStorageBackup(records, {
        ...host(elsewhere),
        acceptNewerLoss: person,
      }),
    ).rejects.toMatchObject({
      name: 'ChatStorageBackupError',
      code: 'DATA_ROOT_MOVED',
    });
    expect(await chatBytes(elsewhere)).toEqual(untouched);
  });

  it('a restore over newer chats refuses unless a person confirms, then moves them aside', async () => {
    await promotedScope(root);
    const backedUp = await chatBytes(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
      freeBytes: plenty,
    });
    const newer = repository(PROMOTING);
    await newer.transact(
      scope,
      [
        {
          type: 'message.upserted',
          chatId: 'chat',
          message: message('after-backup', 'Written after the backup', 'user'),
        },
      ],
      { source: 'provider', mutationId: 'after-backup' },
    );
    await newer.flushScope(scope);
    await drainOpenRepositories();
    const changed = await chatBytes(root);
    expect(changed).not.toEqual(backedUp);
    await expect(
      restoreChatStorageBackup(records, host(root)),
    ).rejects.toMatchObject({ code: 'NEWER_STATE' });
    expect(await chatBytes(root)).toEqual(changed);

    const logged: string[][] = [];
    const result = await restoreChatStorageBackup(records, {
      ...host(root),
      acceptNewerLoss: {
        confirmedBy: 'person',
        log: (loss) => logged.push([...loss.folders]),
      },
    });
    expect(logged).toEqual([['chat-storage-v2']]);
    expect(await chatBytes(root)).toEqual(backedUp);
    if (result.setAside === undefined) throw new Error('Nothing was set aside');
    expect(
      await chatBytes(
        join(root, ...result.setAside.split('/'), 'chat_storage_v2'),
      ),
    ).toEqual(
      changed.filter(({ path }) => path.startsWith('chat-storage-v2/')),
    );
  });

  it('production ownership rows refuse a chat storage backup', async () => {
    await promotedScope(root);
    const { ownership, ...production } = host(root);
    expect(ownership).toHaveLength(2);
    await expect(
      backupChatStorage({
        ...production,
        name: 'before-flip',
        freeBytes: plenty,
      }),
    ).rejects.toMatchObject({ code: 'NOT_REQUIRED_BEFORE_FLIP' });
    expect(await fs.readdir(root)).not.toContain('backups');
  });

  it('a volume without room for the copy and its restore test refuses before writing', async () => {
    await promotedScope(root);
    const total = (await chatBytes(root)).reduce(
      (sum, { size }) => sum + size,
      0,
    );
    await expect(
      backupChatStorage({
        ...host(root),
        name: 'before-flip',
        freeBytes: (): Promise<number> => Promise.resolve(total * 2 - 1),
      }),
    ).rejects.toBeInstanceOf(ChatStorageBackupError);
    expect(await fs.readdir(root)).not.toContain('backups');
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
      freeBytes: (): Promise<number> => Promise.resolve(total * 2),
    });
    expect(records).toHaveLength(2);
    await rm(join(root, 'chat-storage-v2'), { recursive: true, force: true });
    const damaged = await chatBytes(root);
    const staged =
      total - (await chatBytes(root)).reduce((sum, { size }) => sum + size, 0);
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        acceptNewerLoss: person,
        freeBytes: (): Promise<number> => Promise.resolve(staged - 1),
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_SPACE' });
    expect(await chatBytes(root)).toEqual(damaged);
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        acceptNewerLoss: person,
        freeBytes: (): Promise<number> => Promise.resolve(staged),
      }),
    ).resolves.toMatchObject({ restored: ['chat-storage-v2'] });
  });

  it('a backup that never wrote its records is not restorable and the next backup removes it', async () => {
    await promotedScope(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'interrupted',
      freeBytes: plenty,
    });
    const interrupted = join(root, 'backups', 'chat-storage', 'interrupted');
    await rm(join(interrupted, 'records.json'));
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        acceptNewerLoss: person,
      }),
    ).rejects.toMatchObject({ code: 'NO_RECORDS' });
    await backupChatStorage({ ...host(root), name: 'next', freeBytes: plenty });
    expect(
      (await fs.readdir(join(root, 'backups', 'chat-storage'))).sort(),
    ).toEqual(['next']);
  });

  /** Every folder at or below `top`. */
  async function foldersFrom(top: string): Promise<string[]> {
    const found = [top];
    for (const entry of await fs.readdir(top, { withFileTypes: true }))
      if (entry.isDirectory())
        found.push(...(await foldersFrom(join(top, entry.name))));
    return found;
  }

  it('every folder a backup or a restore creates is flushed into its parent', async () => {
    await promotedScope(root);
    await cp(
      join(root, 'chat-storage-v2'),
      join(root, 'workspaces', 'ws', 'chat-storage-v2'),
      { recursive: true },
    );
    // The backup names its folders from the real data root; a temp folder
    // behind a link (macOS /var) or a short name (Windows) must match it.
    const at = await fs.realpath(root);
    const flushed = new Set<string>();
    const recording = {
      ...host(at),
      syncDirectory: (folder: string): Promise<'flushed'> => {
        flushed.add(folder);
        return Promise.resolve('flushed');
      },
      clock: (): number => 1,
    };
    const records = await backupChatStorage({
      ...recording,
      name: 'before-flip',
    });
    await writeFile(
      join(root, 'workspaces', 'ws', 'chat-storage-v2', 'newer.json'),
      'newer',
    );
    const result = await restoreChatStorageBackup(records, {
      ...recording,
      acceptNewerLoss: person,
    });
    expect(result.setAside).toBe(
      'backups/chat-storage/before-flip.pre-restore-1',
    );
    const aside = join(
      at,
      'backups',
      'chat-storage',
      'before-flip.pre-restore-1',
    );
    const created = [
      ...(await foldersFrom(
        join(at, 'backups', 'chat-storage', 'before-flip'),
      )),
      aside,
      join(aside, 'chat_storage_v2'),
      join(aside, 'chat_storage_v2', 'workspaces'),
      join(aside, 'chat_storage_v2', 'workspaces', 'ws'),
      join(aside, 'chat_storage_v2', 'workspaces', 'ws', 'chat-storage-v2'),
    ];
    const unflushed = created.filter(
      (folder) => !flushed.has(join(folder, '..')),
    );
    expect(unflushed).toEqual([]);
  });

  it('a restore stopped after it moved a folder aside resumes without asking again', async () => {
    await promotedScope(root);
    const backedUp = await chatBytes(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const changed = await chatBytes(root);
    const kept = join(
      root,
      'backups',
      'chat-storage',
      'before-flip.pre-restore-1',
      'chat_storage_v2',
      'chat-storage-v2',
    );
    let stopped = false;
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        clock: (): number => 1,
        acceptNewerLoss: person,
        syncDirectory: async (
          folder: string,
        ): Promise<'flushed' | 'unsupported'> => {
          if (!stopped && folder === root && (await isFolder(kept))) {
            stopped = true;
            return 'unsupported';
          }
          return 'flushed';
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
    expect(stopped).toBe(true);
    expect(await fs.readdir(root)).not.toContain('chat-storage-v2');

    const result = await restoreChatStorageBackup(records, {
      ...host(root),
      clock: (): number => 2,
    });
    expect(await chatBytes(root)).toEqual(backedUp);
    expect(result.setAside).toBe(
      'backups/chat-storage/before-flip.pre-restore-1',
    );
    expect(await chatBytes(join(kept, '..'))).toEqual(
      changed.filter(({ path }) => path.startsWith('chat-storage-v2/')),
    );
  });

  /** The staging folders restores left beside the backups. */
  async function stagingFolders(): Promise<string[]> {
    const folder = join(root, 'backups', 'chat-storage');
    return (await fs.readdir(folder))
      .filter((name) => name.includes('.restore-'))
      .map((name) => join(folder, name));
  }

  async function bytesBelow(path: string): Promise<number> {
    let total = 0;
    for (const entry of await fs.readdir(path, { withFileTypes: true }))
      total += entry.isDirectory()
        ? await bytesBelow(join(path, entry.name))
        : (await fs.stat(join(path, entry.name))).size;
    return total;
  }

  it('a stopped restore reclaims its staged copies before it checks for room', async () => {
    await promotedScope(root);
    const backedUp = await chatBytes(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const need = backedUp
      .filter(({ path }) => path.startsWith('chat-storage-v2/'))
      .reduce((sum, { size }) => sum + size, 0);
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        clock: (): number => 1,
        acceptNewerLoss: person,
        syncDirectory: (folder: string): Promise<'flushed' | 'unsupported'> =>
          Promise.resolve(
            folder.includes('.restore-') ? 'unsupported' : 'flushed',
          ),
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
    const [leftover] = await stagingFolders();
    if (leftover === undefined) throw new Error('Nothing was staged');
    expect(await bytesBelow(leftover)).toBe(need);

    const result = await restoreChatStorageBackup(records, {
      ...host(root),
      clock: (): number => 2,
      freeBytes: async (): Promise<number> => {
        let used = 0;
        for (const folder of await stagingFolders())
          used += await bytesBelow(folder);
        return need - used;
      },
    });
    expect(await chatBytes(root)).toEqual(backedUp);
    expect(result.setAside).toBe(
      'backups/chat-storage/before-flip.pre-restore-1',
    );
  });

  it('a restore stopped before its install was flushed flushes it on the rerun', async () => {
    await promotedScope(root);
    const backedUp = await chatBytes(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const kept = join(
      root,
      'backups',
      'chat-storage',
      'before-flip.pre-restore-1',
      'chat_storage_v2',
      'chat-storage-v2',
    );
    let stopped = false;
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        clock: (): number => 1,
        acceptNewerLoss: person,
        syncDirectory: async (
          folder: string,
        ): Promise<'flushed' | 'unsupported'> => {
          const staged = await stagingFolders();
          if (
            !stopped &&
            folder === root &&
            (await isFolder(kept)) &&
            staged.length > 0 &&
            !(await isFolder(
              join(staged[0] ?? '', 'chat_storage_v2', 'chat-storage-v2'),
            ))
          ) {
            stopped = true;
            return 'unsupported';
          }
          return 'flushed';
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
    expect(stopped).toBe(true);
    expect(await chatBytes(root)).toEqual(backedUp);

    const flushed = new Set<string>();
    const result = await restoreChatStorageBackup(records, {
      ...host(root),
      clock: (): number => 2,
      syncDirectory: (folder: string): Promise<'flushed'> => {
        flushed.add(folder);
        return Promise.resolve('flushed');
      },
    });
    expect(result).toEqual({
      restored: [],
      setAside: 'backups/chat-storage/before-flip.pre-restore-1',
    });
    expect(flushed.has(root)).toBe(true);
    expect(flushed.has(join(kept, '..'))).toBe(true);
    expect(
      await fs.readdir(join(root, 'backups', 'chat-storage', 'before-flip')),
    ).not.toContain('restore-journal.json');
  });

  it('a rerun flushes the set-aside path a stopped run made before moving chats into it', async () => {
    await promotedScope(root);
    const backedUp = await chatBytes(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const changed = await chatBytes(root);
    const aside = join(
      root,
      'backups',
      'chat-storage',
      'before-flip.pre-restore-1',
    );
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        clock: (): number => 1,
        acceptNewerLoss: person,
        syncDirectory: (folder: string): Promise<'flushed' | 'unsupported'> =>
          Promise.resolve(folder === aside ? 'unsupported' : 'flushed'),
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
    expect(await isFolder(join(aside, 'chat_storage_v2'))).toBe(true);
    expect(await chatBytes(root)).toEqual(changed);

    const liveWhenAsideFlushed: boolean[] = [];
    const result = await restoreChatStorageBackup(records, {
      ...host(root),
      clock: (): number => 2,
      syncDirectory: async (folder: string): Promise<'flushed'> => {
        if (folder === aside)
          liveWhenAsideFlushed.push(
            await isFolder(join(root, 'chat-storage-v2')),
          );
        return 'flushed';
      },
    });
    expect(liveWhenAsideFlushed[0]).toBe(true);
    expect(await chatBytes(root)).toEqual(backedUp);
    expect(result.setAside).toBe(
      'backups/chat-storage/before-flip.pre-restore-1',
    );
  });

  it('a rerun flushes a move aside a stopped run left unflushed before installing', async () => {
    await promotedScope(root);
    const backedUp = await chatBytes(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const asideRow = join(
      root,
      'backups',
      'chat-storage',
      'before-flip.pre-restore-1',
      'chat_storage_v2',
    );
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        clock: (): number => 1,
        acceptNewerLoss: person,
        syncDirectory: (folder: string): Promise<'flushed' | 'unsupported'> =>
          Promise.resolve(folder === asideRow ? 'unsupported' : 'flushed'),
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
    expect(await isFolder(join(asideRow, 'chat-storage-v2'))).toBe(true);
    expect(await isFolder(join(root, 'chat-storage-v2'))).toBe(false);

    const liveWhenMoveFlushed: boolean[] = [];
    await restoreChatStorageBackup(records, {
      ...host(root),
      clock: (): number => 2,
      syncDirectory: async (folder: string): Promise<'flushed'> => {
        if (folder === asideRow)
          liveWhenMoveFlushed.push(
            await isFolder(join(root, 'chat-storage-v2')),
          );
        return 'flushed';
      },
    });
    expect(liveWhenMoveFlushed[0]).toBe(false);
    expect(await chatBytes(root)).toEqual(backedUp);
  });

  it('a rerun after a stopped restore asks again when the chats changed since, then sets them aside separately', async () => {
    await promotedScope(root);
    const backedUp = await chatBytes(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const changed = await chatBytes(root);
    const chatStorage = join(root, 'backups', 'chat-storage');
    const kept = join(
      chatStorage,
      'before-flip.pre-restore-1',
      'chat_storage_v2',
      'chat-storage-v2',
    );
    let stopped = false;
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        clock: (): number => 1,
        acceptNewerLoss: person,
        syncDirectory: async (
          folder: string,
        ): Promise<'flushed' | 'unsupported'> => {
          if (!stopped && folder === root && (await isFolder(kept))) {
            stopped = true;
            return 'unsupported';
          }
          return 'flushed';
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
    expect(stopped).toBe(true);

    await fs.mkdir(join(root, 'chat-storage-v2'));
    await writeFile(join(root, 'chat-storage-v2', 'fresh.json'), 'fresh');
    const workspace = join(root, 'workspaces', 'ws', 'chat-storage-v2');
    await fs.mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'fresh.json'), 'fresh');
    const fresh = await chatBytes(root);
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        clock: (): number => 2,
      }),
    ).rejects.toMatchObject({ code: 'NEWER_STATE' });
    expect(await chatBytes(root)).toEqual(fresh);
    expect(await readFile(join(workspace, 'fresh.json'), 'utf8')).toBe('fresh');

    const logged: string[][] = [];
    const result = await restoreChatStorageBackup(records, {
      ...host(root),
      clock: (): number => 2,
      acceptNewerLoss: {
        confirmedBy: 'person',
        log: (loss) => logged.push([...loss.folders]),
      },
    });
    expect(logged).toEqual([
      ['chat-storage-v2', 'workspaces/ws/chat-storage-v2'],
    ]);
    expect(await chatBytes(root)).toEqual(backedUp);
    expect(await isFolder(workspace)).toBe(false);
    expect(result.setAside).toBe(
      'backups/chat-storage/before-flip.pre-restore-2',
    );
    const second = join(
      chatStorage,
      'before-flip.pre-restore-2',
      'chat_storage_v2',
    );
    expect(await chatBytes(second)).toEqual(
      fresh.filter(({ path }) => path.startsWith('chat-storage-v2/')),
    );
    expect(
      await readFile(
        join(second, 'workspaces', 'ws', 'chat-storage-v2', 'fresh.json'),
        'utf8',
      ),
    ).toBe('fresh');
    expect(await chatBytes(join(kept, '..'))).toEqual(
      changed.filter(({ path }) => path.startsWith('chat-storage-v2/')),
    );
  });

  it('a restore refuses a backup copy changed or added to after it was taken', async () => {
    await promotedScope(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const changed = await chatBytes(root);
    const copy = join(
      root,
      'backups',
      'chat-storage',
      'before-flip',
      'chat_storage_v2',
      'chat-storage-v2',
    );
    const index = join(copy, 'scope', 'live-index.json');
    const original = await readFile(index);
    const refused = {
      code: 'BACKUP_UNVERIFIED',
      message: 'The backup does not match its records.',
    };
    await writeFile(index, 'changed');
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        acceptNewerLoss: person,
      }),
    ).rejects.toMatchObject(refused);
    await writeFile(index, original);
    await writeFile(join(copy, 'planted.json'), 'planted');
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        acceptNewerLoss: person,
      }),
    ).rejects.toMatchObject(refused);
    expect(await chatBytes(root)).toEqual(changed);
  });

  it('a restore refuses records that are not the ones the backup wrote', async () => {
    await promotedScope(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const changed = await chatBytes(root);
    await writeFile(
      join(root, 'backups', 'chat-storage', 'before-flip', 'records.json'),
      JSON.stringify([records[1], records[0]]),
    );
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        acceptNewerLoss: person,
      }),
    ).rejects.toMatchObject({
      code: 'BACKUP_UNVERIFIED',
      message: 'The backup’s records are not these records.',
    });
    expect(await chatBytes(root)).toEqual(changed);
  });

  it('a restore stops on a folder that changes while it runs and leaves that folder as it is', async () => {
    await promotedScope(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const journal = join(
      root,
      'backups',
      'chat-storage',
      'before-flip',
      'restore-journal.json',
    );
    const late = join(root, 'chat-storage-manifests', 'late.json');
    let changedLate = false;
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        acceptNewerLoss: person,
        syncDirectory: async (): Promise<'flushed'> => {
          if (
            !changedLate &&
            (await fs.stat(journal).catch(() => undefined)) !== undefined
          ) {
            changedLate = true;
            await writeFile(late, 'late');
          }
          return 'flushed';
        },
      }),
    ).rejects.toMatchObject({
      code: 'BACKUP_UNVERIFIED',
      message: 'chat-storage-manifests changed while it was being restored.',
    });
    expect(changedLate).toBe(true);
    expect(await readFile(late, 'utf8')).toBe('late');
  });

  it('a restore refuses symbolic links in the live chats and in the backup copy', async () => {
    await promotedScope(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const changed = await chatBytes(root);
    const outside = await mkdtemp(join(tmpdir(), 'format4-outside-'));
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      const linked = join(root, 'workspaces', 'linked');
      await fs.mkdir(join(root, 'workspaces'));
      await fs.symlink(outside, linked, type);
      await expect(
        restoreChatStorageBackup(records, {
          ...host(root),
          acceptNewerLoss: person,
        }),
      ).rejects.toMatchObject({
        code: 'BACKUP_UNVERIFIED',
        message: 'workspaces/linked is a symbolic link.',
      });
      await rm(linked, { recursive: true, force: true });
      await fs.symlink(
        outside,
        join(
          root,
          'backups',
          'chat-storage',
          'before-flip',
          'chat_storage_v2',
          'chat-storage-v2',
          'linked',
        ),
        type,
      );
      await expect(
        restoreChatStorageBackup(records, {
          ...host(root),
          acceptNewerLoss: person,
        }),
      ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
      await expect(
        restoreChatStorageBackup(records, {
          ...host(root),
          acceptNewerLoss: person,
        }),
      ).rejects.toThrow(/linked is neither a regular file nor a folder\.$/);
      expect(await chatBytes(root)).toEqual(changed);
      expect(await fs.readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('production ownership rows refuse a chat storage restore', async () => {
    await promotedScope(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const changed = await chatBytes(root);
    const { ownership, ...production } = host(root);
    expect(ownership).toHaveLength(2);
    await expect(
      restoreChatStorageBackup(records, {
        ...production,
        acceptNewerLoss: person,
      }),
    ).rejects.toMatchObject({ name: 'NamespaceBackupRecordError' });
    expect(await chatBytes(root)).toEqual(changed);
  });

  it('a restore journal naming a folder outside the chat store layout is refused', async () => {
    await promotedScope(root);
    const records = await backupChatStorage({
      ...host(root),
      name: 'before-flip',
    });
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    const changed = await chatBytes(root);
    await writeFile(
      join(
        root,
        'backups',
        'chat-storage',
        'before-flip',
        'restore-journal.json',
      ),
      JSON.stringify({
        version: 1,
        before: {
          chat_storage_v2: { '../../outside/chat-storage-v2': 'digest' },
          chat_storage_manifests: {},
        },
        aside: 'backups/chat-storage/before-flip.pre-restore-1',
        staging: `backups/chat-storage/before-flip.restore-${randomUUID()}`,
      }),
    );
    await expect(
      restoreChatStorageBackup(records, {
        ...host(root),
        acceptNewerLoss: person,
      }),
    ).rejects.toMatchObject({
      code: 'BACKUP_UNVERIFIED',
      message: 'Another restore from this backup is unfinished.',
    });
    expect(await chatBytes(root)).toEqual(changed);
  });

  it('the next backup removes a restore test copy a crashed backup left, and keeps restore folders', async () => {
    await promotedScope(root);
    await backupChatStorage({ ...host(root), name: 'first' });
    const chatStorage = join(root, 'backups', 'chat-storage');
    const leftBehind = [
      `first.restore-test-${randomUUID()}`,
      `first.restore-${randomUUID()}`,
      'first.pre-restore-1',
    ];
    for (const name of leftBehind)
      await cp(
        join(chatStorage, 'first', 'chat_storage_v2'),
        join(chatStorage, name),
        { recursive: true },
      );
    await backupChatStorage({ ...host(root), name: 'second' });
    expect((await fs.readdir(chatStorage)).sort()).toEqual(
      ['first', 'second', ...leftBehind.slice(1)].sort(),
    );
  });

  async function isFolder(path: string): Promise<boolean> {
    return (await fs.stat(path).catch(() => undefined))?.isDirectory() ?? false;
  }
});
