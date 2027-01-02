import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  hasSetAsideFiles,
  setAsideLostRecords,
} from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-quarantine';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { ChatStateV2Repository } from '../services/chat-state-v2-repository';
import type { ChatScopeKey } from '../services/chat-state-contracts';
import { message, scopeSource } from './helpers/chat-delta-journal-harness';

const DAEMON_WRITER = { writerPrincipal: 'daemon' } as const;

jest.setTimeout(60_000);

const VIEWER: ChatScopeKey = {
  projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
  worktreeId: 'replica',
};

let dataDir: string;
const previousDataDir = process.env.CANOPY_DATA_DIR;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'format4-sweep-viewer-'));
  process.env.CANOPY_DATA_DIR = dataDir;
  resetResolvedCanopyDataDirForTests();
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(dataDir, { recursive: true, force: true });
});

function pathsFor(scope: ChatScopeKey): {
  tabs: string;
  archives: string;
  journal: string;
} {
  const workspace = join(dataDir, 'app-workspaces', scope.projectId);
  return {
    tabs: join(workspace, 'chats', `${scope.worktreeId}.json`),
    archives: join(workspace, 'chat-archives', `${scope.worktreeId}.json`),
    journal: join(workspace, 'chat-journals', `${scope.worktreeId}.jsonl`),
  };
}

const storeFor = (scope: ChatScopeKey = VIEWER): ChatStorageV2 =>
  ChatStorageV2.fromLegacyPaths(pathsFor(scope));

function repository(): ChatStateV2Repository {
  return new ChatStateV2Repository({
    ...DAEMON_WRITER,
    resolvePaths: pathsFor,
    enableFormat4: true,
    format4Promotion: () => true,
    deltaJournalIncrementalStreamMetadata: true,
    deltaJournalIdleCheckpointMs: 60_000,
    idleScopeUnloadMs: 0,
  });
}

async function seedViewer(): Promise<void> {
  await storeFor().migrate(scopeSource([]), undefined, DAEMON_WRITER);
  const target = repository();
  await target.replaceCompatibilityTabs(
    VIEWER,
    {
      version: 1,
      activeTabId: 'first',
      tabs: [
        {
          id: 'first',
          title: 'first',
          createdAt: '2026-11-19T00:00:00Z',
          readOnly: true,
          messages: [message('first-m1', 'First published chat', 'user')],
        },
      ],
    },
    { authoritative: true, activeTabId: 'first' },
  );
  await target.drainAll();
  expect(['v2', 'v3']).toContain(await storeFor().format());
}

describe('an ordinary open of a viewer scope', () => {
  it('never promotes it, with the format 4 switch on', async () => {
    await seedViewer();
    const before = await storeFor().format();
    const target = repository();
    await target.getState(VIEWER);
    await target.drainAll();
    expect(await storeFor().format()).toBe(before);
    expect(['v2', 'v3']).toContain(before);
  });
});

describe('a scope whose unreadable tabs file was set aside', () => {
  it('counts only the journal records whose chat is gone, while live files remain', async () => {
    const paths = pathsFor({ projectId: 'project', worktreeId: 'worktree' });
    const record = (revision: number, mutation: object): string =>
      `${JSON.stringify({
        v: 1,
        revision,
        mutationId: `mutation-${revision}`,
        occurredAt: '2026-11-19T00:00:00Z',
        source: 'provider',
        mutations: [mutation],
      })}\n`;
    const rename = (tabId: string): object => ({
      type: 'tab.metadata_patched',
      tabId,
      patch: { title: 'Renamed' },
    });
    await mkdir(dirname(paths.tabs), { recursive: true });
    await mkdir(dirname(paths.archives), { recursive: true });
    await mkdir(dirname(paths.journal), { recursive: true });
    await writeFile(
      paths.journal,
      [
        record(1, {
          type: 'tab.created',
          tab: {
            id: 'kept',
            title: 'Kept',
            createdAt: '2026-11-19T00:00:00Z',
            readOnly: false,
            messages: [],
          },
        }),
        record(2, rename('lost')),
        record(3, rename('kept')),
      ].join(''),
    );
    expect(await hasSetAsideFiles(paths)).toBe(false);
    expect(await setAsideLostRecords(paths)).toBeUndefined();

    await writeFile(`${paths.tabs}.unrecoverable-1`, '{ corrupt');
    expect(await hasSetAsideFiles(paths)).toBe(true);
    expect(await setAsideLostRecords(paths)).toBe(1);

    await rm(paths.journal);
    expect(await hasSetAsideFiles(paths)).toBe(false);
    expect(await setAsideLostRecords(paths)).toBeUndefined();
  });
});
