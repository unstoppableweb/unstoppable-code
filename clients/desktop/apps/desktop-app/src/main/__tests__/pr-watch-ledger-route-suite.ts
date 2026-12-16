/**
 * CAN-9912 L6 P0 migration golden: Electron main's PR watcher keeps its
 * refresh ledger on core-daemon, the ledger's only reader and writer. The
 * poller's five ledger calls go to
 * `core.pullRequest.watchLedger.*` as the launching desktop's proven peer on
 * macOS, Linux and Windows. Main never opens the file and has no in-process
 * fallback: an unreachable daemon refuses and nothing is written.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRefreshLedgerStore } from '@canopy/core-runtime/node/github/refresh-ledger-store';
import { join, relative } from 'node:path';
import type * as Ledger from '../lib/github-refresh-ledger';
import type * as Poller from '../lib/github-poller';

type Platform = 'darwin' | 'linux' | 'win32';

const MAIN = join(__dirname, '..');
const DATA = '/data/canopy';

interface Call {
  readonly kind: 'query' | 'instruction';
  readonly name: string;
  readonly params: Record<string, unknown>;
}

interface Harness {
  readonly recover: () => void;
  readonly ledger: typeof Ledger;
  readonly calls: Call[];
  readonly callers: unknown[];
}

interface HarnessOptions {
  readonly platform?: Platform;
  readonly latched?: boolean;
  readonly daemonDataRoot?: string;
  readonly unreachable?: boolean;
  /** Main's W5 worktree list, as `paths.ts` installs it in the app. */
  readonly worktreeListPath?: (workspaceId: string) => string;
}

