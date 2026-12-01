/**
 * Migration golden cited by the behavior inventory
 * (2026-11-13-worktree-names-on-screen): `archived-containers:restore` errors
 * and `workspace:delete-discard-describe` items name an archived worktree,
 * never by its UUID.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resetResolvedCanopyDataDirForTests } from '@canopy/desktop-shared/canopy-paths';
import type { WorktreeDiscardDescription } from '@canopy/protocol/remote-control/shell/worktree-discard';
import type { ArchivedContainerManifestV1 } from '@canopy/desktop-shared/types';
import type * as DestructiveRecovery from '../lib/w5-destructive-recovery';
import type { DestructiveRecoveryRecord } from '../lib/w5-destructive-recovery';

let mockJournalRecords: DestructiveRecoveryRecord[] = [];
const mockManifestCandidateId = '1baf36c8-26fc-4f88-b255-9f860563f784';
const mockManifestLabelCandidateId = 'bdc43d49-422d-420d-9f5e-437ae788fac3';

jest.mock('../lib/w5-boundary-operation', () => ({
  runW5BoundaryOperation: (
    _definition: unknown,
    _decode: unknown,
    run: (commit: object) => Promise<unknown>,
  ): Promise<unknown> => run({}),
  w5ExpectedRevision: (): undefined => undefined,
}));

jest.mock('../lib/w5-composition-operation', () => ({
  checkW5CompositionRevisions: (): Promise<void> => Promise.resolve(),
  admitW5Composition: (
    _attempt: unknown,
    run: () => Promise<unknown>,
  ): Promise<unknown> => run(),
}));

jest.mock('../lib/workspace-persistence', () => {
  return {
    readWorkspaceWorktrees: (): Promise<[]> => Promise.resolve([]),
    readWorkspaceWorktreesDetailed: (): Promise<{
      authority: 'absent';
      worktrees: [];
    }> => Promise.resolve({ authority: 'absent', worktrees: [] }),
    readWorkspaceConfigDetailed: (): Promise<{
      authority: 'ok';
      config: { type: 'single-repo'; repoPath: string };
    }> =>
      Promise.resolve({
        authority: 'ok',
        config: { type: 'single-repo', repoPath: '/fixture/repository' },
      }),
  };
});

jest.mock('../lib/workspace-deletion', () => ({
  isWorkspaceIndexed: (): Promise<boolean> => Promise.resolve(true),
  assertWorkspaceDeletableBesideItsWorktrees: (
    _workspaceId: string,
    blockedArchives?: Set<string>,
  ): Promise<'single-repo'> => {
    blockedArchives?.add(mockManifestCandidateId);
    blockedArchives?.add(mockManifestLabelCandidateId);
    return Promise.resolve('single-repo');
  },
  assertRetainedArchivesReadable: (): Promise<void> => Promise.resolve(),
}));

jest.mock('../lib/read-only-scope', () => ({
  isWritableScope: (): boolean => true,
}));

jest.mock('../lib/worktree-discard', () => ({
  describeWorktreeDiscard: (
    workspaceId: string,
    worktreeId: string,
  ): Promise<WorktreeDiscardDescription> =>
    Promise.resolve({
      version: 1,
      workspaceId,
      worktreeId,
      createdAt: '',
      status: 'discardable',
      causes: [],
      sources: [],
      targets: [],
      alsoDeleted: [],
      preserved: ['source-working-files', 'branches'],
      mayRemain: [],
      confirmation: 'test-fixture',
    }),
}));

jest.mock('../lib/w5-destructive-recovery', () => {
  const actual = jest.requireActual<typeof DestructiveRecovery>(
    '../lib/w5-destructive-recovery',
  );
  return {
    ...actual,
    isAdmittedByUserProjectDeletion: (): Promise<boolean> =>
      Promise.resolve(false),
    isDestructiveRecoveryOwnerless: (): boolean => true,
    isInterruptedIndexRemovalDeletion: (): Promise<boolean> =>
      Promise.resolve(false),
    readWorkspaceDestructiveRecoveries: (): Promise<
      DestructiveRecoveryRecord[]
    > => Promise.resolve(mockJournalRecords),
  };
});

import { describeProjectDeletionDiscard } from '../lib/project-deletion-discard';
import {
  getArchivedContainerManifestPath,
  getWorkspaceDir,
} from '../lib/paths';
import { restoreArchivedContainer } from '../lib/archived-container-restore';
import {
  destructiveStep,
  withWorktreeDiscardLifecycle,
} from '../lib/w5-destructive-recovery';

let root: string;
let previousDataDir: string | undefined;

function archivedManifest(
  workspaceId: string,
  containerId: string,
  options: {
    originalWorktree?: ArchivedContainerManifestV1['originalWorktree'];
    branchName?: string;
    restoredTo?: ArchivedContainerManifestV1['restoredTo'];
    label?: string;
    name?: string;
  } = {},
): ArchivedContainerManifestV1 {
  return {
    version: 1,
    kind: 'worktree',
    id: containerId,
    projectId: workspaceId,
    name: `archive-${containerId}`,
    createdAt: '2026-10-01T00:00:00.000Z',
    archivedAt: '2026-10-02T00:00:00.000Z',
    retentionDays: 30,
    expiresAt: '2027-01-01T00:00:00.000Z',
    chatCount: 0,
    archivedChatCount: 0,
    executionCount: 0,
    workspaceType: 'single-repo',
    ...options,
  };
}

async function writeManifest(
  workspaceId: string,
  containerId: string,
  manifest: ArchivedContainerManifestV1,
): Promise<void> {
  const path = getArchivedContainerManifestPath(workspaceId, containerId);
  const validManifest: ArchivedContainerManifestV1 =
    manifest.originalWorktree === undefined
      ? manifest
      : {
          ...manifest,
          originalWorktree: {
            ...manifest.originalWorktree,
            uuid: containerId,
          },
        };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(validManifest));
}

beforeEach(async () => {
  mockJournalRecords = [];
  previousDataDir = process.env.CANOPY_DATA_DIR;
  root = await mkdtemp(join(tmpdir(), 'restore-discard-'));
  process.env.CANOPY_DATA_DIR = root;
  resetResolvedCanopyDataDirForTests();
});

afterEach(async () => {
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  resetResolvedCanopyDataDirForTests();
  await rm(root, { recursive: true, force: true });
});

describe('restore and deletion-discard display names', () => {
  test('missing restore destinations use archived names or Untitled, never UUIDs', async () => {
    const workspaceId = randomUUID();
    const cases: {
      originalWorktree?: ArchivedContainerManifestV1['originalWorktree'];
      branchName?: string;
      expected: string;
    }[] = [
      {
        originalWorktree: {
          uuid: randomUUID(),
          displayName: 'sable',
          label: 'saved label',
          branchName: 'branch fallback',
          createdAt: '2026-10-01T00:00:00.000Z',
        },
        expected: 'saved label',
      },
      {
        originalWorktree: {
          uuid: randomUUID(),
          displayName: 'caracal',
          branchName: 'branch fallback',
          createdAt: '2026-10-01T00:00:00.000Z',
        },
        expected: 'caracal',
      },
      { branchName: 'branch fallback', expected: 'branch fallback' },
      { expected: 'Untitled worktree' },
    ];

    for (const testCase of cases) {
      const { expected, originalWorktree, branchName } = testCase;
      const containerId = randomUUID();
      const destinationId = randomUUID();
      await writeManifest(
        workspaceId,
        containerId,
        archivedManifest(workspaceId, containerId, {
          ...(originalWorktree ? { originalWorktree } : {}),
          ...(branchName ? { branchName } : {}),
          restoredTo: {
            kind: 'worktree',
            id: destinationId,
            restoredAt: '2026-10-03T00:00:00.000Z',
            createdAt: '2026-10-02T00:00:00.000Z',
          },
        }),
      );

      await expect(
        restoreArchivedContainer(workspaceId, containerId),
      ).rejects.toThrow(`Restored worktree ${expected}`);
      await expect(
        restoreArchivedContainer(workspaceId, containerId),
      ).rejects.not.toThrow(destinationId);
    }
  });

  test('journal-only and retained-manifest candidates expose stable names', async () => {
    const workspaceId = randomUUID();
    const createdAt = '2026-10-01T00:00:00.000Z';
    const journalWorktreeId = randomUUID();
    await mkdir(getWorkspaceDir(workspaceId), { recursive: true });
    const createInterruptedDiscard = async (
      worktreeId: string,
      checkoutName: string,
    ): Promise<void> => {
      let rowCreatedAt: string | null = createdAt;
      await expect(
        withWorktreeDiscardLifecycle(
          {
            workspaceId,
            worktreeId,
            createdAt,
            capturedKeys: { storageKey: worktreeId, checkoutName },
            ownedPaths: [],
            readCreatedAt: (): Promise<string | null> =>
              Promise.resolve(rowCreatedAt),
            projectOutcome: (outcome: unknown): unknown => outcome,
          },
          async (): Promise<void> => {
            await destructiveStep(
              'canonical-row-removal',
              (): Promise<void> => {
                rowCreatedAt = null;
                return Promise.resolve();
              },
            );
            throw new Error('intentional journal interruption');
          },
        ),
      ).rejects.toThrow('intentional journal interruption');
    };
    await createInterruptedDiscard(journalWorktreeId, 'journal animal');
    const uuidNamedWorktreeId = randomUUID();
    await createInterruptedDiscard(uuidNamedWorktreeId, uuidNamedWorktreeId);
    const actualRecovery = jest.requireActual<typeof DestructiveRecovery>(
      '../lib/w5-destructive-recovery',
    );
    mockJournalRecords =
      await actualRecovery.readWorkspaceDestructiveRecoveries(workspaceId);
    expect(mockJournalRecords).toHaveLength(2);

    const manifestNameId = mockManifestCandidateId;
    const manifestLabelId = mockManifestLabelCandidateId;
    await writeManifest(
      workspaceId,
      manifestNameId,
      archivedManifest(workspaceId, manifestNameId, {
        // Archive writes `name` as label, else branch, else display name.
        name: 'manifest branch',
        originalWorktree: {
          uuid: randomUUID(),
          displayName: 'manifest-display',
          branchName: 'manifest branch',
          createdAt,
        },
      }),
    );
    await writeManifest(
      workspaceId,
      manifestLabelId,
      archivedManifest(workspaceId, manifestLabelId, {
        label: 'manifest label',
        originalWorktree: {
          uuid: randomUUID(),
          displayName: 'lower-priority',
          branchName: 'manifest branch',
          createdAt,
        },
      }),
    );

    const manifestDescription = await describeProjectDeletionDiscard(
      workspaceId,
      { retainedArchives: true },
    );
    expect(manifestDescription.status).toBe('discardable');
    if (manifestDescription.status !== 'discardable') return;
    expect(manifestDescription.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ worktreeName: 'journal animal' }),
        expect.objectContaining({ worktreeName: 'manifest branch' }),
        expect.objectContaining({ worktreeName: 'manifest label' }),
      ]),
    );
    // A journal that captured only the UUID leaves the name to the shared UI,
    // which shows 'Untitled worktree'; the producer never names it by UUID.
    const uuidNamed = manifestDescription.items.find(
      (item) => item.description.worktreeId === uuidNamedWorktreeId,
    );
    expect(uuidNamed).toBeDefined();
    expect(uuidNamed).not.toHaveProperty('worktreeName');
    for (const item of manifestDescription.items)
      expect(item.worktreeName ?? '').not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
      );
  });
});
