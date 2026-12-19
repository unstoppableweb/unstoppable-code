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
import { createCanopyDispatcher } from '@canopy/core-runtime';
import { CoworkFolderMissingError } from '@canopy/core-runtime/node/workspace/cowork-folder';
import { createCoreWorkspaceItemsDaemonModule } from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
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
  promoteStagedCoworkAttachment,
  writeStagedOrPromotedAttachment,
} from '../../lib/standalone-workspace-files';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
  resetWorkspaceRegistry,
} from '../../lib/workspace-registry';
import { createCoreWorkspaceItemsAdapter } from '../core-workspace-items-adapter';
import {
  COWORK_ATTACHMENTS_CAPABILITY_OPERATION,
  createDaemonWorkspaceItemsRoute,
  hasCoworkAttachmentIoCapability,
  hasCoworkRollbackPromotedCapability,
  type DaemonWorkspaceItemsClient,
  type DaemonWorkspaceItemsRoute,
} from '../daemon-workspace-items-route';
import { preserveRuntimeCauseError } from '../runtime-cause-error';
import { deriveDesktopIpcCaller } from '../desktop-ipc-caller';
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
  type CanopyCallerDescriptor,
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
    readonly onCall?: (operation: string) => void;
    readonly advertiseRollback?: boolean;
    readonly omitManifest?: boolean;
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
    },
  });
  const daemonDispatcher = createCanopyDispatcher({
    profile: 'core+worker',
    definitions: mod.definitions,
    handlers: mod.handlers,
  });
  const advertiseRollback = options?.advertiseRollback ?? true;
  const toClientError = (error: unknown): never => {
    if (error instanceof CanopyOperationError) {
      throw new CanopyClientError(error.payload);
    }
    throw error;
  };
  return createDaemonWorkspaceItemsRoute({
    failClosed: true,
    platform: () => 'darwin',
    isLatched: () => false,
    setConsumerEnabled: () => undefined,
    getFilesContext: () => Promise.resolve({ authorityId: 'test-authority' }),
    getSession: (sessionCaller) => {
      const controller = new AbortController();
      const client: DaemonWorkspaceItemsClient = {
        signal: controller.signal,
        ...(options?.omitManifest
          ? {}
          : {
              manifest: {
                has: (kind, name) =>
                  kind === 'operations' &&
                  (name === 'core.workspace.context.get' ||
                    (advertiseRollback &&
                      name === COWORK_ATTACHMENTS_CAPABILITY_OPERATION)),
              },
            }),
        query: (async (name: string, params: unknown) => {
          options?.onCall?.(name);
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
          callOptions?: { metadata?: { idempotencyKey?: string } },
        ) => {
          options?.onCall?.(name);
          try {
            return await daemonDispatcher.instruction(name as never, params, {
              caller: sessionCaller,
              ...(callOptions?.metadata
                ? { metadata: callOptions.metadata }
                : {}),
            });
          } catch (error) {
            return toClientError(error);
          }
        }) as DaemonWorkspaceItemsClient['instruction'],
        openStream: () =>
          Promise.reject(new Error('Streams not expected in unit test')),
      };
      return Promise.resolve({
        signal: controller.signal,
        client,
        lease: { register: () => () => undefined },
      });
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
    const adapter = createCoreWorkspaceItemsAdapter();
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
    const daemonCalls: string[] = [];
    const daemonRoute = createInMemoryCoworkRollbackRoute(appDataDir, {
      onCall: (op) => daemonCalls.push(op),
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

    // 5. Electron main's retained Cowork attachment mutations (deleteAttachment,
    // promoteStagedCoworkAttachment) and core-daemon's rollbackPromoted share the
    // exact same cross-process canonical store lockfile so rollback never unlinks
    // a concurrently installed replacement.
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
    await writeFile(replacementSource, 'electron-replacement-bytes-v2');

    // Verify real cross-process lockfile exclusion: spawn a separate Node process
    // holding the canonical store lockfile under `<appDataDir>/.cowork-attachment-locks/`
    // (a distinct PID, so in-process mutexes cannot satisfy exclusion). Both
    // Electron main's deleteAttachment + promoteStagedCoworkAttachment AND
    // core-daemon's rollbackPromotedAttachments must wait on the on-disk lockfile
    // and rollback must preserve the replacement installed before release.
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

    const events: string[] = [];
    const holder = await spawnLockHolder();
    try {
      // Launch BOTH Electron main's delete+promote AND daemon's rollback while the
      // separate OS process holds the on-disk lockfile.
      const electronDeleteAndPromote = (async (): Promise<void> => {
        await deleteAttachment(managedId, 'race.pdf');
        events.push('electron:deleted');
        await promoteStagedCoworkAttachment(managedId, replacementSource);
        events.push('electron:promoted');
      })();
      await new Promise((resolveTick) => setTimeout(resolveTick, 60));
      expect(events).toEqual([]);

      await holder.release();
      await electronDeleteAndPromote;
      expect(events).toEqual(['electron:deleted', 'electron:promoted']);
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
        'electron-replacement-bytes-v2',
      );
    } finally {
      holder2.kill();
    }

    // CAN-9912 S1 closer fix 4a: a retained Electron writer is bound to the
    // folder whose lock it holds. A project rebound to another folder while
    // the write waits for the lock is refused, and nothing is written into
    // the new folder under the old folder's lock.
    const reboundRoot = join(base, 'rebound-cowork-folder');
    await mkdir(reboundRoot, { recursive: true });
    const holder3 = await spawnLockHolder();
    try {
      const promoted = promoteStagedCoworkAttachment(
        managedId,
        replacementSource,
      ).then(
        () => 'written',
        (error: unknown) => error,
      );
      await new Promise((resolveTick) => setTimeout(resolveTick, 60));
      publishWorkspaceRegistry(
        beginWorkspaceRegistryRead(getWorkspacesRootDir()),
        new Map([
          [projectId, 'cowork'],
          [managedId, 'cowork'],
        ]),
        new Map<string, string | null>([
          [projectId, missingProject],
          [managedId, reboundRoot],
        ]),
        { completeIndex: true },
      );
      await holder3.release();
      const outcome = await promoted;
      expect(outcome).toBeInstanceOf(Error);
      expect(String(outcome)).toMatch(/changed while waiting/);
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
