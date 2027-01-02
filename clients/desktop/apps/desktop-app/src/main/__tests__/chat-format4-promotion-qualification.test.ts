import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import fs from 'node:fs/promises';
import * as writerModule from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import * as journalReader from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/replay';
import { streamCatalogPath } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/stream-registry';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import {
  ChatDeltaJournalWriter,
  promoteToFormat4Journal,
  type DeltaJournalBoundary,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import {
  backupChatStorage,
  restoreChatStorageBackup,
  type ChatStorageRestoreOptions,
} from '@canopy/core-runtime/node/chat/storage/chat-storage-backup';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { ChatStorageNewerFormatError } from '../lib/chat-delta-journal/format';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  releaseChatScopeWriterLock,
} from '../lib/chat-delta-journal/writer-lock';
import '../lib/chat-storage-host-ports';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import {
  ChatStateV2Repository,
  type ChatStateV2RepositoryOptions,
} from '../services/chat-state-v2-repository';
import { message, scopeSource } from './helpers/chat-delta-journal-harness';
import {
  drainAfterTest,
  drainOpenRepositories,
  streaming,
} from './helpers/chat-delta-journal-scope';
import { snapshotFormat4Files } from './helpers/chat-format4-scope';

const DAEMON = { writerPrincipal: 'daemon' } as const;

jest.setTimeout(60_000);

const SCOPE = { projectId: 'project', worktreeId: 'scope' };
const NEWEST: ChatStateV2RepositoryOptions = {
  enableFormat4: true,
  deltaJournalIncrementalStreamMetadata: true,
};
const PROVIDER = 'provider' as const;
const previousDataDir = process.env.CANOPY_DATA_DIR;
let root: string;

const storeAt = (
  at: string,
  options?: Parameters<typeof ChatStorageV2.fromLegacyPaths>[1],
): ChatStorageV2 =>
  ChatStorageV2.fromLegacyPaths(
    {
      tabs: join(at, 'chats', 'scope.json'),
      archives: join(at, 'chat-archives', 'scope.json'),
      journal: join(at, 'chat-journals', 'scope.jsonl'),
    },
    options,
  );
const open = (
  options: ChatStateV2RepositoryOptions = {},
  at = root,
): ChatStateV2Repository =>
  drainAfterTest(
    new ChatStateV2Repository({
      ...DAEMON,
      resolvePaths: () => ({
        tabs: join(at, 'chats', 'scope.json'),
        archives: join(at, 'chat-archives', 'scope.json'),
        journal: join(at, 'chat-journals', 'scope.jsonl'),
      }),
      deltaJournalIdleCheckpointMs: 60_000,
      ...options,
    }),
  );
async function format3Chat(at = root, unsaved = true): Promise<ChatStorageV2> {
  const store = storeAt(at);
  await store.migrate(
    scopeSource([
      { id: 'chat', messages: [message('initial', 'Initial', 'user')] },
    ]),
    undefined,
    DAEMON,
  );
  const backend = new ChatStateV2Backend(store, {
    ...DAEMON,
    enableFormat4: true,
    deltaJournal: {},
  });
  await backend.promoteToDeltaJournal();
  if (unsaved)
    await backend.transact(
      () => [
        streaming('chat', 'initial'),
        {
          type: 'message.upserted',
          chatId: 'chat',
          message: message('pending', 'Not checkpointed yet'),
        },
      ],
      { source: PROVIDER, mutationId: 'pending' },
    );
  backend.releaseJournal();
  return store;
}
const say = (chats: ChatStateV2Repository, id: string): Promise<unknown> =>
  chats.transact(
    SCOPE,
    [
      {
        type: 'message.upserted',
        chatId: 'chat',
        message: message(id, id, 'user'),
      },
    ],
    { source: PROVIDER, mutationId: id },
  );