const ENTRY = {
  createdAt: 'c1',
  lastAttemptAt: '2026-12-15T12:00:00.000Z',
  lastFailureAt: '2026-12-15T12:00:00.000Z',
  retryAfterAt: '2026-12-15T12:00:02.000Z',
  consecutiveFailures: 1,
};

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  let latched = options.latched === true;
  const listeners = new Set<(status: { state: string }) => void>();
  const recover = (): void => {
    latched = false;
    for (const listener of listeners) listener({ state: 'ok' });
  };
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
          isLatched: () => latched,
          onStatusChanged: (listener: (status: { state: string }) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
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
    if (options.worktreeListPath) {
      const keys =
        await import('@canopy/core-runtime/node/w5/worktree-storage-keys');
      keys.installWorktreeRowSource({
        worktreeListPath: options.worktreeListPath,
      });
    }
    loaded = await import('../lib/github-refresh-ledger');
  });
  if (!loaded) throw new Error('the ledger client did not load');
  return { ledger: loaded, calls, callers, recover };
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

    it('replays a tracked legacy key after the worktree row is gone', async () => {
      const dataRoot = await mkdtemp(join(tmpdir(), 'ledger-retry-'));
      try {
        const open = (): ReturnType<typeof createRefreshLedgerStore> =>
          createRefreshLedgerStore({ dataRoot, platform: process.platform });
        const projectId = 'retired-workspace';
        const row = {
          uuid: 'b4444444-4444-4444-8444-444444444444',
          storageKey: 'old-key',
          displayName: 'renamed',
          branchName: 'branch',
          createdAt: '2026-12-01T00:00:00Z',
        };
        const target = { projectId, worktreeId: row.storageKey };
        await open().record(target, { kind: 'attempt', at: 1 });
        const { ledger, calls, recover } = await harness({ latched: true });
        jest.dontMock('@canopy/core-platform');
        jest.dontMock('../canopy-runtime/electron-daemon-access');
        jest.dontMock('../canopy-runtime/electron-daemon-health');
        jest.dontMock('../lib/paths');
        jest.doMock('../lib/github-refresh-ledger', () => ledger);
        try {
          await jest.isolateModulesAsync(async () => {
            const poller = jest.requireActual<typeof Poller>(
              '../lib/github-poller',
            );
            poller.reconcileTrackedWorkspaceWorktrees(projectId, [row]);
            poller.reconcileTrackedWorkspaceWorktrees(projectId, []);
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(calls).toEqual([]);
            recover();
            await new Promise<void>((resolve) => setImmediate(resolve));
          });
        } finally {
          jest.dontMock('../lib/github-refresh-ledger');
        }
        // A fresh daemon has neither the W5 row nor a captured key scope.
        const store = open();
        for (const { name, params } of calls) {
          expect(name).toBe('core.pullRequest.watchLedger.remove');
          expect(params.projectId).toBe(projectId);
          await store.remove(projectId, String(params.worktreeId));
        }
        expect(await open().read(target)).toBeNull();
      } finally {
        await rm(dataRoot, { recursive: true, force: true });
      }
    });

    it("keeps another listed worktree's entries when a retired worktree's legacy key is its ID", async () => {
      const root = await mkdtemp(join(tmpdir(), 'ledger-alias-'));
      try {
        const projectId = 'alias-workspace';
        const retired = 'a5555555-5555-4555-8555-555555555555';
        const neighbor = 'b6666666-6666-4666-8666-666666666666';
        const listPath = (workspaceId: string): string =>
          join(root, 'rows', workspaceId, 'worktrees.json');
        await mkdir(join(root, 'rows', projectId), { recursive: true });
        await writeFile(
          listPath(projectId),
          JSON.stringify({
            version: 2,
            worktrees: [
              {
                uuid: neighbor,
                storageKey: 'neighbor-old',
                displayName: 'neighbor',
                branchName: 'neighbor',
                createdAt: '2026-12-01T00:00:00Z',
              },
            ],
          }),
        );
        const store = createRefreshLedgerStore({
          dataRoot: join(root, 'data'),
          platform: process.platform,
        });
        for (const worktreeId of [retired, neighbor, 'neighbor-old'])
          await store.record(
            { projectId, worktreeId },
            { kind: 'attempt', at: 1 },
          );
        const { ledger, calls } = await harness({
          worktreeListPath: listPath,
        });
        // Damaged metadata gave the retired row the neighbor's ID as its key.
        await ledger.removeGitHubRefreshLedgerEntry(
          projectId,
          retired,
          neighbor,
        );
        expect(calls.map(({ params }) => params.worktreeId)).toEqual([retired]);
        for (const { params } of calls)
          await store.remove(projectId, String(params.worktreeId));
        await expect(
          store.read({ projectId, worktreeId: retired }),
        ).resolves.toBeNull();
        for (const worktreeId of [neighbor, 'neighbor-old'])
          await expect(
            store.read({ projectId, worktreeId }),
          ).resolves.not.toBeNull();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('bounds pending cleanup without starting a retry timer per worktree', async () => {
      const { ledger, calls, recover } = await harness({ latched: true });
      const timer = jest.spyOn(global, 'setTimeout');
      try {
        for (let id = 0; id <= 128; id++)
          await expect(
            ledger.removeGitHubRefreshLedgerEntry('p1', String(id)),
          ).rejects.toThrow();
        expect(timer).not.toHaveBeenCalled();
      } finally {
        timer.mockRestore();
      }
      recover();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toHaveLength(128);
      expect(calls[0]?.params.worktreeId).toBe('1');
      expect(calls.at(-1)?.params.worktreeId).toBe('128');
    });

    it('retries duplicate latched removals once on recovery, preserving a new record', async () => {
      const { ledger, calls, recover } = await harness({
        latched: true,
        platform: 'win32',
      });
      for (const id of ['gone', 'gone', 'reused'])
        await expect(
          ledger.removeGitHubRefreshLedgerEntry('p1', id),
        ).rejects.toThrow();
      expect(calls).toEqual([]);
      recover();
      await ledger.recordGitHubRefreshAttempt({
        projectId: 'p1',
        worktreeId: 'reused',
        createdAt: 'new',
        attemptedAt: 20,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      recover();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls.filter(({ name }) => name.endsWith('.remove'))).toEqual([
        {
          kind: 'instruction',
          name: 'core.pullRequest.watchLedger.remove',
          params: { projectId: 'p1', worktreeId: 'gone' },
        },
      ]);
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
