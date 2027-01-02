import {
  appendFile,
  cp,
  mkdtemp,
  readFile,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PersistedChatMessage } from '@canopy/desktop-shared/types';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import {
  DELTA_JOURNAL_FILE_NAME,
  encodeDeltaJournalFrame,
  type DeltaJournalTranscriptEffect,
} from '../lib/chat-delta-journal/format';
import '../lib/chat-storage-host-ports';
import { readDeltaJournal } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/replay';
import {
  ChatDeltaJournalWriter,
  promoteToDeltaJournal,
  type DeltaJournalBoundary,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import { ChatStateV2Repository } from '../services/chat-state-v2-repository';
import type { ChatScopeKey } from '../services/chat-state-contracts';
import { message, scopeSource } from './helpers/chat-delta-journal-harness';
import { streaming } from './helpers/chat-delta-journal-scope';

const DAEMON_WRITER = { writerPrincipal: 'daemon' } as const;

jest.setTimeout(120_000);

const SCOPE: ChatScopeKey = { projectId: 'project', worktreeId: 'scope' };

type Fixture = 'torn' | 'checksum' | 'echo';
const faults: [DeltaJournalBoundary, Fixture][] = [
  ['tail-truncated', 'torn'],
  ['tail-quarantined', 'checksum'],
  ['echo-quarantined', 'echo'],
];

let dataDir: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'journal-recovery-crash-'));
  process.env.CANOPY_DATA_DIR = dataDir;
  resetResolvedCanopyDataDirForTests();
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(dataDir, { recursive: true, force: true });
});

function pathsAt(root: string): {
  tabs: string;
  archives: string;
  journal: string;
} {
  const workspace = join(root, 'workspaces', SCOPE.projectId);
  return {
    tabs: join(workspace, 'chats', `${SCOPE.worktreeId}.json`),
    archives: join(workspace, 'chat-archives', `${SCOPE.worktreeId}.json`),
    journal: join(workspace, 'chat-journals', `${SCOPE.worktreeId}.jsonl`),
  };
}

const storeAt = (root: string): ChatStorageV2 =>
  ChatStorageV2.fromLegacyPaths(pathsAt(root));

async function pendingScope(root: string): Promise<ChatStorageV2> {
  const store = storeAt(root);
  await store.migrate(
    scopeSource([
      { id: 'chat', messages: [message('initial', 'Initial', 'user')] },
    ]),
    undefined,
    DAEMON_WRITER,
  );
  const backend = new ChatStateV2Backend(store, {
    ...DAEMON_WRITER,
    enableFormat4: true,
    deltaJournal: {},
  });
  await backend.promoteToDeltaJournal();
  await backend.transact(
    () => [
      streaming('chat', 'initial'),
      {
        type: 'message.upserted',
        chatId: 'chat',
        message: message('pending', 'Pending'),
      },
    ],
    { source: 'provider', mutationId: 'pending' },
  );
  backend.releaseJournal();
  return store;
}

async function echoScope(root: string): Promise<ChatStorageV2> {
  const store = storeAt(root);
  await store.migrate(
    scopeSource([
      {
        id: 'c0',
        messages: [message('u1', 'hi', 'user'), message('m2', 'original')],
      },
    ]),
    undefined,
    DAEMON_WRITER,
  );
  await promoteToDeltaJournal(store, DAEMON_WRITER);
  const path = join(store.directory, DELTA_JOURNAL_FILE_NAME);
  const before = await readDeltaJournal(store.directory, SCOPE.worktreeId);
  const writer = await ChatDeltaJournalWriter.open(store, DAEMON_WRITER);
  const next = structuredClone(writer.indexes());
  next.live.revision += 1;
  next.archive.revision += 1;
  next.recovery.mutationIds = [...next.recovery.mutationIds, 'echo'];
  await writer.commit({
    expectedRevision: writer.indexes().live.revision,
    next,
    writes: [
      {
        chatId: 'c0',
        kind: 'active-upsert',
        messages: [message('m3', 'streaming')],
      },
    ],
    mutationIds: ['echo'],
  });
  const record = (
    await readDeltaJournal(store.directory, SCOPE.worktreeId)
  ).records.at(-1);
  if (record?.v !== 1) throw new Error('Expected one version 1 record');
  const conflicting: PersistedChatMessage[] = [
    message('u1', 'hi', 'user'),
    message('m2', 'edited'),
  ];
  const effect: DeltaJournalTranscriptEffect = {
    kind: 'active-upsert',
    chatId: 'c0',
    create: false,
    messages: conflicting,
  };
  const { frame } = encodeDeltaJournalFrame({
    ...record,
    transcripts: [effect],
  });
  await truncate(path, before.validEnd);
  await appendFile(path, frame);
  return store;
}

async function seed(fixture: Fixture, root: string): Promise<ChatStorageV2> {
  if (fixture === 'echo') return echoScope(root);
  const store = await pendingScope(root);
  const path = join(store.directory, DELTA_JOURNAL_FILE_NAME);
  if (fixture === 'torn') await appendFile(path, '{"torn":');
  if (fixture === 'checksum') {
    const bytes = await readFile(path);
    const at = bytes.length - 8;
    bytes[at] = (bytes[at] ?? 0) ^ 0xff;
    await writeFile(path, bytes);
  }
  return store;
}

async function rowsAt(root: string): Promise<Record<string, string[]>> {
  const repository = new ChatStateV2Repository({
    ...DAEMON_WRITER,
    resolvePaths: (): ReturnType<typeof pathsAt> => pathsAt(root),
    enableFormat4: true,
    format4Promotion: (): boolean => false,
    deltaJournalIncrementalStreamMetadata: true,
    deltaJournalIdleCheckpointMs: 60_000,
  });
  try {
    const listed = await repository.getState(SCOPE);
    const chatIds = listed.tabsFile.tabs.map((tab) => tab.id);
    const state = await repository.getState(SCOPE, {
      chatIds,
      fullTranscript: true,
    });
    return Object.fromEntries(
      state.tabsFile.tabs.map((tab) => [
        tab.id,
        tab.messages.map((row) => row.id),
      ]),
    );
  } finally {
    await repository.drainAll();
  }
}

describe('a journal interrupted during recovery', () => {
  it.each(faults)(
    'at %s reopens twice with every row a clean recovery keeps',
    async (fault, fixture) => {
      const control = join(dataDir, 'control');
      await seed(fixture, control);
      const expectedRows = await rowsAt(control);
      const live = join(dataDir, 'live');
      const crash = join(dataDir, 'crash');
      const store = await seed(fixture, live);
      await expect(
        ChatDeltaJournalWriter.open(store, {
          ...DAEMON_WRITER,
          onBoundary: async (point) => {
            if (point !== fault) return;
            await cp(live, crash, { recursive: true });
            throw new Error(`fault:${fault}`);
          },
        }),
      ).rejects.toThrow(`fault:${fault}`);
      expect(await storeAt(crash).format()).toBe('v3');
      expect(await rowsAt(crash)).toEqual(expectedRows);
      expect(await rowsAt(crash)).toEqual(expectedRows);
    },
  );
});