async function messages(chats: ChatStateV2Repository): Promise<string[]> {
  const { tabsFile } = await chats.getState(SCOPE, {
    chatIds: ['chat'],
    fullTranscript: true,
  });
  return (tabsFile.tabs[0]?.messages ?? []).map(({ id }) => id);
}
const agent = (
  delegationId: string,
  runGeneration = 1,
): Parameters<ChatStateV2Repository['openChildStream']>[1] => ({
  kind: 'delegation',
  chatId: 'chat',
  delegationId,
  runGeneration,
});
const reply = (id: string, sequence: number): DelegationChildRow => ({
  ...message(`${id}-${sequence}`, `${id} item ${sequence} 🌲 漢字`),
  parentBlockId: `agent-${id}`,
  delegationSequence: sequence,
  itemRevision: 0,
  final: true,
});
async function agentSays(
  chats: ChatStateV2Repository,
  id: string,
  sequence = 0,
  run = 1,
): Promise<void> {
  if (sequence === 0) await chats.openChildStream(SCOPE, agent(id, run));
  await chats.commitChildStream(
    SCOPE,
    agent(id, run),
    `${id}-${run}-${sequence}`,
    [reply(id, sequence)],
  );
  await chats.flushScope(SCOPE);
}
async function agentSaid(
  chats: ChatStateV2Repository,
  id: string,
  run = 1,
): Promise<readonly DelegationChildRow[]> {
  const { streamRevision } = await chats.openChildStream(SCOPE, agent(id, run));
  const page = await chats.getChildStreamPage(
    SCOPE,
    agent(id, run),
    streamRevision,
    undefined,
    100,
  );
  return page.rows;
}
const isFolder = async (path: string): Promise<boolean> =>
  (
    await stat(path).catch((error: unknown): undefined => {
      if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
      return undefined;
    })
  )?.isDirectory() ?? false;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'format4-qualification-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await drainOpenRepositories();
  const files = await readdir(root, { recursive: true, withFileTypes: true });
  for (const { name, parentPath } of files)
    if (
      name.endsWith('.lock') &&
      basename(parentPath) === CHAT_SCOPE_WRITER_LOCKS_DIRECTORY
    )
      await releaseChatScopeWriterLock(
        join(dirname(parentPath), 'chat-storage-v2', basename(name, '.lock')),
      );
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

