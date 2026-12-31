/**
 * CAN-9912 L6 row 67 (`worktree:check-removal-admission`): the desktop client
 * of read-only worktree removal source admission on core-daemon. Sends
 * `core.worktree.removalAdmission.check` as the launching desktop's proven peer
 * on macOS, Linux and Windows with no in-process fallback: a latched,
 * unreachable or foreign-root daemon rejects.
 */
import type * as Reader from '../../lib/daemon-worktree-removal-admission';

type Platform = 'darwin' | 'linux' | 'win32';

const DATA = '/data/canopy';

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
      return Promise.resolve(options.answer ?? { status: 'admitted' });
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
    loaded = await import('../../lib/daemon-worktree-removal-admission');
  });
  if (!loaded) {
    throw new Error('the worktree removal admission client did not load');
  }
  return { reader: loaded, calls, callers };
}

export function registerDaemonWorktreeRemovalAdmissionRouteSuite(): void {
  describe('worktree:check-removal-admission client on core-daemon (CAN-9912 L6 row 67)', () => {
    afterEach(() => {
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../electron-daemon-access');
      jest.dontMock('../electron-daemon-health');
      jest.dontMock('../../lib/paths');
    });

    for (const platform of ['darwin', 'linux', 'win32'] as const)
      it(`on ${platform} checks removal admission over core.worktree.removalAdmission.check as the proven peer`, async () => {
        const { reader, calls, callers } = await harness({ platform });
        expect(
          reader.DAEMON_WORKTREE_REMOVAL_ADMISSION_PLATFORMS[platform],
        ).toBe(true);
        expect(reader.selectDaemonWorktreeRemovalAdmission(platform)).toBe(
          true,
        );
        await expect(
          reader.checkWorktreeRemovalAdmissionInDaemon({
            workspaceId: 'ws-1',
            worktreeIds: ['wt-1', 'wt-2'],
            expectedKind: 'multi-repo',
          }),
        ).resolves.toEqual({ status: 'admitted' });
        expect(calls).toEqual([
          {
            name: 'core.worktree.removalAdmission.check',
            params: {
              workspaceId: 'ws-1',
              worktreeIds: ['wt-1', 'wt-2'],
              expectedKind: 'multi-repo',
            },
          },
        ]);
        expect(callers).toEqual([
          {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:worktree-removal-admission',
            authorityId: 'authority-1',
            interfaceKind: 'desktop',
            grants: ['core.worktree.removalAdmission.read'],
          },
        ]);
      });

    it('forwards a source-unavailable refusal verbatim', async () => {
      const refusal = {
        status: 'refused',
        worktreeId: 'wt-2',
        reason: 'source-unavailable',
        message:
          "Couldn't verify the worktree's source repositories. Check repository access and retry.",
      } as const;
      const { reader } = await harness({ answer: refusal });
      await expect(
        reader.checkWorktreeRemovalAdmissionInDaemon({
          workspaceId: 'ws-1',
          worktreeIds: ['wt-1', 'wt-2'],
        }),
      ).resolves.toEqual(refusal);
    });

    it('rejects with no daemon call while the daemon is latched unhealthy', async () => {
      const { reader, calls, callers } = await harness({ latched: true });
      await expect(
        reader.checkWorktreeRemovalAdmissionInDaemon({
          workspaceId: 'ws-1',
          worktreeIds: ['wt-1'],
        }),
      ).rejects.toThrow('not routed to core-daemon');
      expect(calls).toEqual([]);
      expect(callers).toEqual([]);
    });

    it('rejects when the daemon is unreachable, with no in-process fallback', async () => {
      const { reader, calls } = await harness({ unreachable: true });
      await expect(
        reader.checkWorktreeRemovalAdmissionInDaemon({
          workspaceId: 'ws-1',
          worktreeIds: ['wt-1'],
        }),
      ).rejects.toThrow('unreachable');
      expect(calls).toEqual([]);
    });

    it('refuses a daemon that serves another data root before connecting', async () => {
      const { reader, calls, callers } = await harness({
        daemonDataRoot: '/elsewhere',
      });
      await expect(
        reader.checkWorktreeRemovalAdmissionInDaemon({
          workspaceId: 'ws-1',
          worktreeIds: ['wt-1'],
        }),
      ).rejects.toThrow('another data root');
      expect(callers).toEqual([]);
      expect(calls).toEqual([]);
    });
  });
}
