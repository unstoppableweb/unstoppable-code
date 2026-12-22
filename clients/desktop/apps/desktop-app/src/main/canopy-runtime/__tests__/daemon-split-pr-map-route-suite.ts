/**
 * CAN-9912 L6 row 21 (`github:split-pr-get-map`): the desktop reader of the
 * legacy PR split map on core-daemon. It sends `core.pullRequest.splitMap.read`
 * as the launching desktop's proven peer on macOS, Linux and Windows and has
 * no in-process fallback: a latched, unreachable or foreign-root daemon
 * rejects. `lib/split-pr-persistence.ts` (`readSplitPrMap`) delegates directly
 * to `readSplitPrMapFromDaemon` so `github:split-pr-get-map` and all main-side
 * split-map readers use core-daemon only.
 */
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { createSplitMapReader } from '@canopy/core-runtime/node/github/split-map-read';
import {
  CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES,
  CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION,
} from '@canopy/protocol/canopy-core';
import type * as Reader from '../../lib/daemon-split-pr-map';
import type * as Persistence from '../../lib/split-pr-persistence';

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
  readonly dataDir?: string;
  readonly daemonDataRoot?: string;
  readonly unreachable?: boolean;
  readonly answer?: unknown;
  /** Operations advertised at initialize; defaults to including `core.pullRequest.splitMap.{read,write,delete}`. */
  readonly advertisedOperations?: readonly string[];
  /**
   * Schema revision advertised for `core.pullRequest.splitMap.read` at
   * initialize; defaults to `CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION`
   * (2). Pass `null` to simulate a PR-base daemon that omits `schemaRevisions`
   * for this operation (version 1).
   */
  readonly splitMapSchemaRevision?: number | null;
  readonly queryImpl?: (
    name: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly instructionImpl?: (
    name: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
}

async function harness(options: HarnessOptions = {}): Promise<{
  readonly reader: typeof Reader;
  readonly persistence: typeof Persistence;
  readonly OperationError: typeof CanopyOperationError;
  readonly calls: Call[];
  readonly callers: unknown[];
}> {
  const calls: Call[] = [];
  const callers: unknown[] = [];
  const dataDir = options.dataDir ?? DATA;
  const operations = new Set(
    options.advertisedOperations ?? [
      'core.pullRequest.splitMap.read',
      'core.pullRequest.splitMap.write',
      'core.pullRequest.splitMap.delete',
    ],
  );
  const schemaRevisions = new Map<string, number>();
  const revision =
    options.splitMapSchemaRevision === undefined
      ? CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION
      : options.splitMapSchemaRevision;
  if (revision !== null) {
    schemaRevisions.set('core.pullRequest.splitMap.read', revision);
  }
  const client = {
    manifest: {
      has: (kind: 'operations', name: string): boolean =>
        kind === 'operations' && operations.has(name),
      schemaRevisions,
    },
    query: (
      name: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      calls.push({ name, params });
      if (options.queryImpl) return options.queryImpl(name, params);
      return Promise.resolve(options.answer ?? { map: MAP });
    },
    instruction: (
      name: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      calls.push({ name, params });
      if (options.instructionImpl) return options.instructionImpl(name, params);
      if (name === 'core.pullRequest.splitMap.delete') {
        return Promise.resolve({ deleted: true });
      }
      return Promise.resolve({ written: true });
    },
  };
  let loaded: typeof Reader | undefined;
  let loadedPersistence: typeof Persistence | undefined;
  let loadedOperationError: typeof CanopyOperationError | undefined;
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
            canonicalDataRoot: options.daemonDataRoot ?? dataDir,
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
        getDataDir: (): string => dataDir,
        getWorkspaceSplitMapFilePath: (
          workspaceId: string,
          worktreeId: string,
        ): string =>
          join(
            dataDir,
            'workspaces',
            workspaceId,
            'split-maps',
            `${worktreeId}.json`,
          ),
        isSameDataRoot: (a: string, b: string): Promise<boolean> =>
          Promise.resolve(a === b),
      }),
    );
    loaded = await import('../../lib/daemon-split-pr-map');
    loadedPersistence = await import('../../lib/split-pr-persistence');
    loadedOperationError = (await import('@canopy/core-runtime'))
      .CanopyOperationError;
  });
  if (!loaded || !loadedPersistence || !loadedOperationError)
    throw new Error('the split map reader did not load');
  return {
    reader: loaded,
    persistence: loadedPersistence,
    OperationError: loadedOperationError,
    calls,
    callers,
  };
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
        const { reader, persistence, calls, callers } = await harness({
          platform,
        });
        expect(reader.DAEMON_SPLIT_PR_MAP_PLATFORMS[platform]).toBe(true);
        expect(reader.selectDaemonSplitPrMap(platform)).toBe(true);
        await expect(persistence.readSplitPrMap('p1', 'w1')).resolves.toEqual(
          MAP,
        );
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
      const { persistence } = await harness({ answer: { map: null } });
      await expect(persistence.readSplitPrMap('p1', 'w1')).resolves.toBeNull();
    });

    it('rejects with no daemon call while the daemon is latched unhealthy, without falling back to disk', async () => {
      const dataDir = await mkdtemp(join(tmpdir(), 'canopy-split-map-route-'));
      try {
        const { reader, persistence, calls, callers } = await harness({
          dataDir,
          latched: true,
        });
        await expect(
          persistence.writeSplitPrMap('p1', 'w1', {
            ...MAP,
            children: [],
          }),
        ).resolves.toBe(false);
        await expect(
          reader.writeSplitPrMapToDaemon('p1', 'w1', {
            ...MAP,
            children: [],
          }),
        ).rejects.toThrow('not routed to core-daemon');
        await expect(
          access(join(dataDir, 'workspaces', 'p1', 'split-maps', 'w1.json')),
        ).rejects.toThrow();
        await expect(persistence.readSplitPrMap('p1', 'w1')).rejects.toThrow(
          'not routed to core-daemon',
        );
        await expect(
          reader.deleteSplitPrMapFromDaemon('p1', 'w1'),
        ).rejects.toThrow('not routed to core-daemon');
        expect(calls).toEqual([]);
        expect(callers).toEqual([]);
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'on %s writes and deletes the split map through core-daemon as the proven peer',
      async (platform) => {
        const dataDir = await mkdtemp(join(tmpdir(), 'canopy-split-map-wd-'));
        try {
          const { reader, persistence, calls, callers } = await harness({
            platform,
            dataDir,
          });
          await expect(
            persistence.writeSplitPrMap('p1', 'w1', { ...MAP, children: [] }),
          ).resolves.toBe(true);
          await expect(
            reader.deleteSplitPrMapFromDaemon('p1', 'w1'),
          ).resolves.toBe(true);
          expect(calls).toEqual([
            {
              name: 'core.pullRequest.splitMap.write',
              params: {
                projectId: 'p1',
                worktreeId: 'w1',
                map: { ...MAP, children: [] },
              },
            },
            {
              name: 'core.pullRequest.splitMap.delete',
              params: { projectId: 'p1', worktreeId: 'w1' },
            },
          ]);
          expect(callers).toEqual([
            {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:pr-split-map',
              authorityId: 'authority-1',
              interfaceKind: 'desktop',
              grants: ['core.pullRequest.splitMap.write'],
            },
            {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-main:pr-split-map',
              authorityId: 'authority-1',
              interfaceKind: 'desktop',
              grants: ['core.pullRequest.splitMap.write'],
            },
          ]);
        } finally {
          await rm(dataDir, { recursive: true, force: true });
        }
      },
    );

    it('rejects when the daemon is unreachable, with no in-process read', async () => {
      const { persistence, calls } = await harness({ unreachable: true });
      await expect(persistence.readSplitPrMap('p1', 'w1')).rejects.toThrow(
        'unreachable',
      );
      expect(calls).toEqual([]);
    });

    it('refuses a daemon that serves another data root before connecting', async () => {
      const { persistence, calls, callers } = await harness({
        daemonDataRoot: '/elsewhere',
      });
      await expect(persistence.readSplitPrMap('p1', 'w1')).rejects.toThrow(
        'another data root',
      );
      expect(callers).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('round-trips build/test commands > 4,096 chars through daemon writer and reader, rejects out-of-bounds writes, and surfaces incompatible checkpoints distinctly', async () => {
      const dataDir = await mkdtemp(join(tmpdir(), 'canopy-split-map-rt-'));
      try {
        const daemonStore = createSplitMapReader({
          dataRoot: dataDir,
          storageKey: (_projectId, worktreeId) => worktreeId,
        });
        const { persistence } = await harness({
          dataDir,
          queryImpl: async (_name, params) => ({
            map: await daemonStore.read({
              projectId: String(params.projectId),
              worktreeId: String(params.worktreeId),
            }),
          }),
          instructionImpl: async (name, params) => {
            if (name === 'core.pullRequest.splitMap.write') {
              return daemonStore.write({
                projectId: String(params.projectId),
                worktreeId: String(params.worktreeId),
                map: params.map as Parameters<
                  typeof daemonStore.write
                >[0]['map'],
              });
            }
            return daemonStore.remove({
              projectId: String(params.projectId),
              worktreeId: String(params.worktreeId),
            });
          },
        });

        const longCommandMap = {
          ...MAP,
          children: [],
          buildTestCommand: `pnpm test && echo ${'x'.repeat(5_000)}`,
        };
        await expect(
          persistence.writeSplitPrMap('p1', 'w-long', longCommandMap),
        ).resolves.toBe(true);
        await expect(
          persistence.readSplitPrMap('p1', 'w-long'),
        ).resolves.toEqual(longCommandMap);

        const oversizedCommandMap = {
          ...MAP,
          children: [],
          buildTestCommand: 'y'.repeat(262_145),
        };
        await expect(
          persistence.writeSplitPrMap('p1', 'w-over', oversizedCommandMap),
        ).resolves.toBe(false);
        await expect(
          access(
            join(dataDir, 'workspaces', 'p1', 'split-maps', 'w-over.json'),
          ),
        ).rejects.toThrow();

        // Schema-valid payload exceeding the 8 MiB file bound must be rejected
        // without modifying an existing persisted checkpoint on disk.
        const existingPath = join(
          dataDir,
          'workspaces',
          'p1',
          'split-maps',
          'w-long.json',
        );
        const originalBytes = await readFile(existingPath, 'utf8');
        const oversizedValidMap = {
          ...MAP,
          children: Array.from({ length: 40 }, (_, index) => ({
            index: index + 1,
            title: `child-${index + 1}`,
            type: 'refactor' as const,
            branchName: `feature/x-split-${index + 1}`,
            baseBranch: 'feature/x-split',
            dependsOn: [],
            changes: [{ file: `src/f-${index + 1}.ts`, hunks: 'all' as const }],
            prBodyBase: 'p'.repeat(220_000),
          })),
        };
        await expect(
          persistence.writeSplitPrMap('p1', 'w-long', oversizedValidMap),
        ).resolves.toBe(false);
        expect(await readFile(existingPath, 'utf8')).toBe(originalBytes);

        const legacyIncompatiblePath = join(
          dataDir,
          'workspaces',
          'p1',
          'split-maps',
          'w-incompat.json',
        );
        await mkdir(join(dataDir, 'workspaces', 'p1', 'split-maps'), {
          recursive: true,
        });
        await writeFile(
          legacyIncompatiblePath,
          JSON.stringify({ version: 1, map: oversizedCommandMap }, null, 2),
          'utf8',
        );
        const caught = await persistence
          .readSplitPrMap('p1', 'w-incompat')
          .then(
            () => null,
            (error: unknown) => error,
          );
        expect(caught).toBeInstanceOf(CanopyOperationError);
        if (caught instanceof CanopyOperationError) {
          expect(caught.payload.kind).toBe('failed_precondition');
          expect(caught.payload.code).toBe(
            CORE_PULL_REQUEST_SPLIT_MAP_ERROR_CODES.incompatibleCheckpoint,
          );
        }
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });

    it('mixed-build regression: refuses an old-revision daemon before sending or falling back, while a revision-2 daemon reads a 5,000-char checkpoint', async () => {
      const dataDir = await mkdtemp(join(tmpdir(), 'canopy-split-map-mix-'));
      try {
        const longCommandMap = {
          ...MAP,
          children: [],
          buildTestCommand: `pnpm test && echo ${'c'.repeat(5_000)}`,
        };

        // Case 1: surviving daemon from PR base advertises the operation at
        // version 1 (absent from schemaRevisions) and would answer `{ map: null }`
        // for a 5,000-char command checkpoint if queried.
        const oldBase = await harness({
          dataDir,
          splitMapSchemaRevision: null,
          answer: { map: null },
        });
        await mkdir(join(dataDir, 'workspaces', 'p1', 'split-maps'), {
          recursive: true,
        });
        await writeFile(
          join(dataDir, 'workspaces', 'p1', 'split-maps', 'w-mixed.json'),
          JSON.stringify({ version: 1, map: longCommandMap }, null, 2),
          'utf8',
        );
        const oldBaseErr = await oldBase.persistence
          .readSplitPrMap('p1', 'w-mixed')
          .then(
            () => null,
            (error: unknown) => error,
          );
        expect(oldBaseErr).toBeInstanceOf(oldBase.OperationError);
        if (oldBaseErr instanceof oldBase.OperationError) {
          expect(oldBaseErr.payload.kind).toBe('capability_unavailable');
          expect(oldBaseErr.payload.code).toBe(
            oldBase.reader.DAEMON_SPLIT_PR_MAP_UNSUPPORTED_REVISION_CODE,
          );
          expect(oldBaseErr.payload.retry).toEqual({ kind: 'never' });
          expect(oldBaseErr.payload.details).toEqual({
            operation: 'core.pullRequest.splitMap.read',
            requiredRevision: CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION,
            advertisedRevision: 1,
          });
        }
        // Must refuse before issuing the query and without reading disk.
        expect(oldBase.calls).toEqual([]);

        // Case 2: daemon explicitly advertising schemaRevision 1 or omitting
        // the operation entirely is refused the same way with zero wire calls.
        for (const [label, opts, expectedAdvertised] of [
          ['explicit-v1', { splitMapSchemaRevision: 1 }, 1],
          [
            'unadvertised-op',
            { advertisedOperations: [], splitMapSchemaRevision: null },
            0,
          ],
        ] as const) {
          const older = await harness({
            dataDir,
            ...opts,
            answer: { map: null },
          });
          const err = await older.persistence
            .readSplitPrMap('p1', 'w-mixed')
            .then(
              () => null,
              (error: unknown) => error,
            );
          expect({
            label,
            isOpErr: err instanceof older.OperationError,
          }).toEqual({ label, isOpErr: true });
          if (err instanceof older.OperationError) {
            expect(err.payload.kind).toBe('capability_unavailable');
            expect(err.payload.code).toBe(
              older.reader.DAEMON_SPLIT_PR_MAP_UNSUPPORTED_REVISION_CODE,
            );
            expect(err.payload.details).toEqual({
              operation: 'core.pullRequest.splitMap.read',
              requiredRevision: CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION,
              advertisedRevision: expectedAdvertised,
            });
          }
          expect(older.calls).toEqual([]);
        }

        // Case 3: new-build daemon advertising schemaRevision 2 reads the
        // 5,000-char checkpoint authoritatively.
        const daemonReader = createSplitMapReader({
          dataRoot: dataDir,
          storageKey: (_projectId, worktreeId) => worktreeId,
        });
        const current = await harness({
          dataDir,
          splitMapSchemaRevision: CORE_PULL_REQUEST_SPLIT_MAP_OPERATION_VERSION,
          queryImpl: async (_name, params) => ({
            map: await daemonReader.read({
              projectId: String(params.projectId),
              worktreeId: String(params.worktreeId),
            }),
          }),
        });
        await expect(
          current.persistence.readSplitPrMap('p1', 'w-mixed'),
        ).resolves.toEqual(longCommandMap);
        expect(current.calls).toEqual([
          {
            name: 'core.pullRequest.splitMap.read',
            params: { projectId: 'p1', worktreeId: 'w-mixed' },
          },
        ]);
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });
  });
}
