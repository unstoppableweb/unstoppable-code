/**
 * CAN-9912 L6 row 21 (`github:split-pr-get-map`): the desktop reader of the
 * legacy PR split map on core-daemon. It sends `core.pullRequest.splitMap.read`
 * as the launching desktop's proven peer on macOS, Linux and Windows and has
 * no in-process fallback: a latched, unreachable or foreign-root daemon
 * rejects. `ipc/github.ts` switches to it once #14443/#14622/#14725 land.
 */
import type * as Reader from '../../lib/daemon-split-pr-map';

type Platform = 'darwin' | 'linux' | 'win32';

const DATA = '/data/canopy';

const MAP = {
  version: 1,
  originalPrNumber: 42,
  originalPrUrl: 'https://github.com/o/r/pull/42',
  originalBaseBranch: 'develop',
  originalHeadBranch: 'feature/x',
  originalHeadSha: 'a'.repeat(40),
  integrationBranch: 'feature/x-split',
  originalWorktreeId: 'w1',
  children: [],
  status: 'planning',
  createdAt: '2026-12-19T12:00:00.000Z',
  updatedAt: '2026-12-19T12:00:00.000Z',
} as const;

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
}

async function harness(options: HarnessOptions = {}): Promise<{
  readonly reader: typeof Reader;
  readonly calls: Call[];
  readonly callers: unknown[];
}> {
  const calls: Call[] = [];
  const callers: unknown[] = [];
  const client = {
    query: (
      name: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      calls.push({ name, params });
      return Promise.resolve(options.answer ?? { map: MAP });
    },
  };
  let loaded: typeof Reader | undefined;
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
          isLatched: () => options.latched === true,
        }),
      }),
    );
    jest.doMock(
      '../../lib/paths',
      (): Record<string, unknown> => ({
        getDataDir: (): string => DATA,
        isSameDataRoot: (a: string, b: string): Promise<boolean> =>
          Promise.resolve(a === b),
      }),
    );
    loaded = await import('../../lib/daemon-split-pr-map');
  });
  if (!loaded) throw new Error('the split map reader did not load');
  return { reader: loaded, calls, callers };
}

export function registerDaemonSplitPrMapRouteSuite(): void {
  describe('github:split-pr-get-map reader on core-daemon (CAN-9912 L6 row 21)', () => {
    afterEach(() => {
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../electron-daemon-access');
      jest.dontMock('../electron-daemon-health');
      jest.dontMock('../../lib/paths');
    });

    for (const platform of ['darwin', 'linux', 'win32'] as const)
      it(`on ${platform} reads the split map over core.pullRequest.splitMap.read as the proven peer`, async () => {
        const { reader, calls, callers } = await harness({ platform });
        expect(reader.DAEMON_SPLIT_PR_MAP_PLATFORMS[platform]).toBe(true);
        expect(reader.selectDaemonSplitPrMap(platform)).toBe(true);
        await expect(
          reader.readSplitPrMapFromDaemon('p1', 'w1'),
        ).resolves.toEqual(MAP);
        expect(calls).toEqual([
          {
            name: 'core.pullRequest.splitMap.read',
            params: { projectId: 'p1', worktreeId: 'w1' },
          },
        ]);
        expect(callers).toEqual([
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:pr-split-map',
            authorityId: 'authority-1',
            interfaceKind: 'desktop',
            grants: ['core.pullRequest.splitMap.read'],
          },
        ]);
      });

    it('answers null when the daemon has no map for the worktree', async () => {
      const { reader } = await harness({ answer: { map: null } });
      await expect(
        reader.readSplitPrMapFromDaemon('p1', 'w1'),
      ).resolves.toBeNull();
    });

    it('rejects with no daemon call while the daemon is latched unhealthy', async () => {
      const { reader, calls, callers } = await harness({ latched: true });
      await expect(reader.readSplitPrMapFromDaemon('p1', 'w1')).rejects.toThrow(
        'not routed to core-daemon',
      );
      expect(calls).toEqual([]);
      expect(callers).toEqual([]);
    });

    it('rejects when the daemon is unreachable, with no in-process read', async () => {
      const { reader, calls } = await harness({ unreachable: true });
      await expect(reader.readSplitPrMapFromDaemon('p1', 'w1')).rejects.toThrow(
        'unreachable',
      );
      expect(calls).toEqual([]);
    });

    it('refuses a daemon that serves another data root before connecting', async () => {
      const { reader, calls, callers } = await harness({
        daemonDataRoot: '/elsewhere',
      });
      await expect(reader.readSplitPrMapFromDaemon('p1', 'w1')).rejects.toThrow(
        'another data root',
      );
      expect(callers).toEqual([]);
      expect(calls).toEqual([]);
    });
  });
}
