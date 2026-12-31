/**
 * CAN-9912 L6 row 16 (`github:get-pr-state`): the desktop route and
 * `services/pr-service.ts` (`refreshPullRequestState`) on core-daemon.
 * Sends `core.pullRequest.worktreeStatus.read` as the launching desktop's
 * proven peer on macOS, Linux and Windows with no in-process fallback: a
 * latched, unreachable or foreign-root daemon rejects. `refreshPullRequestState`
 * runs `guardBotEntry`, queries core-daemon, and projects main-side ephemeral
 * `creationProgress` and `mergeProgress` feeds onto the Remote Control state.
 */
import type * as Reader from '../../lib/daemon-pr-worktree-status';
import type * as PrService from '../../services/pr-service';

type Platform = 'darwin' | 'linux' | 'win32';

const DATA = '/data/canopy';

const WORKTREE_STATUS = {
  repos: [
    {
      repoId: 'wt-1',
      repoName: 'wt-1',
      status: {
        prNumber: 77,
        prUrl: 'https://github.com/acme/widgets/pull/77',
        state: 'open' as const,
        title: 'Serve worktree PR status on core-daemon',
        checkStatus: 'passing' as const,
        checkDetails: [
          {
            name: 'ci',
            status: 'passing' as const,
            executionState: 'success' as const,
            detailsUrl: 'https://github.com/acme/widgets/actions/runs/1',
          },
        ],
        reviewStatus: 'approved' as const,
        reviewers: [{ login: 'octocat', state: 'approved' as const }],
        labels: [{ name: 'daemon', color: '0e8a16', description: null }],
        hasConflicts: false,
        mergeable: true,
        mergeableState: 'clean',
        commentCount: 2,
        unresolvedReviewThreadCount: 0,
        updatedAt: '2026-12-19T18:55:00.000Z',
        baseRefName: 'develop',
      },
      prLookupAvailable: true,
    },
  ],
  lastCheckedAt: '2026-12-19T19:00:00.000Z',
};

interface Call {
  readonly name: string;
  readonly params: Record<string, unknown>;
}

interface HarnessOptions {
  readonly platform?: Platform;
  readonly latched?: boolean;
  readonly daemonDataRoot?: string;
  readonly unreachable?: boolean;
  readonly answer?: unknown;
  readonly creationProgress?: unknown;
  readonly mergeProgress?: unknown;
}

async function harness(options: HarnessOptions = {}): Promise<{
  readonly reader: typeof Reader;
  readonly prService: typeof PrService;
  readonly calls: Call[];
  readonly callers: unknown[];
  readonly guardedBotProjects: string[];
}> {
  const calls: Call[] = [];
  const callers: unknown[] = [];
  const guardedBotProjects: string[] = [];
  const client = {
    query: (
      name: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      calls.push({ name, params });
      return Promise.resolve(options.answer ?? { status: WORKTREE_STATUS });
    },
  };
  let loadedReader: typeof Reader | undefined;
  let loadedPrService: typeof PrService | undefined;
  await jest.isolateModulesAsync(async () => {
    const actualPlatform: Record<string, unknown> = jest.requireActual(
      '@canopy/core-platform',
    );
    jest.doMock(
      '@canopy/core-platform',
      (): Record<string, unknown> => ({
        ...actualPlatform,
        hostPlatformOperatingSystem: (): Platform =>
          options.platform ?? 'linux',
      }),
    );
    jest.doMock(
      '../electron-daemon-access',
      (): Record<string, unknown> => ({
        getElectronDaemonFilesContext: () =>
          Promise.resolve({
            authorityId: 'authority-1',
            canonicalDataRoot: options.daemonDataRoot ?? DATA,
          }),
        getElectronDaemonConnections: () => ({
          get: (caller: unknown) => {
            callers.push(caller);
            return options.unreachable
              ? Promise.reject(new Error('core-daemon is unreachable.'))
              : Promise.resolve({ client });
          },
        }),
      }),
    );
    jest.doMock(
      '../electron-daemon-health',
      (): Record<string, unknown> => ({
        getElectronDaemonHealth: () => ({
          isLatched: () => options.latched ?? false,
        }),
      }),
    );
    jest.doMock(
      '../../lib/paths',
      (): Record<string, unknown> => ({
        getDataDir: () => DATA,
        isSameDataRoot: (a: string, b: string) => Promise.resolve(a === b),
      }),
    );
    jest.doMock(
      '../../bots/bot-entry-guard',
      (): Record<string, unknown> => ({
        guardBotEntry: (projectId: string) => {
          guardedBotProjects.push(projectId);
          return Promise.resolve();
        },
      }),
    );
    jest.doMock(
      '../../services/pr-creation-progress',
      (): Record<string, unknown> => ({
        clearStalePrCreationProgress: () => false,
        getPrCreationProgress: () => options.creationProgress,
      }),
    );
    jest.doMock(
      '../../services/pr-merge-progress',
      (): Record<string, unknown> => ({
        getPrMergeProgressFeed: () => options.mergeProgress,
      }),
    );
    loadedReader = await import('../../lib/daemon-pr-worktree-status');
    loadedPrService = await import('../../services/pr-service');
  });
  if (!loadedReader || !loadedPrService)
    throw new Error('Failed to load worktree PR status route modules.');
  return {
    reader: loadedReader,
    prService: loadedPrService,
    calls,
    callers,
    guardedBotProjects,
  };
}

