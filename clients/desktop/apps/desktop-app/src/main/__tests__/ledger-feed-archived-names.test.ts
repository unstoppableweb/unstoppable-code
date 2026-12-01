/**
 * Migration golden cited by the behavior inventory
 * (2026-11-13-worktree-names-on-screen): `ledger:feed-work` names an archived
 * worktree's work from its archive manifest, with one direct manifest read per
 * missing worktree scope.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import type {
  ArchivedContainerManifestV1,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import type { LedgerFeedLocalScope } from '../ledger/feed-service';
import { createLedgerFeedWorkContextReader } from '../ledger/feed-work';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import { commitArchivedContainer } from '../lib/archived-containers';
import { getWorkspaceWorktreesFilePath } from '../lib/paths';

const projectId = 'feed-archive-project';
const createdAt = '2026-11-01T00:00:00.000Z';
const actors = {
  workViewFor: (): Promise<{
    actors: never[];
    actorHosts: Record<string, never>;
  }> => Promise.resolve({ actors: [], actorHosts: {} }),
};

let dataDir: string;
let previousDataDir: string | undefined;

function scopeFor(worktreeId: string): LedgerFeedLocalScope {
  return {
    ledgerId: `ledger-${worktreeId}`,
    accountId: null,
    container: { kind: 'code_worktree', workspaceId: projectId, worktreeId },
    containerCreatedAt: createdAt,
    archived: true,
  };
}

function worktree(
  worktreeId: string,
  overrides: Partial<WorktreeData> = {},
): WorktreeData {
  return {
    uuid: worktreeId,
    displayName: 'otter',
    branchName: 'feature/archive-name',
    createdAt,
    ...overrides,
  };
}

function archiveManifest(
  worktreeId: string,
  originalWorktree: WorktreeData,
  overrides: Partial<ArchivedContainerManifestV1> = {},
): ArchivedContainerManifestV1 {
  return {
    version: 1,
    kind: 'worktree',
    id: worktreeId,
    projectId,
    name: 'Archived worktree',
    createdAt,
    archivedAt: '2026-11-02T00:00:00.000Z',
    retentionDays: 30,
    expiresAt: '2026-12-02T00:00:00.000Z',
    chatCount: 0,
    archivedChatCount: 0,
    executionCount: 0,
    branchName: originalWorktree.branchName,
    workspaceType: 'single-repo',
    originalWorktree,
    ...overrides,
  };
}

function workEntryManifest(worktreeId: string): ArchivedContainerManifestV1 {
  return {
    version: 1,
    kind: 'work-entry',
    id: worktreeId,
    projectId,
    name: 'Archived work entry',
    createdAt,
    archivedAt: '2026-11-02T00:00:00.000Z',
    retentionDays: 30,
    expiresAt: '2026-12-02T00:00:00.000Z',
    chatCount: 0,
    archivedChatCount: 0,
    executionCount: 0,
  };
}

function minimalWorktreeManifest(
  worktreeId: string,
): ArchivedContainerManifestV1 {
  return {
    version: 1,
    kind: 'worktree',
    id: worktreeId,
    projectId,
    name: 'Archived worktree',
    createdAt,
    archivedAt: '2026-11-02T00:00:00.000Z',
    retentionDays: 30,
    expiresAt: '2026-12-02T00:00:00.000Z',
    chatCount: 0,
    archivedChatCount: 0,
    executionCount: 0,
  };
}

beforeEach(async (): Promise<void> => {
  previousDataDir = process.env.CANOPY_DATA_DIR;
  dataDir = await mkdtemp(join(tmpdir(), '07c-feed-'));
  process.env.CANOPY_DATA_DIR = dataDir;
  resetResolvedCanopyDataDirForTests();
  registerWorkspaceTypes(new Map([[projectId, 'single-repo']]));
});

afterEach(async (): Promise<void> => {
  jest.restoreAllMocks();
  registerWorkspaceTypes(new Map());
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(dataDir, { recursive: true, force: true });
});

test('uses archived worktree label when the live row is gone', async (): Promise<void> => {
  const worktreeId = randomUUID();
  await commitArchivedContainer(
    archiveManifest(worktreeId, worktree(worktreeId), {
      label: 'Archived label',
    }),
  );
  const archivedContainers = await import('../lib/archived-containers');
  const readManifest = jest.spyOn(
    archivedContainers,
    'readArchivedContainerManifestIncludingExpired',
  );

  const context = await createLedgerFeedWorkContextReader(actors)(
    scopeFor(worktreeId),
    [],
  );

  expect(context.taskName).toBe('Archived label');
  expect(readManifest).toHaveBeenCalledTimes(1);
});

test('uses the archived branch display before the original display name', async (): Promise<void> => {
  const worktreeId = randomUUID();
  await commitArchivedContainer(
    archiveManifest(worktreeId, worktree(worktreeId)),
  );

  const context = await createLedgerFeedWorkContextReader(actors)(
    scopeFor(worktreeId),
    [],
  );

  expect(context.taskName).toBe('feature/archive-name');
});

test('shows the shared default name for an archived generated branch', async (): Promise<void> => {
  const worktreeId = randomUUID();
  const originalWorktree = worktree(worktreeId, {
    branchName: 'otter-1794517158941',
  });
  await commitArchivedContainer(archiveManifest(worktreeId, originalWorktree));

  const context = await createLedgerFeedWorkContextReader(actors)(
    scopeFor(worktreeId),
    [],
  );

  expect(context.taskName).toBe('New Task');
});

test('uses the archived original display name when the branch is unavailable', async (): Promise<void> => {
  const worktreeId = randomUUID();
  const originalWorktree = worktree(worktreeId, { branchName: '' });
  await commitArchivedContainer(
    archiveManifest(worktreeId, originalWorktree, { branchName: '' }),
  );

  const context = await createLedgerFeedWorkContextReader(actors)(
    scopeFor(worktreeId),
    [],
  );

  expect(context.taskName).toBe('otter');
});

test('never uses a UUID as the archived task name', async (): Promise<void> => {
  const worktreeId = randomUUID();
  await commitArchivedContainer(minimalWorktreeManifest(worktreeId));

  const context = await createLedgerFeedWorkContextReader(actors)(
    scopeFor(worktreeId),
    [],
  );

  expect(context.taskName).toBe('Untitled worktree');
});

test('ignores a matching work-entry archive when resolving a worktree', async (): Promise<void> => {
  const worktreeId = randomUUID();
  await commitArchivedContainer(workEntryManifest(worktreeId));

  const context = await createLedgerFeedWorkContextReader(actors)(
    scopeFor(worktreeId),
    [],
  );

  expect(context.taskName).toBeNull();
});

test('reads one archived manifest for each missing live worktree scope', async (): Promise<void> => {
  const worktreeIds = [randomUUID(), randomUUID()];
  for (const [index, worktreeId] of worktreeIds.entries()) {
    await commitArchivedContainer(
      archiveManifest(worktreeId, worktree(worktreeId), {
        label: `Archived task ${String(index + 1)}`,
      }),
    );
  }
  const archivedContainers = await import('../lib/archived-containers');
  const readManifest = jest.spyOn(
    archivedContainers,
    'readArchivedContainerManifestIncludingExpired',
  );

  const contexts = await Promise.all(
    worktreeIds.map((worktreeId) =>
      createLedgerFeedWorkContextReader(actors)(scopeFor(worktreeId), []),
    ),
  );

  expect(contexts.map((context) => context.taskName)).toEqual([
    'Archived task 1',
    'Archived task 2',
  ]);
  expect(readManifest).toHaveBeenCalledTimes(worktreeIds.length);
  expect(
    readManifest.mock.calls.map(([, containerId]) => containerId).sort(),
  ).toEqual([...worktreeIds].sort());
});

test('returns no task name when an archived manifest is missing', async (): Promise<void> => {
  const context = await createLedgerFeedWorkContextReader(actors)(
    scopeFor(randomUUID()),
    [],
  );

  expect(context.taskName).toBeNull();
});

test('keeps the existing live worktree label and branch naming order', async (): Promise<void> => {
  const worktreeId = randomUUID();
  // The daemon owns worktree list writes; seed the version-2 list as a fixture.
  const listPath = getWorkspaceWorktreesFilePath(projectId);
  await mkdir(dirname(listPath), { recursive: true });
  await writeFile(
    listPath,
    JSON.stringify({
      version: 2,
      worktrees: [worktree(worktreeId, { label: 'Live task label' })],
    }),
  );

  const context = await createLedgerFeedWorkContextReader(actors)(
    { ...scopeFor(worktreeId), archived: false },
    [],
  );

  expect(context.taskName).toBe('Live task label');
});
