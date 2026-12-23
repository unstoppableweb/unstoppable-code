import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Electron from 'electron';
import {
  createCanopyDispatcher,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { CoworkFolderMissingError } from '@canopy/core-runtime/node/workspace/cowork-folder';
import { createCoreWorkspaceItemsDaemonModule } from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import {
  unavailableWorktreeRecovery,
  type WorktreeRecoveryDescription,
} from '@canopy/protocol/remote-control/shell/worktree-recovery';
import * as recoveryClient from '../../lib/daemon-worktree-recovery-route';
import * as recoveryReview from '../../lib/worktree-recovery-description';
import * as destructiveRecovery from '../../lib/w5-destructive-recovery';
import { registerDaemonWorktreeRecoveryRouteSuite } from './daemon-worktree-recovery-route-suite';
import { BRAND } from '@canopy/brand/current';
import { orgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { mergeWorkspaceDriftReads } from '@canopy/desktop-shared/lib/workspace-drift-reads';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  decodeIpcAppError,
  restoreIpcRejection,
} from '@canopy/protocol/app-errors/ipc-rejection';
import * as appErrorPolicy from '../../ipc/app-error-policy';
import { registerWorkspaceItemHandlers } from '../../ipc/workspace-items';
import { registerWorktreeAttachmentHandlers } from '../../ipc/worktree-attachments';
import {
  deleteAttachment,
  importAttachment,
  importClipboardAttachment,
  saveNote,
  writeStagedOrPromotedAttachment,
} from '../../lib/standalone-workspace-files';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
  resetWorkspaceRegistry,
} from '../../lib/workspace-registry';
import { createCoreWorkspaceItemsAdapter } from '../core-workspace-items-adapter';
import { createDesktopWorkspaceTextItemProviders } from '../core-workspace-note-items-host';
import {
  COWORK_ATTACHMENTS_CAPABILITY_OPERATION,
  createDaemonWorkspaceItemsRoute,
  hasCoworkAttachmentIoCapability,
  hasCoworkRollbackPromotedCapability,
  type DaemonWorkspaceItemsClient,
  type DaemonWorkspaceItemsRoute,
} from '../daemon-workspace-items-route';
import {
  cleanupOrphanedEphemeralCoworkStages,
  committedCoworkImportReceipts,
  coworkAttachmentDispatchTestExports,
  deleteAttachmentForIpc,
  importAttachmentsForIpc,
  listAttachmentsForIpc,
} from '../workspace-item-attachments-dispatch';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import {
  deriveDesktopIpcCaller,
  remoteBridgeCaller as makeRemoteBridgeCaller,
} from '../desktop-ipc-caller';
import { preserveRuntimeCauseError } from '../runtime-cause-error';
import { encodeWorkspaceItemId } from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import { coworkMigrationMapTestExports } from '../../lib/cowork-migration-map';
import type * as SidebarModule from '../../lib/sidebar-items';
import type * as W5FileStoreModule from '../../lib/w5-commit-log-file-store';
import type * as CorePlatform from '@canopy/core-platform';
import type * as W5FlipGate from '../../lib/w5-flip-gate';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { isW5DaemonFlipCompiled } from '../../lib/w5-flip-gate';
import {
  createDesktopW5CachedWorkspaceServices,
  isDesktopW5ReadCacheSelected,
  runDesktopW5CachedReadView,
} from '../w5-cached-workspace-services';
import { createHash, randomUUID } from 'node:crypto';
import {
  CoreWorkspaceSchema,
  CoreWorktreeSchema,
  hasHostAbsolutePath,
  readCoworkFolderMissing,
  type CanopyQueryParams,
  CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
  CORE_WORKSPACE_ITEM_GRANTS,
  CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS,
  COWORK_FOLDER_MISSING_CODE,
  CORE_WORKSPACE_ITEM_INSTRUCTIONS,
  CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
  CORE_WORKSPACE_ITEM_QUERIES,
  CoreWorkspaceItemImportParamsSchema,
  type CanopyCallerDescriptor,
  type WorktreeRecoveryListResult,
  type CoreWorkspaceItemDeleteResult,
  type CoreWorkspaceItemListResult,
} from '@canopy/protocol/canopy-core';
import type {
  SidebarItemsFile,
  WorkspaceIndexEntry,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import {
  createCoreWorkspaceAdapter,
  createCoreWorkspaceReadSnapshots,
  defaultCoreWorkspaceReadServices,
  type CoreWorkspaceReadServices,
} from '../core-workspace-adapter';
import { DEFAULT_ACTIVITY_SECTION_ORDER } from '@canopy/desktop-shared/constants/activity';
import { CORE_READ_SNAPSHOT_LIMITS } from '@canopy/core-runtime/node/workspace/core-workspace-read-snapshots';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { sanitizeRemoteUrl } from '../../lib/plan-share-repos';
import {
  runInW5CapturedView,
  type W5ReadViewOutcome,
} from '../../lib/w5-read-view';
import { getWorkspacesRootDir } from '../../lib/paths';
import type {
  W5CaptureFile,
  W5CaptureRequest,
  W5CaptureResult,
  W5FileImage,
} from '../../w5-commit-log/commit-log-worker-contract';
import {
  createW5CommittedProjection,
  type W5CommittedProjection,
} from '@canopy/core-runtime/node/w5/committed-projection';
import {
  coreWorkspaceResourceKey,
  publishableRevisions,
  type CoreWorkspaceReadProvenance,
} from '../core-workspace-read-provenance';

jest.mock('@canopy/core-platform', () => {
  const actual = jest.requireActual<typeof CorePlatform>(
    '@canopy/core-platform',
  );
  return {
    ...actual,
    hostPlatformOperatingSystem: jest.fn(actual.hostPlatformOperatingSystem),
  };
});
jest.mock('../../lib/w5-flip-gate', () => {
  const actual = jest.requireActual<typeof W5FlipGate>(
    '../../lib/w5-flip-gate',
  );
  return {
    ...actual,
    isW5DaemonFlipCompiled: jest.fn(actual.isW5DaemonFlipCompiled),
  };
});

describe('dispatcher cache selection (CAN-7646)', () => {
  afterEach(() => {
    jest
      .mocked(hostPlatformOperatingSystem)
      .mockImplementation(
        jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
          .hostPlatformOperatingSystem,
      );
    jest
      .mocked(isW5DaemonFlipCompiled)
      .mockImplementation(
        jest.requireActual<typeof W5FlipGate>('../../lib/w5-flip-gate')
          .isW5DaemonFlipCompiled,
      );
  });

  it.each([
    ['darwin', true, true],
    ['linux', true, true],
    ['win32', true, false],
    ['darwin', false, false],
    ['linux', false, false],
    ['win32', false, false],
  ] as const)(
    '%s with compiled flip %s selects cached workspace services: %s',
    (platform, flip, selected) => {
      jest.mocked(hostPlatformOperatingSystem).mockReturnValue(platform);
      jest.mocked(isW5DaemonFlipCompiled).mockReturnValue(flip);

      expect(isDesktopW5ReadCacheSelected()).toBe(selected);
      const services = createDesktopW5CachedWorkspaceServices();
      if (selected) {
        expect(services).toMatchObject({
          readView: runDesktopW5CachedReadView,
        });
      } else {
        expect(services).toBeUndefined();
      }
    },
  );
});

const caller = {
  principalId: 'test-user',
  clientInstanceId: 'test-client',
  authorityId: 'local-desktop',
  interfaceKind: 'test' as const,
  grants: ['core.workspace.read' as const, 'core.worktree.read' as const],
};

const worktree: WorktreeData = {
  uuid: 'wt-1',
  displayName: 'wt-1',
  branchName: 'feature',
  createdAt: '2026-09-01T00:00:00Z',
  trackedBaseBranch: null,
};

function fixture(
  kind: 'single-repo' | 'multi-repo' | 'cowork',
): SidebarItemsFile {
  const common = {
    id: 'ws-1',
    name: 'Workspace',
    color: 'blue',
    collapsed: false,
    order: 0,
  };
  if (kind === 'cowork')
    return {
      version: 1,
      items: [
        {
          ...common,
          type: 'cowork',
          externalPath: '/secret/home',
          archivedContainerCount: 2,
        },
      ],
    };
  if (kind === 'multi-repo')
    return {
      version: 1,
      items: [
        {
          ...common,
          type: 'multi-repo',
          sourceRepoPath: '/secret/source',
          repos: [
            {
              id: 'repo-1',
              name: 'Repo',
              repoPath: '/secret/repo',
              manifestUrl: 'https://example.com/repo.git',
            },
          ],
          worktrees: [worktree],
          archivedContainerCount: 2,
        },
      ],
    };
  return {
    version: 1,
    items: [
      {
        ...common,
        type: 'single-repo',
        repoPath: '/secret/repo',
        worktrees: [worktree],
      },
    ],
  };
}

function makeRuntime(
  sidebar: SidebarItemsFile,
  persistedWorktrees: WorktreeData[] = sidebar.items[0]?.type === 'cowork'
    ? []
    : [worktree],
): {
  runtime: DesktopCanopyDispatcher;
  reads: {
    readAllSidebarItems: jest.Mock;
    readWorkspaceWorktrees: jest.Mock;
    readWorkspaceConfig: jest.Mock;
    readEffectiveWorkspaceConfig: jest.Mock;
    readWorkspaceIndexEntry: jest.Mock;
  };
} {
  const readAllSidebarItems = jest.fn().mockResolvedValue(sidebar);
  const readWorkspaceWorktrees = jest
    .fn()
    .mockResolvedValue(persistedWorktrees);
  const readWorkspaceConfig = jest
    .fn()
    .mockResolvedValue({ version: 1, type: 'multi-repo', repos: [] });
  const readEffectiveWorkspaceConfig = jest.fn().mockResolvedValue({
    repos: [{ id: 'repo-1', manifestUrl: 'https://example.com/repo.git' }],
  });
  const readWorkspaceIndexEntry = jest.fn().mockResolvedValue({
    id: 'ws-1',
    name: 'Workspace',
    type: sidebar.items[0]?.type,
  });
  return {
    runtime: createDesktopRuntime({
      workspaceServices: {
        readAllSidebarItems,
        readWorkspaceWorktrees,
        readWorkspaceConfig,
        readEffectiveWorkspaceConfig,
        readWorkspaceIndexEntry,
      },
    }),
    reads: {
      readAllSidebarItems,
      readWorkspaceWorktrees,
      readWorkspaceConfig,
      readEffectiveWorkspaceConfig,
      readWorkspaceIndexEntry,
    },
  };
}

function withManifestUrl(manifestUrl: string): SidebarItemsFile {
  const sidebar = fixture('multi-repo');
  if (sidebar.items[0]?.type !== 'multi-repo') throw new Error('fixture');
  sidebar.items[0].repos[0].manifestUrl = manifestUrl;
  return sidebar;
}

const HOST_PATH_SPELLINGS = [
  'FILE:///Users/alice/repo',
  'File://localhost/Users/alice/repo',
  'file:/Users/alice/repo',
  '\\Users\\alice\\repo',
  '\\\\server\\share\\repo',
  'C:\\Users\\alice\\repo',
  'c:/Users/alice/repo',
];

describe('core workspace read projections', () => {
  test('legacy projections report the authority of the read that produced them', async () => {
    const sidebar = fixture('multi-repo');
    const config = {
      version: 1 as const,
      type: 'multi-repo' as const,
      repos: [],
    };
    const readAllSidebarItems = jest.fn();
    const readWorkspaceWorktrees = jest.fn();
    const readWorkspaceConfig = jest.fn();
    const runtime = createDesktopRuntime({
      workspaceServices: {
        readAllSidebarItems,
        readWorkspaceWorktrees,
        readWorkspaceConfig,
        readEffectiveWorkspaceConfig: jest
          .fn()
          .mockResolvedValue({ repos: [] }),
        readWorkspaceIndexEntry: jest.fn().mockResolvedValue({
          id: 'ws-1',
          name: 'Workspace',
          type: 'multi-repo',
        }),
        readAllSidebarItemsSnapshot: jest.fn().mockResolvedValue({
          file: sidebar,
          authority: 'partial',
          indexAuthority: 'ok',
          indexedWorkspaceIds: ['ws-1'],
          workspaceReads: new Map([['ws-1', { worktrees: 'unreadable' }]]),
        }),
        readWorkspaceConfigDetailed: jest.fn().mockResolvedValue({
          config,
          authority: 'unreadable',
          ownerMalformed: true,
        }),
        readWorkspaceWorktreesDetailed: jest.fn().mockResolvedValue({
          worktrees: [worktree],
          authority: 'unreadable',
        }),
      },
    });

    const listed = await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
    const got = await runtime.queryWorkspaceGetForLegacyIpc(
      { workspaceId: 'ws-1' },
      { caller },
    );
    const worktrees = await runtime.queryWorktreeListForLegacyIpc(
      { scope: { workspaceId: 'ws-1' } },
      { caller },
    );
    const allWorktrees = await runtime.queryWorktreeListForLegacyIpc(
      {},
      { caller },
    );

    // The index read alone stays separate from the aggregate, so one
    // unreadable project manifest cannot hide the whole inventory.
    expect(listed).toMatchObject({
      legacyResult: sidebar,
      legacyAuthority: { authority: 'partial', indexAuthority: 'ok' },
    });
    expect(got).toMatchObject({
      legacyResult: config,
      legacyAuthority: { authority: 'unreadable', ownerMalformed: true },
    });
    expect(worktrees).toMatchObject({
      legacyResult: [worktree],
      legacyAuthority: { authority: 'unreadable' },
    });
    expect(allWorktrees).toMatchObject({
      legacyResult: sidebar,
      legacyAuthority: {
        authority: 'partial',
        worktreePreserveWorkspaceIds: ['ws-1'],
      },
    });
    // The authority comes from the same read as the content.
    expect(readAllSidebarItems).not.toHaveBeenCalled();
    expect(readWorkspaceConfig).not.toHaveBeenCalled();
    expect(readWorkspaceWorktrees).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test('legacy projections omit authority when only plain reads exist', async () => {
    const { runtime } = makeRuntime(fixture('single-repo'));
    const listed = await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
    expect(listed).not.toHaveProperty('legacyAuthority');
    await runtime.shutdown();
  });

  test.each(['single-repo', 'multi-repo', 'cowork'] as const)(
    '%s list preserves the exact sidebar read',
    async (kind) => {
      const sidebar = fixture(kind);
      const { runtime, reads } = makeRuntime(sidebar);
      const { canonicalResult, legacyResult } =
        await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
      expect(legacyResult).toBe(sidebar);
      expect(reads.readAllSidebarItems).toHaveBeenCalledTimes(1);
      expect(canonicalResult?.items[0]).toMatchObject({
        workspaceId: 'ws-1',
        kind: kind === 'cowork' ? 'cowork' : 'git',
      });
      expect(JSON.stringify(canonicalResult)).not.toContain('/secret/');
      await runtime.shutdown();
    },
  );

  test('workspace get uses source-backed overlay and captures its config', async () => {
    const { runtime, reads } = makeRuntime(fixture('multi-repo'));
    const { canonicalResult, legacyResult } =
      await runtime.queryWorkspaceGetForLegacyIpc(
        { workspaceId: 'ws-1' },
        { caller },
      );
    expect(legacyResult).toEqual({ version: 1, type: 'multi-repo', repos: [] });
    expect(reads.readWorkspaceConfig).toHaveBeenCalledTimes(1);
    expect(reads.readEffectiveWorkspaceConfig).toHaveBeenCalledWith(
      'ws-1',
      legacyResult,
    );
    expect(canonicalResult?.repositorySources).toEqual([
      { repoId: 'repo-1', remoteUrl: 'https://example.com/repo.git' },
    ]);
    expect(JSON.stringify(canonicalResult)).not.toContain('/secret/');
    await runtime.shutdown();
  });

  test.each(['/tmp/repo.git', 'file:///tmp/repo.git', 'C:\\repo.git'])(
    'workspace list preserves a local manifest locator %s in the legacy result',
    async (manifestUrl) => {
      const sidebar = fixture('multi-repo');
      if (sidebar.items[0]?.type !== 'multi-repo') throw new Error('fixture');
      sidebar.items[0].repos[0].manifestUrl = manifestUrl;
      const { runtime } = makeRuntime(sidebar);
      const { canonicalResult, legacyResult } =
        await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
      expect(legacyResult).toBe(sidebar);
      expect(canonicalResult?.items[0].repositorySources).toEqual([]);
      await runtime.shutdown();
    },
  );

  test('long manifest locators preserve list and get legacy reads', async () => {
    const manifestUrl = `https://example.com/${'x'.repeat(5_000)}`;
    const sidebar = fixture('multi-repo');
    if (sidebar.items[0]?.type !== 'multi-repo') throw new Error('fixture');
    sidebar.items[0].repos[0].manifestUrl = manifestUrl;
    const { runtime, reads } = makeRuntime(sidebar);
    reads.readEffectiveWorkspaceConfig.mockResolvedValue({
      repos: [{ id: 'repo-1', manifestUrl }],
    });
    const listed = await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
    const got = await runtime.queryWorkspaceGetForLegacyIpc(
      { workspaceId: 'ws-1' },
      { caller },
    );
    expect(listed.legacyResult).toBe(sidebar);
    expect(listed.canonicalResult?.items[0].repositorySources).toEqual([]);
    expect(got.legacyResult).toEqual({
      version: 1,
      type: 'multi-repo',
      repos: [],
    });
    expect(got.canonicalResult?.repositorySources).toEqual([]);
    await runtime.shutdown();
  });

  test('organization scope only lists workspaces owned by that organization', async () => {
    const sidebar = fixture('single-repo');
    const other = fixture('single-repo').items[0];
    other.id = 'ws-2';
    sidebar.items[0].owner = {
      type: 'organization',
      organizationId: 'org-1',
      projectId: 'project-1',
      instanceId: 'instance-1',
      bindingGeneration: 1,
    };
    other.owner = {
      type: 'organization',
      organizationId: 'org-2',
      projectId: 'project-2',
      instanceId: 'instance-2',
      bindingGeneration: 1,
    };
    sidebar.items.push(other);
    const { runtime } = makeRuntime(sidebar);
    const result = await runtime.query(
      'core.workspace.list',
      {
        scope: { organizationId: 'org-1' },
      },
      { caller },
    );
    expect(result.items.map((item) => item.workspaceId)).toEqual(['ws-1']);
    await runtime.shutdown();
  });

  test('workspace get rejects conflicting workspace and organization scope', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    await expect(
      runtime.query(
        'core.workspace.get',
        {
          workspaceId: 'ws-1',
          scope: { workspaceId: 'ws-2' },
        },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found' },
    });
    reads.readWorkspaceConfig.mockResolvedValue({
      version: 1,
      type: 'single-repo',
      repos: [],
    });
    await expect(
      runtime.query(
        'core.workspace.get',
        {
          workspaceId: 'ws-1',
          scope: { organizationId: 'org-1' },
        },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found' },
    });
    await runtime.shutdown();
  });

  test('workspace reads reject unrelated scope dimensions', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    await expect(
      runtime.query(
        'core.workspace.list',
        {
          scope: { chatId: 'chat-1' },
        },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    expect(reads.readAllSidebarItems).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test.each(['/tmp/repo.git', 'file:///tmp/repo.git', 'C:\\repo.git'])(
    'workspace get preserves a local manifest locator %s in the legacy result',
    async (manifestUrl) => {
      const { runtime, reads } = makeRuntime(fixture('multi-repo'));
      reads.readEffectiveWorkspaceConfig.mockResolvedValue({
        repos: [{ id: 'repo-1', manifestUrl }],
      });
      const { canonicalResult, legacyResult } =
        await runtime.queryWorkspaceGetForLegacyIpc(
          { workspaceId: 'ws-1' },
          { caller },
        );
      expect(legacyResult).toEqual({
        version: 1,
        type: 'multi-repo',
        repos: [],
      });
      expect(canonicalResult?.repositorySources).toEqual([]);
      await runtime.shutdown();
    },
  );

  test.each(['/tmp', 'file://notes', 'N'.repeat(300)])(
    'workspace list accepts the existing display name %s',
    async (name) => {
      const sidebar = fixture('single-repo');
      sidebar.items[0].name = name;
      const { runtime } = makeRuntime(sidebar);
      const { canonicalResult, legacyResult } =
        await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
      expect(legacyResult).toBe(sidebar);
      expect(canonicalResult?.items[0].name).toBe(name);
      await runtime.shutdown();
    },
  );
  test('worktree list and get retain the exact persisted rows', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    const listed = await runtime.queryWorktreeListForLegacyIpc(
      { scope: { workspaceId: 'ws-1' } },
      { caller },
    );
    const got = await runtime.queryWorktreeGetForLegacyIpc(
      { scope: { workspaceId: 'ws-1' }, worktreeId: 'wt-1' },
      { caller },
    );
    expect(listed.legacyResult).toEqual([worktree]);
    expect(got.legacyResult).toBe(worktree);
    expect(listed.canonicalResult?.items[0]).toMatchObject({
      baseBranch: null,
      createdAt: worktree.createdAt,
      state: 'ready',
    });
    expect(JSON.stringify(got.canonicalResult)).not.toContain('/secret/');
    expect(reads.readWorkspaceWorktrees).toHaveBeenCalledTimes(2);
    await runtime.shutdown();
  });

  test.each(['single-repo', 'multi-repo', 'cowork'] as const)(
    'worktree projections preserve %s sidebar and scoped reads',
    async (kind) => {
      const sidebar = fixture(kind);
      const { runtime, reads } = makeRuntime(sidebar);
      const unscoped = await runtime.queryWorktreeListForLegacyIpc(
        {},
        { caller },
      );
      const scoped = await runtime.queryWorktreeListForLegacyIpc(
        { scope: { workspaceId: 'ws-1' } },
        { caller },
      );
      expect(unscoped.legacyResult).toBe(sidebar);
      expect(scoped.legacyResult).toEqual(kind === 'cowork' ? [] : [worktree]);
      expect(unscoped.canonicalResult?.items).toHaveLength(
        kind === 'cowork' ? 0 : 1,
      );
      expect(JSON.stringify(unscoped.canonicalResult)).not.toContain(
        '/secret/',
      );
      expect(reads.readAllSidebarItems).toHaveBeenCalledTimes(1);
      expect(reads.readWorkspaceWorktrees).toHaveBeenCalledTimes(1);
      await runtime.shutdown();
    },
  );

  test('scoped missing worktree does not read another workspace', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    await expect(
      runtime.queryWorktreeGetForLegacyIpc(
        { scope: { workspaceId: 'ws-1' }, worktreeId: 'other' },
        { caller },
      ),
    ).rejects.toThrow();
    expect(reads.readAllSidebarItems).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test('scoped worktree reads reject traversal and unknown workspace IDs before disk access', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    for (const workspaceId of ['../outside', 'ws-2']) {
      if (workspaceId === 'ws-2') {
        reads.readWorkspaceIndexEntry.mockResolvedValue(null);
      }
      await expect(
        runtime.query(
          'core.worktree.list',
          {
            scope: { workspaceId },
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
      await expect(
        runtime.query(
          'core.worktree.get',
          {
            scope: { workspaceId },
            worktreeId: 'wt-1',
          },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    }
    expect(reads.readWorkspaceWorktrees).not.toHaveBeenCalled();
    expect(reads.readWorkspaceConfig).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test('worktree list applies organization and worktree scope', async () => {
    const sidebar = fixture('single-repo');
    const item = sidebar.items[0];
    if (item.type !== 'single-repo') throw new Error('Fixture mismatch');
    item.owner = {
      type: 'organization',
      organizationId: 'org-1',
      projectId: 'project-1',
      instanceId: 'instance-1',
      bindingGeneration: 1,
    };
    item.worktrees.push({ ...worktree, uuid: 'wt-2' });
    const { runtime, reads } = makeRuntime(sidebar, item.worktrees);
    reads.readWorkspaceConfig.mockResolvedValue({
      version: 1,
      type: 'single-repo',
      owner: item.owner,
      repos: [],
    });

    const matching = await runtime.query(
      'core.worktree.list',
      {
        scope: { organizationId: 'org-1', worktreeId: 'wt-2' },
      },
      { caller },
    );
    expect(matching.items.map((entry) => entry.worktreeId)).toEqual(['wt-2']);

    const mismatched = await runtime.query(
      'core.worktree.list',
      {
        scope: { workspaceId: 'ws-1', organizationId: 'org-2' },
      },
      { caller },
    );
    expect(mismatched.items).toEqual([]);
    await runtime.shutdown();
  });

  test('workspace get refuses the cloud settings revision before any read (CAN-6093)', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    await expect(
      runtime.query(
        'core.workspace.get',
        { workspaceId: 'ws-1', revision: 2 },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { unsupported: ['revision'], reason: 'unserved' },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      },
    });
    expect(reads.readWorkspaceIndexEntry).not.toHaveBeenCalled();
    expect(reads.readWorkspaceConfig).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test('worktree get rejects conflicting scope and unsupported dimensions', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    await expect(
      runtime.query(
        'core.worktree.get',
        {
          worktreeId: 'wt-1',
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-2' },
        },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    await expect(
      runtime.query(
        'core.worktree.get',
        {
          worktreeId: 'wt-1',
          scope: { workspaceId: 'ws-1', organizationId: 'org-1' },
        },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    await expect(
      runtime.query(
        'core.worktree.list',
        {
          scope: { repoId: 'repo-1' },
        },
        { caller },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    expect(reads.readWorkspaceWorktrees).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test('preserves date-only createdAt in scoped and unscoped reads', async () => {
    const historical: WorktreeData = {
      ...worktree,
      createdAt: '2026-01-01',
    };
    const sidebar = fixture('single-repo');
    const item = sidebar.items[0];
    if (item?.type !== 'single-repo') throw new Error('Fixture mismatch');
    item.worktrees = [historical];
    const { runtime } = makeRuntime(sidebar, [historical]);
    const unscoped = await runtime.queryWorktreeListForLegacyIpc(
      {},
      { caller },
    );
    const scoped = await runtime.queryWorktreeGetForLegacyIpc(
      { scope: { workspaceId: 'ws-1' }, worktreeId: historical.uuid },
      { caller },
    );
    expect(unscoped.canonicalResult?.items[0]?.createdAt).toBe('2026-01-01');
    expect(scoped.canonicalResult?.createdAt).toBe('2026-01-01');
    expect(scoped.legacyResult).toBe(historical);
    await runtime.shutdown();
  });

  test.each(['/fix', 'C:\\notes', 'file://notes', 'x'.repeat(300)])(
    'worktree display name %s remains readable',
    async (label) => {
      const sidebar = fixture('single-repo');
      const item = sidebar.items[0];
      if (item?.type !== 'single-repo') throw new Error('Fixture mismatch');
      item.worktrees = [{ ...worktree, label }];
      const { runtime } = makeRuntime(sidebar, item.worktrees);
      const listed = await runtime.queryWorktreeListForLegacyIpc(
        {},
        { caller },
      );
      expect(listed.canonicalResult?.items[0]?.name).toBe(label);
      expect(listed.legacyResult).toBe(sidebar);
      await runtime.shutdown();
    },
  );

  test('invalid canonical worktree rows fail the dispatcher op but keep legacy reads', async () => {
    const row: WorktreeData = { ...worktree, branchName: 'b'.repeat(513) };
    const sidebar = fixture('single-repo');
    const item = sidebar.items[0];
    if (item?.type !== 'single-repo') throw new Error('Fixture mismatch');
    item.worktrees = [row];
    const { runtime } = makeRuntime(sidebar, [row]);
    await expect(
      runtime.query('core.worktree.list', {}, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    const listed = await runtime.queryWorktreeListForLegacyIpc({}, { caller });
    const scoped = await runtime.queryWorktreeListForLegacyIpc(
      { scope: { workspaceId: 'ws-1' } },
      { caller },
    );
    const got = await runtime.queryWorktreeGetForLegacyIpc(
      { worktreeId: row.uuid },
      { caller },
    );
    expect(listed).toEqual({ canonicalResult: null, legacyResult: sidebar });
    expect(listed.legacyResult).toBe(sidebar);
    expect(scoped).toEqual({ canonicalResult: null, legacyResult: [row] });
    expect(got.canonicalResult).toBeNull();
    expect(got.legacyResult).toBe(row);
    await runtime.shutdown();
  });

  test.each([
    ['creating', { setupPhase: 'git-pending' }],
    [
      'error',
      {
        healthIssue: {
          status: 'broken',
          code: 'git-error',
          message: 'Failed',
          checkedAt: worktree.createdAt,
          worktreePath: '/secret/worktree',
        },
      },
    ],
  ] as const)(
    'projects %s from persisted worktree health',
    async (state, changes) => {
      const row: WorktreeData = { ...worktree, ...changes };
      const { runtime } = makeRuntime(fixture('single-repo'), [row]);
      const got = await runtime.queryWorktreeGetForLegacyIpc(
        { scope: { workspaceId: 'ws-1' }, worktreeId: row.uuid },
        { caller },
      );
      expect(got.canonicalResult?.state).toBe(state);
      await runtime.shutdown();
    },
  );

  test('unscoped get rejects duplicate workspace-local worktree IDs', async () => {
    const first = fixture('single-repo');
    const sidebar: SidebarItemsFile = {
      version: 1,
      items: [
        ...first.items,
        ...first.items.map((item) => ({ ...item, id: 'ws-2' })),
      ],
    };
    const { runtime } = makeRuntime(sidebar);
    await expect(
      runtime.queryWorktreeGetForLegacyIpc({ worktreeId: 'wt-1' }, { caller }),
    ).rejects.toThrow('Workspace scope required');
    await runtime.shutdown();
  });

  test('serialization rejects host paths in canonical extension data', () => {
    expect(
      CoreWorkspaceSchema.safeParse({
        workspaceId: 'ws-1',
        name: 'Workspace',
        kind: 'git',
        repositorySources: [],
        settings: { localPath: '/secret/repo' },
      }).success,
    ).toBe(false);
    expect(
      CoreWorktreeSchema.safeParse({
        worktreeId: 'wt-1',
        workspaceId: 'ws-1',
        name: 'feature',
        state: 'ready',
        baseBranch: null,
        branch: 'feature',
        createdAt: worktree.createdAt,
        hostPath: 'C:\\secret\\repo',
      }).success,
    ).toBe(false);
  });

  test('foreign target selection fails closed', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    await expect(
      runtime.query(
        'core.workspace.list',
        { scope: { targetId: 'remote' } },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(reads.readAllSidebarItems).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test.each([
    [
      'https://user:token@github.com/org/repo.git?token=abc#frag',
      'https://github.com/org/repo.git',
    ],
    [
      'ssh://deploy:secret@example.com/org/repo.git',
      'ssh://example.com/org/repo.git',
    ],
    ['git@github.com:org/repo.git', 'git@github.com:org/repo.git'],
  ])(
    'list and get strip credentials from remote %s',
    async (manifestUrl, remoteUrl) => {
      const sidebar = withManifestUrl(manifestUrl);
      const { runtime, reads } = makeRuntime(sidebar);
      reads.readEffectiveWorkspaceConfig.mockResolvedValue({
        repos: [{ id: 'repo-1', manifestUrl }],
      });
      const listed = await runtime.queryWorkspaceListForLegacyIpc(
        {},
        { caller },
      );
      const got = await runtime.queryWorkspaceGetForLegacyIpc(
        { workspaceId: 'ws-1' },
        { caller },
      );
      expect(listed.legacyResult).toBe(sidebar);
      expect(sanitizeRemoteUrl(manifestUrl)).toBe(remoteUrl);
      expect(listed.canonicalResult?.items[0].repositorySources).toEqual([
        { repoId: 'repo-1', remoteUrl },
      ]);
      expect(got.canonicalResult?.repositorySources).toEqual([
        { repoId: 'repo-1', remoteUrl },
      ]);
      await runtime.shutdown();
    },
  );

  test('credential-only scp remotes are omitted from the canonical result', async () => {
    const sidebar = withManifestUrl('deploy@example.com:org/repo.git');
    const { runtime } = makeRuntime(sidebar);
    const { canonicalResult, legacyResult } =
      await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
    expect(legacyResult).toBe(sidebar);
    expect(canonicalResult?.items[0].repositorySources).toEqual([]);
    await runtime.shutdown();
  });

  test.each(HOST_PATH_SPELLINGS)(
    'host path spelling %s is detected and kept out of canonical results',
    async (manifestUrl) => {
      expect(hasHostAbsolutePath(manifestUrl)).toBe(true);
      expect(
        CoreWorkspaceSchema.safeParse({
          workspaceId: 'ws-1',
          name: 'Workspace',
          kind: 'git',
          repositorySources: [{ repoId: 'repo-1', remoteUrl: manifestUrl }],
          settings: {},
        }).success,
      ).toBe(false);
      const sidebar = withManifestUrl(manifestUrl);
      const { runtime } = makeRuntime(sidebar);
      const { canonicalResult, legacyResult } =
        await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
      expect(legacyResult).toBe(sidebar);
      expect(canonicalResult?.items[0].repositorySources).toEqual([]);
      await runtime.shutdown();
    },
  );

  test.each(HOST_PATH_SPELLINGS)(
    'workspace id spelled as host path %s is rejected before any read',
    async (workspaceId) => {
      const { runtime, reads } = makeRuntime(fixture('single-repo'));
      await expect(
        runtime.query('core.workspace.get', { workspaceId }, { caller }),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      await expect(
        runtime.query(
          'core.workspace.list',
          { scope: { workspaceId } },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      expect(reads.readWorkspaceIndexEntry).not.toHaveBeenCalled();
      expect(reads.readWorkspaceConfig).not.toHaveBeenCalled();
      expect(reads.readAllSidebarItems).not.toHaveBeenCalled();
      await runtime.shutdown();
    },
  );

  test('overlong repo ids fail the dispatcher op but keep legacy reads', async () => {
    const repoId = 'r'.repeat(513);
    const sidebar = fixture('multi-repo');
    if (sidebar.items[0]?.type !== 'multi-repo') throw new Error('fixture');
    sidebar.items[0].repos[0].id = repoId;
    const { runtime, reads } = makeRuntime(sidebar);
    reads.readEffectiveWorkspaceConfig.mockResolvedValue({
      repos: [{ id: repoId, manifestUrl: 'https://example.com/repo.git' }],
    });
    await expect(
      runtime.query('core.workspace.list', {}, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    await expect(
      runtime.query('core.workspace.get', { workspaceId: 'ws-1' }, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    const listed = await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
    const got = await runtime.queryWorkspaceGetForLegacyIpc(
      { workspaceId: 'ws-1' },
      { caller },
    );
    expect(listed).toEqual({ canonicalResult: null, legacyResult: sidebar });
    expect(listed.legacyResult).toBe(sidebar);
    expect(got).toEqual({
      canonicalResult: null,
      legacyResult: { version: 1, type: 'multi-repo', repos: [] },
    });
    await runtime.shutdown();
  });

  test('legacy helpers still surface grant failures', async () => {
    const { runtime, reads } = makeRuntime(fixture('single-repo'));
    await expect(
      runtime.queryWorkspaceListForLegacyIpc(
        {},
        { caller: { ...caller, grants: [] } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(reads.readAllSidebarItems).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test.each([undefined, '/tmp/repo.git'])(
    'overlong repo ids fail the dispatcher op even without a publishable remote (%s)',
    async (manifestUrl) => {
      const repoId = 'r'.repeat(513);
      const sidebar = fixture('multi-repo');
      if (sidebar.items[0]?.type !== 'multi-repo') throw new Error('fixture');
      sidebar.items[0].repos[0].id = repoId;
      sidebar.items[0].repos[0].manifestUrl = manifestUrl;
      const { runtime, reads } = makeRuntime(sidebar);
      reads.readEffectiveWorkspaceConfig.mockResolvedValue({
        repos: [{ id: repoId, manifestUrl }],
      });
      await expect(
        runtime.query('core.workspace.list', {}, { caller }),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      await expect(
        runtime.query(
          'core.workspace.get',
          { workspaceId: 'ws-1' },
          { caller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      await runtime.shutdown();
    },
  );

  test('a failing source-backed overlay keeps the legacy get read', async () => {
    const { runtime, reads } = makeRuntime(fixture('multi-repo'));
    reads.readEffectiveWorkspaceConfig.mockRejectedValue(
      new Error('malformed source manifest'),
    );
    await expect(
      runtime.query('core.workspace.get', { workspaceId: 'ws-1' }, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    await expect(
      runtime.queryWorkspaceGetForLegacyIpc(
        { workspaceId: 'ws-1' },
        { caller },
      ),
    ).resolves.toEqual({
      canonicalResult: null,
      legacyResult: { version: 1, type: 'multi-repo', repos: [] },
    });
    await runtime.shutdown();
  });

  test('a legacy config read failure still surfaces through the get helper', async () => {
    const { runtime, reads } = makeRuntime(fixture('multi-repo'));
    const failure = new Error('config unreadable');
    reads.readWorkspaceConfig.mockRejectedValue(failure);
    await expect(
      runtime.queryWorkspaceGetForLegacyIpc(
        { workspaceId: 'ws-1' },
        { caller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    expect(reads.readEffectiveWorkspaceConfig).not.toHaveBeenCalled();
    await runtime.shutdown();
  });
});

describe('typed workspace fields (CAN-5373)', () => {
  type Kind = 'single-repo' | 'multi-repo' | 'cowork';
  const indexFields = {
    color: '#7C3AED',
    collapsed: true,
    pinned: true,
    // The index read keeps repeated ids.
    activitySectionOrder: ['cost', 'summary', 'cost', 'notes'],
  };
  const manifestFields = {
    itemSortMode: 'last-updated',
    alwaysShow: false,
    startPage: { kind: 'file', repoId: 'repo-1', path: 'docs/README.md' },
  };
  const stored = {
    color: '#7C3AED',
    pinned: true,
    collapsed: true,
    activitySectionOrder: ['cost', 'summary', 'notes'],
    itemSortMode: 'last-updated',
    alwaysShow: false,
    startPage: { kind: 'file', repoId: 'repo-1', path: 'docs/README.md' },
  };
  const MANIFEST_KEYS = ['itemSortMode', 'alwaysShow', 'startPage'];

  function typedRuntime(
    kind: Kind,
    {
      index = indexFields,
      manifest = manifestFields,
      manifestAuthority = 'ok',
      reportsWorkspaceReads = true,
    }: {
      index?: Record<string, unknown>;
      manifest?: Record<string, unknown>;
      manifestAuthority?: 'ok' | 'absent' | 'unreadable';
      reportsWorkspaceReads?: boolean;
    } = {},
  ): DesktopCanopyDispatcher {
    const item = { ...fixture(kind).items[0], ...index, ...manifest };
    const config = { version: 1, type: kind, repos: [], ...manifest };
    return createDesktopRuntime({
      workspaceServices: {
        readAllSidebarItems: jest.fn(),
        readWorkspaceWorktrees: jest.fn(),
        readWorkspaceConfig: jest.fn(),
        readEffectiveWorkspaceConfig: jest
          .fn()
          .mockResolvedValue({ repos: [] }),
        readWorkspaceIndexEntry: jest.fn().mockResolvedValue({
          id: 'ws-1',
          name: 'Workspace',
          type: kind,
          order: 0,
          ...index,
        }),
        readAllSidebarItemsSnapshot: jest.fn().mockResolvedValue({
          file: { version: 1, items: [item] },
          authority: manifestAuthority,
          indexAuthority: 'ok',
          indexedWorkspaceIds: ['ws-1'],
          ...(reportsWorkspaceReads
            ? {
                workspaceReads: new Map([
                  ['ws-1', { manifest: manifestAuthority, worktrees: 'ok' }],
                ]),
              }
            : {}),
        }),
        readWorkspaceConfigDetailed: jest.fn().mockResolvedValue({
          config,
          authority: manifestAuthority,
          ownerMalformed: false,
        }),
        readWorkspaceWorktreesDetailed: jest
          .fn()
          .mockResolvedValue({ worktrees: [], authority: 'ok' }),
      },
    });
  }

  async function bothReads(
    runtime: DesktopCanopyDispatcher,
  ): Promise<Record<string, unknown>[]> {
    const listed = await runtime.query('core.workspace.list', {}, { caller });
    const got = await runtime.query(
      'core.workspace.get',
      { workspaceId: 'ws-1' },
      { caller },
    );
    await runtime.shutdown();
    if (!listed.items[0]) throw new Error('workspace not listed');
    return [listed.items[0], got];
  }

  test.each(['single-repo', 'multi-repo'] as const)(
    '%s list and get carry the stored update patch fields',
    async (kind) => {
      for (const result of await bothReads(typedRuntime(kind))) {
        expect(result).toMatchObject({ ...stored, settings: {} });
        expect(CoreWorkspaceSchema.safeParse(result).success).toBe(true);
      }
    },
  );

  test.each([
    ['no override', undefined, { kind: 'inherit' }],
    ['a disabled start page', null, null],
    [
      'a URL',
      { kind: 'url', url: 'https://example.com/start' },
      { kind: 'url', url: 'https://example.com/start' },
    ],
    [
      'a file without a repository',
      { kind: 'file', path: 'README.md' },
      { kind: 'file', path: 'README.md' },
    ],
  ])('projects %s as the start page edit', async (_label, startPage, read) => {
    const manifest = { ...manifestFields, startPage };
    for (const result of await bothReads(
      typedRuntime('multi-repo', { manifest }),
    ))
      expect(result.startPage).toEqual(read);
  });

  test('Cowork omits the section order and start page it never keeps', async () => {
    const results = await bothReads(
      typedRuntime('cowork', { index: { ...indexFields, pinned: undefined } }),
    );
    for (const result of results) {
      expect(result).toMatchObject({
        kind: 'cowork',
        color: '#7C3AED',
        pinned: false,
        collapsed: true,
        itemSortMode: 'last-updated',
        alwaysShow: false,
      });
      expect(result).not.toHaveProperty('activitySectionOrder');
      expect(result).not.toHaveProperty('startPage');
    }
  });

  test.each(['absent', 'unreadable'] as const)(
    'an %s manifest withholds its fields instead of reporting defaults',
    async (manifestAuthority) => {
      for (const result of await bothReads(
        typedRuntime('multi-repo', { manifestAuthority }),
      )) {
        for (const key of MANIFEST_KEYS) expect(result).not.toHaveProperty(key);
        expect(result).toMatchObject({
          color: '#7C3AED',
          pinned: true,
          collapsed: true,
          activitySectionOrder: ['cost', 'summary', 'notes'],
        });
      }
    },
  );

  test('a listing that reports no authority for a manifest withholds its fields', async () => {
    const runtime = typedRuntime('multi-repo', {
      reportsWorkspaceReads: false,
    });
    const listed = await runtime.query('core.workspace.list', {}, { caller });
    await runtime.shutdown();
    for (const key of MANIFEST_KEYS)
      expect(listed.items[0]).not.toHaveProperty(key);
    expect(listed.items[0]).toHaveProperty('pinned', true);
  });

  test('every activity section the desktop keeps reads back as stored', async () => {
    const order = [...DEFAULT_ACTIVITY_SECTION_ORDER].reverse();
    for (const result of await bothReads(
      typedRuntime('single-repo', {
        index: { ...indexFields, activitySectionOrder: order },
      }),
    ))
      expect(result.activitySectionOrder).toEqual(order);
  });

  test('a git workspace without a saved order reads the empty default order', async () => {
    for (const result of await bothReads(
      typedRuntime('single-repo', {
        index: { ...indexFields, activitySectionOrder: undefined },
      }),
    ))
      expect(result.activitySectionOrder).toEqual([]);
  });

  test('an unset Always show stays unset', async () => {
    const manifest = { ...manifestFields, alwaysShow: undefined };
    for (const result of await bothReads(
      typedRuntime('multi-repo', { manifest }),
    ))
      expect(result).not.toHaveProperty('alwaysShow');
  });

  test.each([
    ['color', { color: 'blue' }, {}],
    ['color', { color: '#7C3AE' }, {}],
    ['collapsed', { collapsed: 'yes' }, {}],
    ['itemSortMode', {}, { itemSortMode: 'alphabetical' }],
    ['alwaysShow', {}, { alwaysShow: 'yes' }],
    ['startPage', {}, { startPage: { kind: 'file', path: '/etc/passwd' } }],
    ['startPage', {}, { startPage: { kind: 'file', path: '../outside' } }],
    ['startPage', {}, { startPage: { kind: 'file', path: '   ' } }],
    [
      'startPage',
      {},
      { startPage: { kind: 'file', repoId: 'a/b', path: 'README.md' } },
    ],
    ['startPage', {}, { startPage: { kind: 'url', url: 'javascript:x' } }],
    ['startPage', {}, { startPage: { kind: 'url', url: 'HTTPS://x.test' } }],
    [
      'startPage',
      {},
      { startPage: { kind: 'url', url: 'https://x.test/a b' } },
    ],
    [
      'startPage',
      {},
      { startPage: { kind: 'url', url: 'https://x', extra: 1 } },
    ],
    // Valid for the desktop's path rule, but a host path spelling.
    ['startPage', {}, { startPage: { kind: 'file', path: 'file:notes.md' } }],
    // Valid for the desktop's URL rule; the schema would read it trimmed.
    [
      'startPage',
      {},
      { startPage: { kind: 'url', url: ' https://x.test/start\t' } },
    ],
  ])(
    'omits a stored %s outside the patch schema without failing the read',
    async (field, index, manifest) => {
      const results = await bothReads(
        typedRuntime('multi-repo', {
          index: { ...indexFields, ...index },
          manifest: { ...manifestFields, ...manifest },
        }),
      );
      for (const result of results) {
        expect(result).not.toHaveProperty(field);
        expect(result).toHaveProperty('pinned', true);
      }
    },
  );

  test('plain reads project their manifest as read', async () => {
    const { runtime } = makeRuntime(fixture('multi-repo'));
    const [listed, got] = await bothReads(runtime);
    // The fixture's index color `blue` is not a hex color.
    for (const result of [listed, got]) {
      expect(result).not.toHaveProperty('color');
      expect(result).not.toHaveProperty('alwaysShow');
      expect(result).toMatchObject({
        pinned: false,
        activitySectionOrder: [],
        startPage: { kind: 'inherit' },
      });
    }
  });
});

describe('core workspace reads over one W5 read view (CAN-5318)', () => {
  const capture: W5CaptureResult = {
    files: [],
    discovery: 'complete',
    log: {
      logId: '00000000-0000-4000-8000-000000000001',
      commitId: 3,
      retainedCommits: 3,
      unresolvedCommits: 0,
      schemaVersion: 2,
      revisions: {},
      files: [],
      chains: [],
      resourceRevisionEligibility: 'unproven',
    },
  };
  const notCaptured = { status: 'unverified', reason: 'not-captured' };
  const second: WorktreeData = { ...worktree, uuid: 'wt-2' };

  function viewRuntime(
    outcome: W5ReadViewOutcome = {
      status: 'captured',
      capture,
      uncapturedReads: [],
    },
  ): DesktopCanopyDispatcher {
    const sidebar = fixture('multi-repo');
    const item = sidebar.items[0];
    if (item?.type !== 'multi-repo') throw new Error('fixture');
    item.worktrees = [worktree, second];
    return createDesktopRuntime({
      workspaceServices: {
        readAllSidebarItems: jest.fn(),
        readWorkspaceWorktrees: jest.fn(),
        readWorkspaceConfig: jest.fn().mockResolvedValue({
          version: 1,
          type: 'multi-repo',
          repos: [],
          owner: { kind: 'organization', organizationId: 'org-1' },
        }),
        readEffectiveWorkspaceConfig: jest
          .fn()
          .mockResolvedValue({ repos: [] }),
        readWorkspaceIndexEntry: jest.fn().mockResolvedValue({
          id: 'ws-1',
          name: 'Workspace',
          type: 'multi-repo',
        }),
        // One project's list lowers the aggregate, not the index.
        readAllSidebarItemsSnapshot: jest.fn().mockResolvedValue({
          file: sidebar,
          authority: 'partial',
          indexAuthority: 'ok',
          indexedWorkspaceIds: ['ws-1'],
          workspaceReads: new Map([
            ['ws-1', { manifest: 'ok', worktrees: 'partial' }],
          ]),
        }),
        readWorkspaceConfigDetailed: jest.fn().mockResolvedValue({
          config: {
            version: 1,
            type: 'multi-repo',
            repos: [],
            sourceRepoPath: '/secret/source',
          },
          authority: 'ok',
          ownerMalformed: false,
        }),
        readWorkspaceWorktreesDetailed: jest.fn().mockResolvedValue({
          worktrees: [worktree, second],
          authority: 'ok',
          recentlyRemovedWorktreeIds: ['wt-gone'],
        }),
        readView: (_request, work) => work(outcome),
      },
    });
  }

  test('keeps workspace and worktree-list completeness apart from the aggregate authority', async () => {
    const runtime = viewRuntime();
    const workspaces = await runtime.queryWorkspaceListForLegacyIpc(
      {},
      { caller },
    );
    expect(workspaces.legacyAuthority).toMatchObject({
      authority: 'partial',
      provenance: {
        result: { completeness: 'complete', filters: [] },
        resources: [
          { resource: { kind: 'workspaces' }, completeness: 'complete' },
          {
            resource: { kind: 'workspace', workspaceId: 'ws-1' },
            completeness: 'complete',
            external: ['repositorySources'],
          },
        ],
      },
    });
    const worktrees = await runtime.queryWorktreeListForLegacyIpc(
      {},
      { caller },
    );
    expect(worktrees.legacyAuthority?.provenance).toMatchObject({
      result: { completeness: 'partial', filters: ['unreadable-entries'] },
      resources: [
        {
          resource: { kind: 'worktrees', workspaceId: 'ws-1' },
          completeness: 'partial',
          filters: ['unreadable-entries'],
        },
        { resource: { worktreeId: 'wt-1' }, completeness: 'complete' },
        { resource: { worktreeId: 'wt-2' }, completeness: 'complete' },
      ],
    });
    const got = await runtime.queryWorkspaceGetForLegacyIpc(
      { workspaceId: 'ws-1' },
      { caller },
    );
    expect(got.legacyAuthority?.provenance?.resources).toEqual([
      {
        resource: { kind: 'workspace', workspaceId: 'ws-1' },
        completeness: 'complete',
        filters: [],
        external: ['repositorySources'],
        eligibility: notCaptured,
      },
    ]);
    await runtime.shutdown();
  });

  test('records scope, organization, removal and page filtering explicitly', async () => {
    const runtime = viewRuntime();
    const listed = await runtime.queryWorktreeListForLegacyIpc(
      { scope: { workspaceId: 'ws-1' }, pageSize: 1 },
      { caller },
    );
    expect(listed.canonicalResult?.nextCursor).toMatch(/^[\w-]{32}$/);
    // Removal filtering keeps the list's authority and is named instead.
    expect(listed.legacyAuthority).toMatchObject({ authority: 'ok' });
    // Paging a pinned listing filters the result, not the collection.
    expect(listed.legacyAuthority?.provenance?.result.filters).toEqual([
      'recently-removed',
      'page',
    ]);
    expect(listed.legacyAuthority?.provenance?.resources[0]).toEqual({
      resource: { kind: 'worktrees', workspaceId: 'ws-1' },
      completeness: 'partial',
      filters: ['recently-removed'],
      external: [],
      eligibility: notCaptured,
    });
    const filtered = await runtime.queryWorktreeListForLegacyIpc(
      {
        scope: {
          workspaceId: 'ws-1',
          worktreeId: 'wt-2',
          organizationId: 'org-1',
        },
      },
      { caller },
    );
    expect(
      filtered.canonicalResult?.items.map((row) => row.worktreeId),
    ).toEqual(['wt-2']);
    expect(filtered.legacyAuthority?.provenance?.result.filters).toEqual([
      'worktree-scope',
      'organization',
      'recently-removed',
    ]);
    const workspaces = await runtime.queryWorkspaceListForLegacyIpc(
      { scope: { organizationId: 'org-2' } },
      { caller },
    );
    expect(workspaces.legacyAuthority?.provenance?.resources).toEqual([
      expect.objectContaining({
        resource: { kind: 'workspaces' },
        completeness: 'partial',
        filters: ['organization'],
      }),
    ]);
    await runtime.shutdown();
  });

  test('an uncaptured read labels nothing and says why', async () => {
    const runtime = viewRuntime({
      status: 'uncaptured',
      reason: 'unsupported-platform',
    });
    const listed = await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
    expect(listed.legacyAuthority?.provenance).toMatchObject({
      position: { status: 'uncaptured', reason: 'unsupported-platform' },
      files: [],
    });
    expect(
      listed.legacyAuthority?.provenance?.resources.map(
        (resource) => resource.eligibility,
      ),
    ).toEqual([notCaptured, notCaptured]);
    // A live fallback publishes no revision of any kind.
    expect(listed.canonicalResult).not.toHaveProperty('collectionRevision');
    expect(listed.canonicalResult?.items[0]).not.toHaveProperty('revision');
    await runtime.shutdown();
  });
});

describe('list continuation over pinned snapshots (CAN-5319)', () => {
  const base = fixture('multi-repo').items[0];
  function workspaceItem(
    id: string,
    name = id,
    manifestUrl = `https://example.com/${id}.git`,
  ): SidebarItemsFile['items'][number] {
    if (base?.type !== 'multi-repo') throw new Error('fixture');
    return {
      ...base,
      id,
      name,
      repos: [
        { id: `${id}-repo`, name, repoPath: '/secret/repo', manifestUrl },
      ],
    };
  }
  const row = (id: string, branchName = id): WorktreeData => ({
    ...worktree,
    uuid: id,
    branchName,
  });
  const refused = (kind: string): { payload: { kind: string } } => ({
    payload: { kind },
  });
  let sidebar: SidebarItemsFile;
  let rows: WorktreeData[];
  const reads = {
    readAllSidebarItemsSnapshot: jest.fn(),
    readWorkspaceWorktreesDetailed: jest.fn(),
  };
  const services = (): CoreWorkspaceReadServices => ({
    readAllSidebarItems: jest.fn(),
    readWorkspaceWorktrees: jest.fn(),
    readWorkspaceConfig: jest.fn(),
    readEffectiveWorkspaceConfig: jest.fn().mockResolvedValue({ repos: [] }),
    readWorkspaceIndexEntry: jest
      .fn()
      .mockResolvedValue({ id: 'ws-1', name: 'Workspace', type: 'multi-repo' }),
    ...reads,
  });
  beforeEach(() => {
    sidebar = {
      version: 1,
      items: ['ws-1', 'ws-2', 'ws-3'].map((id) => workspaceItem(id)),
    };
    rows = ['wt-1', 'wt-2', 'wt-3'].map((id) => row(id));
    reads.readAllSidebarItemsSnapshot.mockReset().mockImplementation(() =>
      Promise.resolve({
        file: sidebar,
        authority: 'ok',
        indexAuthority: 'ok',
      }),
    );
    reads.readWorkspaceWorktreesDetailed
      .mockReset()
      .mockImplementation(() =>
        Promise.resolve({ worktrees: rows, authority: 'ok' }),
      );
  });
  function cursorOf(result: { nextCursor: string | null } | null): string {
    if (!result?.nextCursor) throw new Error('expected a continuation');
    return result.nextCursor;
  }

  test('serves later pages from the first page whatever changes between them', async () => {
    const runtime = createDesktopRuntime({ workspaceServices: services() });
    const first = await runtime.query(
      'core.workspace.list',
      { pageSize: 1 },
      { caller },
    );
    expect(first.items.map((item) => item.workspaceId)).toEqual(['ws-1']);
    const second = cursorOf(first);
    // Insert, remove, reorder, rename and a source-overlay change at once.
    sidebar = {
      version: 1,
      items: [
        workspaceItem('ws-0'),
        workspaceItem('ws-2', 'Renamed', 'https://example.com/moved.git'),
        workspaceItem('ws-1'),
      ],
    };
    const page = await runtime.query(
      'core.workspace.list',
      { pageSize: 1, cursor: second },
      { caller },
    );
    expect(page.items).toEqual([
      expect.objectContaining({
        workspaceId: 'ws-2',
        name: 'ws-2',
        repositorySources: [
          { repoId: 'ws-2-repo', remoteUrl: 'https://example.com/ws-2.git' },
        ],
      }),
    ]);
    // A replay serves the same page and names the same next page.
    await expect(
      runtime.query(
        'core.workspace.list',
        { pageSize: 1, cursor: second },
        { caller },
      ),
    ).resolves.toEqual(page);
    const last = await runtime.query(
      'core.workspace.list',
      { pageSize: 1, cursor: cursorOf(page) },
      { caller },
    );
    expect(last).toEqual({
      items: [expect.objectContaining({ workspaceId: 'ws-3' })],
      nextCursor: null,
    });
    expect(reads.readAllSidebarItemsSnapshot).toHaveBeenCalledTimes(1);
    const fresh = await runtime.query(
      'core.workspace.list',
      { pageSize: 5 },
      { caller },
    );
    expect(fresh.items.map((item) => item.name)).toEqual([
      'ws-0',
      'Renamed',
      'ws-1',
    ]);
    await runtime.shutdown();
  });

  test('pins a scoped worktree list across row changes', async () => {
    const runtime = createDesktopRuntime({ workspaceServices: services() });
    const scope = { workspaceId: 'ws-1' };
    const first = await runtime.query(
      'core.worktree.list',
      { scope, pageSize: 2 },
      { caller },
    );
    rows = [row('wt-0'), row('wt-3', 'renamed'), row('wt-1')];
    const page = await runtime.query(
      'core.worktree.list',
      { scope, pageSize: 2, cursor: cursorOf(first) },
      { caller },
    );
    expect(page).toEqual({
      items: [expect.objectContaining({ worktreeId: 'wt-3', branch: 'wt-3' })],
      nextCursor: null,
    });
    expect(reads.readWorkspaceWorktreesDetailed).toHaveBeenCalledTimes(1);
    await runtime.shutdown();
  });

  test('legacy wrappers republish the pinned legacy capture and its authority', async () => {
    const runtime = createDesktopRuntime({ workspaceServices: services() });
    const original = structuredClone(sidebar);
    const first = await runtime.queryWorkspaceListForLegacyIpc(
      { pageSize: 1 },
      { caller },
    );
    sidebar = { version: 1, items: [workspaceItem('ws-9')] };
    const next = await runtime.queryWorkspaceListForLegacyIpc(
      { pageSize: 1, cursor: cursorOf(first.canonicalResult) },
      { caller },
    );
    expect(next.legacyResult).toEqual(original);
    expect(next.legacyResult).not.toBe(first.legacyResult);
    expect(next.legacyAuthority).toEqual(first.legacyAuthority);
    expect(next.canonicalResult?.items.map((item) => item.workspaceId)).toEqual(
      ['ws-2'],
    );

    const scoped = await runtime.queryWorktreeListForLegacyIpc(
      { scope: { workspaceId: 'ws-1' }, pageSize: 1 },
      { caller },
    );
    const originalRows = structuredClone(rows);
    rows = [];
    const scopedNext = await runtime.queryWorktreeListForLegacyIpc(
      {
        scope: { workspaceId: 'ws-1' },
        pageSize: 1,
        cursor: cursorOf(scoped.canonicalResult),
      },
      { caller },
    );
    expect(scopedNext.legacyResult).toEqual(originalRows);
    expect(scopedNext.legacyAuthority).toEqual(scoped.legacyAuthority);
    await runtime.shutdown();
  });

  test('refused cursors reach legacy callers instead of a legacy fallback', async () => {
    const runtime = createDesktopRuntime({ workspaceServices: services() });
    const first = await runtime.query(
      'core.workspace.list',
      { pageSize: 1 },
      { caller },
    );
    reads.readAllSidebarItemsSnapshot.mockClear();
    const cursor = cursorOf(first);
    const cases: [CanopyQueryParams<'core.workspace.list'>, string][] = [
      // An old numeric offset is refused, never read as a fresh offset.
      [{ pageSize: 1, cursor: '1' }, 'invalid_argument'],
      [{ pageSize: 1, cursor: 'not-a-cursor' }, 'invalid_argument'],
      [{ pageSize: 1, cursor: 'A'.repeat(32) }, 'failed_precondition'],
      [{ pageSize: 2, cursor }, 'invalid_argument'],
      [
        { pageSize: 1, cursor, scope: { organizationId: 'org-1' } },
        'invalid_argument',
      ],
    ];
    for (const [params, kind] of cases) {
      await expect(
        runtime.query('core.workspace.list', params, { caller }),
      ).rejects.toMatchObject(refused(kind));
      await expect(
        runtime.queryWorkspaceListForLegacyIpc(params, { caller }),
      ).rejects.toMatchObject(refused(kind));
    }
    // Another operation's cursor is another listing.
    await expect(
      runtime.queryWorktreeListForLegacyIpc(
        { pageSize: 1, cursor },
        { caller },
      ),
    ).rejects.toMatchObject(refused('invalid_argument'));
    expect(reads.readAllSidebarItemsSnapshot).not.toHaveBeenCalled();
    await runtime.shutdown();
  });

  test('rechecks grants and the caller on every page', async () => {
    const runtime = createDesktopRuntime({ workspaceServices: services() });
    const cursor = cursorOf(
      await runtime.query('core.workspace.list', { pageSize: 1 }, { caller }),
    );
    await expect(
      runtime.query(
        'core.workspace.list',
        { pageSize: 1, cursor },
        { caller: { ...caller, grants: [] } },
      ),
    ).rejects.toMatchObject(refused('permission_denied'));
    await expect(
      runtime.queryWorkspaceListForLegacyIpc(
        { pageSize: 1, cursor },
        { caller: { ...caller, clientInstanceId: 'another-client' } },
      ),
    ).rejects.toMatchObject(refused('failed_precondition'));
    await expect(
      runtime.query('core.workspace.list', { pageSize: 1, cursor }, { caller }),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ workspaceId: 'ws-2' })],
    });
    await runtime.shutdown();
  });

  test('a cursor ends with the runtime that issued it', async () => {
    const issuing = createDesktopRuntime({ workspaceServices: services() });
    const cursor = cursorOf(
      await issuing.query('core.workspace.list', { pageSize: 1 }, { caller }),
    );
    await issuing.shutdown();
    const restarted = createDesktopRuntime({ workspaceServices: services() });
    await expect(
      restarted.query(
        'core.workspace.list',
        { pageSize: 1, cursor },
        { caller },
      ),
    ).rejects.toMatchObject(refused('failed_precondition'));
    await restarted.shutdown();
  });

  test('a listing too large to retain fails, but keeps the legacy read', async () => {
    const runtime = createDesktopRuntime({
      workspaceServices: services(),
      workspaceReadSnapshotLimits: {
        ...CORE_READ_SNAPSHOT_LIMITS,
        maxBytes: 1,
      },
    });
    await expect(
      runtime.query('core.workspace.list', { pageSize: 1 }, { caller }),
    ).rejects.toMatchObject(refused('resource_exhausted'));
    const legacy = await runtime.queryWorkspaceListForLegacyIpc(
      { pageSize: 1 },
      { caller },
    );
    expect(legacy).toMatchObject({ canonicalResult: null });
    expect(legacy.legacyResult).toBe(sidebar);
    // A single page retains nothing, so it is never refused.
    await expect(
      runtime.query('core.workspace.list', { pageSize: 3 }, { caller }),
    ).resolves.toMatchObject({ nextCursor: null });
    await runtime.shutdown();
  });

  test('an evicted listing is refused, never rebuilt from live reads', async () => {
    const adapter = createCoreWorkspaceAdapter(
      services(),
      undefined,
      createCoreWorkspaceReadSnapshots({
        ...CORE_READ_SNAPSHOT_LIMITS,
        maxSnapshots: 1,
      }),
    );
    const first = await adapter['core.workspace.list'](
      { pageSize: 1 },
      undefined,
    );
    await adapter['core.worktree.list'](
      { scope: { workspaceId: 'ws-1' }, pageSize: 1 },
      undefined,
    );
    reads.readAllSidebarItemsSnapshot.mockClear();
    await expect(
      adapter['core.workspace.list'](
        { pageSize: 1, cursor: cursorOf(first) },
        undefined,
      ),
    ).rejects.toMatchObject(refused('failed_precondition'));
    expect(reads.readAllSidebarItemsSnapshot).not.toHaveBeenCalled();
  });
});

describe('unreadable workspace index (CAN-5565)', () => {
  const realSidebar = jest.requireActual<typeof SidebarModule>(
    '../../lib/sidebar-items',
  );
  const fileStore = jest.requireActual<typeof W5FileStoreModule>(
    '../../lib/w5-commit-log-file-store',
  );
  let indexState: 'unreadable' | 'absent';
  let runtime: DesktopCanopyDispatcher;

  beforeEach(() => {
    indexState = 'unreadable';
    fileStore.__setDesktopW5FileStoreForTests({
      read: () => Promise.resolve({ state: indexState }),
      replace: () => Promise.reject(new Error('Read must not write')),
      remove: () => Promise.reject(new Error('Read must not write')),
    });
    runtime = createDesktopRuntime({
      workspaceServices: {
        ...makeRuntime(fixture('single-repo')).reads,
        readWorkspaceIndexEntry: realSidebar.readWorkspaceIndexEntry,
        readWorkspaceIndexEntryDetailed:
          realSidebar.readWorkspaceIndexEntryDetailed,
      },
    });
  });

  afterEach(() => fileStore.__setDesktopW5FileStoreForTests(undefined));

  it.each([
    'core.workspace.get',
    'core.worktree.list',
    'core.worktree.get',
  ] as const)(
    '%s refuses an unreadable index instead of proving absence',
    async (operation) => {
      const params = {
        scope: { workspaceId: 'ws-1' },
        workspaceId: 'ws-1',
        worktreeId: 'wt-1',
      };
      // Each operation's schema rejects unrelated keys.
      const read =
        operation === 'core.workspace.get'
          ? runtime.query(
              operation,
              { workspaceId: params.workspaceId },
              { caller },
            )
          : operation === 'core.worktree.list'
            ? runtime.query(operation, { scope: params.scope }, { caller })
            : runtime.query(
                operation,
                { scope: params.scope, worktreeId: params.worktreeId },
                { caller },
              );
      await expect(read).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
    },
  );

  it('still reports not found for an authoritatively absent index', async () => {
    indexState = 'absent';
    await expect(
      runtime.query('core.workspace.get', { workspaceId: 'ws-1' }, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
  });
});

/*
 * CAN-7155 (W5 readers S-9, PR 1): the read cache's projection, filled from
 * the capture a read view served, answers every label that read published.
 * Pages either side of the 100-row default, partial filters and an absent or
 * unreadable index; the cache serves no reader until PR 3 switches one.
 */
describe('the read cache answers as the captured read (CAN-7155)', () => {
  const sha = (text: string): string =>
    createHash('sha256').update(text, 'utf8').digest('hex');
  const INDEX: W5CaptureFile = { kind: 'index' };

  function capturedRoot(
    rows: number,
    index: 'present' | 'absent' | 'unreadable' = 'present',
  ): { capture: W5CaptureResult; sidebar: SidebarItemsFile } {
    const base = fixture('multi-repo').items[0];
    if (base?.type !== 'multi-repo') throw new Error('fixture');
    const ids = Array.from({ length: rows }, (_, i) => `ws-${i + 1}`);
    const worktrees = ids.map((_, i) => ({ id: `wt-${i + 1}` }));
    const specs: {
      file: W5CaptureFile;
      contents: string | null;
      unreadable?: boolean;
      logged?: string;
    }[] = [
      {
        file: INDEX,
        contents:
          index === 'present'
            ? JSON.stringify({
                version: 1,
                workspaces: ids.map((id) => ({ id })),
              })
            : index === 'absent'
              ? null
              : '',
        unreadable: index === 'unreadable',
      },
      ...ids.slice(0, 120).map((workspaceId, i) => ({
        file: { kind: 'manifest' as const, workspaceId },
        contents: '{"version":1}',
        // Every seventh manifest was edited outside the log.
        ...(i % 7 === 6 && { logged: '{"version":2}' }),
      })),
      {
        file: { kind: 'worktrees', workspaceId: 'ws-1' },
        contents: JSON.stringify({ worktrees }),
      },
    ];
    const revisions: Record<string, number> = {
      workspaces: 5,
      'worktrees:ws-1': 3,
    };
    // ws-2 has no counter row: `no-revision`.
    ids.forEach((id, i) => {
      if (id !== 'ws-2') revisions[`workspace:${id}`] = i + 1;
    });
    worktrees.forEach(({ id }) => (revisions[`worktree:ws-1/${id}`] = 1));
    const capture: W5CaptureResult = {
      files: specs.map(
        ({ file, contents, unreadable }): W5FileImage =>
          unreadable
            ? { ...file, state: 'unreadable', reason: 'io' }
            : contents === null
              ? { ...file, state: 'absent' }
              : {
                  ...file,
                  state: 'present',
                  base64: Buffer.from(contents, 'utf8').toString('base64'),
                },
      ),
      discovery: 'complete',
      log: {
        logId: '00000000-0000-4000-8000-000000000001',
        commitId: 9,
        retainedCommits: 9,
        unresolvedCommits: 0,
        schemaVersion: 2,
        revisions,
        files: specs
          .filter(({ contents }) => contents !== null)
          .map(({ file, contents, logged }) => ({
            file,
            commitId: 9,
            state: 'applied' as const,
            previousFingerprint: null,
            newFingerprint: sha(logged ?? String(contents)),
          })),
        chains: specs.map(({ file, contents }) => ({
          file,
          decisions: contents === null ? 0 : 1,
          startsAbsent: contents !== null,
          discontinuities: 0,
        })),
        resourceRevisionEligibility: 'unproven',
      },
    };
    return {
      capture,
      sidebar: {
        version: 1,
        items: index === 'present' ? ids.map((id) => ({ ...base, id })) : [],
      },
    };
  }

  function runtimeOver(
    capture: W5CaptureResult,
    sidebar: SidebarItemsFile,
  ): DesktopCanopyDispatcher {
    const ids = sidebar.items.map((item) => item.id);
    return createDesktopRuntime({
      workspaceServices: {
        readAllSidebarItems: jest.fn(),
        readWorkspaceWorktrees: jest.fn(),
        readWorkspaceConfig: jest.fn(),
        readEffectiveWorkspaceConfig: jest
          .fn()
          .mockResolvedValue({ repos: [] }),
        readWorkspaceIndexEntry: jest.fn(
          (workspaceId: string): Promise<WorkspaceIndexEntry | null> =>
            Promise.resolve(
              ids.includes(workspaceId)
                ? {
                    id: workspaceId,
                    name: 'Workspace',
                    type: 'multi-repo',
                    color: 'blue',
                    collapsed: false,
                    order: 0,
                  }
                : null,
            ),
        ),
        readAllSidebarItemsSnapshot: jest.fn().mockResolvedValue({
          file: sidebar,
          authority: 'ok',
          indexAuthority: 'ok',
          indexedWorkspaceIds: ids,
          workspaceReads: new Map(
            ids.map((id) => [id, { manifest: 'ok', worktrees: 'ok' }]),
          ),
        }),
        readWorkspaceConfigDetailed: jest.fn().mockResolvedValue({
          config: {
            version: 1,
            type: 'multi-repo',
            repos: [],
            owner: { kind: 'organization', organizationId: 'org-1' },
          },
          authority: 'ok',
          ownerMalformed: false,
        }),
        readWorkspaceWorktreesDetailed: jest.fn().mockResolvedValue({
          worktrees: ids.map((_, i) => ({ ...worktree, id: `wt-${i + 1}` })),
          authority: 'ok',
        }),
        readView: (_request, work) =>
          work({ status: 'captured', capture, uncapturedReads: [] }),
      },
    });
  }

  /** The cache's answer for everything `provenance` labelled. */
  function expectCacheAgrees(
    projection: W5CommittedProjection,
    provenance: CoreWorkspaceReadProvenance | undefined,
  ): void {
    if (!provenance) throw new Error('The read recorded no provenance');
    const cached = new Map<string, number>();
    for (const {
      resource,
      completeness,
      eligibility,
    } of provenance.resources) {
      expect({
        resource,
        completeness,
        eligibility: projection.eligibility(resource, completeness),
      }).toEqual({ resource, completeness, eligibility });
      if (eligibility.status === 'eligible')
        cached.set(coreWorkspaceResourceKey(resource), eligibility.revision);
    }
    expect(cached).toEqual(publishableRevisions(provenance));
    for (const { file, provenance: expected } of provenance.files)
      expect({ file, provenance: projection.provenance(file) }).toEqual({
        file,
        provenance: expected,
      });
  }

  test.each([99, 100, 101, 107])(
    '%i rows: every label equals the captured read, paged and filtered',
    async (rows) => {
      const { capture, sidebar } = capturedRoot(rows);
      const projection = createW5CommittedProjection();
      projection.installCapture(capture, { ticket: projection.ticket() });
      const runtime = runtimeOver(capture, sidebar);
      const reads = [
        runtime.queryWorkspaceListForLegacyIpc({}, { caller }),
        runtime.queryWorkspaceListForLegacyIpc({ pageSize: 7 }, { caller }),
        runtime.queryWorkspaceListForLegacyIpc(
          { scope: { organizationId: 'org-1' } },
          { caller },
        ),
        runtime.queryWorktreeListForLegacyIpc(
          { scope: { workspaceId: 'ws-1' } },
          { caller },
        ),
        runtime.queryWorktreeListForLegacyIpc(
          { scope: { workspaceId: 'ws-1', worktreeId: 'wt-2' } },
          { caller },
        ),
        runtime.queryWorkspaceGetForLegacyIpc(
          { workspaceId: 'ws-2' },
          { caller },
        ),
        runtime.queryWorkspaceGetForLegacyIpc(
          { workspaceId: 'ws-3' },
          { caller },
        ),
        runtime.queryWorkspaceGetForLegacyIpc(
          { workspaceId: 'ws-7' },
          { caller },
        ),
      ];
      const results = await Promise.all(reads);
      for (const result of results)
        expectCacheAgrees(projection, result.legacyAuthority?.provenance);
      // The fixture exercises eligible, partial and unverified labels.
      const labels = results.flatMap(
        (result) =>
          result.legacyAuthority?.provenance?.resources.map(
            ({ eligibility }) =>
              eligibility.status === 'eligible'
                ? 'eligible'
                : eligibility.reason,
          ) ?? [],
      );
      expect(new Set(labels)).toEqual(
        new Set([
          'eligible',
          'projection-incomplete',
          'diverged',
          'no-revision',
        ]),
      );
      await runtime.shutdown();
    },
  );

  test.each(['absent', 'unreadable'] as const)(
    'an %s index answers as the captured read',
    async (index) => {
      const { capture, sidebar } = capturedRoot(3, index);
      const projection = createW5CommittedProjection();
      projection.installCapture(capture, { ticket: projection.ticket() });
      expect(projection.image(INDEX)).toEqual(capture.files[0]);
      expect(projection.provenance(INDEX)).toEqual({
        status: 'unverified',
        reason: index === 'absent' ? 'untracked' : 'unreadable',
      });
      const runtime = runtimeOver(capture, sidebar);
      const listed = await runtime.queryWorkspaceListForLegacyIpc(
        {},
        { caller },
      );
      expectCacheAgrees(projection, listed.legacyAuthority?.provenance);
      await runtime.shutdown();
    },
  );
});

/*
 * CAN-7155 (W5 readers S-9, PR 3, Seam A): the composition root's read view
 * serves each dispatcher read from the projection's `serve`. Every wrapper
 * read answers exactly as over a fresh capture of the same request, at pages
 * either side of the 100-row default, with partial filters, and over an
 * absent or unreadable index; a file the projection cannot answer, a
 * manifest that may miss an index commit, an index discovery would refuse
 * and a request over the capture limits are left to today's capture.
 */
describe('cached read views answer as a fresh capture (CAN-7155 Seam A)', () => {
  const organizationId = '11111111-1111-4111-8111-111111111111';
  const sha = (text: string): string =>
    createHash('sha256').update(text, 'utf8').digest('hex');
  const key = (file: W5CaptureFile): string =>
    'workspaceId' in file ? `${file.kind}:${file.workspaceId}` : file.kind;

  /** The UUID every reader derives for the legacy (version 1) row `wt-<n>`. */
  const legacyUuid = (n: number): string =>
    deriveWorktreeUuid('ws-1', `wt-${n}`, worktree.createdAt);

  interface Spec {
    readonly file: W5CaptureFile;
    readonly contents: string | null;
    readonly unreadable?: boolean;
    /** The last logged image, when it differs from the bytes. */
    readonly logged?: string;
    readonly writtenAt?: number;
  }

  /** A data root of `rows` workspaces as the host captures it. */
  function root(
    rows: number,
    index: 'present' | 'absent' | 'unreadable' = 'present',
  ): {
    specs: Map<string, Spec>;
    ids: string[];
    revisions: Record<string, number>;
  } {
    const ids = Array.from({ length: rows }, (_, i) => `ws-${i + 1}`);
    const specs = new Map<string, Spec>();
    const add = (spec: Spec): void => {
      specs.set(key(spec.file), spec);
    };
    add({
      file: { kind: 'index' },
      contents:
        index === 'present'
          ? JSON.stringify({
              version: 1,
              workspaces: ids.map((id, order) => ({
                id,
                name: id,
                type: 'multi-repo',
                color: '#7C3AED',
                collapsed: false,
                order,
              })),
            })
          : index === 'absent'
            ? null
            : '',
      unreadable: index === 'unreadable',
    });
    ids.forEach((workspaceId, i) => {
      add({
        file: { kind: 'manifest', workspaceId },
        contents: JSON.stringify({
          version: 1,
          type: 'multi-repo',
          repos: [],
          owner: {
            type: 'organization',
            organizationId,
            projectId: '22222222-2222-4222-8222-222222222222',
            instanceId: '33333333-3333-4333-8333-333333333333',
            bindingGeneration: 1,
          },
        }),
        // Every seventh manifest was edited outside the log.
        ...(i % 7 === 6 && { logged: '{"version":2}' }),
      });
      add({
        file: { kind: 'worktrees', workspaceId },
        contents:
          i === 0
            ? JSON.stringify({
                version: 1,
                worktrees: ids.map((_, n) => ({
                  id: `wt-${n + 1}`,
                  branchName: worktree.branchName,
                  createdAt: worktree.createdAt,
                  trackedBaseBranch: null,
                })),
              })
            : null,
      });
    });
    const revisions: Record<string, number> = {
      workspaces: 5,
      'worktrees:ws-1': 3,
    };
    ids.forEach((id, i) => {
      // ws-2 has no counter row: `no-revision`.
      if (id !== 'ws-2') revisions[`workspace:${id}`] = i + 1;
      revisions[`worktree:ws-1/${legacyUuid(i + 1)}`] = 1;
    });
    return { specs, ids, revisions };
  }

  /** What the host returns for `files` at `commitId`. */
  function captureOf(
    specs: ReadonlyMap<string, Spec>,
    files: readonly W5CaptureFile[],
    revisions: Record<string, number>,
    commitId = 9,
    discovery: W5CaptureResult['discovery'] = 'not-requested',
  ): W5CaptureResult {
    const chosen = files.map((file) => {
      const spec = specs.get(key(file));
      if (!spec) throw new Error(`No spec for ${key(file)}`);
      return spec;
    });
    return {
      files: chosen.map(
        ({ file, contents, unreadable }): W5FileImage =>
          unreadable
            ? { ...file, state: 'unreadable', reason: 'io' }
            : contents === null
              ? { ...file, state: 'absent' }
              : {
                  ...file,
                  state: 'present',
                  base64: Buffer.from(contents, 'utf8').toString('base64'),
                },
      ),
      discovery,
      log: {
        logId: '00000000-0000-4000-8000-000000000001',
        commitId,
        retainedCommits: commitId,
        unresolvedCommits: 0,
        schemaVersion: 2,
        revisions,
        files: chosen
          .filter(({ contents }) => contents !== null)
          .map(({ file, contents, logged, writtenAt }) => ({
            file,
            commitId: writtenAt ?? 9,
            state: 'applied' as const,
            previousFingerprint: null,
            newFingerprint: sha(logged ?? String(contents)),
          })),
        chains: chosen.map(({ file, contents }) => ({
          file,
          decisions: contents === null ? 0 : 1,
          startsAbsent: contents !== null,
          discontinuities: 0,
        })),
        resourceRevisionEligibility: 'unproven',
      },
    };
  }

  /** As the host expands a request: index, the request, then discovery. */
  function expand(
    request: W5CaptureRequest,
    ids: readonly string[],
    indexPresent: boolean,
  ): { files: W5CaptureFile[]; discovery: W5CaptureResult['discovery'] } {
    const files = new Map<string, W5CaptureFile>();
    const add = (file: W5CaptureFile): void => {
      if (!files.has(key(file))) files.set(key(file), file);
    };
    if (request.discoverWorkspaces) add({ kind: 'index' });
    for (const file of request.files) add(file);
    if (request.discoverWorkspaces && indexPresent)
      for (const workspaceId of ids) {
        add({ kind: 'manifest', workspaceId });
        add({ kind: 'worktrees', workspaceId });
      }
    return {
      files: Array.from(files.values()),
      discovery: !request.discoverWorkspaces
        ? 'not-requested'
        : indexPresent
          ? 'complete'
          : 'unavailable',
    };
  }

  function discoveryFiles(ids: readonly string[]): W5CaptureFile[] {
    return [
      { kind: 'index' },
      ...ids.flatMap((workspaceId): W5CaptureFile[] => [
        { kind: 'manifest', workspaceId },
        { kind: 'worktrees', workspaceId },
      ]),
    ];
  }

  type ReadView = NonNullable<CoreWorkspaceReadServices['readView']>;

  function runtimeWith(readView: ReadView): DesktopCanopyDispatcher {
    return createDesktopRuntime({
      workspaceServices: {
        ...defaultCoreWorkspaceReadServices(),
        readView,
      },
    });
  }

  /** Every wrapper read, canonical result and legacy authority alike. */
  async function readAll(
    runtime: DesktopCanopyDispatcher,
    ids: readonly string[],
  ): Promise<unknown[]> {
    const reads: Promise<unknown>[] = [
      runtime.queryWorkspaceListForLegacyIpc({}, { caller }),
      runtime.queryWorkspaceListForLegacyIpc({ pageSize: 7 }, { caller }),
      runtime.queryWorkspaceListForLegacyIpc(
        { scope: { organizationId } },
        { caller },
      ),
      runtime.queryWorktreeListForLegacyIpc({}, { caller }),
      runtime.queryWorktreeListForLegacyIpc(
        { scope: { workspaceId: 'ws-1' } },
        { caller },
      ),
      runtime.queryWorktreeListForLegacyIpc(
        { scope: { workspaceId: 'ws-1', worktreeId: legacyUuid(2) } },
        { caller },
      ),
      runtime.queryWorktreeListForLegacyIpc(
        { scope: { workspaceId: 'ws-1', organizationId } },
        { caller },
      ),
      runtime.readWorktreeListForLegacy('ws-1', { caller }),
      runtime
        .queryWorktreeGetForLegacyIpc({ worktreeId: legacyUuid(1) }, { caller })
        .then((result) => {
          expect(result).toMatchObject({
            canonicalResult: { worktreeId: legacyUuid(1) },
            legacyResult: { uuid: legacyUuid(1), displayName: 'wt-1' },
          });
          return result;
        }),
      runtime
        .queryWorktreeGetForLegacyIpc(
          { worktreeId: legacyUuid(2), scope: { workspaceId: 'ws-1' } },
          { caller },
        )
        .then((result) => {
          expect(result).toMatchObject({
            canonicalResult: { worktreeId: legacyUuid(2) },
            legacyResult: { uuid: legacyUuid(2), displayName: 'wt-2' },
          });
          return result;
        }),
      ...['ws-2', 'ws-3', 'ws-7'].map((workspaceId) =>
        runtime
          .queryWorkspaceGetForLegacyIpc({ workspaceId }, { caller })
          .then((result) => {
            expect(result).toMatchObject({ canonicalResult: { workspaceId } });
            return result;
          }),
      ),
    ];
    const results = await Promise.all(reads);
    const workspacePage = {
      items: ids.slice(0, 100).map((workspaceId) => ({ workspaceId })),
    };
    const worktrees = ids.map((_, i) => ({
      uuid: legacyUuid(i + 1),
      displayName: `wt-${i + 1}`,
    }));
    const worktreePage = {
      items: worktrees.slice(0, 100).map(({ uuid }) => ({ worktreeId: uuid })),
    };
    const sidebar = { items: ids.map((id) => ({ id })) };
    // Unpaged reads spanning pages stop at the complete legacy capture (CAN-7181).
    const unpagedWorkspacePage = ids.length > 100 ? null : workspacePage;
    const unpagedWorktreePage = ids.length > 100 ? null : worktreePage;
    expect(results.slice(0, 8)).toMatchObject([
      { canonicalResult: unpagedWorkspacePage, legacyResult: sidebar },
      {
        canonicalResult: {
          items: ids.slice(0, 7).map((workspaceId) => ({ workspaceId })),
        },
        legacyResult: sidebar,
      },
      { canonicalResult: unpagedWorkspacePage, legacyResult: sidebar },
      {
        canonicalResult: unpagedWorktreePage,
        legacyResult: {
          items: ids.map((id, i) => ({
            id,
            worktrees: i === 0 ? worktrees : [],
          })),
        },
      },
      { canonicalResult: unpagedWorktreePage, legacyResult: worktrees },
      {
        canonicalResult: { items: [{ worktreeId: legacyUuid(2) }] },
        legacyResult: worktrees,
      },
      { canonicalResult: unpagedWorktreePage, legacyResult: worktrees },
      { legacyResult: worktrees },
    ]);
    // Explicit pages retain canonical and continuation parity above 100 rows.
    async function readPages(
      read: (cursor?: string) => Promise<{
        canonicalResult: { items: unknown[]; nextCursor: string | null } | null;
        legacyResult: unknown;
        legacyAuthority?: unknown;
      }>,
      items: unknown[],
      legacyResult: unknown,
    ): Promise<unknown[]> {
      const first = await read();
      expect(first).toMatchObject({
        canonicalResult: {
          items: items.slice(0, 100),
        },
        legacyResult,
      });
      const cursor = first.canonicalResult?.nextCursor;
      if (ids.length > 100) {
        expect(cursor).toMatch(/.+/);
      } else {
        expect(cursor).toBeNull();
      }
      if (!cursor) return [first];
      const next = await read(cursor);
      expect(next).toMatchObject({
        canonicalResult: { items: items.slice(100), nextCursor: null },
      });
      expect(next.legacyResult).toEqual(first.legacyResult);
      expect(next.legacyAuthority).toEqual(first.legacyAuthority);
      return [first, next];
    }
    results.push(
      ...(await Promise.all([
        ...[{}, { organizationId }].map((scope) =>
          readPages(
            (cursor) =>
              runtime.queryWorkspaceListForLegacyIpc(
                { scope, pageSize: 100, ...(cursor && { cursor }) },
                { caller },
              ),
            ids.map((workspaceId) => ({ workspaceId })),
            sidebar,
          ),
        ),
        ...[
          {},
          { workspaceId: 'ws-1' },
          { workspaceId: 'ws-1', organizationId },
        ].map((scope) =>
          readPages(
            (cursor) =>
              runtime.queryWorktreeListForLegacyIpc(
                { scope, pageSize: 100, ...(cursor && { cursor }) },
                { caller },
              ),
            worktrees.map(({ uuid }) => ({ worktreeId: uuid })),
            'workspaceId' in scope
              ? worktrees
              : {
                  items: ids.map((id, i) => ({
                    id,
                    worktrees: i === 0 ? worktrees : [],
                  })),
                },
          ),
        ),
      ])),
    );
    // Continuation tokens differ per runtime; everything else must not.
    return results.map((result): unknown => {
      const plain: unknown = JSON.parse(
        JSON.stringify(result, (name: string, value: unknown) =>
          name === 'nextCursor' && typeof value === 'string' ? 'cursor' : value,
        ),
      );
      return plain;
    });
  }

  /** The projection after one broad refill of the whole root. */
  function warmed(
    specs: ReadonlyMap<string, Spec>,
    ids: readonly string[],
    revisions: Record<string, number>,
    indexPresent: boolean,
  ): W5CommittedProjection {
    const projection = createW5CommittedProjection();
    projection.installCapture(
      captureOf(
        specs,
        indexPresent ? discoveryFiles(ids) : [{ kind: 'index' }],
        revisions,
        9,
        indexPresent ? 'complete' : 'unavailable',
      ),
      { ticket: projection.ticket(), authoritative: true },
    );
    return projection;
  }

  function servedView(projection: W5CommittedProjection): {
    readView: ReadView;
    unserved: string[];
  } {
    const unserved: string[] = [];
    return {
      unserved,
      readView: (request, work) => {
        const result = projection.serve(request);
        if (result.status !== 'served') {
          unserved.push(result.reason);
          throw new Error('The cache could not serve the read');
        }
        return runInW5CapturedView(
          result.capture,
          getWorkspacesRootDir(),
          work,
          {
            cacheParsedReads: true,
          },
        );
      },
    };
  }

  test.each([99, 100, 101, 107])(
    '%i rows: every wrapper read equals the read over a fresh capture',
    async (rows) => {
      const { specs, ids, revisions } = root(rows);
      const fresh: ReadView = (request, work) => {
        const { files, discovery } = expand(request, ids, true);
        return runInW5CapturedView(
          captureOf(specs, files, revisions, 9, discovery),
          getWorkspacesRootDir(),
          work,
        );
      };
      const { readView, unserved } = servedView(
        warmed(specs, ids, revisions, true),
      );
      const today = runtimeWith(fresh);
      const cached = runtimeWith(readView);
      const expected = await readAll(today, ids);
      expect(await readAll(cached, ids)).toEqual(expected);
      expect(unserved).toEqual([]);
      // The fixture publishes revisions and withholds partial, diverged and
      // counterless ones.
      const text = JSON.stringify(expected);
      for (const label of [
        '"status":"eligible"',
        'projection-incomplete',
        'diverged',
        'no-revision',
      ])
        expect(text).toContain(label);
      await Promise.all([today.shutdown(), cached.shutdown()]);
    },
  );

  test.each(['absent', 'unreadable'] as const)(
    'an %s index answers as a fresh capture',
    async (index) => {
      const { specs, revisions } = root(3, index);
      const fresh: ReadView = (request, work) => {
        const { files, discovery } = expand(request, [], false);
        return runInW5CapturedView(
          captureOf(specs, files, revisions, 9, discovery),
          getWorkspacesRootDir(),
          work,
        );
      };
      const { readView, unserved } = servedView(
        warmed(specs, [], revisions, false),
      );
      const today = runtimeWith(fresh);
      const cached = runtimeWith(readView);
      const read = (runtime: DesktopCanopyDispatcher): Promise<unknown> =>
        runtime.queryWorkspaceListForLegacyIpc({}, { caller });
      const expected = await read(today);
      expect(expected).toMatchObject({
        legacyAuthority: { indexAuthority: index },
      });
      const actual = await read(cached);
      expect(actual).toMatchObject({
        legacyAuthority: { indexAuthority: index },
      });
      expect(actual).toEqual(expected);
      expect(unserved).toEqual([]);
      await Promise.all([today.shutdown(), cached.shutdown()]);
    },
  );

  const DISCOVER: W5CaptureRequest = { files: [], discoverWorkspaces: true };

  test('a manifest is served only once no index commit postdates it', () => {
    const { specs, ids, revisions } = root(3);
    const projection = warmed(specs, ids, revisions, true);
    const scoped: W5CaptureRequest = {
      files: [{ kind: 'index' }, { kind: 'manifest', workspaceId: 'ws-2' }],
      discoverWorkspaces: false,
    };
    // A manifest write alone leaves the index's last write where it was.
    projection.installCapture(
      captureOf(
        specs,
        [{ kind: 'index' }, { kind: 'manifest', workspaceId: 'ws-1' }],
        revisions,
        12,
      ),
      { ticket: projection.ticket(), authoritative: true },
    );
    expect(projection.serve(scoped).status).toBe('served');
    // An index commit at 12 may have advanced every workspace it lists.
    const index = specs.get('index');
    if (!index) throw new Error('fixture');
    const written = new Map(specs);
    written.set('index', { ...index, writtenAt: 12 });
    projection.installCapture(
      captureOf(written, [{ kind: 'index' }], revisions, 13),
      { ticket: projection.ticket(), authoritative: true },
    );
    expect(projection.serve(scoped)).toEqual({
      status: 'unserved',
      reason: 'lagging',
      refresh: [{ kind: 'manifest', workspaceId: 'ws-2' }],
    });
    // ws-1's manifest was captured at 12, after nothing it could miss.
    const listed = projection.serve(DISCOVER);
    expect(listed.status === 'unserved' && listed.refresh).toEqual(
      ['ws-2', 'ws-3'].map((workspaceId) => ({
        kind: 'manifest',
        workspaceId,
      })),
    );
    projection.installCapture(
      captureOf(
        written,
        ids.map((workspaceId) => ({ kind: 'manifest', workspaceId })),
        revisions,
        14,
      ),
      { ticket: projection.ticket(), authoritative: true },
    );
    expect(projection.serve(DISCOVER).status).toBe('served');
  });

  test('files it cannot answer are left to a capture', () => {
    const { specs, ids, revisions } = root(3);
    const projection = createW5CommittedProjection();
    expect(projection.serve(DISCOVER)).toEqual({
      status: 'unserved',
      reason: 'not-current',
      refresh: [{ kind: 'index' }],
    });
    // ws-2's list was never captured: only a listed workspace is refreshed.
    projection.installCapture(
      captureOf(
        specs,
        discoveryFiles(ids).filter((file) => key(file) !== 'worktrees:ws-2'),
        revisions,
      ),
      { ticket: projection.ticket(), authoritative: true },
    );
    expect(projection.serve(DISCOVER)).toEqual({
      status: 'unserved',
      reason: 'not-current',
      refresh: [{ kind: 'worktrees', workspaceId: 'ws-2' }],
    });
    expect(
      projection.serve({
        files: [{ kind: 'index' }, { kind: 'worktrees', workspaceId: 'ws-9' }],
        discoverWorkspaces: false,
      }),
    ).toEqual({ status: 'unserved', reason: 'not-current', refresh: [] });
    // A held (dirty) file is owed by the cache's own refill.
    projection.markDirty([{ kind: 'manifest', workspaceId: 'ws-1' }]);
    expect(
      projection.serve({
        files: [{ kind: 'manifest', workspaceId: 'ws-1' }],
        discoverWorkspaces: false,
      }),
    ).toEqual({ status: 'unserved', reason: 'not-current', refresh: [] });
  });

  test('discovery a capture would refuse or not follow is not served', () => {
    const { specs, ids, revisions } = root(128);
    // 1 + 2 x 128 files: over the capture's file limit.
    expect(warmed(specs, ids, revisions, true).serve(DISCOVER)).toEqual({
      status: 'unserved',
      reason: 'limit-exceeded',
      refresh: [],
    });
    const invalid = new Map(specs);
    invalid.set('index', {
      file: { kind: 'index' },
      contents: JSON.stringify({ workspaces: [{ id: '../escape' }] }),
    });
    const projection = createW5CommittedProjection();
    projection.installCapture(captureOf(invalid, [{ kind: 'index' }], {}), {
      ticket: projection.ticket(),
      authoritative: true,
    });
    expect(projection.serve(DISCOVER)).toEqual({
      status: 'unserved',
      reason: 'invalid-index',
      refresh: [],
    });
  });
});

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('electron', () => ({
  ...jest.requireActual<typeof Electron>('electron'),
  ipcMain: {
    handle: (
      channel: string,
      invoke: (event: unknown, request: unknown) => Promise<unknown>,
    ): void => {
      mockHandlers.set(channel, invoke);
    },
    removeHandler: (channel: string): void => {
      mockHandlers.delete(channel);
    },
  },
}));

test.each([IPC_CHANNELS.workspaceNotesSave, IPC_CHANNELS.workspacePromptsSave])(
  '%s preserves the size limit through stable IPC without dispatching',
  async (channel) => {
    const policy = jest
      .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
      .mockReturnValue(false);
    try {
      const dispatcher = { query: jest.fn(), instruction: jest.fn() };
      registerWorkspaceItemHandlers({
        dispatcher,
        resolveCaller: () => caller,
      });
      const save = mockHandlers.get(channel);
      if (!save) throw new Error(`Missing handler: ${channel}`);
      const result = save(
        { sender: {} },
        {
          projectId: 'code-ws',
          title: 'Private draft',
          content: 'x'.repeat(2_000_001),
        },
      ).catch((error: unknown) =>
        restoreIpcRejection(
          new Error(
            `Error invoking remote method '${channel}': ${String(error)}`,
          ),
        ),
      );
      await expect(result).rejects.toThrow('2,000,000 characters or fewer');
      const failure = await result.catch((error: unknown) => toAppError(error));
      expect(failure).toMatchObject({
        code: 'input.not_accepted',
        copy: {
          description: 'Shorten the content to 2,000,000 characters or fewer.',
        },
      });
      expect(policy).toHaveBeenCalled();
      expect(dispatcher.query).not.toHaveBeenCalled();
      expect(dispatcher.instruction).not.toHaveBeenCalled();
    } finally {
      policy.mockRestore();
    }
  },
);

function createInMemoryCoworkRollbackRoute(
  dataRoot: string,
  options?: {
    readonly onCall?: (
      operation: string,
      params?: unknown,
      metadata?: { idempotencyKey?: string; deadlineAt?: string },
    ) => void;
    readonly advertiseRollback?: boolean;
    readonly advertiseCoworkIo?: boolean;
    readonly coworkIoRevision?: number;
    readonly omitManifest?: boolean;
    readonly isLatched?: boolean;
    readonly delaySession?: (signal: AbortSignal) => Promise<void>;
    readonly onCommitVerified?: (operation: string) => Promise<void> | void;
    readonly dropReplyAfterCommit?: (
      operation: string,
      params: unknown,
    ) => boolean;
  },
): DaemonWorkspaceItemsRoute {
  const mod = createCoreWorkspaceItemsDaemonModule({
    dataRoot,
    platform: hostPlatformOperatingSystem(),
    coworkManagedDirName: BRAND.storage.projectConfigDirNames[0],
    coworkCommitVerified: async (operation, anchor, from, to) => {
      const fromPath = join(anchor, ...from.components);
      const fromFolder = join(anchor, ...from.components.slice(0, -1));
      if (operation === 'mkdir' || operation === 'rmdir') {
        const parentInfo = await lstat(fromFolder, { bigint: true });
        if (`${parentInfo.dev}:${parentInfo.ino}` !== from.folder) {
          throw Object.assign(new Error('Folder identity changed'), {
            code: 'ERR_MEMORY_FOLDER_CHANGED',
          });
        }
        if (operation === 'mkdir') {
          await mkdir(fromPath, { mode: 0o700 });
          await options?.onCommitVerified?.(operation);
          return;
        }
        const dirInfo = await lstat(fromPath, { bigint: true });
        if (
          !dirInfo.isDirectory() ||
          `${dirInfo.dev}:${dirInfo.ino}` !== from.entry
        ) {
          throw Object.assign(new Error('Directory identity changed'), {
            code: 'ERR_MEMORY_FOLDER_CHANGED',
          });
        }
        await rmdir(fromPath);
        await options?.onCommitVerified?.(operation);
        return;
      }
      const [fromFolderInfo, fromEntryInfo] = await Promise.all([
        lstat(fromFolder, { bigint: true }),
        lstat(fromPath, { bigint: true }),
      ]);
      if (
        `${fromFolderInfo.dev}:${fromFolderInfo.ino}` !== from.folder ||
        `${fromEntryInfo.dev}:${fromEntryInfo.ino}` !== from.entry
      ) {
        throw Object.assign(new Error('Folder or entry identity changed'), {
          code: 'ERR_MEMORY_FOLDER_CHANGED',
        });
      }
      if (operation === 'unlink') {
        await unlink(fromPath);
        await options?.onCommitVerified?.(operation);
        return;
      }
      if (!to) throw new Error('Missing rename destination');
      const toPath = join(anchor, ...to.components);
      const toFolder = join(anchor, ...to.components.slice(0, -1));
      const toFolderInfo = await lstat(toFolder, { bigint: true });
      if (`${toFolderInfo.dev}:${toFolderInfo.ino}` !== to.folder) {
        throw Object.assign(new Error('Destination folder changed'), {
          code: 'ERR_MEMORY_FOLDER_CHANGED',
        });
      }
      if (to.entry === 'absent') {
        const existing = await lstat(toPath, { bigint: true }).catch(
          () => null,
        );
        if (existing !== null) {
          throw Object.assign(new Error('Destination exists'), {
            code: 'EEXIST',
          });
        }
      }
      await rename(fromPath, toPath);
      await options?.onCommitVerified?.(operation);
    },
  });
  const daemonDispatcher = createCanopyDispatcher({
    profile: 'core+worker',
    definitions: mod.definitions,
    handlers: mod.handlers,
  });
  const advertiseRollback = options?.advertiseRollback ?? true;
  const advertiseCoworkIo = options?.advertiseCoworkIo ?? true;
  const coworkIoRevision =
    options?.coworkIoRevision ??
    (advertiseCoworkIo
      ? CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION
      : 1);
  const v1AttachmentOps = new Set([
    'core.workspace.item.get',
    'core.workspace.item.list',
    'core.workspace.item.import',
    'core.workspace.item.delete',
  ]);
  const toClientError = (error: unknown): never => {
    if (error instanceof CanopyOperationError) {
      throw new CanopyClientError(error.payload);
    }
    throw error;
  };
  return createDaemonWorkspaceItemsRoute({
    failClosed: true,
    platform: () => hostPlatformOperatingSystem(),
    isLatched: () => options?.isLatched ?? false,
    setConsumerEnabled: () => undefined,
    getFilesContext: () => Promise.resolve({ authorityId: 'test-authority' }),
    getSession: async (sessionCaller, sessionSignal) => {
      if (options?.delaySession) {
        await options.delaySession(sessionSignal);
      }
      const controller = new AbortController();
      const schemaRevisions = new Map<string, number>();
      if (coworkIoRevision > 1) {
        for (const op of v1AttachmentOps) {
          schemaRevisions.set(op, coworkIoRevision);
        }
      }
      const client: DaemonWorkspaceItemsClient = {
        signal: controller.signal,
        ...(options?.omitManifest
          ? {}
          : {
              manifest: {
                has: (kind, name) =>
                  kind === 'operations' &&
                  (name === 'core.workspace.context.get' ||
                    v1AttachmentOps.has(name) ||
                    (advertiseRollback &&
                      name === COWORK_ATTACHMENTS_CAPABILITY_OPERATION)),
                schemaRevisions,
              },
            }),
        query: (async (name: string, params: unknown) => {
          options?.onCall?.(name, params);
          try {
            return await daemonDispatcher.query(name as never, params, {
              caller: sessionCaller,
            });
          } catch (error) {
            return toClientError(error);
          }
        }) as DaemonWorkspaceItemsClient['query'],
        instruction: (async (
          name: string,
          params: unknown,
          callOptions?: {
            signal?: AbortSignal;
            markDispatched?: () => void;
            metadata?: { idempotencyKey?: string; deadlineAt?: string };
          },
        ) => {
          callOptions?.markDispatched?.();
          options?.onCall?.(name, params, callOptions?.metadata);
          try {
            const result = await daemonDispatcher.instruction(
              name as never,
              params,
              {
                caller: sessionCaller,
                ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
                ...(callOptions?.metadata
                  ? { metadata: callOptions.metadata }
                  : {}),
              },
            );
            if (options?.dropReplyAfterCommit?.(name, params)) {
              throw new CanopyClientError({
                kind: 'unavailable',
                message: 'Simulated lost reply after daemon commit',
                retry: { kind: 'same_idempotency_key' },
              });
            }
            return result;
          } catch (error) {
            return toClientError(error);
          }
        }) as DaemonWorkspaceItemsClient['instruction'],
        openStream: () =>
          Promise.reject(new Error('Streams not expected in unit test')),
      };
      return {
        signal: controller.signal,
        client,
        lease: { register: () => () => undefined },
      };
    },
  });
}

test('draft attachment IPC stages, discards and rolls back only the addressed files', async () => {
  const base = await mkdtemp(join(tmpdir(), 'draft-attachment-ipc-'));
  const oldDataDir = process.env.CANOPY_DATA_DIR;
  const appDataDir = join(base, 'app-data');
  process.env.CANOPY_DATA_DIR = appDataDir;
  try {
    const projectId = orgDefaultCoworkWorkspaceId('test-organization');
    const project = join(base, 'project');
    const attachments = getCoworkManagedSubdir(project, 'attachments');
    await mkdir(attachments, { recursive: true });
    await writeFile(join(attachments, 'shot.png'), 'existing');
    await mkdir(join(appDataDir, 'workspaces', projectId), {
      recursive: true,
    });
    await writeFile(
      join(appDataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: [
          { id: projectId, name: 'Org', type: 'cowork', color: '#000000' },
        ],
      }),
    );
    await writeFile(
      join(appDataDir, 'workspaces', projectId, 'workspace.json'),
      JSON.stringify({
        version: 1,
        type: 'cowork',
        externalPath: project,
      }),
    );
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map([[projectId, 'cowork']]),
      new Map([[projectId, project]]),
      { completeIndex: true },
    );
    const daemonCalls: string[] = [];
    const daemonRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      onCall: (op) => daemonCalls.push(op),
    });
    const adapter = createCoreWorkspaceItemsAdapter({ daemonRoute });
    const listPage = adapter.queries['core.workspace.item.list'];
    const pagesRead: Array<string | null> = [];
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: {
        queries: CORE_WORKSPACE_ITEM_QUERIES,
        instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
        streams: {},
      },
      handlers: {
        ...adapter,
        queries: {
          ...adapter.queries,
          'core.workspace.item.list': (params, context) => {
            if (params.limit !== CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT)
              return listPage(params, context);
            pagesRead.push(params.cursor);
            return listPage({ ...params, limit: 2 }, context);
          },
        },
        streams: {},
      },
    });
    const url = 'file:///trusted/index.html';
    const frame = { url, detached: false, isDestroyed: (): boolean => false };
    const sender = {
      id: 17,
      mainFrame: frame,
      getURL: (): string => url,
      isDestroyed: (): boolean => false,
    };
    const event = { sender, senderFrame: frame };
    const resolveCaller = (
      input: Parameters<typeof deriveDesktopIpcCaller>[0],
    ): CanopyCallerDescriptor =>
      deriveDesktopIpcCaller(input, {
        getAppWindows: () => [
          { isDestroyed: (): boolean => false, webContents: sender },
        ],
        packagedRendererUrls: [url],
      });
    const runtime = {
      dispatcher,
      resolveCaller,
      rollbackPromotedAttachments: (
        params: Parameters<
          DaemonWorkspaceItemsRoute['rollbackPromotedAttachments']
        >[0],
      ): ReturnType<DaemonWorkspaceItemsRoute['rollbackPromotedAttachments']> =>
        daemonRoute.rollbackPromotedAttachments(params),
    };
    registerWorkspaceItemHandlers(runtime);
    registerWorktreeAttachmentHandlers(runtime);
    function invoke(
      channel: string,
      request: unknown,
      senderEvent: unknown = event,
    ): Promise<unknown> {
      const handler = mockHandlers.get(channel);
      if (!handler) throw new Error(`Missing handler: ${channel}`);
      return handler(senderEvent, request);
    }
    const chatId = 'chat-a';
    const draftScope = { workspaceId: projectId, worktreeId: 'draft-chat-a' };
    const projectScope = { workspaceId: projectId, worktreeId: null };
    const list = (
      scope: typeof draftScope | typeof projectScope,
    ): Promise<CoreWorkspaceItemListResult> =>
      dispatcher.query(
        'core.workspace.item.list',
        {
          ...scope,
          kinds: ['attachment'],
          cursor: null,
          limit: 100,
        },
        {
          caller: {
            ...resolveCaller(event),
            grants: [CORE_WORKSPACE_ITEM_GRANTS.read],
          },
        },
      );
    const deleteItem = (
      itemId: string,
      expectedRevision: number,
    ): Promise<CoreWorkspaceItemDeleteResult> =>
      dispatcher.instruction(
        'core.workspace.item.delete',
        { itemId, expectedRevision },
        {
          caller: {
            ...resolveCaller(event),
            grants: [CORE_WORKSPACE_ITEM_GRANTS.write],
          },
          metadata: { idempotencyKey: randomUUID() },
        },
      );
    const stage = (worktreeId: string, bytes: string[]): Promise<unknown> =>
      invoke(IPC_CHANNELS.worktreeImportAttachments, {
        projectId,
        worktreeId,
        filePaths: [],
        clipboardItems: bytes.map((data) => ({
          filename: 'shot.png',
          data: Buffer.from(data),
        })),
      });
    const draft = join(
      base,
      'app-data',
      'chat-draft-attachments',
      projectId,
      chatId,
    );
    await stage(draftScope.worktreeId, ['first', 'middle', 'third']);
    await stage('draft-chat-b', ['other chat']);
    const source = join(base, 'picked.txt');
    await writeFile(source, 'picked');
    await invoke(IPC_CHANNELS.worktreeImportAttachments, {
      projectId,
      worktreeId: draftScope.worktreeId,
      filePaths: [source],
    });
    const staged = (await list(draftScope)).items;
    const first = staged.find((item) => item.title === 'shot.png');
    const existing = (await list(projectScope)).items[0];
    if (!first || !existing)
      throw new Error('Expected staged and project items');
    expect(staged).toHaveLength(4);
    await expect(deleteItem(first.itemId, 1)).rejects.toMatchObject({
      payload: {
        code: 'core.workspace.item.revisionConflict',
        details: { currentRevision: 0 },
      },
    });
    await expect(deleteItem(existing.itemId, 1)).rejects.toMatchObject({
      payload: {
        code: 'core.workspace.item.revisionConflict',
        details: { currentRevision: 0 },
      },
    });
    expect(await readFile(join(attachments, 'shot.png'), 'utf8')).toBe(
      'existing',
    );
    const discard = (
      filenames?: string[],
      senderEvent?: unknown,
    ): Promise<unknown> =>
      invoke(
        IPC_CHANNELS.workspaceAttachmentsDiscardDraft,
        { projectId, chatId, filenames },
        senderEvent,
      );
    const middle = 'shot-2.png';
    await expect(discard([middle, 'NUL.png'])).rejects.toThrow();
    await expect(
      discard([middle], { sender, senderFrame: { ...frame } }),
    ).rejects.toThrow();
    await expect(discard([])).resolves.toEqual({ discarded: [], failed: [] });
    await expect(readFile(join(draft, middle), 'utf8')).resolves.toBe('middle');
    await expect(discard([middle])).resolves.toEqual({
      discarded: [middle],
      failed: [],
    });
    await expect(discard([middle])).resolves.toEqual({
      discarded: [middle],
      failed: [],
    });

    const promote = (filename: string): Promise<unknown> =>
      invoke(IPC_CHANNELS.workspaceAttachmentsImport, {
        projectId,
        worktreeId: draftScope.worktreeId,
        filePaths: [join(draft, filename)],
      });
    const promotedName = 'shot-2.png';
    const promotion = await promote('shot.png');
    await expect(promote('missing.png')).rejects.toThrow();
    const promoted = (await list(projectScope)).items.find(
      (item) => item.title === promotedName,
    );
    if (!promoted) throw new Error('Expected a promoted item');
    const receipt = {
      filename: promoted.title,
      sizeBytes: promoted.sizeBytes,
      createdAt: promoted.createdAt,
    };
    expect(promotion).toEqual({
      attachments: [
        { ...receipt, absolutePath: join(attachments, promotedName) },
      ],
    });
    const rollback = (receipts: unknown[]): Promise<unknown> =>
      invoke(IPC_CHANNELS.workspaceAttachmentsRollbackPromoted, {
        projectId,
        receipts,
      });
    const reconcile = (receipts: unknown[]): Promise<unknown> =>
      invoke(IPC_CHANNELS.workspaceAttachmentsRollbackPromoted, {
        projectId,
        receipts,
        reconcileOnly: true,
      });
    await expect(
      reconcile([receipt, { ...receipt, filename: 'missing.png' }]),
    ).resolves.toEqual({
      removed: [],
      kept: [promotedName, 'missing.png'],
      verified: [promotedName],
    });
    await expect(
      rollback([receipt, { ...receipt, filename: '../shot.png' }]),
    ).rejects.toThrow();
    await expect(
      readFile(join(attachments, promotedName), 'utf8'),
    ).resolves.toBe('first');
    await expect(rollback([{ ...receipt, sizeBytes: 6 }])).resolves.toEqual({
      removed: [],
      kept: [promotedName],
    });
    await expect(rollback([receipt])).resolves.toEqual({
      removed: [promotedName],
      kept: [],
    });
    expect(daemonCalls).toContain('core.workspace.item.list');
    expect(daemonCalls).toContain('core.workspace.item.import');
    expect(daemonCalls).toContain('core.workspace.item.delete');
    expect(daemonCalls).toContain('core.workspace.item.rollbackPromoted');
    await expect(rollback([receipt])).resolves.toEqual({
      removed: [promotedName],
      kept: [],
    });
    await expect(readFile(join(draft, 'shot.png'), 'utf8')).resolves.toBe(
      'first',
    );
    const expectedDiscards: unknown = expect.arrayContaining([
      'shot.png',
      'shot-3.png',
      'picked.txt',
    ]);
    await expect(discard()).resolves.toEqual({
      discarded: expectedDiscards,
      failed: [],
    });
    expect(pagesRead).toEqual([null, expect.any(String)]);
    await expect(readdir(draft)).rejects.toMatchObject({ code: 'ENOENT' });
    async function* brokenSource(): AsyncGenerator<Uint8Array> {
      yield await readFile(source);
      throw new Error('Source read failed after opening the destination');
    }
    await expect(
      writeStagedOrPromotedAttachment(attachments, 'shot.png', brokenSource),
    ).rejects.toThrow('Source read failed');
    await symlink(attachments, draft, 'junction');
    await expect(
      stage(draftScope.worktreeId, ['not in project']),
    ).rejects.toThrow();
    await expect(discard(['shot.png'])).resolves.toEqual({
      discarded: [],
      failed: ['shot.png'],
    });
    await expect(readdir(attachments)).resolves.toEqual(['shot.png']);
    await expect(readFile(join(attachments, 'shot.png'), 'utf8')).resolves.toBe(
      'existing',
    );
    await expect(readFile(source, 'utf8')).resolves.toBe('picked');
    await expect(
      readFile(join(draft, '..', 'chat-b', 'shot.png'), 'utf8'),
    ).resolves.toBe('other chat');
  } finally {
    if (oldDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = oldDataDir;
    resetWorkspaceRegistry();
    await rm(base, { recursive: true, force: true });
  }
});

test('Cowork rollbackPromoted round-trips CoworkFolderMissingError over the daemon wire and enforces S1/S2 capability gates', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cowork-rollback-wire-'));
  const oldDataDir = process.env.CANOPY_DATA_DIR;
  const appDataDir = join(base, 'app-data');
  process.env.CANOPY_DATA_DIR = appDataDir;
  try {
    const projectId = orgDefaultCoworkWorkspaceId('wire-organization');
    const missingProject = join(base, 'missing-cowork-folder');
    await mkdir(join(appDataDir, 'workspaces', projectId), {
      recursive: true,
    });
    await writeFile(
      join(appDataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: [
          { id: projectId, name: 'WireOrg', type: 'cowork', color: '#000000' },
        ],
      }),
    );
    await writeFile(
      join(appDataDir, 'workspaces', projectId, 'workspace.json'),
      JSON.stringify({
        version: 1,
        type: 'cowork',
        externalPath: missingProject,
      }),
    );
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map([[projectId, 'cowork']]),
      new Map([[projectId, missingProject]]),
      { completeIndex: true },
    );

    // 1. Capability gate checks for pre-S1, S1-only, missing-manifest, and S2 daemons.
    const preS1Client = {
      manifest: {
        has: (kind: 'operations' | 'streams', name: string): boolean =>
          kind === 'operations' &&
          [
            'core.workspace.item.get',
            'core.workspace.item.list',
            'core.workspace.item.import',
            'core.workspace.item.delete',
          ].includes(name),
      },
    };
    const s1OnlyClient = {
      manifest: {
        has: (kind: 'operations' | 'streams', name: string): boolean =>
          kind === 'operations' &&
          [
            'core.workspace.item.get',
            'core.workspace.item.list',
            'core.workspace.item.import',
            'core.workspace.item.delete',
            COWORK_ATTACHMENTS_CAPABILITY_OPERATION,
          ].includes(name),
      },
    };
    const s2Client = {
      manifest: {
        has: s1OnlyClient.manifest.has,
        schemaRevisions: new Map([
          [
            'core.workspace.item.get',
            CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
          ],
          [
            'core.workspace.item.list',
            CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
          ],
          [
            'core.workspace.item.import',
            CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
          ],
          [
            'core.workspace.item.delete',
            CORE_WORKSPACE_ITEM_COWORK_ATTACHMENTS_SCHEMA_REVISION,
          ],
        ]),
      },
    };
    expect(hasCoworkRollbackPromotedCapability({})).toBe(false);
    expect(hasCoworkRollbackPromotedCapability(preS1Client)).toBe(false);
    expect(
      hasCoworkAttachmentIoCapability(preS1Client, 'core.workspace.item.list'),
    ).toBe(false);
    expect(hasCoworkRollbackPromotedCapability(s1OnlyClient)).toBe(true);
    expect(
      hasCoworkAttachmentIoCapability(s1OnlyClient, 'core.workspace.item.list'),
    ).toBe(false);
    expect(hasCoworkRollbackPromotedCapability(s2Client)).toBe(true);
    expect(
      hasCoworkAttachmentIoCapability(s2Client, 'core.workspace.item.list'),
    ).toBe(true);

    // 2. Older daemon lacking rollbackPromoted (and missing-manifest session) refuse pre-dispatch.
    const olderCalls: string[] = [];
    const olderRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      onCall: (op) => olderCalls.push(op),
      advertiseRollback: false,
    });
    await expect(
      olderRoute.rollbackPromotedAttachments({
        workspaceId: projectId,
        receipts: [],
      }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(olderCalls).toEqual([]);

    const noManifestRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      onCall: (op) => olderCalls.push(op),
      omitManifest: true,
    });
    await expect(
      noManifestRoute.rollbackPromotedAttachments({
        workspaceId: projectId,
        receipts: [],
      }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(olderCalls).toEqual([]);

    // 3. Missing external root round-trips over the daemon wire as a real
    // CoworkFolderMissingError instance AND preserves renderer IPC details.
    const route = createInMemoryCoworkRollbackRoute(appDataDir);
    let routeCaught: unknown;
    try {
      await preserveRuntimeCauseError(
        route.rollbackPromotedAttachments({
          workspaceId: projectId,
          receipts: [],
        }),
      );
    } catch (error) {
      routeCaught = error;
    }
    expect(routeCaught).toBeInstanceOf(CoworkFolderMissingError);
    expect(routeCaught).toMatchObject({
      name: 'CoworkFolderMissingError',
      code: COWORK_FOLDER_MISSING_CODE,
      workspaceId: projectId,
      folderName: 'missing-cowork-folder',
    });

    const url = 'file:///trusted/index.html';
    const frame = { url, detached: false, isDestroyed: (): boolean => false };
    const sender = {
      id: 19,
      mainFrame: frame,
      getURL: (): string => url,
      isDestroyed: (): boolean => false,
    };
    const event = { sender, senderFrame: frame };
    const resolveCaller = (
      input: Parameters<typeof deriveDesktopIpcCaller>[0],
    ): CanopyCallerDescriptor =>
      deriveDesktopIpcCaller(input, {
        getAppWindows: () => [
          { isDestroyed: (): boolean => false, webContents: sender },
        ],
        packagedRendererUrls: [url],
      });
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: {
        queries: CORE_WORKSPACE_ITEM_QUERIES,
        instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
        streams: {},
      },
      handlers: {
        ...createCoreWorkspaceItemsAdapter(),
        streams: {},
      },
    });
    registerWorkspaceItemHandlers({
      dispatcher,
      resolveCaller,
      rollbackPromotedAttachments: (params) =>
        route.rollbackPromotedAttachments(params),
    });
    const handler = mockHandlers.get(
      IPC_CHANNELS.workspaceAttachmentsRollbackPromoted,
    );
    if (!handler) throw new Error('Missing rollback IPC handler');
    let caught: unknown;
    try {
      await handler(event, { projectId, receipts: [] });
    } catch (error) {
      caught = error;
    }
    expect(readCoworkFolderMissing(caught)).toMatchObject({
      code: COWORK_FOLDER_MISSING_CODE,
      workspaceId: projectId,
      folderName: 'missing-cowork-folder',
    });
    const decoded = decodeIpcAppError(
      `Error invoking remote method '${IPC_CHANNELS.workspaceAttachmentsRollbackPromoted}': ${String(caught)}`,
    );
    expect(decoded?.coworkFolderMissing).toMatchObject({
      code: COWORK_FOLDER_MISSING_CODE,
      workspaceId: projectId,
      folderName: 'missing-cowork-folder',
    });

    // 4. IPC enforces the shared receipt count cap and timestamp length bound
    // before forwarding to the daemon route.
    const ipcGuardCalls: string[] = [];
    const guardedRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      onCall: (op) => ipcGuardCalls.push(op),
    });
    registerWorkspaceItemHandlers({
      dispatcher,
      resolveCaller,
      rollbackPromotedAttachments: (params) =>
        guardedRoute.rollbackPromotedAttachments(params),
    });
    const guardedHandler = mockHandlers.get(
      IPC_CHANNELS.workspaceAttachmentsRollbackPromoted,
    );
    if (!guardedHandler) throw new Error('Missing guarded rollback handler');
    const oversizedBatch = Array.from(
      { length: CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS + 1 },
      (_, idx) => ({
        filename: `file-${idx}.txt`,
        sizeBytes: 1,
        createdAt: '2026-12-18T10:00:00.000Z',
      }),
    );
    await expect(
      guardedHandler(event, { projectId, receipts: oversizedBatch }),
    ).rejects.toThrow();
    await expect(
      guardedHandler(event, {
        projectId,
        receipts: [
          {
            filename: 'a.txt',
            sizeBytes: 1,
            createdAt: `${'2'.repeat(70)}Z`,
          },
        ],
      }),
    ).rejects.toThrow();
    expect(ipcGuardCalls).toEqual([]);

    // 5. Electron main's retired Cowork attachment writers refuse Cowork
    // workspaces (Bot-only guard), while core-daemon's delete, import, and
    // rollbackPromoted all serialize on the cross-process canonical store
    // lockfile and re-verify W5 workspace bindings inside the lock.
    const managedId = 'cowork-org-99999999-8888-7777-6666-555555555555';
    const managedWsDir = join(appDataDir, 'workspaces', managedId);
    const managedAttDir = getCoworkManagedSubdir(
      join(managedWsDir, 'home'),
      'attachments',
    );
    await mkdir(managedAttDir, { recursive: true });
    await writeFile(
      join(appDataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: [
          { id: projectId, name: 'External', type: 'cowork', color: '#000000' },
          { id: managedId, name: 'Managed', type: 'cowork', color: '#000000' },
        ],
      }),
    );
    await writeFile(
      join(managedWsDir, 'workspace.json'),
      JSON.stringify({ version: 1, type: 'cowork' }),
    );
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map([
        [projectId, 'cowork'],
        [managedId, 'cowork'],
      ]),
      new Map<string, string | null>([
        [projectId, missingProject],
        [managedId, null],
      ]),
      { completeIndex: true },
    );

    const originalPath = join(managedAttDir, 'race.pdf');
    await writeFile(originalPath, 'original-v1');
    const originalStat = await stat(originalPath);
    const oldReceipt = {
      filename: 'race.pdf',
      sizeBytes: originalStat.size,
      createdAt: originalStat.birthtime.toISOString(),
    };
    const stagedSourceDir = join(base, 'staged');
    await mkdir(stagedSourceDir, { recursive: true });
    const replacementSource = join(stagedSourceDir, 'race.pdf');
    await writeFile(replacementSource, 'daemon-replacement-bytes-v2');

    // Retired main-process Cowork attachment writers fail loudly for Cowork workspaces.
    await expect(deleteAttachment(managedId, 'race.pdf')).rejects.toThrow(
      /background service/,
    );
    await expect(
      importAttachment(managedId, replacementSource),
    ).rejects.toThrow(/background service/);
    await expect(
      importClipboardAttachment(managedId, {
        filename: 'clip.txt',
        data: Buffer.from('nope'),
      }),
    ).rejects.toThrow(/background service/);

    // Verify real cross-process lockfile exclusion across daemon delete,
    // import, and rollbackPromoted.
    const canonicalAppDataDir = realpathSync(appDataDir);
    const canonicalManagedAttDir = realpathSync(managedAttDir);
    const lockKey =
      process.platform === 'win32'
        ? canonicalManagedAttDir.toLowerCase()
        : canonicalManagedAttDir;
    const lockPath = join(
      canonicalAppDataDir,
      '.cowork-attachment-locks',
      `${createHash('sha256').update(lockKey).digest('hex')}.lock`,
    );
    const spawnLockHolder = async (): Promise<{
      release: () => Promise<void>;
      kill: () => void;
    }> => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          `
            const fs = require('node:fs');
            const path = require('node:path');
            const lp = process.env.LOCK_PATH;
            fs.mkdirSync(path.dirname(lp), { recursive: true, mode: 0o700 });
            const payload = JSON.stringify({ pid: process.pid, token: 'p-' + process.pid, createdAt: Date.now() });
            fs.writeFileSync(lp, payload, { flag: 'wx', mode: 0o600 });
            process.stdout.write('READY\\n');
            process.stdin.once('data', () => {
              try {
                if (fs.readFileSync(lp, 'utf8') === payload) fs.unlinkSync(lp);
              } catch {}
              process.exit(0);
            });
          `,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, LOCK_PATH: lockPath },
        },
      );
      await new Promise<void>((resolveReady, rejectReady) => {
        let out = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          out += chunk;
          if (out.includes('READY\n')) resolveReady();
        });
        child.once('exit', (code) => {
          if (!out.includes('READY\n')) {
            rejectReady(new Error(`Lock holder exited (${String(code)})`));
          }
        });
      });
      return {
        release: (): Promise<void> =>
          new Promise<void>((resolveExit) => {
            if (child.exitCode !== null) {
              resolveExit();
              return;
            }
            child.once('exit', () => resolveExit());
            child.stdin.write('GO\n');
          }),
        kill: (): void => {
          if (child.exitCode === null) child.kill('SIGKILL');
        },
      };
    };

    const raceItemId = encodeWorkspaceItemId({
      workspaceId: managedId,
      worktreeId: null,
      kind: 'attachment',
      name: 'race.pdf',
    });
    if (!raceItemId) throw new Error('Expected race item ID');

    const events: string[] = [];
    const holder = await spawnLockHolder();
    try {
      const daemonDeleteAndImport = (async (): Promise<void> => {
        await route.deleteCoworkAttachment(
          { itemId: raceItemId, expectedRevision: 0 },
          {
            metadata: { idempotencyKey: randomUUID() },
            signal: new AbortController().signal,
            markDispatched: () => undefined,
          },
        );
        events.push('daemon:deleted');
        await route.importCoworkAttachments(
          {
            workspaceId: managedId,
            worktreeId: null,
            kind: 'attachment',
            sources: [
              {
                kind: 'inline',
                filename: 'race.pdf',
                dataBase64: Buffer.from('daemon-replacement-bytes-v2').toString(
                  'base64',
                ),
              },
            ],
          },
          {
            metadata: { idempotencyKey: randomUUID() },
            signal: new AbortController().signal,
            markDispatched: () => undefined,
          },
        );
        events.push('daemon:imported');
      })();
      await new Promise((resolveTick) => setTimeout(resolveTick, 60));
      expect(events).toEqual([]);

      await holder.release();
      await daemonDeleteAndImport;
      expect(events).toEqual(['daemon:deleted', 'daemon:imported']);
    } finally {
      holder.kill();
    }

    // Now verify daemon rollback ALSO blocks on a separate-process lockfile holder
    // and keeps the replacement after release.
    const holder2 = await spawnLockHolder();
    try {
      let rollbackDone = false;
      const rollbackPromise = route
        .rollbackPromotedAttachments({
          workspaceId: managedId,
          receipts: [oldReceipt],
        })
        .then((res) => {
          rollbackDone = true;
          return res;
        });
      await new Promise((resolveTick) => setTimeout(resolveTick, 60));
      expect(rollbackDone).toBe(false);

      await holder2.release();
      const rollbackResult = await rollbackPromise;
      expect(rollbackResult).toEqual({ removed: [], kept: ['race.pdf'] });
      await expect(readFile(originalPath, 'utf8')).resolves.toBe(
        'daemon-replacement-bytes-v2',
      );
    } finally {
      holder2.kill();
    }

    // Rebinding the W5 workspace manifest while a daemon import waits for the
    // cross-process lock refuses the write before touching the new folder.
    const reboundRoot = join(base, 'rebound-cowork-folder');
    await mkdir(reboundRoot, { recursive: true });
    const holder3 = await spawnLockHolder();
    try {
      const pendingImport = route
        .importCoworkAttachments(
          {
            workspaceId: managedId,
            worktreeId: null,
            kind: 'attachment',
            sources: [
              {
                kind: 'inline',
                filename: 'rebound.txt',
                dataBase64: Buffer.from('rebound').toString('base64'),
              },
            ],
          },
          {
            metadata: { idempotencyKey: randomUUID() },
            signal: new AbortController().signal,
            markDispatched: () => undefined,
          },
        )
        .then(
          () => 'written',
          (error: unknown) => error,
        );
      await new Promise((resolveTick) => setTimeout(resolveTick, 60));
      await writeFile(
        join(managedWsDir, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'cowork',
          externalPath: reboundRoot,
        }),
      );
      await holder3.release();
      const outcome = await pendingImport;
      expect(outcome).toMatchObject({
        payload: { kind: 'unavailable' },
      });
      await expect(
        stat(getCoworkManagedSubdir(reboundRoot, 'attachments')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      holder3.kill();
    }
  } finally {
    if (oldDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = oldDataDir;
    resetWorkspaceRegistry();
    await rm(base, { recursive: true, force: true });
  }
});

test('Cowork S2 attachment I/O enforces pre-cutover capability gate, uniform caller admission, retry-safe >4 MiB staging, migration-aware scope, mixed-kind pagination, and idempotent delete', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cowork-s2-route-'));
  const oldDataDir = process.env.CANOPY_DATA_DIR;
  const appDataDir = join(base, 'app-data');
  process.env.CANOPY_DATA_DIR = appDataDir;
  coworkMigrationMapTestExports.resetCache();
  resetWorkspaceRegistry();
  try {
    const wsId = orgDefaultCoworkWorkspaceId('s2-org');
    const externalFolder = join(base, 'cowork-ext');
    const externalAttachments = getCoworkManagedSubdir(
      externalFolder,
      'attachments',
    );
    await mkdir(externalAttachments, { recursive: true });
    await mkdir(join(appDataDir, 'workspaces', wsId), { recursive: true });
    await writeFile(
      join(appDataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: [{ id: wsId, name: 'S2', type: 'cowork', color: '#000' }],
      }),
    );
    await writeFile(
      join(appDataDir, 'workspaces', wsId, 'workspace.json'),
      JSON.stringify({
        version: 1,
        type: 'cowork',
        externalPath: externalFolder,
      }),
    );
    const legacyId = 'legacy-s2-chat-project';
    await writeFile(
      join(appDataDir, 'cowork-migration.json'),
      JSON.stringify({ version: 1, idMap: { [legacyId]: wsId } }),
    );
    // Intentionally leave workspace-registry and cowork-migration-map caches
    // cold for the first assertions to prove disk-backed migration resolution.

    const localCaller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:42',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [
        CORE_WORKSPACE_ITEM_GRANTS.read,
        CORE_WORKSPACE_ITEM_GRANTS.write,
      ],
    };
    const bridgeCaller = makeRemoteBridgeCaller(
      { controllerDeviceId: 'phone-s2', bridgeId: 77 },
      [CORE_WORKSPACE_ITEM_GRANTS.read, CORE_WORKSPACE_ITEM_GRANTS.write],
    );
    const mcpCaller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-action:chat-1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'mcp',
      grants: [
        CORE_WORKSPACE_ITEM_GRANTS.read,
        CORE_WORKSPACE_ITEM_GRANTS.write,
      ],
    };
    const unbridgedRemoteCaller: CanopyCallerDescriptor = {
      principalId: 'remote-device:unbridged-phone',
      clientInstanceId: 'remote-session:1',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [
        CORE_WORKSPACE_ITEM_GRANTS.read,
        CORE_WORKSPACE_ITEM_GRANTS.write,
      ],
    };

    const makeDispatcher = (
      daemonRoute: DaemonWorkspaceItemsRoute,
    ): CanopyDispatcher<
      typeof CORE_WORKSPACE_ITEM_QUERIES,
      typeof CORE_WORKSPACE_ITEM_INSTRUCTIONS,
      Record<string, never>
    > =>
      createCanopyDispatcher({
        profile: 'core+worker',
        definitions: {
          queries: CORE_WORKSPACE_ITEM_QUERIES,
          instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
          streams: {},
        },
        handlers: {
          ...createCoreWorkspaceItemsAdapter({
            daemonRoute,
            providers: createDesktopWorkspaceTextItemProviders(),
          }),
          streams: {},
        },
      });

    // 1. Pre-S1 daemon, S1-only daemon (rev 1), and latched daemon MUST fail
    // loudly with `unavailable` on list/get/import/delete (NEVER silently []).
    for (const variant of [
      { label: 'pre-S1', advertiseRollback: false, advertiseCoworkIo: false },
      { label: 'S1-only', advertiseRollback: true, advertiseCoworkIo: false },
      { label: 'latched', isLatched: true },
    ]) {
      const sentCalls: string[] = [];
      const gatedRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
        ...variant,
        onCall: (op) => sentCalls.push(op),
      });
      const gatedDispatcher = makeDispatcher(gatedRoute);
      const probeId = encodeWorkspaceItemId({
        workspaceId: wsId,
        worktreeId: null,
        kind: 'attachment',
        name: 'probe.txt',
      });
      if (!probeId) throw new Error('Expected probe item ID');
      await expect(
        gatedDispatcher.query(
          'core.workspace.item.list',
          {
            workspaceId: wsId,
            worktreeId: null,
            kinds: ['attachment'],
            cursor: null,
            limit: 50,
          },
          { caller: localCaller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        gatedDispatcher.query(
          'core.workspace.item.get',
          { itemId: probeId },
          { caller: localCaller },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        gatedDispatcher.instruction(
          'core.workspace.item.import',
          {
            workspaceId: wsId,
            worktreeId: null,
            kind: 'attachment',
            sources: [
              {
                kind: 'inline',
                filename: 'blocked.txt',
                dataBase64: Buffer.from('x').toString('base64'),
              },
            ],
          },
          {
            caller: localCaller,
            metadata: { idempotencyKey: randomUUID() },
          },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(
        gatedDispatcher.instruction(
          'core.workspace.item.delete',
          { itemId: probeId, expectedRevision: 0 },
          {
            caller: localCaller,
            metadata: { idempotencyKey: randomUUID() },
          },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      expect(sentCalls).toEqual([]);
    }

    // 2. Live S2 daemon route: track calls + simulate lost reply on targeted >4 MiB import.
    const recordedImports: Array<{
      readonly key: string | undefined;
      readonly itemId: string | undefined;
    }> = [];
    let dropLargeImportAtOrdinal = -1;
    let largeImportOrdinal = 0;
    const liveRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      onCall: (op, params, metadata) => {
        if (op === 'core.workspace.item.import') {
          const parsed = CoreWorkspaceItemImportParamsSchema.safeParse(params);
          const firstSource = parsed.success
            ? parsed.data.sources[0]
            : undefined;
          recordedImports.push({
            key: metadata?.idempotencyKey,
            itemId:
              firstSource?.kind === 'item' ? firstSource.itemId : undefined,
          });
        }
      },
      dropReplyAfterCommit: (op, params) => {
        if (op !== 'core.workspace.item.import' || dropLargeImportAtOrdinal < 0)
          return false;
        const parsed = CoreWorkspaceItemImportParamsSchema.safeParse(params);
        const firstSource = parsed.success ? parsed.data.sources[0] : undefined;
        if (firstSource?.kind === 'item') {
          largeImportOrdinal += 1;
          if (largeImportOrdinal === dropLargeImportAtOrdinal) {
            dropLargeImportAtOrdinal = -1;
            return true;
          }
        }
        return false;
      },
    });
    const liveDispatcher = makeDispatcher(liveRoute);

    // 3. Migration-aware legacy ID resolution with cold in-memory caches:
    // exercise workspace-items:list-attachments, workspace-items:import-attachments,
    // and workspace-items:delete-attachment via IPC_CHANNELS as well as direct dispatch.
    const ipcUrl = 'file:///trusted/s2.html';
    const ipcFrame = {
      url: ipcUrl,
      detached: false,
      isDestroyed: (): boolean => false,
    };
    const ipcSender = {
      id: 42,
      mainFrame: ipcFrame,
      getURL: (): string => ipcUrl,
      isDestroyed: (): boolean => false,
    };
    const ipcEvent = { sender: ipcSender, senderFrame: ipcFrame };
    registerWorkspaceItemHandlers({
      dispatcher: liveDispatcher,
      resolveCaller: (input) =>
        deriveDesktopIpcCaller(input, {
          getAppWindows: () => [
            { isDestroyed: (): boolean => false, webContents: ipcSender },
          ],
          packagedRendererUrls: [ipcUrl],
        }),
    });
    const ipcListHandler = mockHandlers.get(
      IPC_CHANNELS.workspaceAttachmentsList,
    );
    const ipcDeleteHandler = mockHandlers.get(
      IPC_CHANNELS.workspaceAttachmentsDelete,
    );
    if (!ipcListHandler || !ipcDeleteHandler) {
      throw new Error('Expected workspace attachment IPC handlers');
    }

    const smallFile = join(base, 'migrated.txt');
    await writeFile(smallFile, 'migrated-content');
    const migratedImported = await importAttachmentsForIpc(
      liveDispatcher,
      localCaller,
      {
        scope: { workspaceId: legacyId, worktreeId: 'home' },
        filePaths: [smallFile],
        clipboardItems: [],
      },
    );
    expect(migratedImported).toHaveLength(1);
    expect(migratedImported[0]).toMatchObject({
      filename: 'migrated.txt',
      absolutePath: join(externalAttachments, 'migrated.txt'),
      sizeBytes: 16,
    });
    const migratedListed = await listAttachmentsForIpc(
      liveDispatcher,
      localCaller,
      legacyId,
      'home',
    );
    expect(migratedListed).toHaveLength(1);
    expect(migratedListed[0].absolutePath).toBe(
      join(externalAttachments, 'migrated.txt'),
    );
    await expect(
      ipcListHandler(ipcEvent, { projectId: legacyId, worktreeId: 'home' }),
    ).resolves.toEqual(migratedListed);
    // Delete via IPC channel + daemon, then repeat delete -> idempotent void (no CanopyClientError leak).
    await ipcDeleteHandler(ipcEvent, {
      projectId: legacyId,
      worktreeId: 'home',
      filename: 'migrated.txt',
    });
    await expect(
      deleteAttachmentForIpc(
        liveDispatcher,
        localCaller,
        legacyId,
        'home',
        'migrated.txt',
      ),
    ).resolves.toBeUndefined();

    // 4. Uniform caller / Remote Control admission across inline, >4 MiB, and delete.
    const largeFile = join(base, 'large-s2.bin');
    const largePayload = Buffer.alloc(4 * 1024 * 1024 + 128, 0x41);
    await writeFile(largeFile, largePayload);

    for (const deniedCaller of [mcpCaller, unbridgedRemoteCaller]) {
      await expect(
        importAttachmentsForIpc(liveDispatcher, deniedCaller, {
          scope: { workspaceId: wsId, worktreeId: null },
          filePaths: [smallFile],
          clipboardItems: [],
        }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        importAttachmentsForIpc(liveDispatcher, deniedCaller, {
          scope: { workspaceId: wsId, worktreeId: null },
          filePaths: [largeFile],
          clipboardItems: [],
        }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      const deniedDeleteId = encodeWorkspaceItemId({
        workspaceId: wsId,
        worktreeId: null,
        kind: 'attachment',
        name: 'any.txt',
      });
      if (!deniedDeleteId) throw new Error('Expected item ID');
      await expect(
        liveDispatcher.instruction(
          'core.workspace.item.delete',
          { itemId: deniedDeleteId, expectedRevision: 0 },
          { caller: deniedCaller, metadata: { idempotencyKey: randomUUID() } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    }
    // No ephemeral staging directory was created for denied callers.
    await expect(
      readdir(join(appDataDir, 'chat-draft-attachments')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Paired Remote Control bridge is admitted uniformly for inline, >4 MiB, and delete.
    const bridgeInline = await importAttachmentsForIpc(
      liveDispatcher,
      bridgeCaller,
      {
        scope: { workspaceId: wsId, worktreeId: null },
        filePaths: [smallFile],
        clipboardItems: [],
      },
    );
    expect(bridgeInline).toHaveLength(1);
    await deleteAttachmentForIpc(
      liveDispatcher,
      bridgeCaller,
      wsId,
      'home',
      bridgeInline[0].filename,
    );

    // 5. Retry-safe 2-large-file (>4 MiB) sequence on lost reply after daemon commit:
    // file 1 succeeds (its ephemeral stage is deleted immediately), file 2
    // commits then loses its reply; retrying the whole 2-file request reuses
    // file 1's completed receipt WITHOUT re-sending file 1, replays file 2
    // with its exact original itemId + idempotencyKey, creates zero duplicates,
    // and cleans up all ephemeral stage dirs after retry succeeds.
    const largeFile2 = join(base, 'large-s2-second.bin');
    const largePayload2 = Buffer.alloc(4 * 1024 * 1024 + 256, 0x42);
    await writeFile(largeFile2, largePayload2);
    recordedImports.length = 0;
    largeImportOrdinal = 0;
    dropLargeImportAtOrdinal = 2;
    await expect(
      importAttachmentsForIpc(liveDispatcher, bridgeCaller, {
        scope: { workspaceId: wsId, worktreeId: null },
        filePaths: [largeFile, largeFile2],
        clipboardItems: [],
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    // Only file 2's ephemeral stage stays on disk while retry is pending (file 1 was cleaned).
    const draftWsDir = join(appDataDir, 'chat-draft-attachments', wsId);
    expect((await readdir(draftWsDir)).length).toBe(1);

    const retried = await importAttachmentsForIpc(
      liveDispatcher,
      bridgeCaller,
      {
        scope: { workspaceId: wsId, worktreeId: null },
        filePaths: [largeFile, largeFile2],
        clipboardItems: [],
      },
    );
    expect(retried).toHaveLength(2);
    expect(retried[0]).toMatchObject({
      filename: 'large-s2.bin',
      sizeBytes: largePayload.byteLength,
    });
    expect(retried[1]).toMatchObject({
      filename: 'large-s2-second.bin',
      sizeBytes: largePayload2.byteLength,
    });
    // 3 daemon import sends total: 1 for file 1 (NOT re-sent on retry), 2 for file 2 sharing key + itemId.
    expect(recordedImports).toHaveLength(3);
    expect(recordedImports[1].key).toBeTruthy();
    expect(recordedImports[2].key).toBe(recordedImports[1].key);
    expect(recordedImports[2].itemId).toBe(recordedImports[1].itemId);
    // Exactly ONE copy of each file landed in Cowork attachments (zero duplicates).
    expect((await readdir(externalAttachments)).sort()).toEqual([
      'large-s2-second.bin',
      'large-s2.bin',
    ]);
    // All ephemeral stage dirs were cleaned up once the retry succeeded.
    expect(await readdir(draftWsDir)).toEqual([]);

    // 6. Mixed-kind list (`['note', 'prompt', 'attachment']`) paginates Cowork
    // notes from Electron main + Cowork attachments from core-daemon seamlessly.
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map([[wsId, 'cowork']]),
      new Map([[wsId, externalFolder]]),
      { completeIndex: true },
    );
    await saveNote(wsId, 'Mixed Note', '# Mixed Note\nBody');
    const seenKinds: string[] = [];
    let cursor: string | null = null;
    do {
      const page: CoreWorkspaceItemListResult = await liveDispatcher.query(
        'core.workspace.item.list',
        {
          workspaceId: wsId,
          worktreeId: null,
          kinds: ['note', 'prompt', 'attachment'],
          cursor,
          limit: 1,
        },
        { caller: localCaller },
      );
      for (const item of page.items)
        seenKinds.push(`${item.kind}:${item.title}`);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seenKinds).toEqual([
      'note:Mixed Note',
      'attachment:large-s2-second.bin',
      'attachment:large-s2.bin',
    ]);

    // 7. Missing external Cowork folder round-trips as real CoworkFolderMissingError
    // on list, import, and delete IPC channels.
    await rm(externalFolder, { recursive: true, force: true });
    await expect(
      listAttachmentsForIpc(liveDispatcher, localCaller, wsId, 'home'),
    ).rejects.toBeInstanceOf(CoworkFolderMissingError);
    await expect(
      importAttachmentsForIpc(liveDispatcher, localCaller, {
        scope: { workspaceId: wsId, worktreeId: null },
        filePaths: [smallFile],
        clipboardItems: [],
      }),
    ).rejects.toBeInstanceOf(CoworkFolderMissingError);
    await expect(
      deleteAttachmentForIpc(
        liveDispatcher,
        localCaller,
        wsId,
        'home',
        'large-s2.bin',
      ),
    ).rejects.toBeInstanceOf(CoworkFolderMissingError);
  } finally {
    if (oldDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = oldDataDir;
    coworkMigrationMapTestExports.resetCache();
    coworkAttachmentDispatchTestExports.resetEphemeralStageTtlMs();
    await coworkAttachmentDispatchTestExports.resetInterruptedImports();
    resetWorkspaceRegistry();
    await rm(base, { recursive: true, force: true });
  }
});

test('Cowork S2 cold-cache gating, deadline/cancel pre-send fencing, ephemeral stage cleanup, and mid-batch CoworkFolderMissingError recovery', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cowork-s2-fix1-'));
  const oldDataDir = process.env.CANOPY_DATA_DIR;
  const appDataDir = join(base, 'app-data');
  process.env.CANOPY_DATA_DIR = appDataDir;
  coworkMigrationMapTestExports.resetCache();
  coworkAttachmentDispatchTestExports.resetEphemeralStageTtlMs();
  await coworkAttachmentDispatchTestExports.resetInterruptedImports();
  resetWorkspaceRegistry();
  try {
    // Non-org-default Cowork workspace ID + legacy alias so in-memory caches
    // cannot infer Cowork from ID prefix alone.
    const coldWsId = 'cowork-cold-s2-workspace';
    const legacyColdId = 'legacy-cold-s2-chat';
    const coldExternal = join(base, 'cold-ext-folder');
    const coldAttachments = getCoworkManagedSubdir(coldExternal, 'attachments');
    const coldNotes = getCoworkManagedSubdir(coldExternal, 'notes');
    await mkdir(coldAttachments, { recursive: true });
    await mkdir(coldNotes, { recursive: true });
    await writeFile(join(coldAttachments, 'seeded.txt'), 'seeded-attachment');
    await writeFile(
      join(coldNotes, 'cold-note.md'),
      '# Cold Note\nPersisted body',
    );

    await mkdir(join(appDataDir, 'workspaces', coldWsId), { recursive: true });
    await writeFile(
      join(appDataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: [
          { id: coldWsId, name: 'Cold Cowork', type: 'cowork', color: '#000' },
        ],
      }),
    );
    await writeFile(
      join(appDataDir, 'workspaces', coldWsId, 'workspace.json'),
      JSON.stringify({
        version: 1,
        type: 'cowork',
        externalPath: coldExternal,
      }),
    );
    await writeFile(
      join(appDataDir, 'cowork-migration.json'),
      JSON.stringify({ version: 1, idMap: { [legacyColdId]: coldWsId } }),
    );

    const localCaller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:99',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [
        CORE_WORKSPACE_ITEM_GRANTS.read,
        CORE_WORKSPACE_ITEM_GRANTS.write,
      ],
    };
    const makeDispatcher = (
      daemonRoute: DaemonWorkspaceItemsRoute,
    ): CanopyDispatcher<
      typeof CORE_WORKSPACE_ITEM_QUERIES,
      typeof CORE_WORKSPACE_ITEM_INSTRUCTIONS,
      Record<string, never>
    > =>
      createCanopyDispatcher({
        profile: 'core+worker',
        definitions: {
          queries: CORE_WORKSPACE_ITEM_QUERIES,
          instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
          streams: {},
        },
        handlers: {
          ...createCoreWorkspaceItemsAdapter({
            daemonRoute,
            providers: createDesktopWorkspaceTextItemProviders(),
          }),
          streams: {},
        },
      });

    const uploadFile = join(base, 'work-entry-upload.txt');
    await writeFile(uploadFile, 'work-entry-bytes');
    const largeUploadFile = join(base, 'large-cold.bin');
    await writeFile(largeUploadFile, Buffer.alloc(4 * 1024 * 1024 + 64, 0x43));

    // 1. S1-only daemon with COLD registry + COLD migration cache:
    // - Work Entry worktreeId import via IPC and direct dispatch MUST fail with
    //   `unavailable` and write ZERO files to any code worktree folder.
    // - Duplicate kinds `['attachment', 'attachment']` MUST fail with `unavailable` (never `[]`).
    // - Mixed-kind `['note', 'prompt', 'attachment']` MUST fail with `unavailable` (never route to code text items).
    // - >4 MiB import refused pre-dispatch MUST immediately delete its ephemeral stage dir.
    const s1Calls: string[] = [];
    const s1Route = createInMemoryCoworkRollbackRoute(appDataDir, {
      advertiseRollback: true,
      advertiseCoworkIo: false,
      onCall: (op) => s1Calls.push(op),
    });
    const s1Dispatcher = makeDispatcher(s1Route);
    const ipcUrl = 'file:///trusted/s2-fix1.html';
    const ipcFrame = {
      url: ipcUrl,
      detached: false,
      isDestroyed: (): boolean => false,
    };
    const ipcSender = {
      id: 99,
      mainFrame: ipcFrame,
      getURL: (): string => ipcUrl,
      isDestroyed: (): boolean => false,
    };
    const ipcEvent = { sender: ipcSender, senderFrame: ipcFrame };
    registerWorkspaceItemHandlers({
      dispatcher: s1Dispatcher,
      resolveCaller: (input) =>
        deriveDesktopIpcCaller(input, {
          getAppWindows: () => [
            { isDestroyed: (): boolean => false, webContents: ipcSender },
          ],
          packagedRendererUrls: [ipcUrl],
        }),
    });
    const ipcImportHandler = mockHandlers.get(
      IPC_CHANNELS.workspaceAttachmentsImport,
    );
    if (!ipcImportHandler) throw new Error('Missing import IPC handler');

    const ipcS1Error = await ipcImportHandler(ipcEvent, {
      projectId: coldWsId,
      worktreeId: 'we-work-entry-1',
      filePaths: [uploadFile],
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(
      decodeIpcAppError(
        `Error invoking remote method '${IPC_CHANNELS.workspaceAttachmentsImport}': ${String(ipcS1Error)}`,
      ),
    ).toMatchObject({
      operationFailure: { status: 'unavailable' },
    });
    await expect(
      importAttachmentsForIpc(s1Dispatcher, localCaller, {
        scope: { workspaceId: legacyColdId, worktreeId: 'we-work-entry-2' },
        filePaths: [uploadFile],
        clipboardItems: [],
      }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    // Verify zero writes escaped to code-worktree attachment storage.
    await expect(
      readdir(join(appDataDir, 'workspaces', coldWsId, 'attachments')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(
      s1Dispatcher.query(
        'core.workspace.item.list',
        {
          workspaceId: coldWsId,
          worktreeId: null,
          kinds: ['attachment', 'attachment'],
          cursor: null,
          limit: 50,
        },
        { caller: localCaller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      s1Dispatcher.query(
        'core.workspace.item.list',
        {
          workspaceId: legacyColdId,
          worktreeId: null,
          kinds: ['note', 'prompt', 'attachment'],
          cursor: null,
          limit: 50,
        },
        { caller: localCaller },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });

    // Pre-dispatch capability refusal on >4 MiB import cleans up ephemeral stage immediately.
    await expect(
      importAttachmentsForIpc(s1Dispatcher, localCaller, {
        scope: { workspaceId: coldWsId, worktreeId: null },
        filePaths: [largeUploadFile],
        clipboardItems: [],
      }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    const coldDraftWsDir = join(appDataDir, 'chat-draft-attachments', coldWsId);
    expect(await readdir(coldDraftWsDir).catch(() => [])).toEqual([]);
    expect(s1Calls).toEqual([]);

    // 2. S2 daemon with COLD registry + COLD migration cache:
    // - Work Entry worktreeId import succeeds into Cowork store.
    // - Duplicate kinds `['attachment', 'attachment']` returns persisted Cowork attachments.
    // - Mixed-kind `['note', 'prompt', 'attachment']` returns BOTH notes and attachments
    //   with cursor pagination for both canonical and legacy IDs before cache hydration.
    // - Staged draft stored under legacy ID promotes into canonical Cowork workspace.
    const s2Route = createInMemoryCoworkRollbackRoute(appDataDir);
    const s2Dispatcher = makeDispatcher(s2Route);
    registerWorkspaceItemHandlers({
      dispatcher: s2Dispatcher,
      resolveCaller: (input) =>
        deriveDesktopIpcCaller(input, {
          getAppWindows: () => [
            { isDestroyed: (): boolean => false, webContents: ipcSender },
          ],
          packagedRendererUrls: [ipcUrl],
        }),
    });
    const s2ImportHandler = mockHandlers.get(
      IPC_CHANNELS.workspaceAttachmentsImport,
    );
    if (!s2ImportHandler) throw new Error('Missing S2 import IPC handler');

    await expect(
      s2ImportHandler(ipcEvent, {
        projectId: coldWsId,
        worktreeId: 'we-work-entry-1',
        filePaths: [uploadFile],
      }),
    ).resolves.toMatchObject({
      attachments: [
        {
          filename: 'work-entry-upload.txt',
          absolutePath: join(coldAttachments, 'work-entry-upload.txt'),
        },
      ],
    });

    const dupKindsList = await s2Dispatcher.query(
      'core.workspace.item.list',
      {
        workspaceId: coldWsId,
        worktreeId: null,
        kinds: ['attachment', 'attachment'],
        cursor: null,
        limit: 50,
      },
      { caller: localCaller },
    );
    expect(dupKindsList.items.map((item) => item.title).sort()).toEqual([
      'seeded.txt',
      'work-entry-upload.txt',
    ]);

    for (const targetWorkspaceId of [coldWsId, legacyColdId]) {
      const mixedColdItems: string[] = [];
      let mixedCursor: string | null = null;
      do {
        const page: CoreWorkspaceItemListResult = await s2Dispatcher.query(
          'core.workspace.item.list',
          {
            workspaceId: targetWorkspaceId,
            worktreeId: null,
            kinds: ['note', 'prompt', 'attachment'],
            cursor: mixedCursor,
            limit: 1,
          },
          { caller: localCaller },
        );
        for (const item of page.items) {
          mixedColdItems.push(`${item.kind}:${item.title}`);
        }
        mixedCursor = page.nextCursor;
      } while (mixedCursor !== null);
      expect(mixedColdItems[0]).toBe('note:Cold Note');
      expect(mixedColdItems.slice(1).sort()).toEqual([
        'attachment:seeded.txt',
        'attachment:work-entry-upload.txt',
      ]);
    }

    // Staged draft under legacyColdId promotes into coldWsId while migration cache is cold.
    const legacyDraftDir = join(
      appDataDir,
      'chat-draft-attachments',
      legacyColdId,
      'cold-draft-chat',
    );
    await mkdir(legacyDraftDir, { recursive: true });
    const legacyDraftFile = join(legacyDraftDir, 'from-legacy-draft.txt');
    await writeFile(legacyDraftFile, 'legacy-draft-bytes');
    const promotedLegacy = await importAttachmentsForIpc(
      s2Dispatcher,
      localCaller,
      {
        scope: { workspaceId: coldWsId, worktreeId: null },
        filePaths: [legacyDraftFile],
        clipboardItems: [],
      },
    );
    expect(promotedLegacy).toHaveLength(1);
    expect(promotedLegacy[0]).toMatchObject({
      filename: 'from-legacy-draft.txt',
      absolutePath: join(coldAttachments, 'from-legacy-draft.txt'),
    });
    await expect(
      readFile(join(coldAttachments, 'from-legacy-draft.txt'), 'utf8'),
    ).resolves.toBe('legacy-draft-bytes');

    // 3. Cancellation and deadline expiry while the session is being acquired
    // => ZERO daemon sends. Each call waits at an explicit session gate: the
    // test waits for the call to arrive there, cancels it or lets its deadline
    // pass, releases the gate, and awaits the route handler itself before it
    // checks sends and files, so a late send cannot be missed.
    const expiredCalls: string[] = [];
    let gate: { arrive: () => void; released: Promise<void> } | null = null;
    const delayedRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      onCall: (op) => expiredCalls.push(op),
      delaySession: async () => {
        const current = gate;
        if (current === null) return;
        current.arrive();
        await current.released;
      },
    });
    const armGate = (): {
      readonly arrived: Promise<void>;
      readonly release: () => void;
    } => {
      let arrive = (): void => undefined;
      let release = (): void => undefined;
      const arrived = new Promise<void>((resolveArrive) => {
        arrive = resolveArrive;
      });
      const released = new Promise<void>((resolveRelease) => {
        release = resolveRelease;
      });
      gate = { arrive, released };
      return { arrived, release };
    };
    const seededItemId = encodeWorkspaceItemId({
      workspaceId: coldWsId,
      worktreeId: null,
      kind: 'attachment',
      name: 'seeded.txt',
    });
    if (!seededItemId) throw new Error('Expected seeded item ID');
    const lateImport = {
      workspaceId: coldWsId,
      worktreeId: null,
      kind: 'attachment' as const,
      sources: [
        {
          kind: 'inline' as const,
          filename: 'expired.txt',
          dataBase64: Buffer.from('late').toString('base64'),
        },
      ],
    };
    const gatedCalls: ReadonlyArray<{
      readonly expire: 'deadline' | 'cancel';
      readonly run: (context: {
        readonly signal: AbortSignal;
        readonly metadata: {
          readonly idempotencyKey: string;
          readonly deadlineAt?: string;
        };
        readonly markDispatched: () => void;
      }) => Promise<unknown>;
    }> = [
      {
        expire: 'deadline',
        run: (context) =>
          delayedRoute.importCoworkAttachments(lateImport, context),
      },
      {
        expire: 'deadline',
        run: (context) =>
          delayedRoute.deleteCoworkAttachment(
            { itemId: seededItemId, expectedRevision: 0 },
            context,
          ),
      },
      {
        expire: 'cancel',
        run: (context) =>
          delayedRoute.importCoworkAttachments(lateImport, context),
      },
      {
        expire: 'cancel',
        run: (context) =>
          delayedRoute.deleteCoworkAttachment(
            { itemId: seededItemId, expectedRevision: 0 },
            context,
          ),
      },
    ];
    for (const gated of gatedCalls) {
      const { arrived, release } = armGate();
      const controller = new AbortController();
      const deadlineMs = Date.now() + 500;
      const settled = gated
        .run({
          signal: controller.signal,
          metadata: {
            idempotencyKey: randomUUID(),
            ...(gated.expire === 'deadline'
              ? { deadlineAt: new Date(deadlineMs).toISOString() }
              : {}),
          },
          markDispatched: () => undefined,
        })
        .then(
          () => 'resolved',
          (error: unknown) => error,
        );
      await arrived;
      if (gated.expire === 'cancel') controller.abort();
      else
        while (Date.now() <= deadlineMs)
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
      release();
      await expect(settled).resolves.toMatchObject({
        payload: {
          kind: gated.expire === 'cancel' ? 'cancelled' : 'deadline_exceeded',
        },
      });
    }
    gate = null;
    expect(expiredCalls).toEqual([]);
    await expect(
      stat(join(coldAttachments, 'expired.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(join(coldAttachments, 'seeded.txt'), 'utf8'),
    ).resolves.toBe('seeded-attachment');

    // 4. Ambiguous ephemeral stage timed expiry + startup orphan cleanup
    // independent of any future import call.
    coworkAttachmentDispatchTestExports.setEphemeralStageTtlMs(50);
    let dropOnce = true;
    const dropRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      dropReplyAfterCommit: (op) => {
        if (op === 'core.workspace.item.import' && dropOnce) {
          dropOnce = false;
          return true;
        }
        return false;
      },
    });
    const dropDispatcher = makeDispatcher(dropRoute);
    await expect(
      importAttachmentsForIpc(dropDispatcher, localCaller, {
        scope: { workspaceId: coldWsId, worktreeId: null },
        filePaths: [largeUploadFile],
        clipboardItems: [],
      }),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect((await readdir(coldDraftWsDir)).length).toBe(1);
    // Wait past TTL without triggering any new import; timer removes the stage.
    await new Promise((resolveWait) => setTimeout(resolveWait, 120));
    expect(await readdir(coldDraftWsDir)).toEqual([]);
    coworkAttachmentDispatchTestExports.resetEphemeralStageTtlMs();

    // Startup cleanup removes orphaned stages recorded in the reserved
    // staging namespace while preserving user drafts.
    const orphanStageDir = join(
      appDataDir,
      'chat-draft-attachments',
      coldWsId,
      'ephemeral-stage-leftover123',
    );
    await mkdir(join(appDataDir, 'cowork-import-staging'), { recursive: true });
    await writeFile(
      join(
        appDataDir,
        'cowork-import-staging',
        'ephemeral-stage-leftover123.json',
      ),
      JSON.stringify({ workspaceId: coldWsId }),
    );
    const userDraftDir = join(
      appDataDir,
      'chat-draft-attachments',
      coldWsId,
      'user-chat-keep',
    );
    await mkdir(orphanStageDir, { recursive: true });
    await mkdir(userDraftDir, { recursive: true });
    await writeFile(join(orphanStageDir, 'stale.bin'), 'stale');
    await writeFile(join(userDraftDir, 'keep.txt'), 'keep');
    await cleanupOrphanedEphemeralCoworkStages();
    await expect(stat(orphanStageDir)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      readFile(join(userDraftDir, 'keep.txt'), 'utf8'),
    ).resolves.toBe('keep');

    // 5. Mid-batch external folder loss reconstructs typed CoworkFolderMissingError
    // in desktop IPC while retaining the committed first file on disk.
    const midFile1 = join(base, 'mid-1.txt');
    const midFile2 = join(base, 'mid-2.txt');
    await writeFile(midFile1, 'first-mid');
    await writeFile(midFile2, 'second-mid');
    let removedMidBatch = false;
    let rmdirCount = 0;
    const midBatchRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      onCommitVerified: async (operation) => {
        if (operation === 'rmdir') {
          rmdirCount += 1;
          if (!removedMidBatch && rmdirCount === 1) {
            removedMidBatch = true;
            await rm(coldExternal, { recursive: true, force: true });
          }
        }
      },
    });
    const midBatchDispatcher = makeDispatcher(midBatchRoute);
    let midBatchCaught: unknown;
    try {
      await importAttachmentsForIpc(midBatchDispatcher, localCaller, {
        scope: { workspaceId: coldWsId, worktreeId: null },
        filePaths: [midFile1, midFile2],
        clipboardItems: [],
      });
    } catch (error) {
      midBatchCaught = error;
    }
    expect(midBatchCaught).toBeInstanceOf(CoworkFolderMissingError);
    expect(midBatchCaught).toMatchObject({
      code: COWORK_FOLDER_MISSING_CODE,
      workspaceId: coldWsId,
      folderName: 'cold-ext-folder',
    });
    expect(removedMidBatch).toBe(true);
  } finally {
    if (oldDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = oldDataDir;
    coworkMigrationMapTestExports.resetCache();
    coworkAttachmentDispatchTestExports.resetEphemeralStageTtlMs();
    await coworkAttachmentDispatchTestExports.resetInterruptedImports();
    resetWorkspaceRegistry();
    await rm(base, { recursive: true, force: true });
  }
});

describe('Cowork S2 closer fixes (CAN-9912)', () => {
  /** A persisted Cowork workspace on an external folder, with cold caches. */
  async function withCloserWorkspace(
    run: (env: CloserWorkspace) => Promise<void>,
  ): Promise<void> {
    const base = await mkdtemp(join(tmpdir(), 'cowork-s2-closer-'));
    const oldDataDir = process.env.CANOPY_DATA_DIR;
    const appDataDir = join(base, 'app-data');
    process.env.CANOPY_DATA_DIR = appDataDir;
    coworkMigrationMapTestExports.resetCache();
    coworkAttachmentDispatchTestExports.resetEphemeralStageTtlMs();
    await coworkAttachmentDispatchTestExports.resetInterruptedImports();
    resetWorkspaceRegistry();
    try {
      await run(await setupCloserWorkspace(base, appDataDir));
    } finally {
      if (oldDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = oldDataDir;
      coworkMigrationMapTestExports.resetCache();
      coworkAttachmentDispatchTestExports.resetEphemeralStageTtlMs();
      await coworkAttachmentDispatchTestExports.resetInterruptedImports();
      resetWorkspaceRegistry();
      await rm(base, { recursive: true, force: true });
    }
  }

  type CloserItemsDispatcher = CanopyDispatcher<
    typeof CORE_WORKSPACE_ITEM_QUERIES,
    typeof CORE_WORKSPACE_ITEM_INSTRUCTIONS,
    Record<string, never>
  >;
  interface CloserControl {
    isLatched: boolean;
    dropReply: (params: unknown) => boolean;
    onCommitVerified?: (operation: string) => Promise<void>;
  }
  interface CloserWorkspace {
    readonly base: string;
    readonly appDataDir: string;
    readonly wsId: string;
    readonly external: string;
    readonly attachments: string;
    readonly localCaller: CanopyCallerDescriptor;
    readonly makeDispatcher: (
      daemonRoute: DaemonWorkspaceItemsRoute,
    ) => CloserItemsDispatcher;
    readonly scope: { readonly workspaceId: string; readonly worktreeId: null };
    readonly listAttachments: () => Promise<string[]>;
    readonly draftDir: string;
    readonly stagingRoot: string;
    readonly large: (name: string, fill: number) => Buffer;
    readonly control: CloserControl;
    readonly importCalls: Array<{ key: string | undefined; params: unknown }>;
    readonly dispatcher: CloserItemsDispatcher;
    readonly importFiles: (filePaths: string[]) => Promise<unknown[]>;
    readonly dropOnce: (match: (params: unknown) => boolean) => void;
    readonly isStagedSend: (params: unknown) => boolean;
  }

  async function setupCloserWorkspace(
    base: string,
    appDataDir: string,
  ): Promise<CloserWorkspace> {
    const wsId = 'cowork-closer-workspace';
    const external = join(base, 'closer-ext');
    const attachments = getCoworkManagedSubdir(external, 'attachments');
    await mkdir(attachments, { recursive: true });
    await mkdir(join(appDataDir, 'workspaces', wsId), { recursive: true });
    await writeFile(
      join(appDataDir, 'workspaces', 'index.json'),
      JSON.stringify({
        version: 1,
        workspaces: [
          { id: wsId, name: 'Closer Cowork', type: 'cowork', color: '#000' },
        ],
      }),
    );
    await writeFile(
      join(appDataDir, 'workspaces', wsId, 'workspace.json'),
      JSON.stringify({ version: 1, type: 'cowork', externalPath: external }),
    );
    const localCaller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:98',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: [
        CORE_WORKSPACE_ITEM_GRANTS.read,
        CORE_WORKSPACE_ITEM_GRANTS.write,
      ],
    };
    const makeDispatcher = (
      daemonRoute: DaemonWorkspaceItemsRoute,
    ): CanopyDispatcher<
      typeof CORE_WORKSPACE_ITEM_QUERIES,
      typeof CORE_WORKSPACE_ITEM_INSTRUCTIONS,
      Record<string, never>
    > =>
      createCanopyDispatcher({
        profile: 'core+worker',
        definitions: {
          queries: CORE_WORKSPACE_ITEM_QUERIES,
          instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
          streams: {},
        },
        handlers: {
          ...createCoreWorkspaceItemsAdapter({
            daemonRoute,
            providers: createDesktopWorkspaceTextItemProviders(),
          }),
          streams: {},
        },
      });
    const scope = { workspaceId: wsId, worktreeId: null };
    const listAttachments = async (): Promise<string[]> =>
      (await readdir(attachments)).sort();
    const draftDir = join(appDataDir, 'chat-draft-attachments', wsId);
    const stagingRoot = join(appDataDir, 'cowork-import-staging');
    const large = (name: string, fill: number): Buffer =>
      Buffer.alloc(4 * 1024 * 1024 + 64, fill).fill(name, 0, name.length);
    // One daemon serves every retry below, so its replay cache is shared.
    const control: CloserControl = {
      isLatched: false,
      dropReply: (): boolean => false,
    };
    const importCalls: Array<{ key: string | undefined; params: unknown }> = [];
    const route = createInMemoryCoworkRollbackRoute(appDataDir, {
      get isLatched() {
        return control.isLatched;
      },
      dropReplyAfterCommit: (op, params) =>
        op === 'core.workspace.item.import' && control.dropReply(params),
      onCall: (op, params, metadata) => {
        if (op === 'core.workspace.item.import')
          importCalls.push({ key: metadata?.idempotencyKey, params });
      },
      onCommitVerified: async (operation) => {
        await control.onCommitVerified?.(operation);
      },
    });
    const dispatcher = makeDispatcher(route);
    const importFiles = (filePaths: string[]): Promise<unknown[]> =>
      importAttachmentsForIpc(dispatcher, localCaller, {
        scope,
        filePaths,
        clipboardItems: [],
      });
    const dropOnce = (match: (params: unknown) => boolean): void => {
      let dropped = false;
      control.dropReply = (params): boolean => {
        if (dropped || !match(params)) return false;
        dropped = true;
        return true;
      };
    };
    const isStagedSend = (params: unknown): boolean =>
      JSON.stringify(params).includes('"kind":"item"');
    return {
      base,
      appDataDir,
      wsId,
      external,
      attachments,
      localCaller,
      makeDispatcher,
      scope,
      listAttachments,
      draftDir,
      stagingRoot,
      large,
      control,
      importCalls,
      dispatcher,
      importFiles,
      dropOnce,
      isStagedSend,
    };
  }

  it('refuses a Work Entry or worktree ID on a persisted Cowork workspace before choosing a route (SEC-1)', () =>
    withCloserWorkspace(
      async ({ appDataDir, wsId, localCaller, makeDispatcher }) => {
        // SEC-1: with the registry cold, a Work Entry or worktree ID on a
        // persisted Cowork workspace is refused before any route is chosen, even
        // against an S1 daemon, and nothing lands in a code-worktree store.
        const s1Calls: string[] = [];
        const s1 = makeDispatcher(
          createInMemoryCoworkRollbackRoute(appDataDir, {
            advertiseCoworkIo: false,
            onCall: (op) => s1Calls.push(op),
          }),
        );
        const unsupported = {
          payload: {
            kind: 'failed_precondition',
            code: 'core.workspace.item.unsupportedScope',
          },
        };
        const worktreeScoped = { workspaceId: wsId, worktreeId: 'we-entry-1' };
        await expect(
          s1.instruction(
            'core.workspace.item.import',
            {
              ...worktreeScoped,
              kind: 'attachment',
              sources: [
                {
                  kind: 'inline',
                  filename: 'escape.txt',
                  dataBase64: Buffer.from('escape').toString('base64'),
                },
              ],
            },
            { caller: localCaller, metadata: { idempotencyKey: randomUUID() } },
          ),
        ).rejects.toMatchObject(unsupported);
        await expect(
          s1.query(
            'core.workspace.item.list',
            {
              ...worktreeScoped,
              kinds: ['attachment'],
              cursor: null,
              limit: 50,
            },
            { caller: localCaller },
          ),
        ).rejects.toMatchObject(unsupported);
        const scopedId = encodeWorkspaceItemId({
          ...worktreeScoped,
          kind: 'attachment',
          name: 'escape.txt',
        });
        if (!scopedId) throw new Error('Expected worktree-scoped item ID');
        await expect(
          s1.query(
            'core.workspace.item.get',
            { itemId: scopedId },
            { caller: localCaller },
          ),
        ).rejects.toMatchObject(unsupported);
        await expect(
          s1.instruction(
            'core.workspace.item.delete',
            { itemId: scopedId, expectedRevision: 0 },
            { caller: localCaller, metadata: { idempotencyKey: randomUUID() } },
          ),
        ).rejects.toMatchObject(unsupported);
        expect(s1Calls).toEqual([]);
        const workspaceFiles = await readdir(join(appDataDir, 'workspaces'), {
          recursive: true,
        });
        expect(
          workspaceFiles.filter((name) => name.endsWith('escape.txt')),
        ).toEqual([]);
      },
    ));

  it('keeps a replayed stage and key across a pre-dispatch refusal, so the next retry imports once (SEC-2)', () =>
    withCloserWorkspace(
      async ({
        base,
        control,
        importCalls,
        importFiles,
        dropOnce,
        isStagedSend,
        listAttachments,
        large,
        draftDir,
        stagingRoot,
      }) => {
        // SEC-2: a lost reply leaves a committed `> 4 MiB` import; a retry
        // refused before dispatch keeps its stage and key, and the next retry
        // replays it instead of importing a copy.
        const largeA = join(base, 'large-a.bin');
        await writeFile(largeA, large('large-a', 0x41));
        dropOnce(isStagedSend);
        await expect(importFiles([largeA])).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        control.dropReply = (): boolean => false;
        control.isLatched = true;
        await expect(importFiles([largeA])).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        control.isLatched = false;
        await expect(importFiles([largeA])).resolves.toMatchObject([
          { filename: 'large-a.bin' },
        ]);
        expect(await listAttachments()).toEqual(['large-a.bin']);
        const largeAKeys = importCalls.map((call) => call.key);
        expect(new Set(largeAKeys).size).toBe(1);
        expect(await readdir(draftDir).catch((): string[] => [])).toEqual([]);
        expect(await readdir(stagingRoot).catch((): string[] => [])).toEqual(
          [],
        );
      },
    ));

  it('returns committed receipts without resending an edited earlier source (METH-1)', () =>
    withCloserWorkspace(
      async ({
        base,
        control,
        importCalls,
        importFiles,
        dropOnce,
        isStagedSend,
        listAttachments,
        large,
        attachments,
      }) => {
        // METH-1: the first batch lands, a later staged send loses its reply, and
        // the earlier source is edited before the retry. The retry returns the
        // committed receipt without resending it and replays the staged send.
        const editA = join(base, 'edit-a.txt');
        const largeB = join(base, 'large-b.bin');
        await writeFile(editA, 'original-edit-a');
        await writeFile(largeB, large('large-b', 0x42));
        dropOnce(isStagedSend);
        await expect(importFiles([editA, largeB])).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        control.dropReply = (): boolean => false;
        await writeFile(editA, 'edited-after-commit');
        importCalls.length = 0;
        await expect(importFiles([editA, largeB])).resolves.toMatchObject([
          { filename: 'edit-a.txt' },
          { filename: 'large-b.bin' },
        ]);
        expect(importCalls).toHaveLength(1);
        expect(isStagedSend(importCalls[0].params)).toBe(true);
        expect(await listAttachments()).toEqual(['edit-a.txt', 'large-b.bin']);
        await expect(
          readFile(join(attachments, 'edit-a.txt'), 'utf8'),
        ).resolves.toBe('original-edit-a');
      },
    ));

  it('reports the committed prefix with a mid-batch failure and resends only the rest (SEC-3)', () =>
    withCloserWorkspace(
      async ({
        base,
        control,
        external,
        importCalls,
        importFiles,
        listAttachments,
      }) => {
        // SEC-3: a batch whose second source fails reports the committed first
        // receipt with the failure, and a retry sends only the remaining source.
        const midOne = join(base, 'mid-one.txt');
        const midTwo = join(base, 'mid-two.txt');
        await writeFile(midOne, 'mid-one');
        await writeFile(midTwo, 'mid-two');
        const awayExternal = `${external}-away`;
        let movedAway = false;
        control.onCommitVerified = async (operation): Promise<void> => {
          if (operation === 'rmdir' && !movedAway) {
            movedAway = true;
            await rename(external, awayExternal);
          }
        };
        let midFailure: unknown;
        try {
          await importFiles([midOne, midTwo]);
        } catch (error) {
          midFailure = error;
        }
        control.onCommitVerified = undefined;
        expect(movedAway).toBe(true);
        expect(midFailure).toBeInstanceOf(CoworkFolderMissingError);
        expect(committedCoworkImportReceipts(midFailure)).toMatchObject([
          { filename: 'mid-one.txt' },
        ]);
        await rename(awayExternal, external);
        importCalls.length = 0;
        await expect(importFiles([midOne, midTwo])).resolves.toMatchObject([
          { filename: 'mid-one.txt' },
          { filename: 'mid-two.txt' },
        ]);
        expect(importCalls).toHaveLength(1);
        expect(JSON.stringify(importCalls[0].params)).not.toContain(
          Buffer.from('mid-one').toString('base64'),
        );
        expect(
          (await listAttachments()).filter((name) => name.startsWith('mid-')),
        ).toEqual(['mid-one.txt', 'mid-two.txt']);
      },
    ));

  it('replays a pending stage without reading a moved source, then releases it (SEC-4)', () =>
    withCloserWorkspace(
      async ({
        base,
        importFiles,
        dropOnce,
        isStagedSend,
        listAttachments,
        large,
        draftDir,
        stagingRoot,
      }) => {
        // SEC-4: the source of a pending staged send moves away before the retry.
        // The retry replays the stage under its key without reading the moved
        // file, and the stage is released once that replay settles.
        const largeC = join(base, 'large-c.bin');
        await writeFile(largeC, large('large-c', 0x43));
        dropOnce(isStagedSend);
        await expect(importFiles([largeC])).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect((await readdir(draftDir)).length).toBe(1);
        expect((await readdir(stagingRoot)).length).toBe(1);
        await rename(largeC, join(base, 'large-c-moved.bin'));
        await expect(importFiles([largeC])).resolves.toMatchObject([
          { filename: 'large-c.bin' },
        ]);
        expect(
          (await listAttachments()).filter((name) =>
            name.startsWith('large-c'),
          ),
        ).toEqual(['large-c.bin']);
        expect(await readdir(draftDir)).toEqual([]);
        expect(await readdir(stagingRoot)).toEqual([]);
      },
    ));

  it('sweeps only stages recorded in the reserved namespace and never a live or user draft (SEC-4 / METH-M2)', () =>
    withCloserWorkspace(
      async ({
        base,
        appDataDir,
        wsId,
        localCaller,
        makeDispatcher,
        scope,
        large,
        draftDir,
        stagingRoot,
      }) => {
        // SEC-4 / METH minor: the startup sweep removes only stages recorded in
        // the reserved namespace, never a user draft whose ID shares the prefix,
        // and skips a stage this process owns at the moment of removal.
        const userDraft = join(draftDir, 'ephemeral-stage-user-chat');
        await mkdir(userDraft, { recursive: true });
        await writeFile(join(userDraft, 'keep.txt'), 'keep');
        const orphan = join(draftDir, 'ephemeral-stage-orphan1');
        await mkdir(orphan, { recursive: true });
        await writeFile(join(orphan, 'stale.bin'), 'stale');
        await mkdir(stagingRoot, { recursive: true });
        await writeFile(
          join(stagingRoot, 'ephemeral-stage-orphan1.json'),
          JSON.stringify({ workspaceId: wsId }),
        );
        let releaseSession = (): void => undefined;
        const sessionReleased = new Promise<void>((resolveRelease) => {
          releaseSession = resolveRelease;
        });
        let sessionArrived = (): void => undefined;
        const arrived = new Promise<void>((resolveArrive) => {
          sessionArrived = resolveArrive;
        });
        const heldDispatcher = makeDispatcher(
          createInMemoryCoworkRollbackRoute(appDataDir, {
            delaySession: async () => {
              sessionArrived();
              await sessionReleased;
            },
          }),
        );
        const largeD = join(base, 'large-d.bin');
        await writeFile(largeD, large('large-d', 0x44));
        const heldImport = importAttachmentsForIpc(
          heldDispatcher,
          localCaller,
          {
            scope,
            filePaths: [largeD],
            clipboardItems: [],
          },
        );
        await arrived;
        const liveStages = (await readdir(draftDir)).filter(
          (name) =>
            name.startsWith('ephemeral-stage-') &&
            name !== 'ephemeral-stage-user-chat' &&
            name !== 'ephemeral-stage-orphan1',
        );
        expect(liveStages).toHaveLength(1);
        await cleanupOrphanedEphemeralCoworkStages();
        await expect(
          readFile(join(userDraft, 'keep.txt'), 'utf8'),
        ).resolves.toBe('keep');
        await expect(stat(orphan)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(join(draftDir, liveStages[0]))).resolves.toBeTruthy();
        releaseSession();
        await expect(heldImport).resolves.toMatchObject([
          { filename: 'large-d.bin' },
        ]);
        expect((await readdir(draftDir)).sort()).toEqual([
          'ephemeral-stage-user-chat',
        ]);
        expect(await readdir(stagingRoot)).toEqual([]);
      },
    ));
});

// CAN-9913 PR 7.11n (Ruling 17:00 option b): this computer's own windows'
// core.workspace.list and core.workspace.get, routed to the daemon, fail
// closed on a daemon outage. Only the daemon session, its health and the host
// platform are doubled; the route's own selection and refusal logic runs.
import type * as WorkspaceFailClosedHealth from '../electron-daemon-health';
import type * as WorkspaceFailClosedAccess from '../electron-daemon-access';
import type * as WorkspaceFailClosedConnection from '../electron-daemon-connection';
import type * as WorkspaceFailClosedRoute from '../../lib/daemon-workspace-read-route';
import type * as WorkspaceFailClosedCoreClient from '@canopy/core-client';
import { registerCoworkFolderForwardSuite } from './cowork-folder-forward-suite';
import { registerCoworkSendRollbackForwardSuite } from './cowork-send-rollback-forward-suite';
import { registerCoworkChatProjectRouteSuite } from './cowork-chat-project-route-suite';

describe('workspace reads fail closed on a daemon outage for a local window (CAN-9913 PR 7.11n)', () => {
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  };
  const RELAY: CanopyCallerDescriptor = {
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:main-1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  };
  const REMOTE_BRIDGE: CanopyCallerDescriptor = {
    principalId: 'remote-device:phone-1',
    clientInstanceId: 'remote-bridge:12',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  };
  const AGENT_ACTION: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'agent-action:chat-1',
    authorityId: 'local-desktop',
    interfaceKind: 'mcp',
    grants: ['core.workspace.read'],
  };
  const UNAVAILABLE = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };
  const LEASE_REQUIRED =
    'This operation requires a live client lease on this connection.';
  const DAEMON_LIST = { items: [], nextCursor: 'daemon-cursor-1' };
  const IN_PROCESS_LIST = { items: [], nextCursor: undefined };
  const DAEMON_GET = { workspace: { id: 'from-daemon' } };
  const IN_PROCESS_GET = { workspace: { id: 'in-process' } };

  let health: typeof WorkspaceFailClosedHealth;
  let access: typeof WorkspaceFailClosedAccess;
  let markUnreachable: (typeof WorkspaceFailClosedConnection)['markUnreachable'];
  let route: typeof WorkspaceFailClosedRoute;
  let CanopyClientError: (typeof WorkspaceFailClosedCoreClient)['CanopyClientError'];

  let latched = false;
  const noteFallback = jest.fn();
  const filesContext = jest.fn<Promise<unknown>, []>();
  const connect = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const query = jest.fn<Promise<unknown>, [string, unknown]>();
  let sessionSignal = new AbortController();
  const listInProcess = jest.fn(() => Promise.resolve(IN_PROCESS_LIST));
  const getInProcess = jest.fn(() => Promise.resolve(IN_PROCESS_GET));
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    health = await import('../electron-daemon-health');
    access = await import('../electron-daemon-access');
    ({ markUnreachable } = await import('../electron-daemon-connection'));
    route = await import('../../lib/daemon-workspace-read-route');
    ({ CanopyClientError } = await import('@canopy/core-client'));
  });

  beforeEach(() => {
    latched = false;
    sessionSignal = new AbortController();
    noteFallback.mockReset();
    filesContext.mockReset().mockResolvedValue({ authorityId: 'daemon-auth' });
    query.mockReset();
    connect.mockReset().mockImplementation(() =>
      Promise.resolve({
        client: {
          query: (operation: string, params: unknown) =>
            query(operation, params),
          signal: sessionSignal.signal,
        },
      }),
    );
    listInProcess.mockClear();
    getInProcess.mockClear();
    route.resetDaemonWorkspaceCursorsForTests();
    jest.mocked(hostPlatformOperatingSystem).mockReturnValue('linux');
    jest.mocked(isW5DaemonFlipCompiled).mockReturnValue(true);
    spies.push(
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => latched,
        noteFallback: (...args: unknown[]): void => {
          noteFallback(...args);
        },
      } as unknown as ReturnType<
        (typeof WorkspaceFailClosedHealth)['getElectronDaemonHealth']
      >),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(
          () =>
            filesContext() as ReturnType<
              (typeof WorkspaceFailClosedAccess)['getElectronDaemonFilesContext']
            >,
        ),
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
        get: (caller: unknown, signal: unknown) => connect(caller, signal),
      } as unknown as ReturnType<
        (typeof WorkspaceFailClosedAccess)['getElectronDaemonConnections']
      >),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    route.resetDaemonWorkspaceCursorsForTests();
    jest
      .mocked(hostPlatformOperatingSystem)
      .mockImplementation(
        jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
          .hostPlatformOperatingSystem,
      );
    jest
      .mocked(isW5DaemonFlipCompiled)
      .mockImplementation(
        jest.requireActual<typeof W5FlipGate>('../../lib/w5-flip-gate')
          .isW5DaemonFlipCompiled,
      );
  });

  const list = (
    caller: CanopyCallerDescriptor,
    params: CanopyQueryParams<'core.workspace.list'> = {},
  ): Promise<unknown> =>
    route.readWorkspaceListInDaemon(
      params,
      caller,
      false,
      listInProcess as never,
    );
  const get = (caller: CanopyCallerDescriptor): Promise<unknown> =>
    route.readWorkspaceGetInDaemon(
      { workspaceId: 'ws-1' },
      caller,
      false,
      getInProcess as never,
    );
  const leaseLapsed = (): Promise<never> =>
    Promise.reject(
      new CanopyClientError({
        kind: 'not_found',
        message: LEASE_REQUIRED,
        retry: { kind: 'never' },
      }),
    );
  const inProcessReads = (): number =>
    listInProcess.mock.calls.length + getInProcess.mock.calls.length;

  const outages: [string, () => void, string | null][] = [
    [
      'the daemon is latched',
      (): void => {
        latched = true;
      },
      null,
    ],
    [
      'its host cannot be set up',
      (): void => {
        filesContext.mockRejectedValue(new Error('no trusted host'));
      },
      'host_unavailable',
    ],
    [
      'it is found unreachable',
      (): void => {
        connect.mockRejectedValue(
          markUnreachable(new Error('dial failed'), 'connect_timeout'),
        );
      },
      'connect_timeout',
    ],
    [
      'the session drops under the read',
      (): void => {
        query.mockImplementation(() => {
          sessionSignal.abort();
          return Promise.reject(new Error('socket closed'));
        });
      },
      'connection_lost',
    ],
    [
      'the lease lapsed',
      (): void => {
        query.mockImplementation(leaseLapsed);
      },
      null,
    ],
  ];

  it.each(['linux', 'darwin', 'win32'] as const)(
    'serves a window read from the daemon on %s',
    async (os) => {
      jest.mocked(hostPlatformOperatingSystem).mockReturnValue(os);
      query.mockImplementation((operation) =>
        Promise.resolve(
          operation === 'core.workspace.list' ? DAEMON_LIST : DAEMON_GET,
        ),
      );
      await expect(list(WINDOW)).resolves.toEqual(DAEMON_LIST);
      await expect(get(RELAY)).resolves.toEqual(DAEMON_GET);
      expect(inProcessReads()).toBe(0);
    },
  );

  describe.each(outages)('when %s', (_label, arrange, reason) => {
    it.each([
      ['core.workspace.list', WINDOW],
      ['core.workspace.list', RELAY],
      ['core.workspace.get', WINDOW],
      ['core.workspace.get', RELAY],
    ] as const)(
      '%s refuses as unavailable for %o, reading nothing in process',
      async (operation, caller) => {
        arrange();
        const read = operation === 'core.workspace.list' ? list : get;
        await expect(read(caller)).rejects.toMatchObject(UNAVAILABLE);
        expect(inProcessReads()).toBe(0);
        if (latched) {
          expect(filesContext).not.toHaveBeenCalled();
          expect(connect).not.toHaveBeenCalled();
        }
        expect(noteFallback.mock.calls).toEqual(
          reason === null ? [] : [['workspace_reads', reason]],
        );
      },
    );

    it('a daemon cursor resume refuses as unavailable, not expired, and resumes after recovery', async () => {
      query.mockResolvedValueOnce(DAEMON_LIST);
      await expect(list(WINDOW)).resolves.toEqual(DAEMON_LIST);
      query.mockReset();
      arrange();
      await expect(
        list(WINDOW, { cursor: 'daemon-cursor-1' }),
      ).rejects.toMatchObject(UNAVAILABLE);
      expect(inProcessReads()).toBe(0);

      latched = false;
      filesContext
        .mockReset()
        .mockResolvedValue({ authorityId: 'daemon-auth' });
      sessionSignal = new AbortController();
      connect.mockReset().mockImplementation(() =>
        Promise.resolve({
          client: {
            query: (operation: string, params: unknown) =>
              query(operation, params),
            signal: sessionSignal.signal,
          },
        }),
      );
      query.mockReset().mockResolvedValue({ items: [], nextCursor: undefined });
      await expect(
        list(WINDOW, { cursor: 'daemon-cursor-1' }),
      ).resolves.toEqual({ items: [], nextCursor: undefined });
      expect(query).toHaveBeenCalledWith(
        'core.workspace.list',
        expect.objectContaining({ cursor: 'daemon-cursor-1' }),
      );
      expect(inProcessReads()).toBe(0);
    });

    it.each([
      ['a Remote Control bridge', REMOTE_BRIDGE],
      ['an agent action', AGENT_ACTION],
    ] as const)(
      '%s, never sent to the daemon, still reads in process',
      async (_who, caller) => {
        arrange();
        await expect(list(caller)).resolves.toEqual(IN_PROCESS_LIST);
        await expect(get(caller)).resolves.toEqual(IN_PROCESS_GET);
        expect(connect).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
      },
    );
  });

  it('a host where W5 is not compiled for the daemon still reads in process, even latched', async () => {
    jest.mocked(isW5DaemonFlipCompiled).mockReturnValue(false);
    latched = true;
    await expect(list(WINDOW)).resolves.toEqual(IN_PROCESS_LIST);
    await expect(get(WINDOW)).resolves.toEqual(IN_PROCESS_GET);
    expect(connect).not.toHaveBeenCalled();
  });

  it('a read inside a legacy projection still reads in process, even latched', async () => {
    latched = true;
    await expect(
      route.readWorkspaceListInDaemon({}, WINDOW, true, listInProcess as never),
    ).resolves.toEqual(IN_PROCESS_LIST);
    await expect(
      route.readWorkspaceGetInDaemon(
        { workspaceId: 'ws-1' },
        WINDOW,
        true,
        getInProcess as never,
      ),
    ).resolves.toEqual(IN_PROCESS_GET);
    expect(connect).not.toHaveBeenCalled();
  });

  it("a window's cursor the daemon did not issue resumes on the daemon, whose expired refusal stands", async () => {
    query.mockRejectedValue(
      new CanopyClientError({
        kind: 'failed_precondition',
        message:
          'This list cursor has expired. Restart the listing without a cursor.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      list(WINDOW, { cursor: 'never-issued-by-the-daemon' }),
    ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    expect(query).toHaveBeenCalledWith(
      'core.workspace.list',
      expect.objectContaining({ cursor: 'never-issued-by-the-daemon' }),
    );
    expect(inProcessReads()).toBe(0);
  });

  it('any other daemon refusal stands as the answer', async () => {
    query.mockRejectedValue(
      new CanopyClientError({
        kind: 'not_found',
        message: 'No such workspace.',
        retry: { kind: 'never' },
      }),
    );
    await expect(get(WINDOW)).rejects.toMatchObject({
      payload: { kind: 'not_found', message: 'No such workspace.' },
    });
    expect(inProcessReads()).toBe(0);
  });

  describe('drift summary reads (CAN-9910)', () => {
    const CLEAN = {
      hasDrift: false,
      blockingIssueCount: 0,
      warningIssueCount: 0,
    };
    const drift = (worktreeId: string): Promise<unknown> =>
      route.readWorkspaceDriftSummaryInDaemon(
        { workspaceId: 'ws-1', worktreeId },
        WINDOW,
      );
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    };

    it('keeps at most the bounded number of drift reads on the daemon', async () => {
      const limit = route.DAEMON_DRIFT_READ_CONCURRENCY;
      let active = 0;
      let peak = 0;
      const pending: Array<() => void> = [];
      query.mockImplementation(() => {
        active += 1;
        peak = Math.max(peak, active);
        return new Promise((resolve) => {
          pending.push(() => {
            active -= 1;
            resolve(CLEAN);
          });
        });
      });
      const reads = Array.from({ length: limit * 5 }, (_, index) =>
        drift(`wt-${index}`),
      );
      await flush();
      expect(query).toHaveBeenCalledTimes(limit);
      while (pending.length > 0) {
        pending.shift()?.();
        await flush();
      }
      await expect(Promise.all(reads)).resolves.toHaveLength(limit * 5);
      expect(peak).toBe(limit);
      expect(query).toHaveBeenCalledTimes(limit * 5);
    });

    it.each([
      [
        'refused as overloaded',
        (): Promise<never> =>
          Promise.reject(
            new CanopyClientError({
              kind: 'resource_exhausted',
              message: 'Too many active requests.',
              retry: { kind: 'same_request' },
            }),
          ),
        { payload: { kind: 'resource_exhausted' } },
      ],
      ['lost under the read', 'drop' as const, UNAVAILABLE],
      [
        'timed out',
        (): Promise<never> =>
          Promise.reject(
            new CanopyClientError({
              kind: 'deadline_exceeded',
              message: 'The request timed out.',
              retry: { kind: 'same_request' },
            }),
          ),
        { payload: { kind: 'deadline_exceeded' } },
      ],
    ])(
      'a drift read %s rejects rather than answering zero drift',
      async (_name, failure, expected) => {
        query.mockImplementation(
          failure === 'drop'
            ? (): Promise<never> => {
                sessionSignal.abort();
                return Promise.reject(new Error('socket closed'));
              }
            : failure,
        );
        await expect(drift('wt-1')).rejects.toMatchObject(expected);
      },
    );

    it('a refused drift read frees its slot for the next one', async () => {
      const limit = route.DAEMON_DRIFT_READ_CONCURRENCY;
      query.mockRejectedValue(
        new CanopyClientError({
          kind: 'resource_exhausted',
          message: 'Too many active requests.',
          retry: { kind: 'same_request' },
        }),
      );
      await Promise.allSettled(
        Array.from({ length: limit + 1 }, (_, index) => drift(`wt-${index}`)),
      );
      query.mockReset().mockResolvedValue(CLEAN);
      await expect(drift('wt-after')).resolves.toEqual(CLEAN);
    });

    it('a latched daemon refuses drift as unavailable without sending', async () => {
      latched = true;
      await expect(drift('wt-1')).rejects.toMatchObject(UNAVAILABLE);
      expect(query).not.toHaveBeenCalled();
    });

    // The sidebar's merge of a refresh: before, a failed read became zero
    // issues and cleared a real drift warning.
    describe('the sidebar keeps a failed read unknown, never zero drift', () => {
      const DRIFT = {
        hasDrift: true,
        blockingIssueCount: 2,
        warningIssueCount: 1,
      };

      it('a failed read keeps the known drift warning', () => {
        expect(
          mergeWorkspaceDriftReads({ 'ws/wt': DRIFT }, [
            { key: 'ws/wt', summary: null },
          ]),
        ).toEqual({ 'ws/wt': DRIFT });
      });

      it('a failed read with nothing known stays unknown, not zero drift', () => {
        const next = mergeWorkspaceDriftReads({}, [
          { key: 'ws/wt', summary: null },
        ]);
        expect(next).toEqual({});
        expect(next['ws/wt']).toBeUndefined();
      });

      it('a successful read replaces the known summary, clean included', () => {
        expect(
          mergeWorkspaceDriftReads({ 'ws/a': DRIFT, 'ws/b': CLEAN }, [
            { key: 'ws/a', summary: CLEAN },
            { key: 'ws/b', summary: DRIFT },
          ]),
        ).toEqual({ 'ws/a': CLEAN, 'ws/b': DRIFT });
      });

      it('drops worktrees the refresh no longer lists', () => {
        expect(
          mergeWorkspaceDriftReads({ 'ws/gone': DRIFT }, [
            { key: 'ws/wt', summary: CLEAN },
          ]),
        ).toEqual({ 'ws/wt': CLEAN });
      });
    });
  });

  // CAN-9912 L6: the Cowork folder check rides the same sessions, daemon only.
  registerCoworkFolderForwardSuite({
    route: () => route,
    connect,
    query,
    sessionSignal: () => sessionSignal.signal,
    window: WINDOW,
    outages,
    notFound: () =>
      new CanopyClientError({
        kind: 'not_found',
        message: 'Chat project not found',
        retry: { kind: 'never' },
      }),
  });
});

registerCoworkSendRollbackForwardSuite();

import { CanopyClientError } from '@canopy/core-client';
import { desktopWorkspaceInstructionsHost } from '../core-workspace-instructions-adapter';
import { getWorkspaceInstructions } from '../workspace-instructions-dispatch';
import * as daemonAccess from '../electron-daemon-access';
import { markUnreachable } from '../electron-daemon-connection';
import { getElectronDaemonHealth } from '../electron-daemon-health';
import { remoteBridgeCaller } from '../desktop-ipc-caller';

describe('workspace instruction reads during a daemon outage (CAN-9913)', () => {
  const local: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.workspace.read'],
  };
  const unavailable = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };
  const query = jest.fn();
  const connect = jest.fn();
  const inProcess = jest.fn<Promise<string>, [string]>();
  const noteFallback = jest.fn();
  const isLatched = jest.fn<boolean, []>();
  const session = new AbortController();
  let runtime: DesktopCanopyDispatcher;
  beforeAll(() => {
    runtime = createDesktopRuntime();
  });
  const read = (reader = local): Promise<{ content: string }> =>
    runtime.query(
      'core.workspace.instructions.get',
      { workspaceId: 'ws-1' },
      { caller: reader },
    );

  beforeEach(() => {
    query.mockReset().mockResolvedValue({ content: 'daemon' });
    connect.mockReset().mockResolvedValue({
      client: { query, signal: session.signal },
    });
    inProcess.mockReset().mockResolvedValue('main');
    noteFallback.mockClear();
    isLatched.mockReset().mockReturnValue(false);
    jest
      .spyOn(desktopWorkspaceInstructionsHost, 'read')
      .mockImplementation(inProcess);
    jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: local.authorityId,
        canonicalDataRoot: '/data',
      });
    jest
      .spyOn(daemonAccess, 'getElectronDaemonConnections')
      .mockImplementation(jest.fn().mockReturnValue({ get: connect }));
    const health = getElectronDaemonHealth();
    jest.spyOn(health, 'isLatched').mockImplementation(isLatched);
    jest.spyOn(health, 'noteFallback').mockImplementation(noteFallback);
    jest
      .spyOn(health, 'setConsumerEnabled')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each(['darwin', 'linux', 'win32'] as const)(
    'workspace:load-claude-md on %s refuses a latched daemon without opening a session',
    async (platform) => {
      jest.mocked(hostPlatformOperatingSystem).mockReturnValueOnce(platform);
      isLatched.mockReturnValue(true);
      await expect(
        getWorkspaceInstructions(runtime, local, 'ws-1'),
      ).rejects.toMatchObject(unavailable);
      expect(daemonAccess.getElectronDaemonFilesContext).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  test.each(['host_unavailable', 'start_failed', 'connection_lost'] as const)(
    '%s records the outage and never reads the local file',
    async (reason) => {
      const error = new Error(reason);
      if (reason === 'host_unavailable') {
        jest
          .mocked(daemonAccess.getElectronDaemonFilesContext)
          .mockRejectedValueOnce(error);
      } else if (reason === 'start_failed') {
        connect.mockRejectedValueOnce(markUnreachable(error, reason));
      } else {
        const dropped = new AbortController();
        connect.mockResolvedValueOnce({
          client: { query, signal: dropped.signal },
        });
        query.mockImplementationOnce(() => {
          dropped.abort();
          return Promise.reject(error);
        });
      }
      await expect(read()).rejects.toMatchObject(unavailable);
      expect(noteFallback).toHaveBeenCalledWith(
        'workspace_instruction_reads',
        reason,
      );
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  test('a lapsed lease refuses a local renderer relay read without retrying', async () => {
    query.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'not_found',
        message:
          'This operation requires a live client lease on this connection.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      read({
        ...local,
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:main-1',
      }),
    ).rejects.toMatchObject(unavailable);
    expect(query).toHaveBeenCalledTimes(1);
    expect(inProcess).not.toHaveBeenCalled();
  });

  test.each(['capability_unavailable', 'permission_denied'] as const)(
    'the daemon refusal %s stays authoritative',
    async (kind) => {
      query.mockRejectedValueOnce(
        new CanopyClientError({
          kind,
          message: 'Refused',
          retry: { kind: 'never' },
        }),
      );
      await expect(read()).rejects.toMatchObject({ payload: { kind } });
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  test('a healthy daemon serves the read and an unknown host stays in process', async () => {
    await expect(read()).resolves.toEqual({ content: 'daemon' });
    jest.mocked(hostPlatformOperatingSystem).mockImplementationOnce(() => {
      throw new Error('Unsupported host');
    });
    await expect(read()).resolves.toEqual({ content: 'main' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(inProcess).toHaveBeenCalledTimes(1);
  });

  test('Remote Control, Portal and App Advisor actions keep their own in-process reads', async () => {
    const remote = remoteBridgeCaller(
      { controllerDeviceId: 'phone', bridgeId: 7 },
      local.grants,
    );
    await expect(read(remote)).resolves.toEqual({ content: 'main' });
    await expect(read({ ...local, interfaceKind: 'portal' })).resolves.toEqual({
      content: 'main',
    });
    await expect(
      read({
        ...local,
        interfaceKind: 'mcp',
        clientInstanceId: 'agent-action:chat',
      }),
    ).resolves.toEqual({ content: 'main' });
    expect(daemonAccess.getElectronDaemonFilesContext).not.toHaveBeenCalled();
    expect(inProcess).toHaveBeenCalledTimes(3);
  });
});

import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import { MUTATION_FENCE_RESERVED_WORKSPACE_IDS } from '@canopy/protocol/canopy-core';
import {
  createDaemonWorkspaceScriptsRoute,
  DAEMON_WORKSPACE_SCRIPTS_PLATFORMS,
  routeWorkspaceScriptsUpdate,
  type DaemonWorkspaceScriptsClient,
} from '../../lib/daemon-workspace-scripts-route';
import * as w5CommitLogFileStore from '../../lib/w5-commit-log-file-store';
import {
  ScriptHookSettingsRefusedError,
  setWorktreeHooksPaused,
  updateWorkspaceHooks,
  updateWorkspaceScripts,
  type WorkspaceHooksUpdateRequest,
  type WorkspaceScriptsUpdateRequest,
  type WorktreeHooksSetPausedRequest,
} from '../../lib/workspace-script-hook-settings';
import {
  createDaemonHookPauseRoute,
  DAEMON_HOOK_PAUSE_PLATFORMS,
  routeWorktreeHookPause,
  type DaemonHookPauseClient,
} from '../../lib/daemon-hook-pause-route';
import {
  createDaemonHookSettingsRoute,
  DAEMON_HOOK_SETTINGS_PLATFORMS,
  routeWorkspaceHooksUpdate,
  type DaemonHookSettingsClient,
} from '../../lib/daemon-hook-settings-route';
import * as workspacePersistence from '../../lib/workspace-persistence';
import * as worktreeListAfterWriteEffects from '../../lib/worktree-list-after-write-effects';
import * as backgroundExecutionContext from '../../services/background-execution-context';
import { registerDesktopDaemonHookPauseRoute } from '../electron-daemon-hook-pause-access';
import { registerDesktopDaemonHookSettingsRoute } from '../electron-daemon-hook-settings-access';
import { registerDesktopDaemonWorkspaceScriptsRoute } from '../electron-daemon-workspace-scripts-access';
import * as w5ReadCacheServer from '../w5-read-cache-server';

describe('workspace project-target script saves fail closed on pre-send daemon outage (CAN-9913 PR 7.11bi)', () => {
  const WORKSPACE_ID = 'scripts-fail-closed-ws';
  const KEY = '711bi-script-save-key';
  const PARAMS = {
    workspaceId: WORKSPACE_ID,
    change: {
      kind: 'definition' as const,
      name: 'setup',
      value: 'pnpm install',
    },
  };
  const REQUEST: WorkspaceScriptsUpdateRequest = {
    workspaceId: WORKSPACE_ID,
    change: PARAMS.change,
    source: 'desktop',
    idempotencyKey: KEY,
  };
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:11',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.workspace.write'],
  };

  function makeDirectClient(
    instruction: jest.Mock,
    offered = true,
  ): { client: DaemonWorkspaceScriptsClient; signal: AbortController } {
    const signal = new AbortController();
    const client = {
      instruction,
      signal: signal.signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' &&
          offered &&
          name === 'core.workspace.scripts.update',
      },
    } as unknown as DaemonWorkspaceScriptsClient;
    return { client, signal };
  }

  describe('direct route (createDaemonWorkspaceScriptsRoute)', () => {
    it('keeps win32 selected and preserves default failClosed=false fallback for pre-send outages', async () => {
      expect(DAEMON_WORKSPACE_SCRIPTS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const session = jest.fn(() => Promise.reject(new Error('unreachable')));
      const onFallback = jest.fn();
      const afterSend = jest.fn();
      const latchedRoute = createDaemonWorkspaceScriptsRoute({
        platform: 'linux',
        reachable: () => false,
        session,
        unreachableReason: () => 'connection_lost',
        onFallback,
        afterSend,
      });
      await expect(latchedRoute.run(PARAMS, KEY)).resolves.toBe(false);
      expect(session).not.toHaveBeenCalled();

      const unreachableRoute = createDaemonWorkspaceScriptsRoute({
        platform: 'linux',
        session,
        unreachableReason: () => 'connection_lost',
        onFallback,
        afterSend,
      });
      await expect(unreachableRoute.run(PARAMS, KEY)).resolves.toBe(false);
      expect(onFallback).toHaveBeenCalledWith('connection_lost');
      expect(afterSend).not.toHaveBeenCalled();
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'failClosed=true on %s rejects latch, host_unavailable, dial/connection_lost and lapsed lease with unavailable and no afterSend',
      async (platform) => {
        for (const outage of [
          'latched',
          'host_unavailable',
          'start_failed',
          'connection_lost',
          'lease_lapsed',
        ] as const) {
          const instruction = jest.fn(() =>
            outage === 'lease_lapsed'
              ? Promise.reject(
                  new CanopyClientError({
                    kind: 'not_found',
                    message: DAEMON_LEASE_REQUIRED_MESSAGE,
                    retry: { kind: 'never' },
                  }),
                )
              : Promise.resolve({}),
          );
          const { client } = makeDirectClient(instruction);
          const sessionError = new Error(outage);
          const session = jest.fn(() =>
            outage === 'host_unavailable' ||
            outage === 'start_failed' ||
            outage === 'connection_lost'
              ? Promise.reject(sessionError)
              : Promise.resolve(client),
          );
          const onFallback = jest.fn();
          const afterSend = jest.fn();
          const route = createDaemonWorkspaceScriptsRoute({
            platform,
            failClosed: true,
            reachable: () => outage !== 'latched',
            session,
            unreachableReason: (error) =>
              error === sessionError &&
              (outage === 'host_unavailable' ||
                outage === 'start_failed' ||
                outage === 'connection_lost')
                ? outage
                : null,
            onFallback,
            afterSend,
          });
          const caught = await route
            .run(PARAMS, KEY)
            .then(() => null)
            .catch((error: unknown) => error);
          expect(caught).toBeInstanceOf(CanopyOperationError);
          if (!(caught instanceof CanopyOperationError)) {
            throw new Error('Expected CanopyOperationError');
          }
          expect(caught.payload).toMatchObject({
            kind: 'unavailable',
            details: { idempotencyKey: KEY, reason: outage },
            retry: { kind: 'same_idempotency_key' },
          });
          expect(caught.payload.code).toBeUndefined();
          expect(session).toHaveBeenCalledTimes(outage === 'latched' ? 0 : 1);
          expect(instruction).toHaveBeenCalledTimes(
            outage === 'lease_lapsed' ? 1 : 0,
          );
          expect(onFallback.mock.calls).toEqual(
            outage === 'latched' || outage === 'lease_lapsed' ? [] : [[outage]],
          );
          expect(afterSend).not.toHaveBeenCalled();
        }
      },
    );

    it('failClosed=true preserves unselected OS, unadvertised op, unclassified acquisition errors and post-send outcomes', async () => {
      const instruction = jest.fn();
      const { client } = makeDirectClient(instruction, false);
      const session = jest.fn(() => Promise.resolve(client));
      const afterSend = jest.fn();
      const onFallback = jest.fn();

      // Unselected OS stays in process without dialing.
      const unselected = createDaemonWorkspaceScriptsRoute({
        platform: null,
        failClosed: true,
        reachable: () => false,
        session,
        unreachableReason: () => null,
        onFallback,
        afterSend,
      });
      await expect(unselected.run(PARAMS, KEY)).resolves.toBe(false);
      expect(session).not.toHaveBeenCalled();

      // Unadvertised op stays in process without sending or dirtying cache.
      const unadvertised = createDaemonWorkspaceScriptsRoute({
        platform: 'linux',
        failClosed: true,
        session,
        unreachableReason: () => null,
        onFallback,
        afterSend,
      });
      await expect(unadvertised.run(PARAMS, KEY)).resolves.toBe(false);
      expect(instruction).not.toHaveBeenCalled();
      expect(afterSend).not.toHaveBeenCalled();

      // Unclassified session error propagates unchanged without onFallback or afterSend.
      const unexpected = new Error('unclassified-session-boom');
      const unclassified = createDaemonWorkspaceScriptsRoute({
        platform: 'linux',
        failClosed: true,
        session: () => Promise.reject(unexpected),
        unreachableReason: () => null,
        onFallback,
        afterSend,
      });
      await expect(unclassified.run(PARAMS, KEY)).rejects.toBe(unexpected);
      expect(onFallback).not.toHaveBeenCalled();
      expect(afterSend).not.toHaveBeenCalled();

      // Post-send fenced mid-flight lease still runs afterSend and reports may-have-completed.
      const fencedInstruction = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: 'The client lease expired.',
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
      );
      const fenced = createDaemonWorkspaceScriptsRoute({
        platform: 'linux',
        failClosed: true,
        session: () =>
          Promise.resolve(makeDirectClient(fencedInstruction).client),
        unreachableReason: () => null,
        afterSend,
      });
      const fencedErr = await fenced
        .run(PARAMS, KEY)
        .catch((error: unknown) => error);
      expect(fencedErr).toBeInstanceOf(CanopyOperationError);
      if (!(fencedErr instanceof CanopyOperationError)) {
        throw new Error('Expected CanopyOperationError');
      }
      expect(fencedErr.payload).toMatchObject({
        kind: 'unavailable',
        details: { idempotencyKey: KEY },
        retry: { kind: 'same_idempotency_key' },
      });
      expect(fencedErr.payload.details).toEqual({ idempotencyKey: KEY });
      expect(afterSend).toHaveBeenCalledWith(WORKSPACE_ID);

      // Post-send typed refusal still runs afterSend and maps to ScriptHookSettingsRefusedError.
      afterSend.mockClear();
      const refusedInstruction = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            code: 'core.workspace.repositoryNotFound',
            message: 'Repo missing',
            details: { reason: 'not-found' },
            retry: { kind: 'never' },
          }),
        ),
      );
      const refusedRoute = createDaemonWorkspaceScriptsRoute({
        platform: 'linux',
        failClosed: true,
        session: () =>
          Promise.resolve(makeDirectClient(refusedInstruction).client),
        unreachableReason: () => null,
        afterSend,
      });
      await expect(refusedRoute.run(PARAMS, KEY)).rejects.toBeInstanceOf(
        ScriptHookSettingsRefusedError,
      );
      expect(afterSend).toHaveBeenCalledWith(WORKSPACE_ID);
    });
  });

  describe('production registration (registerDesktopDaemonWorkspaceScriptsRoute)', () => {
    const instruction = jest.fn();
    const connect = jest.fn();
    const noteFallback = jest.fn();
    const isLatched = jest.fn<boolean, []>();
    const markDirty = jest.fn();
    const localCommit = jest.fn();
    let offered = true;
    let unregister: (() => void) | undefined;

    function registerForPlatform(
      platform: 'darwin' | 'linux' | 'win32' | 'unsupported',
    ): void {
      unregister?.();
      if (platform === 'unsupported') {
        jest.mocked(hostPlatformOperatingSystem).mockImplementationOnce(() => {
          throw new Error('Unsupported host');
        });
      } else {
        jest.mocked(hostPlatformOperatingSystem).mockReturnValueOnce(platform);
      }
      unregister = registerDesktopDaemonWorkspaceScriptsRoute(() => undefined);
    }

    beforeEach(() => {
      offered = true;
      instruction.mockReset().mockResolvedValue({});
      const signal = new AbortController().signal;
      connect.mockReset().mockResolvedValue({
        client: {
          instruction,
          signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              kind === 'operations' &&
              offered &&
              name === 'core.workspace.scripts.update',
          },
        },
      });
      noteFallback.mockClear();
      isLatched.mockReset().mockReturnValue(false);
      markDirty.mockClear();
      localCommit.mockReset().mockRejectedValue(new Error('local-write-ran'));

      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: WINDOW.authorityId,
          canonicalDataRoot: '/data',
        });
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockImplementation(jest.fn().mockReturnValue({ get: connect }));
      const health = getElectronDaemonHealth();
      jest.spyOn(health, 'isLatched').mockImplementation(isLatched);
      jest.spyOn(health, 'noteFallback').mockImplementation(noteFallback);
      jest
        .spyOn(health, 'setConsumerEnabled')
        .mockImplementation(() => undefined);
      jest
        .spyOn(w5ReadCacheServer, 'markDesktopW5ReadCacheDirty')
        .mockImplementation(markDirty);
      jest
        .spyOn(w5CommitLogFileStore, 'withW5Commit')
        .mockImplementation(localCommit);
    });

    afterEach(() => {
      unregister?.();
      unregister = undefined;
      jest.restoreAllMocks();
      jest
        .mocked(hostPlatformOperatingSystem)
        .mockImplementation(
          jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
            .hostPlatformOperatingSystem,
        );
    });

    test.each(['darwin', 'linux', 'win32'] as const)(
      'updateWorkspaceScripts on %s fails closed on latched, host_unavailable, start_failed, connection_lost and lapsed lease with zero local write and no afterSend',
      async (platform) => {
        registerForPlatform(platform);

        for (const outage of [
          'latched',
          'host_unavailable',
          'start_failed',
          'connection_lost',
          'lease_lapsed',
        ] as const) {
          noteFallback.mockClear();
          markDirty.mockClear();
          localCommit.mockClear();
          connect.mockClear();
          instruction.mockClear();
          jest.mocked(daemonAccess.getElectronDaemonFilesContext).mockClear();
          isLatched.mockReturnValue(outage === 'latched');

          if (outage === 'host_unavailable') {
            jest
              .mocked(daemonAccess.getElectronDaemonFilesContext)
              .mockRejectedValueOnce(new Error('host unavailable'));
          } else if (
            outage === 'start_failed' ||
            outage === 'connection_lost'
          ) {
            connect.mockRejectedValueOnce(
              markUnreachable(new Error(outage), outage),
            );
          } else if (outage === 'lease_lapsed') {
            instruction.mockRejectedValueOnce(
              new CanopyClientError({
                kind: 'not_found',
                message: DAEMON_LEASE_REQUIRED_MESSAGE,
                retry: { kind: 'never' },
              }),
            );
          }

          const caught = await updateWorkspaceScripts(REQUEST, WINDOW)
            .then(() => null)
            .catch((error: unknown) => error);
          expect(caught).toBeInstanceOf(CanopyOperationError);
          if (!(caught instanceof CanopyOperationError)) {
            throw new Error('Expected CanopyOperationError');
          }
          expect(caught.payload).toMatchObject({
            kind: 'unavailable',
            details: { idempotencyKey: KEY, reason: outage },
            retry: { kind: 'same_idempotency_key' },
          });
          expect(caught.payload.code).toBeUndefined();
          expect(
            daemonAccess.getElectronDaemonFilesContext,
          ).toHaveBeenCalledTimes(outage === 'latched' ? 0 : 1);
          expect(connect).toHaveBeenCalledTimes(
            outage === 'latched' || outage === 'host_unavailable' ? 0 : 1,
          );
          expect(instruction).toHaveBeenCalledTimes(
            outage === 'lease_lapsed' ? 1 : 0,
          );
          expect(noteFallback.mock.calls).toEqual(
            outage === 'latched' || outage === 'lease_lapsed'
              ? []
              : [['workspace_metadata', outage]],
          );
          expect(markDirty).not.toHaveBeenCalled();
          expect(localCommit).not.toHaveBeenCalled();
        }
      },
    );

    test('preserves RC bridge, non-window callers, unselected OS, unadvertised daemon and healthy/post-send saves', async () => {
      registerForPlatform('linux');
      isLatched.mockReturnValue(true);

      // Remote Control bridge and non-window callers stay in process with zero daemon contact.
      const remote = remoteBridgeCaller(
        { controllerDeviceId: 'phone', bridgeId: 7 },
        WINDOW.grants,
      );
      for (const caller of [
        undefined,
        remote,
        { ...WINDOW, interfaceKind: 'portal' as const },
        {
          ...WINDOW,
          interfaceKind: 'mcp' as const,
          clientInstanceId: 'agent-action:chat',
        },
      ]) {
        await expect(
          routeWorkspaceScriptsUpdate(REQUEST, caller),
        ).resolves.toBe(false);
      }
      for (const reservedId of MUTATION_FENCE_RESERVED_WORKSPACE_IDS) {
        await expect(
          routeWorkspaceScriptsUpdate(
            { ...REQUEST, workspaceId: reservedId },
            WINDOW,
          ),
        ).resolves.toBe(false);
      }
      expect(daemonAccess.getElectronDaemonFilesContext).not.toHaveBeenCalled();

      // Unselected OS stays in process with zero daemon contact.
      registerForPlatform('unsupported');
      await expect(routeWorkspaceScriptsUpdate(REQUEST, WINDOW)).resolves.toBe(
        false,
      );
      expect(daemonAccess.getElectronDaemonFilesContext).not.toHaveBeenCalled();

      // Unadvertised daemon stays in process with no send and no afterSend.
      registerForPlatform('linux');
      isLatched.mockReturnValue(false);
      offered = false;
      await expect(routeWorkspaceScriptsUpdate(REQUEST, WINDOW)).resolves.toBe(
        false,
      );
      expect(instruction).not.toHaveBeenCalled();
      expect(markDirty).not.toHaveBeenCalled();

      // Healthy daemon save sends once, marks manifest dirty, and runs zero local write.
      offered = true;
      await expect(
        updateWorkspaceScripts(REQUEST, WINDOW),
      ).resolves.toBeUndefined();
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(markDirty).toHaveBeenCalledWith([
        { kind: 'manifest', workspaceId: WORKSPACE_ID },
      ]);
      expect(localCommit).not.toHaveBeenCalled();

      // Post-send lost answer refuses as may-have-completed, marks dirty, and runs zero local write.
      markDirty.mockClear();
      instruction.mockRejectedValueOnce(new Error('socket closed'));
      await expect(
        updateWorkspaceScripts(REQUEST, WINDOW),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: KEY },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(markDirty).toHaveBeenCalledWith([
        { kind: 'manifest', workspaceId: WORKSPACE_ID },
      ]);
      expect(localCommit).not.toHaveBeenCalled();
    });
  });
});

describe('workspace hook settings saves fail closed on pre-send daemon outage (CAN-9913)', () => {
  const WORKSPACE_ID = 'hooks-fail-closed-ws';
  const KEY = 'can9913-hook-save-key';
  const HOOKS_CHANGE = {
    kind: 'replace' as const,
    hooks: {
      onWorktreeCreate: [{ type: 'command' as const, command: 'echo hi' }],
    },
  };
  const PARAMS = {
    workspaceId: WORKSPACE_ID,
    change: HOOKS_CHANGE,
    _meta: { idempotencyKey: KEY },
  };
  const REQUEST: WorkspaceHooksUpdateRequest = {
    workspaceId: WORKSPACE_ID,
    change: HOOKS_CHANGE,
    source: 'desktop',
    idempotencyKey: KEY,
  };
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:19',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.workspace.write', 'core.workspace.hooks.write'],
  };

  function makeDirectClient(
    instruction: jest.Mock,
    options: { offered?: boolean; peerOffered?: boolean } = {},
  ): { client: DaemonHookSettingsClient; signal: AbortController } {
    const offered = options.offered ?? true;
    const peerOffered = options.peerOffered ?? true;
    const signal = new AbortController();
    const client = {
      instruction,
      signal: signal.signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' &&
          ((offered && name === 'core.workspace.hooks.update') ||
            (peerOffered && name === 'core.worktree.hooks.setPaused')),
      },
    } as unknown as DaemonHookSettingsClient;
    return { client, signal };
  }

  describe('direct route (createDaemonHookSettingsRoute)', () => {
    it('keeps win32 selected and preserves default failClosed=false fallback for pre-send outages', async () => {
      expect(DAEMON_HOOK_SETTINGS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const session = jest.fn(() => Promise.reject(new Error('unreachable')));
      const onFallback = jest.fn();
      const captureExecutionContext = jest.fn(() =>
        Promise.resolve('org:ctx-1'),
      );
      const latchedRoute = createDaemonHookSettingsRoute({
        platform: 'linux',
        reachable: () => false,
        session,
        unreachableReason: () => 'connection_lost',
        onFallback,
        captureExecutionContext,
      });
      await expect(latchedRoute.run(PARAMS)).resolves.toBe(false);
      expect(session).not.toHaveBeenCalled();

      const unreachableRoute = createDaemonHookSettingsRoute({
        platform: 'linux',
        session,
        unreachableReason: () => 'connection_lost',
        onFallback,
        captureExecutionContext,
      });
      await expect(unreachableRoute.run(PARAMS)).resolves.toBe(false);
      expect(onFallback).toHaveBeenCalledWith('connection_lost');
      expect(captureExecutionContext).not.toHaveBeenCalled();
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'failClosed=true on %s rejects latch, host_unavailable, start_failed, connection_lost and lapsed lease with unavailable',
      async (platform) => {
        for (const outage of [
          'latched',
          'host_unavailable',
          'start_failed',
          'connection_lost',
          'lease_lapsed',
        ] as const) {
          const instruction = jest.fn(() =>
            outage === 'lease_lapsed'
              ? Promise.reject(
                  new CanopyClientError({
                    kind: 'not_found',
                    message: DAEMON_LEASE_REQUIRED_MESSAGE,
                    retry: { kind: 'never' },
                  }),
                )
              : Promise.resolve({}),
          );
          const { client } = makeDirectClient(instruction);
          const sessionError = new Error(outage);
          const session = jest.fn(() =>
            outage === 'host_unavailable' ||
            outage === 'start_failed' ||
            outage === 'connection_lost'
              ? Promise.reject(sessionError)
              : Promise.resolve(client),
          );
          const onFallback = jest.fn();
          const captureExecutionContext = jest.fn(() =>
            Promise.resolve('org:ctx-1'),
          );
          const route = createDaemonHookSettingsRoute({
            platform,
            failClosed: true,
            reachable: () => outage !== 'latched',
            session,
            unreachableReason: (error) =>
              error === sessionError &&
              (outage === 'host_unavailable' ||
                outage === 'start_failed' ||
                outage === 'connection_lost')
                ? outage
                : null,
            onFallback,
            captureExecutionContext,
          });
          const caught = await route
            .run(PARAMS)
            .then(() => null)
            .catch((error: unknown) => error);
          expect(caught).toBeInstanceOf(CanopyOperationError);
          if (!(caught instanceof CanopyOperationError)) {
            throw new Error('Expected CanopyOperationError');
          }
          expect(caught.payload).toMatchObject({
            kind: 'unavailable',
            details: { idempotencyKey: KEY, reason: outage },
            retry: { kind: 'same_idempotency_key' },
          });
          expect(caught.payload.code).toBeUndefined();
          expect(session).toHaveBeenCalledTimes(outage === 'latched' ? 0 : 1);
          expect(captureExecutionContext).toHaveBeenCalledTimes(
            outage === 'lease_lapsed' ? 1 : 0,
          );
          expect(instruction).toHaveBeenCalledTimes(
            outage === 'lease_lapsed' ? 1 : 0,
          );
          expect(onFallback.mock.calls).toEqual(
            outage === 'latched' || outage === 'lease_lapsed' ? [] : [[outage]],
          );
        }
      },
    );

    it('failClosed=true refuses a session aborted before or during captureExecutionContext with zero instruction send', async () => {
      // Already aborted on acquisition: no context capture, no send.
      const instructionA = jest.fn();
      const { client: clientA, signal: signalA } =
        makeDirectClient(instructionA);
      signalA.abort();
      const captureA = jest.fn(() => Promise.resolve('org:ctx-1'));
      const onFallbackA = jest.fn();
      const routeA = createDaemonHookSettingsRoute({
        platform: 'win32',
        failClosed: true,
        session: () => Promise.resolve(clientA),
        unreachableReason: () => null,
        onFallback: onFallbackA,
        captureExecutionContext: captureA,
      });
      await expect(routeA.run(PARAMS)).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: KEY, reason: 'connection_lost' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(captureA).not.toHaveBeenCalled();
      expect(instructionA).not.toHaveBeenCalled();
      expect(onFallbackA).toHaveBeenCalledWith('connection_lost');

      // Aborted while awaiting captureExecutionContext: refuses pre-send without may-have-completed.
      const instructionB = jest.fn();
      const { client: clientB, signal: signalB } =
        makeDirectClient(instructionB);
      const captureB = jest.fn(() => {
        signalB.abort();
        return Promise.resolve('org:ctx-1');
      });
      const onFallbackB = jest.fn();
      const routeB = createDaemonHookSettingsRoute({
        platform: 'darwin',
        failClosed: true,
        session: () => Promise.resolve(clientB),
        unreachableReason: () => null,
        onFallback: onFallbackB,
        captureExecutionContext: captureB,
      });
      const caught = await routeB
        .run(PARAMS)
        .then(() => null)
        .catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(CanopyOperationError);
      if (!(caught instanceof CanopyOperationError)) {
        throw new Error('Expected CanopyOperationError');
      }
      expect(caught.payload).toMatchObject({
        kind: 'unavailable',
        details: { idempotencyKey: KEY, reason: 'connection_lost' },
        retry: { kind: 'same_idempotency_key' },
      });
      expect(caught.payload.code).toBeUndefined();
      expect(captureB).toHaveBeenCalledTimes(1);
      expect(instructionB).not.toHaveBeenCalled();
      expect(onFallbackB).toHaveBeenCalledWith('connection_lost');
    });

    it('failClosed=true preserves unselected OS, unadvertised/non-peer daemon, unclassified session errors and post-send outcomes', async () => {
      const instruction = jest.fn();
      const captureExecutionContext = jest.fn(() => Promise.resolve(undefined));
      const onFallback = jest.fn();

      // Unselected OS stays in process without dialing.
      const session = jest.fn();
      const unselected = createDaemonHookSettingsRoute({
        platform: null,
        failClosed: true,
        reachable: () => false,
        session,
        unreachableReason: () => null,
        onFallback,
        captureExecutionContext,
      });
      await expect(unselected.run(PARAMS)).resolves.toBe(false);
      expect(session).not.toHaveBeenCalled();

      // Unadvertised hooks.update stays in process.
      const unadvertised = createDaemonHookSettingsRoute({
        platform: 'linux',
        failClosed: true,
        session: () =>
          Promise.resolve(
            makeDirectClient(instruction, { offered: false }).client,
          ),
        unreachableReason: () => null,
        onFallback,
        captureExecutionContext,
      });
      await expect(unadvertised.run(PARAMS)).resolves.toBe(false);

      // Attached non-peer daemon (lacks peer-only core.worktree.hooks.setPaused) stays in process.
      const nonPeer = createDaemonHookSettingsRoute({
        platform: 'win32',
        failClosed: true,
        session: () =>
          Promise.resolve(
            makeDirectClient(instruction, { peerOffered: false }).client,
          ),
        unreachableReason: () => null,
        onFallback,
        captureExecutionContext,
      });
      await expect(nonPeer.run(PARAMS)).resolves.toBe(false);
      expect(captureExecutionContext).not.toHaveBeenCalled();
      expect(instruction).not.toHaveBeenCalled();

      // Unclassified session error propagates unchanged without onFallback.
      const unexpected = new Error('unclassified-hook-settings-boom');
      const unclassified = createDaemonHookSettingsRoute({
        platform: 'linux',
        failClosed: true,
        session: () => Promise.reject(unexpected),
        unreachableReason: () => null,
        onFallback,
        captureExecutionContext,
      });
      await expect(unclassified.run(PARAMS)).rejects.toBe(unexpected);
      expect(onFallback).not.toHaveBeenCalled();

      // Post-send fenced lease reports may-have-completed with idempotencyKey only.
      const fencedInstruction = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: 'The client lease expired.',
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
      );
      const fenced = createDaemonHookSettingsRoute({
        platform: 'linux',
        failClosed: true,
        session: () =>
          Promise.resolve(makeDirectClient(fencedInstruction).client),
        unreachableReason: () => null,
        captureExecutionContext,
      });
      const fencedErr = await fenced
        .run(PARAMS)
        .catch((error: unknown) => error);
      expect(fencedErr).toBeInstanceOf(CanopyOperationError);
      if (!(fencedErr instanceof CanopyOperationError)) {
        throw new Error('Expected CanopyOperationError');
      }
      expect(fencedErr.payload).toMatchObject({
        kind: 'unavailable',
        details: { idempotencyKey: KEY },
        retry: { kind: 'same_idempotency_key' },
      });
      expect(fencedErr.payload.details).toEqual({ idempotencyKey: KEY });

      // Post-send typed refusal maps to ScriptHookSettingsRefusedError.
      const refusedInstruction = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            code: 'core.workspace.repositoryNotFound',
            message: 'Repo missing',
            details: { reason: 'not-found' },
            retry: { kind: 'never' },
          }),
        ),
      );
      const refusedRoute = createDaemonHookSettingsRoute({
        platform: 'linux',
        failClosed: true,
        session: () =>
          Promise.resolve(makeDirectClient(refusedInstruction).client),
        unreachableReason: () => null,
        captureExecutionContext,
      });
      await expect(refusedRoute.run(PARAMS)).rejects.toBeInstanceOf(
        ScriptHookSettingsRefusedError,
      );
    });
  });

  describe('production registration (registerDesktopDaemonHookSettingsRoute)', () => {
    const instruction = jest.fn();
    const connect = jest.fn();
    const noteFallback = jest.fn();
    const isLatched = jest.fn<boolean, []>();
    const captureContext = jest.fn<Promise<string | undefined>, []>();
    const localCommit = jest.fn();
    let offered = true;
    let peerOffered = true;
    let unregister: (() => void) | undefined;

    function registerForPlatform(
      platform: 'darwin' | 'linux' | 'win32' | 'unsupported',
    ): void {
      unregister?.();
      if (platform === 'unsupported') {
        jest.mocked(hostPlatformOperatingSystem).mockImplementationOnce(() => {
          throw new Error('Unsupported host');
        });
      } else {
        jest.mocked(hostPlatformOperatingSystem).mockReturnValueOnce(platform);
      }
      unregister = registerDesktopDaemonHookSettingsRoute();
    }

    beforeEach(() => {
      offered = true;
      peerOffered = true;
      instruction.mockReset().mockResolvedValue({});
      const signal = new AbortController().signal;
      connect.mockReset().mockResolvedValue({
        client: {
          instruction,
          signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              kind === 'operations' &&
              ((offered && name === 'core.workspace.hooks.update') ||
                (peerOffered && name === 'core.worktree.hooks.setPaused')),
          },
        },
      });
      noteFallback.mockClear();
      isLatched.mockReset().mockReturnValue(false);
      captureContext.mockReset().mockResolvedValue('org:ctx-prod');
      localCommit.mockReset().mockRejectedValue(new Error('local-write-ran'));

      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: WINDOW.authorityId,
          canonicalDataRoot: '/data',
        });
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockImplementation(jest.fn().mockReturnValue({ get: connect }));
      const health = getElectronDaemonHealth();
      jest.spyOn(health, 'isLatched').mockImplementation(isLatched);
      jest.spyOn(health, 'noteFallback').mockImplementation(noteFallback);
      jest
        .spyOn(health, 'setConsumerEnabled')
        .mockImplementation(() => undefined);
      jest
        .spyOn(backgroundExecutionContext, 'captureBackgroundExecutionContext')
        .mockImplementation(captureContext);
      jest
        .spyOn(w5CommitLogFileStore, 'withW5Commit')
        .mockImplementation(localCommit);
    });

    afterEach(() => {
      unregister?.();
      unregister = undefined;
      jest.restoreAllMocks();
      jest
        .mocked(hostPlatformOperatingSystem)
        .mockImplementation(
          jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
            .hostPlatformOperatingSystem,
        );
    });

    test.each(['darwin', 'linux', 'win32'] as const)(
      'updateWorkspaceHooks on %s fails closed on latched, host_unavailable, start_failed, connection_lost and lapsed lease with zero local write',
      async (platform) => {
        registerForPlatform(platform);

        for (const outage of [
          'latched',
          'host_unavailable',
          'start_failed',
          'connection_lost',
          'lease_lapsed',
        ] as const) {
          noteFallback.mockClear();
          captureContext.mockClear();
          localCommit.mockClear();
          connect.mockClear();
          instruction.mockClear();
          jest.mocked(daemonAccess.getElectronDaemonFilesContext).mockClear();
          isLatched.mockReturnValue(outage === 'latched');

          if (outage === 'host_unavailable') {
            jest
              .mocked(daemonAccess.getElectronDaemonFilesContext)
              .mockRejectedValueOnce(new Error('host unavailable'));
          } else if (
            outage === 'start_failed' ||
            outage === 'connection_lost'
          ) {
            connect.mockRejectedValueOnce(
              markUnreachable(new Error(outage), outage),
            );
          } else if (outage === 'lease_lapsed') {
            instruction.mockRejectedValueOnce(
              new CanopyClientError({
                kind: 'not_found',
                message: DAEMON_LEASE_REQUIRED_MESSAGE,
                retry: { kind: 'never' },
              }),
            );
          }

          const caught = await updateWorkspaceHooks(REQUEST, undefined, WINDOW)
            .then(() => null)
            .catch((error: unknown) => error);
          expect(caught).toBeInstanceOf(CanopyOperationError);
          if (!(caught instanceof CanopyOperationError)) {
            throw new Error('Expected CanopyOperationError');
          }
          expect(caught.payload).toMatchObject({
            kind: 'unavailable',
            details: { idempotencyKey: KEY, reason: outage },
            retry: { kind: 'same_idempotency_key' },
          });
          expect(caught.payload.code).toBeUndefined();
          expect(
            daemonAccess.getElectronDaemonFilesContext,
          ).toHaveBeenCalledTimes(outage === 'latched' ? 0 : 1);
          expect(connect).toHaveBeenCalledTimes(
            outage === 'latched' || outage === 'host_unavailable' ? 0 : 1,
          );
          expect(captureContext).toHaveBeenCalledTimes(
            outage === 'lease_lapsed' ? 1 : 0,
          );
          expect(instruction).toHaveBeenCalledTimes(
            outage === 'lease_lapsed' ? 1 : 0,
          );
          expect(noteFallback.mock.calls).toEqual(
            outage === 'latched' || outage === 'lease_lapsed'
              ? []
              : [['workspace_hook_settings', outage]],
          );
          expect(localCommit).not.toHaveBeenCalled();
        }
      },
    );

    test('preserves RC bridge, non-window callers, unselected OS, non-peer daemon and healthy/post-send saves', async () => {
      registerForPlatform('linux');
      isLatched.mockReturnValue(true);

      const remote = remoteBridgeCaller(
        { controllerDeviceId: 'phone', bridgeId: 7 },
        WINDOW.grants,
      );
      for (const caller of [
        undefined,
        remote,
        { ...WINDOW, interfaceKind: 'portal' as const },
        {
          ...WINDOW,
          interfaceKind: 'mcp' as const,
          clientInstanceId: 'agent-action:chat',
        },
      ]) {
        await expect(routeWorkspaceHooksUpdate(REQUEST, caller)).resolves.toBe(
          false,
        );
      }
      for (const reservedId of MUTATION_FENCE_RESERVED_WORKSPACE_IDS) {
        await expect(
          routeWorkspaceHooksUpdate(
            { ...REQUEST, workspaceId: reservedId },
            WINDOW,
          ),
        ).resolves.toBe(false);
      }
      expect(daemonAccess.getElectronDaemonFilesContext).not.toHaveBeenCalled();

      // Unselected OS stays in process with zero daemon contact.
      registerForPlatform('unsupported');
      await expect(routeWorkspaceHooksUpdate(REQUEST, WINDOW)).resolves.toBe(
        false,
      );
      expect(daemonAccess.getElectronDaemonFilesContext).not.toHaveBeenCalled();

      // Attached non-peer daemon stays in process with no send.
      registerForPlatform('win32');
      isLatched.mockReturnValue(false);
      peerOffered = false;
      await expect(routeWorkspaceHooksUpdate(REQUEST, WINDOW)).resolves.toBe(
        false,
      );
      expect(instruction).not.toHaveBeenCalled();

      // Healthy daemon save sends once with captured hookExecutionContext and zero local write.
      peerOffered = true;
      await expect(
        updateWorkspaceHooks(REQUEST, undefined, WINDOW),
      ).resolves.toBeUndefined();
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction).toHaveBeenCalledWith(
        'core.workspace.hooks.update',
        expect.objectContaining({
          workspaceId: WORKSPACE_ID,
          _meta: {
            idempotencyKey: KEY,
            hookExecutionContext: 'org:ctx-prod',
          },
        }),
        expect.anything(),
      );
      expect(localCommit).not.toHaveBeenCalled();

      // Post-send lost answer refuses as may-have-completed with zero local write.
      instruction.mockRejectedValueOnce(new Error('socket closed'));
      await expect(
        updateWorkspaceHooks(REQUEST, undefined, WINDOW),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: KEY },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(localCommit).not.toHaveBeenCalled();

      // Pre-send session abort during captureBackgroundExecutionContext refuses with zero send and zero local write.
      instruction.mockClear();
      noteFallback.mockClear();
      const abortController = new AbortController();
      connect.mockResolvedValueOnce({
        client: {
          instruction,
          signal: abortController.signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              kind === 'operations' &&
              (name === 'core.workspace.hooks.update' ||
                name === 'core.worktree.hooks.setPaused'),
          },
        },
      });
      captureContext.mockImplementationOnce(() => {
        abortController.abort();
        return Promise.resolve('org:ctx-aborted');
      });
      await expect(
        updateWorkspaceHooks(REQUEST, undefined, WINDOW),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: KEY, reason: 'connection_lost' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(instruction).not.toHaveBeenCalled();
      expect(noteFallback).toHaveBeenCalledWith(
        'workspace_hook_settings',
        'connection_lost',
      );
      expect(localCommit).not.toHaveBeenCalled();
    });
  });
});

describe('worktree hook pauses fail closed on pre-send daemon outage (CAN-9913)', () => {
  const WORKSPACE_ID = 'hook-pause-fail-closed-ws';
  const WORKTREE_ID = 'wt-hook-pause-1';
  const KEY = 'can9913-hook-pause-key';
  const PAUSE_CHANGE = {
    kind: 'pause' as const,
    hookKeys: ['onWorktreeCreate:h-1'],
  };
  const PARAMS = {
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    change: PAUSE_CHANGE,
    _meta: { idempotencyKey: KEY },
  };
  const REQUEST: WorktreeHooksSetPausedRequest = {
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    change: PAUSE_CHANGE,
    source: 'desktop',
    idempotencyKey: KEY,
  };
  const DAEMON_OUTCOME = {
    worktree: {
      id: WORKTREE_ID,
      branchName: 'feature/hooks',
      createdAt: '2026-12-16T00:00:00.000Z',
      pausedHookKeys: ['onWorktreeCreate:h-1'],
    },
    pausedHookKeys: ['onWorktreeCreate:h-1'],
    changed: true,
  };
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:23',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.worktree.write'],
  };

  function makeDirectClient(
    instruction: jest.Mock,
    offered = true,
  ): { client: DaemonHookPauseClient; signal: AbortController } {
    const signal = new AbortController();
    const client = {
      instruction,
      signal: signal.signal,
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' &&
          offered &&
          name === 'core.worktree.hooks.setPaused',
      },
    } as unknown as DaemonHookPauseClient;
    return { client, signal };
  }

  describe('direct route (createDaemonHookPauseRoute)', () => {
    it('keeps win32 selected and preserves default failClosed=false fallback for pre-send outages', async () => {
      expect(DAEMON_HOOK_PAUSE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const session = jest.fn(() => Promise.reject(new Error('unreachable')));
      const onFallback = jest.fn();
      const afterWrite = jest.fn(() => Promise.resolve());
      const latchedRoute = createDaemonHookPauseRoute({
        platform: 'linux',
        reachable: () => false,
        session,
        unreachableReason: () => 'connection_lost',
        onFallback,
        afterWrite,
      });
      await expect(latchedRoute.run(PARAMS)).resolves.toBeUndefined();
      expect(session).not.toHaveBeenCalled();

      const unreachableRoute = createDaemonHookPauseRoute({
        platform: 'linux',
        session,
        unreachableReason: () => 'connection_lost',
        onFallback,
        afterWrite,
      });
      await expect(unreachableRoute.run(PARAMS)).resolves.toBeUndefined();
      expect(onFallback).toHaveBeenCalledWith('connection_lost');
      expect(afterWrite).not.toHaveBeenCalled();
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'failClosed=true on %s rejects latch, host_unavailable, start_failed, connection_lost, pre-send abort and lapsed lease with unavailable and zero afterWrite',
      async (platform) => {
        for (const outage of [
          'latched',
          'host_unavailable',
          'start_failed',
          'connection_lost',
          'aborted_pre_send',
          'lease_lapsed',
        ] as const) {
          const instruction = jest.fn(() =>
            outage === 'lease_lapsed'
              ? Promise.reject(
                  new CanopyClientError({
                    kind: 'not_found',
                    message: DAEMON_LEASE_REQUIRED_MESSAGE,
                    retry: { kind: 'never' },
                  }),
                )
              : Promise.resolve(DAEMON_OUTCOME),
          );
          const { client, signal } = makeDirectClient(instruction);
          if (outage === 'aborted_pre_send') signal.abort();
          const sessionError = new Error(outage);
          const session = jest.fn(() =>
            outage === 'host_unavailable' ||
            outage === 'start_failed' ||
            outage === 'connection_lost'
              ? Promise.reject(sessionError)
              : Promise.resolve(client),
          );
          const onFallback = jest.fn();
          const afterWrite = jest.fn(() => Promise.resolve());
          const route = createDaemonHookPauseRoute({
            platform,
            failClosed: true,
            reachable: () => outage !== 'latched',
            session,
            unreachableReason: (error) =>
              error === sessionError &&
              (outage === 'host_unavailable' ||
                outage === 'start_failed' ||
                outage === 'connection_lost')
                ? outage
                : null,
            onFallback,
            afterWrite,
          });
          const caught = await route
            .run(PARAMS)
            .then(() => null)
            .catch((error: unknown) => error);
          expect(caught).toBeInstanceOf(CanopyOperationError);
          if (!(caught instanceof CanopyOperationError)) {
            throw new Error('Expected CanopyOperationError');
          }
          const expectedReason =
            outage === 'aborted_pre_send' ? 'connection_lost' : outage;
          expect(caught.payload).toMatchObject({
            kind: 'unavailable',
            details: { idempotencyKey: KEY, reason: expectedReason },
            retry: { kind: 'same_idempotency_key' },
          });
          expect(caught.payload.code).toBeUndefined();
          expect(session).toHaveBeenCalledTimes(outage === 'latched' ? 0 : 1);
          expect(instruction).toHaveBeenCalledTimes(
            outage === 'lease_lapsed' ? 1 : 0,
          );
          expect(onFallback.mock.calls).toEqual(
            outage === 'latched' || outage === 'lease_lapsed'
              ? []
              : [[expectedReason]],
          );
          expect(afterWrite).not.toHaveBeenCalled();
        }
      },
    );

    it('failClosed=true preserves unselected OS, unadvertised op, unclassified session errors and post-send outcomes', async () => {
      const instruction = jest.fn();
      const { client } = makeDirectClient(instruction, false);
      const session = jest.fn(() => Promise.resolve(client));
      const afterWrite = jest.fn(() => Promise.resolve());
      const onFallback = jest.fn();

      // Unselected OS stays in process without dialing.
      const unselected = createDaemonHookPauseRoute({
        platform: null,
        failClosed: true,
        reachable: () => false,
        session,
        unreachableReason: () => null,
        onFallback,
        afterWrite,
      });
      await expect(unselected.run(PARAMS)).resolves.toBeUndefined();
      expect(session).not.toHaveBeenCalled();

      // Unadvertised op stays in process without sending or running afterWrite.
      const unadvertised = createDaemonHookPauseRoute({
        platform: 'win32',
        failClosed: true,
        session,
        unreachableReason: () => null,
        onFallback,
        afterWrite,
      });
      await expect(unadvertised.run(PARAMS)).resolves.toBeUndefined();
      expect(instruction).not.toHaveBeenCalled();
      expect(afterWrite).not.toHaveBeenCalled();

      // Unclassified session error propagates unchanged without onFallback or afterWrite.
      const unexpected = new Error('unclassified-hook-pause-boom');
      const unclassified = createDaemonHookPauseRoute({
        platform: 'linux',
        failClosed: true,
        session: () => Promise.reject(unexpected),
        unreachableReason: () => null,
        onFallback,
        afterWrite,
      });
      await expect(unclassified.run(PARAMS)).rejects.toBe(unexpected);
      expect(onFallback).not.toHaveBeenCalled();
      expect(afterWrite).not.toHaveBeenCalled();

      // Post-send fenced lease runs afterWrite and reports may-have-completed.
      const fencedInstruction = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            message: 'The client lease expired.',
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
      );
      const fenced = createDaemonHookPauseRoute({
        platform: 'linux',
        failClosed: true,
        session: () =>
          Promise.resolve(makeDirectClient(fencedInstruction).client),
        unreachableReason: () => null,
        afterWrite,
      });
      const fencedErr = await fenced
        .run(PARAMS)
        .catch((error: unknown) => error);
      expect(fencedErr).toBeInstanceOf(CanopyOperationError);
      if (!(fencedErr instanceof CanopyOperationError)) {
        throw new Error('Expected CanopyOperationError');
      }
      expect(fencedErr.payload).toMatchObject({
        kind: 'unavailable',
        details: { idempotencyKey: KEY },
        retry: { kind: 'same_idempotency_key' },
      });
      expect(fencedErr.payload.details).toEqual({ idempotencyKey: KEY });
      expect(afterWrite).toHaveBeenCalledWith(WORKSPACE_ID);

      // Post-send typed refusal maps to ScriptHookSettingsRefusedError without afterWrite.
      afterWrite.mockClear();
      const refusedInstruction = jest.fn(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'not_found',
            code: 'core.worktree.notFound',
            message: 'Worktree missing',
            details: { reason: 'not-found' },
            retry: { kind: 'never' },
          }),
        ),
      );
      const refusedRoute = createDaemonHookPauseRoute({
        platform: 'linux',
        failClosed: true,
        session: () =>
          Promise.resolve(makeDirectClient(refusedInstruction).client),
        unreachableReason: () => null,
        afterWrite,
      });
      await expect(refusedRoute.run(PARAMS)).rejects.toBeInstanceOf(
        ScriptHookSettingsRefusedError,
      );
      expect(afterWrite).not.toHaveBeenCalled();
    });
  });

  describe('production registration (registerDesktopDaemonHookPauseRoute)', () => {
    const instruction = jest.fn();
    const connect = jest.fn();
    const noteFallback = jest.fn();
    const isLatched = jest.fn<boolean, []>();
    const afterWriteEffects = jest.fn(() => Promise.resolve());
    const localCommit = jest.fn();
    const localWorktreesUpdate = jest.fn();
    let offered = true;
    let unregister: (() => void) | undefined;

    function registerForPlatform(
      platform: 'darwin' | 'linux' | 'win32' | 'unsupported',
    ): void {
      unregister?.();
      if (platform === 'unsupported') {
        jest.mocked(hostPlatformOperatingSystem).mockImplementationOnce(() => {
          throw new Error('Unsupported host');
        });
      } else {
        jest.mocked(hostPlatformOperatingSystem).mockReturnValueOnce(platform);
      }
      unregister = registerDesktopDaemonHookPauseRoute();
    }

    beforeEach(() => {
      offered = true;
      instruction.mockReset().mockResolvedValue(DAEMON_OUTCOME);
      const signal = new AbortController().signal;
      connect.mockReset().mockResolvedValue({
        client: {
          instruction,
          signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              kind === 'operations' &&
              offered &&
              name === 'core.worktree.hooks.setPaused',
          },
        },
      });
      noteFallback.mockClear();
      isLatched.mockReset().mockReturnValue(false);
      afterWriteEffects.mockReset().mockResolvedValue(undefined);
      localCommit.mockReset().mockRejectedValue(new Error('local-write-ran'));
      localWorktreesUpdate
        .mockReset()
        .mockRejectedValue(new Error('local-worktrees-update-ran'));

      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: WINDOW.authorityId,
          canonicalDataRoot: '/data',
        });
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockImplementation(jest.fn().mockReturnValue({ get: connect }));
      const health = getElectronDaemonHealth();
      jest.spyOn(health, 'isLatched').mockImplementation(isLatched);
      jest.spyOn(health, 'noteFallback').mockImplementation(noteFallback);
      jest
        .spyOn(health, 'setConsumerEnabled')
        .mockImplementation(() => undefined);
      jest
        .spyOn(
          worktreeListAfterWriteEffects,
          'runWorktreeListAfterWriteEffects',
        )
        .mockImplementation(afterWriteEffects);
      jest
        .spyOn(w5CommitLogFileStore, 'withW5Commit')
        .mockImplementation(localCommit);
      jest
        .spyOn(workspacePersistence, 'updateWorkspaceWorktrees')
        .mockImplementation(localWorktreesUpdate);
    });

    afterEach(() => {
      unregister?.();
      unregister = undefined;
      jest.restoreAllMocks();
      jest
        .mocked(hostPlatformOperatingSystem)
        .mockImplementation(
          jest.requireActual<typeof CorePlatform>('@canopy/core-platform')
            .hostPlatformOperatingSystem,
        );
    });

    test.each(['darwin', 'linux', 'win32'] as const)(
      'setWorktreeHooksPaused on %s fails closed on latched, host_unavailable, start_failed, connection_lost and lapsed lease with zero local write and no afterWrite',
      async (platform) => {
        registerForPlatform(platform);

        for (const outage of [
          'latched',
          'host_unavailable',
          'start_failed',
          'connection_lost',
          'lease_lapsed',
        ] as const) {
          noteFallback.mockClear();
          afterWriteEffects.mockClear();
          localCommit.mockClear();
          localWorktreesUpdate.mockClear();
          connect.mockClear();
          instruction.mockClear();
          jest.mocked(daemonAccess.getElectronDaemonFilesContext).mockClear();
          isLatched.mockReturnValue(outage === 'latched');

          if (outage === 'host_unavailable') {
            jest
              .mocked(daemonAccess.getElectronDaemonFilesContext)
              .mockRejectedValueOnce(new Error('host unavailable'));
          } else if (
            outage === 'start_failed' ||
            outage === 'connection_lost'
          ) {
            connect.mockRejectedValueOnce(
              markUnreachable(new Error(outage), outage),
            );
          } else if (outage === 'lease_lapsed') {
            instruction.mockRejectedValueOnce(
              new CanopyClientError({
                kind: 'not_found',
                message: DAEMON_LEASE_REQUIRED_MESSAGE,
                retry: { kind: 'never' },
              }),
            );
          }

          const caught = await setWorktreeHooksPaused(
            REQUEST,
            undefined,
            WINDOW,
          )
            .then(() => null)
            .catch((error: unknown) => error);
          expect(caught).toBeInstanceOf(CanopyOperationError);
          if (!(caught instanceof CanopyOperationError)) {
            throw new Error('Expected CanopyOperationError');
          }
          expect(caught.payload).toMatchObject({
            kind: 'unavailable',
            details: { idempotencyKey: KEY, reason: outage },
            retry: { kind: 'same_idempotency_key' },
          });
          expect(caught.payload.code).toBeUndefined();
          expect(
            daemonAccess.getElectronDaemonFilesContext,
          ).toHaveBeenCalledTimes(outage === 'latched' ? 0 : 1);
          expect(connect).toHaveBeenCalledTimes(
            outage === 'latched' || outage === 'host_unavailable' ? 0 : 1,
          );
          expect(instruction).toHaveBeenCalledTimes(
            outage === 'lease_lapsed' ? 1 : 0,
          );
          expect(noteFallback.mock.calls).toEqual(
            outage === 'latched' || outage === 'lease_lapsed'
              ? []
              : [['worktree_hook_pauses', outage]],
          );
          expect(afterWriteEffects).not.toHaveBeenCalled();
          expect(localCommit).not.toHaveBeenCalled();
          expect(localWorktreesUpdate).not.toHaveBeenCalled();
        }
      },
    );

    test('preserves RC bridge, non-window callers via shared window guard, unselected OS, unadvertised daemon and healthy/post-send pauses', async () => {
      registerForPlatform('linux');
      isLatched.mockReturnValue(true);

      const remote = remoteBridgeCaller(
        { controllerDeviceId: 'phone', bridgeId: 7 },
        WINDOW.grants,
      );
      for (const caller of [
        undefined,
        remote,
        { ...WINDOW, interfaceKind: 'portal' as const },
        {
          ...WINDOW,
          interfaceKind: 'mcp' as const,
          clientInstanceId: 'agent-action:chat',
        },
        { ...WINDOW, principalId: 'renderer-window' },
        { ...WINDOW, authorityId: 'remote-authority' },
      ]) {
        await expect(
          routeWorktreeHookPause(REQUEST, caller),
        ).resolves.toBeUndefined();
      }
      for (const reservedId of MUTATION_FENCE_RESERVED_WORKSPACE_IDS) {
        await expect(
          routeWorktreeHookPause(
            { ...REQUEST, workspaceId: reservedId },
            WINDOW,
          ),
        ).resolves.toBeUndefined();
      }
      expect(daemonAccess.getElectronDaemonFilesContext).not.toHaveBeenCalled();

      // Unselected OS stays in process with zero daemon contact.
      registerForPlatform('unsupported');
      await expect(
        routeWorktreeHookPause(REQUEST, WINDOW),
      ).resolves.toBeUndefined();
      expect(daemonAccess.getElectronDaemonFilesContext).not.toHaveBeenCalled();

      // Unadvertised daemon stays in process with no send and no afterWrite.
      registerForPlatform('win32');
      isLatched.mockReturnValue(false);
      offered = false;
      await expect(
        routeWorktreeHookPause(REQUEST, WINDOW),
      ).resolves.toBeUndefined();
      expect(instruction).not.toHaveBeenCalled();
      expect(afterWriteEffects).not.toHaveBeenCalled();

      // Healthy daemon pause sends once, runs list effects, and runs zero local write.
      offered = true;
      const result = await setWorktreeHooksPaused(REQUEST, undefined, WINDOW);
      expect(result.changed).toBe(true);
      expect(result.pausedHookKeys).toEqual(['onWorktreeCreate:h-1']);
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(afterWriteEffects).toHaveBeenCalledWith(WORKSPACE_ID, [], []);
      expect(localCommit).not.toHaveBeenCalled();
      expect(localWorktreesUpdate).not.toHaveBeenCalled();

      // Post-send lost answer runs list effects, refuses as may-have-completed, and runs zero local write.
      afterWriteEffects.mockClear();
      instruction.mockRejectedValueOnce(new Error('socket closed'));
      await expect(
        setWorktreeHooksPaused(REQUEST, undefined, WINDOW),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: KEY },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(afterWriteEffects).toHaveBeenCalledWith(WORKSPACE_ID, [], []);
      expect(localCommit).not.toHaveBeenCalled();
      expect(localWorktreesUpdate).not.toHaveBeenCalled();

      // Pre-send aborted session refuses as connection_lost with zero send, zero afterWrite and zero local write.
      instruction.mockClear();
      afterWriteEffects.mockClear();
      noteFallback.mockClear();
      const abortController = new AbortController();
      abortController.abort();
      connect.mockResolvedValueOnce({
        client: {
          instruction,
          signal: abortController.signal,
          manifest: {
            has: (kind: string, name: string): boolean =>
              kind === 'operations' && name === 'core.worktree.hooks.setPaused',
          },
        },
      });
      await expect(
        setWorktreeHooksPaused(REQUEST, undefined, WINDOW),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: KEY, reason: 'connection_lost' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(instruction).not.toHaveBeenCalled();
      expect(noteFallback).toHaveBeenCalledWith(
        'worktree_hook_pauses',
        'connection_lost',
      );
      expect(afterWriteEffects).not.toHaveBeenCalled();
      expect(localCommit).not.toHaveBeenCalled();
      expect(localWorktreesUpdate).not.toHaveBeenCalled();
    });
  });
});

// CAN-9912 L6: Cowork (chat project) desktop daemon route suite.
registerCoworkChatProjectRouteSuite();
registerDaemonWorktreeRecoveryRouteSuite();

describe('core.worktree.recovery.list desktop adapter', () => {
  const operationId = randomUUID();
  const workspaceId = 'ws-1';
  const revision = 'a'.repeat(64);

  function evidence(version?: string): WorktreeRecoveryDescription {
    const entry = unavailableWorktreeRecovery(
      { workspaceId, worktreeId: 'wt-1', createdAt: null },
      { intent: 'archive', expectedCreatedAt: null, operationId },
    );
    entry.evidence = {
      kind: 'journal',
      operation: 'worktree-archive',
      operationId,
      attribution: 'subject',
    };
    if (version)
      entry.diagnosis = {
        operationId,
        revision: version,
        copies: 1,
        slot: 'same-operation',
        rawState: 'active',
        verdict: 'refused',
        check: 'operation-owned',
      };
    return entry;
  }

  function setup(): {
    daemon: jest.SpiedFunction<
      typeof recoveryClient.listWorktreeRecoveryInDaemon
    >;
    running: jest.SpiedFunction<
      typeof destructiveRecovery.inFlightDestructiveOperationIds
    >;
    local: jest.SpiedFunction<typeof recoveryReview.listWorktreeRecovery>;
    query: (id?: string) => Promise<WorktreeRecoveryListResult>;
  } {
    // Exercise the adapter installed by createDesktopRuntime, including its
    // actual dispatcher, read grant, and wire schemas.
    const runtime = createDesktopRuntime();
    const daemon = jest
      .spyOn(recoveryClient, 'listWorktreeRecoveryInDaemon')
      .mockResolvedValue({
        entries: [evidence(revision)],
        check: 'ok',
        resolutions: [],
      });
    const running = jest
      .spyOn(destructiveRecovery, 'inFlightDestructiveOperationIds')
      .mockReturnValue(new Set<string>());
    const local = jest
      .spyOn(recoveryReview, 'listWorktreeRecovery')
      .mockResolvedValue({ entries: [], check: 'ok' });
    const query = (id?: string): Promise<WorktreeRecoveryListResult> =>
      runtime.query(
        'core.worktree.recovery.list',
        { workspaceId, ...(id && { operationId: id }) },
        { caller },
      );
    return { daemon, running, local, query };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([revision, 'b'.repeat(64)])(
    'shows the complete live review at revision %s',
    async (reviewRevision) => {
      const { daemon, local, query } = setup();
      const reviewed = evidence(reviewRevision);
      if (!reviewed.diagnosis) throw new Error('Expected a live diagnosis');
      reviewed.code = 'external.worktree_recovery_retryable';
      reviewed.actions.retry = { eligible: true };
      reviewed.diagnosis.verdict = 'retry';
      reviewed.diagnosis.check = 'existing-retry-admission';
      local.mockResolvedValue({ entries: [reviewed], check: 'ok' });
      await expect(query()).resolves.toEqual({
        entries: [reviewed],
        check: 'ok',
        resolutions: [],
      });
      expect(daemon).toHaveBeenCalledWith({ workspaceId });
    },
  );

  it.each(['before', 'after'])(
    'hides an archive running %s the read unless explicitly named',
    async (when) => {
      const { running, local, query } = setup();
      const entry = evidence(revision);
      local.mockResolvedValue({ entries: [entry], check: 'ok' });
      const active = new Set([operationId]);
      running
        .mockReturnValueOnce(when === 'before' ? active : new Set<string>())
        .mockReturnValueOnce(when === 'after' ? active : new Set<string>())
        .mockReturnValue(active);
      await expect(query()).resolves.toMatchObject({ entries: [] });
      await expect(query(operationId)).resolves.toMatchObject({
        entries: [entry],
      });
    },
  );

  it('keeps undiagnosed evidence visible without granting actions or masking an unreadable journal', async () => {
    const { daemon, query } = setup();
    const undiagnosed = evidence();
    undiagnosed.actions.retry = { eligible: true };
    daemon.mockResolvedValue({
      entries: [undiagnosed],
      check: 'journal-evidence-unreadable',
    });
    await expect(query()).resolves.toEqual({
      entries: [evidence()],
      check: 'journal-evidence-unreadable',
    });
  });

  it('retains the evidence but disables offers when the local review disappears', async () => {
    const { daemon, query } = setup();
    const stale = evidence(revision);
    stale.actions.setAside = { eligible: true };
    daemon.mockResolvedValue({ entries: [stale], check: 'ok' });
    await expect(query()).resolves.toEqual({
      entries: [evidence(revision)],
      check: 'ok',
    });
  });

  it('refuses unavailable and unadvertised reads without falling back to local enumeration', async () => {
    const { daemon, local, query } = setup();
    daemon.mockResolvedValueOnce(null);
    await expect(query()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true);
    daemon.mockRestore();
    await expect(query()).rejects.toMatchObject({
      payload: { kind: 'unavailable' },
    });
    expect(local).not.toHaveBeenCalled();
  });
});
