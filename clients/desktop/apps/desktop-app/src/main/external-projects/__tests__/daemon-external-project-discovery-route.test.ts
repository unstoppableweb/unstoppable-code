import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import * as hostPlatform from '@canopy/core-platform/host-platform';
import type { CoreWorkspaceExternalProjectDiscoveryScanResult } from '@canopy/protocol/canopy-core';

const mockDaemon = {
  latched: false,
  served: true,
  connect: jest.fn<Promise<unknown>, [unknown]>(),
  query: jest.fn<Promise<unknown>, [string, unknown]>(),
  markScan: jest.fn<Promise<void>, [string]>(),
  refreshProfile: jest.fn<Promise<void>, [() => Promise<unknown>]>(),
};
const mockProjects = {
  items: jest.fn<Promise<unknown[]>, []>(),
  config: jest.fn<Promise<unknown>, [string]>(),
};

jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonFilesContext: (): Promise<unknown> =>
    Promise.resolve({ authorityId: 'authority' }),
  getElectronDaemonConnections: (): unknown => ({
    get: (caller: unknown): Promise<unknown> => mockDaemon.connect(caller),
  }),
}));
jest.mock('../../canopy-runtime/electron-daemon-health', () => ({
  getElectronDaemonHealth: (): unknown => ({
    isLatched: (): boolean => mockDaemon.latched,
  }),
}));
jest.mock('../ledger', () => ({
  markExternalProjectScan: (at: string): Promise<void> =>
    mockDaemon.markScan(at),
}));
jest.mock('../../memory/local/chat-history-profile-refresh', () => ({
  requestChatHistoryProfileRefresh: (
    source: () => Promise<unknown>,
  ): Promise<void> => mockDaemon.refreshProfile(source),
}));
jest.mock('../../plugins/plugin-service', () => ({
  loadMarketplacesCacheOnly: (): Promise<unknown> =>
    Promise.resolve({ success: false }),
}));
jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFile: (): Promise<unknown> => Promise.resolve({}),
}));
jest.mock('../../lib/workspace-persistence', () => ({
  readWorkspaceConfigDetailed: (id: string): Promise<unknown> =>
    mockProjects.config(id),
}));
jest.mock('../workspace-reads', () => ({
  readSidebarItemsViaRuntime: (): Promise<unknown[]> => mockProjects.items(),
}));

import {
  discoverExternalProjects,
  getCachedExternalProjectScan,
} from '../discovery';

const SCAN = 'core.workspace.externalProjectDiscovery.scan';

function found(
  history: CoreWorkspaceExternalProjectDiscoveryScanResult['history'],
): CoreWorkspaceExternalProjectDiscoveryScanResult {
  return {
    scannedAt: '2026-12-01T10:00:00.000Z',
    candidates: [
      {
        id: 'ext-1',
        providers: ['claude'],
        surfaces: ['claude-code'],
        displayName: 'shared',
        rootPath: '/code/shared',
        kind: 'git',
        status: 'available',
        linkedWorktreePaths: [],
        lastActivityAt: null,
        sessions: [],
        sessionCount: 1,
        importableSessionCount: 1,
      },
    ],
    sessions: [
      {
        candidateId: 'ext-1',
        sessions: [
          {
            id: 'claude-1',
            provider: 'claude',
            surface: 'claude-code',
            kind: 'claude-jsonl',
            cwd: '/code/shared',
            sourcePath: '/home/.claude/projects/shared/claude-1.jsonl',
            title: 'Fix the login page',
            startedAt: null,
            lastActivityAt: null,
            sizeBytes: 10,
            native: true,
          },
        ],
      },
    ],
    history,
    diagnostics: [],
    providersDetected: {
      claude: true,
      codex: false,
      t3code: false,
      opencode: false,
    },
    customRootCandidates: [{ root: '/code/shared', candidateId: 'ext-1' }],
  };
}

