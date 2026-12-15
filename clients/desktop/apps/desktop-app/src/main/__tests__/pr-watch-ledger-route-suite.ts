/**
 * CAN-9912 L6 P0 migration golden: Electron main's PR watcher keeps its
 * refresh ledger on core-daemon, the ledger's only reader and writer. The
 * poller's five ledger calls keep their signatures and go to
 * `core.pullRequest.watchLedger.*` as the launching desktop's proven peer on
 * macOS, Linux and Windows. Main never opens the file and has no in-process
 * fallback: an unreachable daemon refuses and nothing is written.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type * as Ledger from '../lib/github-refresh-ledger';

type Platform = 'darwin' | 'linux' | 'win32';

const MAIN = join(__dirname, '..');
const DATA = '/data/canopy';

interface Call {
  readonly kind: 'query' | 'instruction';
  readonly name: string;
  readonly params: Record<string, unknown>;
}

interface Harness {
  readonly ledger: typeof Ledger;
  readonly calls: Call[];
  readonly callers: unknown[];
}

interface HarnessOptions {
  readonly platform?: Platform;
  readonly latched?: boolean;
  readonly daemonDataRoot?: string;
  readonly unreachable?: boolean;
}

const ENTRY = {
  createdAt: 'c1',
  lastAttemptAt: '2026-12-15T12:00:00.000Z',
  lastFailureAt: '2026-12-15T12:00:00.000Z',
  retryAfterAt: '2026-12-15T12:00:02.000Z',
  consecutiveFailures: 1,
};

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const calls: Call[] = [];
  const callers: unknown[] = [];
  const answer = (name: string): unknown =>
    name === 'core.pullRequest.watchLedger.read'
      ? { entry: ENTRY }
      : name === 'core.pullRequest.watchLedger.record'
        ? { entry: ENTRY }
        : { removed: true };
  const client = {
    query: (
      name: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      calls.push({ kind: 'query', name, params });
      return Promise.resolve(answer(name));
    },
    instruction: (
      name: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      calls.push({ kind: 'instruction', name, params });
      return Promise.resolve(answer(name));
    },
  };
  let loaded: typeof Ledger | undefined;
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
      '../canopy-runtime/electron-daemon-access',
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
      '../canopy-runtime/electron-daemon-health',
      (): Record<string, unknown> => ({
        getElectronDaemonHealth: () => ({
          isLatched: () => options.latched === true,
        }),
      }),
    );
    jest.doMock(
      '../lib/paths',
      (): Record<string, unknown> => ({
        getDataDir: (): string => DATA,
        isSameDataRoot: (a: string, b: string): Promise<boolean> =>
          Promise.resolve(a === b),
      }),
    );
    loaded = await import('../lib/github-refresh-ledger');
  });
  if (!loaded) throw new Error('the ledger client did not load');
  return { ledger: loaded, calls, callers };
}

async function everyCall(ledger: typeof Ledger): Promise<unknown[]> {
  const target = { projectId: 'p1', worktreeId: 'w1', createdAt: 'c1' };
  return Promise.all([
    ledger.readGitHubRefreshLedgerEntry('p1', 'w1', 'c1'),
    ledger.recordGitHubRefreshAttempt({ ...target, attemptedAt: 10 }),
    ledger.recordGitHubRefreshSuccess({
      ...target,
      succeededAt: 20,
      dataChanged: true,
      nextDueAt: 80,
    }),
    ledger.recordGitHubRefreshFailure({ ...target, failedAt: 30 }),
    ledger.removeGitHubRefreshLedgerEntry('p1', 'w1'),
  ]);
}

function mainSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory())
      return name === '__tests__' ? [] : mainSources(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

export function registerPrWatchLedgerRouteSuite(): void {
  describe('Electron main PR watcher refresh ledger on core-daemon (CAN-9912 L6 P0)', () => {
    afterEach(() => {
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../canopy-runtime/electron-daemon-access');
      jest.dontMock('../canopy-runtime/electron-daemon-health');
      jest.dontMock('../lib/paths');
    });

    for (const platform of ['darwin', 'linux', 'win32'] as const)
      it(`on ${platform} the poller's ledger calls go to core-daemon as the proven peer`, async () => {
        const { ledger, calls, callers } = await harness({ platform });
        expect(ledger.selectDaemonPrWatchLedger(platform)).toBe(true);
        const [read, , , failure] = await everyCall(ledger);
        expect(read).toEqual(ENTRY);
        expect(failure).toEqual(ENTRY);
        expect(calls).toEqual([
          {
            kind: 'query',
            name: 'core.pullRequest.watchLedger.read',
            params: { projectId: 'p1', worktreeId: 'w1', createdAt: 'c1' },
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.watchLedger.record',
            params: {
              projectId: 'p1',
              worktreeId: 'w1',
              createdAt: 'c1',
              outcome: { kind: 'attempt', at: 10 },
            },
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.watchLedger.record',
            params: {
              projectId: 'p1',
              worktreeId: 'w1',
              createdAt: 'c1',
              outcome: {
                kind: 'success',
                at: 20,
                dataChanged: true,
                nextDueAt: 80,
              },
            },
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.watchLedger.record',
            params: {
              projectId: 'p1',
              worktreeId: 'w1',
              createdAt: 'c1',
              outcome: { kind: 'failure', at: 30 },
            },
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.watchLedger.remove',
            params: { projectId: 'p1', worktreeId: 'w1' },
          },
        ]);
        for (const caller of callers)
          expect(caller).toMatchObject({
            clientInstanceId: 'electron-main:pr-watch-ledger',
            interfaceKind: 'desktop',
            authorityId: 'authority-1',
            grants: ['core.pullRequest.watchLedger.host'],
          });
      });

    for (const [why, options] of [
      ['latched', { latched: true }],
      ['serving another data root', { daemonDataRoot: '/elsewhere' }],
      ['unreachable', { unreachable: true }],
    ] as const)
      it(`refuses every call and writes nothing in process while the daemon is ${why}`, async () => {
        const { ledger, calls } = await harness(options);
        const target = { projectId: 'p1', worktreeId: 'w1' };
        for (const call of [
          (): Promise<unknown> =>
            ledger.readGitHubRefreshLedgerEntry('p1', 'w1'),
          (): Promise<unknown> =>
            ledger.recordGitHubRefreshAttempt({ ...target, attemptedAt: 1 }),
          (): Promise<unknown> =>
            ledger.recordGitHubRefreshFailure({ ...target, failedAt: 1 }),
          (): Promise<unknown> =>
            ledger.removeGitHubRefreshLedgerEntry('p1', 'w1'),
        ])
          await expect(call()).rejects.toThrow();
        expect(calls).toEqual([]);
      });

    it('main opens no ledger file: no file I/O in the client and no caller of the resolver', () => {
      const client = readFileSync(
        join(MAIN, 'lib', 'github-refresh-ledger.ts'),
        'utf8',
      );
      expect(client).not.toMatch(/node:fs|getGitHubRefreshLedgerFilePath/);
      const users = mainSources(MAIN)
        .filter((file) =>
          readFileSync(file, 'utf8').includes('getGitHubRefreshLedgerFilePath'),
        )
        .map((file) => relative(MAIN, file));
      expect(users).toEqual([join('lib', 'paths.ts')]);
    });
  });
}