export function registerDaemonPrWorktreeStatusRouteSuite(): void {
  describe('desktop worktree PR status route & pr-service (CAN-9912 L6 row 16)', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      it(`on ${platform} reads worktree PR status over core.pullRequest.worktreeStatus.read as the proven peer`, async () => {
        const { reader, calls, callers } = await harness({ platform });
        expect(reader.DAEMON_PR_WORKTREE_STATUS_PLATFORMS[platform]).toBe(true);
        await expect(
          reader.readWorktreePrStatusFromDaemon('proj-1', 'wt-1'),
        ).resolves.toEqual(WORKTREE_STATUS);
        expect(calls).toEqual([
          {
            name: 'core.pullRequest.worktreeStatus.read',
            params: { projectId: 'proj-1', worktreeId: 'wt-1' },
          },
        ]);
        expect(callers).toEqual([
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:pr-worktree-status',
            authorityId: 'authority-1',
            interfaceKind: 'desktop',
            grants: ['core.pullRequest.worktreeStatus.read'],
          },
        ]);
      });
    }

    it('rejects without in-process fallback when daemon is latched, unreachable, or on another data root', async () => {
      const latched = await harness({ latched: true });
      await expect(
        latched.reader.readWorktreePrStatusFromDaemon('proj-1', 'wt-1'),
      ).rejects.toThrow(/not routed to core-daemon/i);
      expect(latched.calls).toEqual([]);

      const foreign = await harness({ daemonDataRoot: '/other/root' });
      await expect(
        foreign.reader.readWorktreePrStatusFromDaemon('proj-1', 'wt-1'),
      ).rejects.toThrow(/another data root/i);
      expect(foreign.calls).toEqual([]);

      const unreachable = await harness({ unreachable: true });
      await expect(
        unreachable.reader.readWorktreePrStatusFromDaemon('proj-1', 'wt-1'),
      ).rejects.toThrow(/unreachable/i);
      expect(unreachable.calls).toEqual([]);
    });

    it('refreshPullRequestState (github:get-pr-state) guards bots, reads via core-daemon, and projects creation/merge feeds', async () => {
      const creationProgress = {
        status: 'running',
        startedAt: '2026-12-19T18:59:00.000Z',
        steps: [],
      };
      const mergeProgress = {
        status: 'running',
        startedAt: '2026-12-19T18:59:30.000Z',
        steps: [],
      };
      const { prService, calls, guardedBotProjects } = await harness({
        creationProgress,
        mergeProgress,
      });

      const state = await prService.refreshPullRequestState({
        workspaceLocalId: 'proj-1',
        worktreeLocalId: 'wt-1',
      });

      expect(guardedBotProjects).toEqual(['proj-1']);
      expect(calls).toEqual([
        {
          name: 'core.pullRequest.worktreeStatus.read',
          params: { projectId: 'proj-1', worktreeId: 'wt-1' },
        },
      ]);
      expect(state).toMatchObject({
        workspaceLocalId: 'proj-1',
        worktreeLocalId: 'wt-1',
        number: 77,
        url: 'https://github.com/acme/widgets/pull/77',
        state: 'open',
        baseBranch: 'develop',
        title: 'Serve worktree PR status on core-daemon',
        checkStatus: 'passing',
        reviewStatus: 'approved',
        hasConflicts: false,
        commentCount: 2,
        mergeReady: true,
        creationProgress,
        mergeProgress,
      });
      expect(state.repos).toHaveLength(1);
    });
  });
}