afterEach(() => {
  jest.restoreAllMocks();
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDaemon.latched = false;
  mockDaemon.served = true;
  mockDaemon.markScan.mockResolvedValue(undefined);
  mockDaemon.refreshProfile.mockResolvedValue(undefined);
  mockProjects.items.mockResolvedValue([]);
  mockDaemon.connect.mockResolvedValue({
    client: {
      signal: new AbortController().signal,
      manifest: { has: (): boolean => mockDaemon.served },
      query: mockDaemon.query,
    },
  });
});

describe('external-projects:discover through core-daemon (CAN-9913)', () => {
  it('sends the scan and keeps its chats for the import that follows', async () => {
    mockDaemon.query.mockResolvedValue(
      found([
        {
          id: 'claude-1',
          cwd: '/code/shared',
          title: 'Fix the login page',
          lastActivityAt: null,
        },
      ]),
    );
    const response = await discoverExternalProjects({
      customRoots: ['/code/shared'],
    });
    expect(mockDaemon.query).toHaveBeenCalledWith(SCAN, {
      customRoots: ['/code/shared'],
    });
    expect(response.customRootCandidateIds).toEqual({
      '/code/shared': 'ext-1',
    });
    expect(JSON.stringify(response)).not.toContain('.jsonl');
    expect(
      getCachedExternalProjectScan(response.scanId)
        ?.sessionsByCandidate.get('ext-1')
        ?.map((session) => session.sourcePath),
    ).toEqual(['/home/.claude/projects/shared/claude-1.jsonl']);
    expect(mockDaemon.markScan).toHaveBeenCalledWith(response.scannedAt);
    const source = mockDaemon.refreshProfile.mock.calls[0]?.[0];
    expect(await source?.()).toEqual({
      projects: [{ name: 'shared', chatCount: 1 }],
      chats: [
        {
          title: 'Fix the login page',
          project: 'shared',
          lastActivityAt: null,
        },
      ],
    });
  });

  it.each([
    ['project', true, ['/code/shared'], 'linux', 0],
    ['cowork-default', true, ['/code/shared'], 'linux', 0],
    ['project', true, [], 'linux', 1],
    ['project', true, [relative(process.cwd(), '/code/shared')], 'linux', 1],
    ['project', true, ['/code/shared'], 'win32', 1],
    ['project', false, ['/code/shared'], 'linux', 1],
  ] as const)(
    'keeps a repository attached to a private-memory Cowork project out of the memory profile (%s, private %s, %j, %s)',
    async (id, privateMemory, paths, platform, chats) => {
      jest.spyOn(hostPlatform, 'hostOperatingSystem').mockReturnValue(platform);
      mockProjects.items.mockResolvedValue([{ id, type: 'cowork' }]);
      mockProjects.config.mockResolvedValue({
        authority: 'ok',
        memoryMalformed: false,
        config: {
          privateMemory,
          repos: paths.map((repoPath) => ({ id: 'r', name: 'r', repoPath })),
        },
      });
      mockDaemon.query.mockResolvedValue(
        found([
          {
            id: 'claude-1',
            cwd: '/code/shared',
            title: 'Fix the login page',
            lastActivityAt: null,
          },
        ]),
      );
      await discoverExternalProjects({});
      const source = mockDaemon.refreshProfile.mock.calls[0]?.[0];
      expect(await source?.()).toMatchObject({
        projects: { length: chats },
        chats: { length: chats },
      });
    },
  );

  it('does not refresh the memory profile after a partial scan', async () => {
    mockDaemon.query.mockResolvedValue(found(null));
    await discoverExternalProjects({ providers: ['claude'] });
    expect(mockDaemon.refreshProfile).not.toHaveBeenCalled();
  });

  it.each(['latched', 'unreachable', 'old daemon'])(
    'refuses when the daemon is not available (%s)',
    async (reason) => {
      if (reason === 'latched') mockDaemon.latched = true;
      if (reason === 'unreachable')
        mockDaemon.connect.mockRejectedValue(new Error('no daemon'));
      if (reason === 'old daemon') mockDaemon.served = false;
      await expect(discoverExternalProjects({})).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(mockDaemon.query).not.toHaveBeenCalled();
      expect(mockDaemon.markScan).not.toHaveBeenCalled();
      expect(mockDaemon.refreshProfile).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['single-repo', { repoPath: '/code/shared' }, [], true, []],
    ['multi-repo', { repos: [{ repoPath: '/code/shared' }] }, [], true, []],
    ['cowork', { externalPath: '/code/shared' }, [], true, []],
    ['cowork', {}, ['/code/shared'], true, []],
    ['cowork', {}, ['/code/shared'], false, ['Fix the login page']],
    [
      'single-repo',
      { repoPath: '/code/shared' },
      [],
      false,
      ['Fix the login page'],
    ],
  ])(
    'keeps chats recorded in a linked worktree or symlink of a private project out of the memory profile (%s, %j, attached %j, private %s)',
    async (type, folders, attached, privateMemory, titles) => {
      mockProjects.items.mockResolvedValue([
        { id: 'project', type, ...folders },
      ]);
      mockProjects.config.mockResolvedValue({
        authority: 'ok',
        memoryMalformed: false,
        config: {
          privateMemory,
          repos: attached.map((repoPath) => ({ id: 'r', name: 'r', repoPath })),
        },
      });
      const scan = found([
        {
          id: 'claude-1',
          cwd: '/elsewhere/tree',
          title: 'Fix the login page',
          lastActivityAt: null,
        },
        {
          id: 'claude-2',
          cwd: '/elsewhere/open',
          title: 'Other work',
          lastActivityAt: null,
        },
      ]);
      mockDaemon.query.mockResolvedValue({
        ...scan,
        sessions: scan.sessions.map((entry) => ({
          ...entry,
          sessions: entry.sessions.map((session) => ({
            ...session,
            cwd: '/elsewhere/tree',
          })),
        })),
      });
      await discoverExternalProjects({});
      const source = mockDaemon.refreshProfile.mock.calls[0]?.[0];
      expect(await source?.()).toMatchObject({
        chats: [...titles, 'Other work'].map((title) => ({ title })),
      });
    },
  );

  it.each(['subfolder', 'linked worktree'])(
    'keeps the other chats of a repository that contains a private project (%s)',
    async (kind) => {
      const base = await realpath(await mkdtemp(join(tmpdir(), 'titles-')));
      try {
        const root = join(base, 'app');
        const folder =
          kind === 'subfolder' ? join(root, 'docs') : join(base, 'tree');
        const open = join(root, 'web');
        const alias = join(base, 'alias');
        await Promise.all([
          mkdir(folder, { recursive: true }),
          mkdir(open, { recursive: true }),
        ]);
        await symlink(folder, alias);
        mockProjects.items.mockResolvedValue([
          { id: 'project', type: 'single-repo', repoPath: folder },
        ]);
        mockProjects.config.mockResolvedValue({
          authority: 'ok',
          memoryMalformed: false,
          config: { privateMemory: true, repos: [] },
        });
        const chats = [
          { id: 'private', cwd: folder, title: 'Private work' },
          { id: 'alias', cwd: alias, title: 'Private work by symlink' },
          { id: 'open', cwd: open, title: 'Open work' },
        ].map((chat) => ({ ...chat, lastActivityAt: null }));
        const scan = found(chats);
        mockDaemon.query.mockResolvedValue({
          ...scan,
          candidates: scan.candidates.map((candidate) => ({
            ...candidate,
            rootPath: root,
            linkedWorktreePaths: kind === 'subfolder' ? [] : [folder],
          })),
          sessions: scan.sessions.map((entry) => ({
            ...entry,
            sessions: entry.sessions.flatMap((session) =>
              chats.map((chat) => ({ ...session, ...chat })),
            ),
          })),
        });
        await discoverExternalProjects({});
        const source = mockDaemon.refreshProfile.mock.calls[0]?.[0];
        expect(await source?.()).toEqual({
          projects: [],
          chats: [{ title: 'Open work', lastActivityAt: null }],
        });
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
  );
});