describe('upgrading stored chats to the newest format', () => {
  it.each<
    [DeltaJournalBoundary | 'verify' | 'v1-cleanup' | 'reopen', 'v3' | 'v4']
  >([
    ['verify', 'v3'],
    ['v1-cleanup', 'v4'],
    ['reopen', 'v4'],
    ['checkpoint-transcripts-applied', 'v3'],
    ['checkpoint-indexes-published', 'v3'],
    ['checkpoint-journal-rotated', 'v3'],
    ['catalog-temp-written', 'v3'],
    ['segment-temp-synced', 'v3'],
    ['segment-renamed', 'v3'],
    ['manifest-temp-synced', 'v3'],
    ['manifest-published', 'v4'],
    ['writer-reopened', 'v4'],
  ])(
    'loses no message when it stops at %s, in the running app or after a crash',
    async (fault, format) => {
      const live = join(root, 'live');
      const crash = join(root, 'crash');
      const store = await format3Chat(live);
      let stopped = false;
      let promoting = false;
      let retired: ChatDeltaJournalWriter | undefined;
      const promote = writerModule.promoteToFormat4Journal;
      jest
        .spyOn(writerModule, 'promoteToFormat4Journal')
        .mockImplementation(
          async (selected, options): Promise<ChatDeltaJournalWriter> => {
            promoting = true;
            retired = options?.writer;
            return promote(selected, options);
          },
        );
      const stop = async (): Promise<void> => {
        stopped = true;
        await cp(live, crash, { recursive: true });
        throw new Error(`fault:${fault}`);
      };
      const read = journalReader.readDeltaJournal;
      jest
        .spyOn(journalReader, 'readDeltaJournal')
        .mockImplementation(async (...args): ReturnType<typeof read> => {
          if (
            fault === 'verify' &&
            promoting &&
            !stopped &&
            retired &&
            !retired.isOpen()
          )
            await stop();
          return read(...args);
        });
      const remove = fs.rm;
      jest
        .spyOn(fs, 'rm')
        .mockImplementation(async (path, options): Promise<void> => {
          if (
            fault === 'v1-cleanup' &&
            promoting &&
            !stopped &&
            path === join(store.directory, 'delta-journal.log')
          )
            await stop();
          return remove(path, options);
        });
      const reopen = ChatDeltaJournalWriter.open.bind(ChatDeltaJournalWriter);
      jest
        .spyOn(ChatDeltaJournalWriter, 'open')
        .mockImplementation(
          async (selected, options): Promise<ChatDeltaJournalWriter> => {
            if (
              fault === 'reopen' &&
              promoting &&
              !stopped &&
              (await selected.format()) === 'v4'
            )
              await stop();
            return reopen(selected, options);
          },
        );
      const running = open(
        {
          ...NEWEST,
          deltaJournalOnBoundary: async (point) => {
            if (!stopped && point === fault) await stop();
          },
        },
        live,
      );
      const kept = ['initial', 'pending'];
      expect(await messages(running)).toEqual(kept);
      expect([stopped, await storeAt(live).format()]).toEqual([true, format]);
      expect(await running.getRevision(SCOPE)).toBe(1);
      if (!retired) throw new Error('Missing prior writer');
      expect(retired.isOpen()).toBe(false);
      await expect(
        retired.commit({
          expectedRevision: 1,
          next: await store.indexes(),
          writes: [],
          mutationIds: ['stale'],
        }),
      ).rejects.toThrow();
      jest.restoreAllMocks();
      await say(running, 'continued');
      expect(await messages(running)).toEqual([...kept, 'continued']);
      expect(await running.getRevision(SCOPE)).toBe(2);

      const older = open({}, crash);
      expect(await messages(older)).toEqual(kept);
      expect(await older.getRevision(SCOPE)).toBe(1);
      expect(await storeAt(crash).format()).toBe(format);
      await older.drainAll();
      let revision = 1;
      for (const id of ['first', 'second']) {
        const resumed = open(NEWEST, crash);
        expect(await messages(resumed)).toEqual(kept);
        expect(await storeAt(crash).format()).toBe('v4');
        expect(await resumed.getRevision(SCOPE)).toBe(revision);
        await agentSays(resumed, id);
        expect(await agentSaid(resumed, 'first')).toEqual([reply('first', 0)]);
        revision = await resumed.getRevision(SCOPE);
        await resumed.drainAll();
      }
    },
  );

  it.each(['empty', 'torn', 'written', 'selected v4'] as const)(
    'with upgrades off, clears an %s unfinished upgrade only if it holds nothing',
    async (kind) => {
      const store = await format3Chat(root, kind !== 'selected v4');
      const v1 = join(store.directory, 'delta-journal.log');
      const original = await readFile(v1);
      await expect(
        promoteToFormat4Journal(store, {
          ...DAEMON,
          onBoundary: (point) =>
            point === 'manifest-temp-written'
              ? Promise.reject(new Error('stopped'))
              : Promise.resolve(),
        }),
      ).rejects.toThrow('stopped');
      const unfinished = join(store.directory, 'delta-journal-v2.log');
      if (kind === 'torn')
        await writeFile(
          unfinished,
          Buffer.concat([await readFile(unfinished), Buffer.from('CDJ1')]),
        );
      if (kind === 'written') {
        const other = await format3Chat(join(root, 'other'));
        const upgraded = open(NEWEST, join(root, 'other'));
        await upgraded.getState(SCOPE);
        await say(upgraded, 'evidence');
        await cp(join(other.directory, 'delta-journal-v2.log'), unfinished);
      }
      if (kind === 'selected v4') {
        await promoteToFormat4Journal(store, DAEMON);
        await writeFile(v1, original);
      }
      const catalog = streamCatalogPath(join(store.directory, 'transcripts'));
      const before = await readFile(catalog);
      const evidence = await readFile(unfinished);
      expect(await messages(open())).toEqual(
        kind === 'selected v4' ? ['initial'] : ['initial', 'pending'],
      );
      expect(await store.format()).toBe(kind === 'selected v4' ? 'v4' : 'v3');
      expect(await readFile(catalog)).toEqual(before);
      if (kind === 'empty')
        await expect(readFile(unfinished)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      else expect(await readFile(unfinished)).toEqual(evidence);
      if (kind === 'selected v4')
        await expect(readFile(v1)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('keeps format 3 bytes identical when upgrades are off', async (): Promise<void> => {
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
    try {
      const base = join(root, 'base');
      await format3Chat(base);
      const promote = jest.spyOn(writerModule, 'promoteToFormat4Journal');
      const exercise = async (
        name: string,
        options: ChatStateV2RepositoryOptions,
      ): Promise<Record<string, string>> => {
        const folder = join(root, name);
        await cp(base, folder, { recursive: true });
        const chats = open(options, folder);
        await say(chats, 'off');
        await chats.generationStoreReadiness(SCOPE);
        await chats.flushScope(SCOPE);
        await say(chats, 'after');
        await chats.drainAll();
        expect(await storeAt(folder).format()).toBe('v3');
        return Object.fromEntries(
          (await snapshotFormat4Files(folder)).map(
            ({ path, sha256 }): [string, string] => [path, sha256],
          ),
        );
      };
      const before = await exercise('before', {});
      expect(Object.keys(before).length).toBeGreaterThan(0);
      expect(
        await exercise('after', {
          ...NEWEST,
          format4Promotion: (): boolean => false,
        }),
      ).toEqual(before);
      expect(promote).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps every message and agent reply while upgrades are switched on, off and on again', async () => {
    const store = await format3Chat();
    const flag = { on: false };
    const start = (): ChatStateV2Repository =>
      open({ ...NEWEST, format4Promotion: () => flag.on });
    let chats = start();
    expect(await chats.generationStoreReadiness(SCOPE)).toEqual({
      formatVersion: 3,
      enableFormat4: true,
      promotes: false,
    });
    await say(chats, 'off');
    expect(await store.format()).toBe('v3');

    flag.on = true;
    expect(await chats.generationStoreReadiness(SCOPE)).toMatchObject({
      formatVersion: 4,
    });
    for (const id of ['first', 'second']) await agentSays(chats, id);
    await agentSays(chats, 'first', 1);
    await chats.drainAll();

    flag.on = false;
    chats = start();
    await say(chats, 'off-again');
    await agentSays(chats, 'first', 0, 2);
    await agentSays(chats, 'second', 1);
    await chats.drainAll();

    for (const options of [NEWEST, {}]) {
      chats = open(options);
      expect(await messages(chats)).toEqual([
        'initial',
        'pending',
        'off',
        'off-again',
      ]);
      expect([
        await agentSaid(chats, 'first'),
        await agentSaid(chats, 'first', 2),
        await agentSaid(chats, 'second'),
      ]).toEqual([
        [reply('first', 0), reply('first', 1)],
        [reply('first', 0)],
        [reply('second', 0), reply('second', 1)],
      ]);
      await chats.drainAll();
      expect(await store.format()).toBe('v4');
    }
  });

  it('retries a failed upgrade only while upgrades are on', async () => {
    const store = await format3Chat();
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    let attempts = 0;
    const flag = { on: true };
    const chats = open({
      ...NEWEST,
      format4Promotion: () => flag.on,
      deltaJournalPromotionRetryMs: 10,
      deltaJournalOnBoundary: (point) => {
        if (point === 'catalog-temp-written') attempts += 1;
        return attempts === 1 && point === 'catalog-temp-written'
          ? Promise.reject(new Error('stopped'))
          : Promise.resolve();
      },
    });
    await chats.getState(SCOPE);
    flag.on = false;
    now += 10;
    await say(chats, 'off');
    await chats.getRevision(SCOPE);
    expect([attempts, await store.format()]).toEqual([1, 'v3']);
    flag.on = true;
    await say(chats, 'on');
    await chats.getRevision(SCOPE);
    expect([attempts, await store.format()]).toEqual([2, 'v4']);
  });

  it('leaves chats an older app cannot read exactly as they are', async () => {
    await format3Chat();
    const chats = open(NEWEST);
    await agentSays(chats, 'first');
    await chats.drainAll();
    const before = await snapshotFormat4Files(root);
    const older = new ChatStateV2Backend(
      storeAt(root, { maxManifestVersion: 3 }),
      { ...DAEMON, deltaJournal: {} },
    );
    await expect(older.load()).rejects.toBeInstanceOf(
      ChatStorageNewerFormatError,
    );
    older.releaseJournal();
    await older.disposeArtifactMaintenance();
    expect(await snapshotFormat4Files(root)).toEqual(before);
  });
});

describe('backing up and restoring stored chats', () => {
  type Records = Awaited<ReturnType<typeof backupChatStorage>>;
  type Options = Partial<ChatStorageRestoreOptions>;
  type Files = { path: string; size: number; sha256: string }[];
  const OWNERSHIP: StorageOwnershipRow[] = [
    'chat_storage_v2' as const,
    'chat_storage_manifests' as const,
  ].map((id) => ({
    id,
    transitionOwner: 'legacy',
    currentWriters: ['electron_main'],
    schemaVersion: id === 'chat_storage_v2' ? 2 : 1,
    backupPolicy: 'required_before_flip',
    backupShape: 'namespace_backup',
  }));
  const PERSON = { confirmedBy: 'person' as const, log: (): void => undefined };
  const ASIDE = 'backups/chat-storage/before-flip.pre-restore-1';
  const DAMAGED = 'The backup does not match its records.';
  const backups = (...path: string[]): string =>
    join(root, 'backups', 'chat-storage', ...path);
  const host = (): Omit<ChatStorageRestoreOptions, 'acceptNewerLoss'> => ({
    dataRoot: root,
    isOutsideCheckouts: () => true,
    syncDirectory: () => Promise.resolve('flushed'),
    flushRequiresWriteHandle: process.platform === 'win32',
    quiesce: (operation) => operation(),
    freeBytes: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
    ownership: OWNERSHIP,
  });
  const backup = (
    name = 'before-flip',
    options: Options = {},
  ): Promise<Records> => backupChatStorage({ ...host(), name, ...options });
  const restore = (
    records: Records,
    options: Options = {},
  ): ReturnType<typeof restoreChatStorageBackup> =>
    restoreChatStorageBackup(records, {
      ...host(),
      clock: () => 1,
      acceptNewerLoss: PERSON,
      ...options,
    });
  async function bytes(at = root): Promise<Files> {
    const files: Files = [];
    for (const folder of ['chat-storage-v2', 'chat-storage-manifests'])
      for (const { path, size, sha256 } of await snapshotFormat4Files(
        join(at, folder),
      ).catch((error: unknown): [] => {
        if (Reflect.get(Object(error), 'code') !== 'ENOENT') throw error;
        return [];
      }))
        files.push({ path: `${folder}/${path}`, size, sha256 });
    return files;
  }
  const chatsOf = (files: Files): Files =>
    files.filter(({ path }) => path.startsWith('chat-storage-v2/'));
  const sizeOf = (files: Files): number =>
    files.reduce((total, { size }) => total + size, 0);
  async function storedChats(at = root): Promise<void> {
    await format3Chat(at);
    const chats = open(NEWEST, at);
    await agentSays(chats, 'kept');
    await chats.drainAll();
  }
  async function backedUpThenChanged(): Promise<{
    records: Records;
    saved: Files;
    newer: Files;
  }> {
    await storedChats();
    const saved = await bytes();
    const records = await backup();
    await writeFile(join(root, 'chat-storage-v2', 'newer.json'), 'newer');
    return { records, saved, newer: await bytes() };
  }

  it('brings back every message and agent reply after damage', async () => {
    await storedChats();
    const saved = await bytes();
    const records = await backup();
    expect(records.map(({ namespaceId }) => namespaceId)).toEqual([
      'chat_storage_v2',
      'chat_storage_manifests',
    ]);
    await rm(join(root, 'chat-storage-manifests'), { recursive: true });
    await writeFile(
      join(root, 'chat-storage-v2', 'scope', 'live-index.json'),
      'damaged',
    );
    expect((await restore(records)).restored).toEqual([
      'chat-storage-v2',
      'chat-storage-manifests',
    ]);
    expect(await bytes()).toEqual(saved);
    const chats = open(NEWEST);
    expect(await messages(chats)).toEqual(['initial', 'pending']);
    expect(await agentSaid(chats, 'kept')).toEqual([reply('kept', 0)]);
  });

  it('replaces newer chats only once a person agrees, and keeps them aside', async () => {
    const { records, saved, newer } = await backedUpThenChanged();
    await expect(
      restore(records, { acceptNewerLoss: undefined }),
    ).rejects.toMatchObject({ code: 'NEWER_STATE' });
    expect(await bytes()).toEqual(newer);
    const lost: string[] = [];
    const { setAside } = await restore(records, {
      acceptNewerLoss: {
        confirmedBy: 'person',
        log: ({ folders }) => lost.push(...folders),
      },
    });
    expect([lost, setAside]).toEqual([['chat-storage-v2'], ASIDE]);
    expect(await bytes()).toEqual(saved);
    expect(await bytes(join(root, ASIDE, 'chat_storage_v2'))).toEqual(
      chatsOf(newer),
    );
  });

  const linkedRefusal: unknown = expect.stringMatching(
    /linked is neither a regular file nor a folder\.$/,
  );
  it.each<[string, object, (records: Records) => Promise<Options | void>]>([
    [
      'the chats live in another data folder',
      { code: 'DATA_ROOT_MOVED' },
      async (): Promise<{ dataRoot: string }> => {
        const dataRoot = join(root, 'elsewhere');
        for (const folder of ['backups', 'chat-storage-v2'])
          await cp(join(root, folder), join(dataRoot, folder), {
            recursive: true,
          });
        return { dataRoot };
      },
    ],
    [
      'chats are not due for a restore',
      { name: 'NamespaceBackupRecordError' },
      (): Promise<{ ownership: undefined }> =>
        Promise.resolve({ ownership: undefined }),
    ],
    [
      'the disk is full',
      { code: 'INSUFFICIENT_SPACE' },
      async (): Promise<{ freeBytes: () => Promise<number> }> => {
        const need = sizeOf(chatsOf(await bytes())) - 'newer'.length;
        return { freeBytes: (): Promise<number> => Promise.resolve(need - 1) };
      },
    ],
    [
      'the backup never finished',
      { code: 'NO_RECORDS' },
      (): Promise<void> => rm(backups('before-flip', 'records.json')),
    ],
    [
      'the backup changed',
      { code: 'BACKUP_UNVERIFIED', message: DAMAGED },
      (): Promise<void> =>
        writeFile(
          backups(
            'before-flip/chat_storage_v2/chat-storage-v2/scope/live-index.json',
          ),
          'changed',
        ),
    ],
    [
      'a file was added to the backup',
      { code: 'BACKUP_UNVERIFIED', message: DAMAGED },
      (): Promise<void> =>
        writeFile(
          backups('before-flip/chat_storage_v2/chat-storage-v2/planted.json'),
          'planted',
        ),
    ],
    [
      'the records belong to another backup',
      {
        code: 'BACKUP_UNVERIFIED',
        message: 'The backup’s records are not these records.',
      },
      (records): Promise<void> =>
        writeFile(
          backups('before-flip', 'records.json'),
          JSON.stringify([...records].reverse()),
        ),
    ],
    [
      'a workspace is a symbolic link',
      {
        code: 'BACKUP_UNVERIFIED',
        message: 'workspaces/linked is a symbolic link.',
      },
      async (): Promise<void> => {
        await mkdir(join(root, 'workspaces'));
        await symlink(tmpdir(), join(root, 'workspaces/linked'), 'junction');
      },
    ],
    [
      'the backup holds a symbolic link',
      {
        code: 'BACKUP_UNVERIFIED',
        message: linkedRefusal,
      },
      (): Promise<void> =>
        symlink(
          tmpdir(),
          backups('before-flip/chat_storage_v2/chat-storage-v2/linked'),
          'junction',
        ),
    ],
    [
      'an unfinished restore names a folder outside the chats',
      {
        code: 'BACKUP_UNVERIFIED',
        message: 'Another restore from this backup is unfinished.',
      },
      (): Promise<void> =>
        writeFile(
          backups('before-flip', 'restore-journal.json'),
          JSON.stringify({
            version: 1,
            before: {
              chat_storage_v2: { '../../outside/chat-storage-v2': 'digest' },
              chat_storage_manifests: {},
            },
            aside: ASIDE,
            staging:
              'backups/chat-storage/before-flip.restore-123e4567-e89b-42d3-a456-426614174000',
          }),
        ),
    ],
  ])('changes no chat when %s', async (_name, refusal, arrange) => {
    const { records } = await backedUpThenChanged();
    const options = (await arrange(records)) ?? {};
    const before = await bytes(options.dataRoot);
    await expect(restore(records, options)).rejects.toMatchObject(refusal);
    expect(await bytes(options.dataRoot)).toEqual(before);
  });

  it('backs up nothing without room for the copy and its check, or when no backup is due', async () => {
    await storedChats();
    const room = 2 * sizeOf(await bytes());
    const free = (left: number): Options => ({
      freeBytes: () => Promise.resolve(left),
    });
    await expect(backup('full', free(room - 1))).rejects.toMatchObject({
      name: 'ChatStorageBackupError',
    });
    await expect(
      backup('early', { ownership: undefined }),
    ).rejects.toMatchObject({ code: 'NOT_REQUIRED_BEFORE_FLIP' });
    expect(await readdir(root)).not.toContain('backups');
    expect(await backup('fits', free(room))).toHaveLength(2);
  });

  it.each<[string, (folder: string) => Promise<boolean> | boolean]>([
    ['copying', (folder): boolean => folder.includes('.restore-')],
    [
      'making room for newer chats',
      (folder): boolean => folder === join(root, ASIDE),
    ],
    [
      'moving newer chats aside',
      (folder): boolean => folder === join(root, ASIDE, 'chat_storage_v2'),
    ],
    [
      'removing newer chats',
      (folder): false | Promise<boolean> =>
        folder === root &&
        isFolder(join(root, ASIDE, 'chat_storage_v2/chat-storage-v2')),
    ],
    [
      'putting chats back',
      async (folder): Promise<boolean> =>
        folder === root &&
        (await isFolder(join(root, 'chat-storage-v2'))) &&
        (await isFolder(join(root, ASIDE, 'chat_storage_v2/chat-storage-v2'))),
    ],
  ])(
    'finishes a restore that stopped while %s without asking again or needing more room',
    async (_name, stops) => {
      const { records, saved, newer } = await backedUpThenChanged();
      await expect(
        restore(records, {
          syncDirectory: async (folder) =>
            (await stops(folder)) ? 'unsupported' : 'flushed',
        }),
      ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
      let liveAtFlush: boolean | undefined;
      const watched =
        _name === 'making room for newer chats'
          ? join(root, ASIDE)
          : join(root, ASIDE, 'chat_storage_v2');
      const flushed = new Set<string>();
      const { setAside } = await restore(records, {
        acceptNewerLoss: undefined,
        clock: () => 2,
        syncDirectory: async (folder): Promise<'flushed'> => {
          if (folder === watched && liveAtFlush === undefined)
            liveAtFlush = await isFolder(join(root, 'chat-storage-v2'));
          flushed.add(folder);
          return 'flushed';
        },
        freeBytes: async () => {
          let left = sizeOf(chatsOf(saved));
          for (const name of await readdir(backups()))
            if (name.includes('.restore-'))
              left -= sizeOf(await bytes(backups(name, 'chat_storage_v2')));
          return left;
        },
      });
      if (_name === 'making room for newer chats')
        expect(liveAtFlush).toBe(true);
      if (_name === 'moving newer chats aside') expect(liveAtFlush).toBe(false);
      expect(await bytes()).toEqual(saved);
      expect(setAside).toBe(ASIDE);
      expect(await bytes(join(root, ASIDE, 'chat_storage_v2'))).toEqual(
        chatsOf(newer),
      );
      expect([...flushed]).toEqual(
        expect.arrayContaining([root, join(root, ASIDE, 'chat_storage_v2')]),
      );
      expect(await readdir(backups('before-flip'))).not.toContain(
        'restore-journal.json',
      );
    },
  );

  it('asks again when chats changed after a restore stopped, and keeps both sets aside', async () => {
    const { records, saved, newer } = await backedUpThenChanged();
    const moved = join(root, ASIDE, 'chat_storage_v2');
    await expect(
      restore(records, {
        syncDirectory: async (folder) =>
          folder === root && (await isFolder(join(moved, 'chat-storage-v2')))
            ? 'unsupported'
            : 'flushed',
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_UNVERIFIED' });
    const workspace = join('workspaces', 'ws', 'chat-storage-v2');
    for (const folder of ['chat-storage-v2', workspace]) {
      await mkdir(join(root, folder), { recursive: true });
      await writeFile(join(root, folder, 'fresh.json'), 'fresh');
    }
    const again = { clock: (): number => 2 };
    await expect(
      restore(records, { ...again, acceptNewerLoss: undefined }),
    ).rejects.toMatchObject({ code: 'NEWER_STATE' });
    const { setAside } = await restore(records, again);
    expect(setAside).toBe(ASIDE.replace(/1$/, '2'));
    expect(await bytes()).toEqual(saved);
    expect(await isFolder(join(root, workspace))).toBe(false);
    const second = join(root, setAside ?? '', 'chat_storage_v2');
    for (const folder of ['chat-storage-v2', workspace])
      expect(await readFile(join(second, folder, 'fresh.json'), 'utf8')).toBe(
        'fresh',
      );
    expect(await bytes(moved)).toEqual(chatsOf(newer));
  });

  it('stops when a folder changes during the restore, leaving it as it is', async () => {
    const { records } = await backedUpThenChanged();
    const late = join(root, 'chat-storage-manifests', 'late.json');
    await expect(
      restore(records, {
        syncDirectory: async () => {
          if (
            (await readdir(backups('before-flip'))).includes(
              'restore-journal.json',
            )
          )
            await writeFile(late, 'late');
          return 'flushed';
        },
      }),
    ).rejects.toMatchObject({
      code: 'BACKUP_UNVERIFIED',
      message: 'chat-storage-manifests changed while it was being restored.',
    });
    expect(await readFile(late, 'utf8')).toBe('late');
  });

  it('syncs every folder it makes to disk', async () => {
    await storedChats();
    const flushed = new Set<string>();
    await backup('before-flip', {
      syncDirectory: (folder) => {
        flushed.add(folder);
        return Promise.resolve('flushed');
      },
    });
    const made = await readdir(await fs.realpath(backups()), {
      recursive: true,
      withFileTypes: true,
    });
    expect(
      made
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.parentPath)
        .filter((parent) => !flushed.has(parent)),
    ).toEqual([]);
  });

  it('clears what an interrupted backup left, but never chats a restore set aside', async () => {
    await storedChats();
    for (const name of ['first', 'interrupted']) await backup(name);
    await rm(backups('interrupted', 'records.json'));
    const id = '123e4567-e89b-42d3-a456-426614174000';
    const kept = [`first.restore-${id}`, 'first.pre-restore-1'];
    for (const name of [`first.restore-test-${id}`, ...kept])
      await cp(backups('first', 'chat_storage_v2'), backups(name), {
        recursive: true,
      });
    await backup('second');
    expect((await readdir(backups())).sort()).toEqual(
      ['first', 'second', ...kept].sort(),
    );
  });

  it('refuses chats copied elsewhere in the middle of a save, changing nothing', async () => {
    const live = join(root, 'live');
    const moved = join(root, 'moved');
    await storedChats(live);
    let copied = false;
    const chats = open(
      {
        ...NEWEST,
        deltaJournalOnBoundary: async (point) => {
          if (copied || point !== 'checkpoint-publishing-marked') return;
          copied = true;
          await cp(live, moved, {
            recursive: true,
            filter: (path) =>
              basename(path) !== CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
          });
          throw new Error('stopped');
        },
      },
      live,
    );
    await expect(agentSays(chats, 'kept', 1)).rejects.toThrow('stopped');
    expect(copied).toBe(true);
    await drainOpenRepositories();
    const image = await bytes(moved);
    expect(image).not.toEqual([]);
    await expect(open(NEWEST, moved).getState(SCOPE)).rejects.toThrow(
      'Invalid checkpoint metadata path or digest',
    );
    await drainOpenRepositories();
    expect(await bytes(moved)).toEqual(image);
  });
});
