import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as yaml from 'js-yaml';
import { flushDirectorySync } from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectorySync,
  withOwnerLockFileSync,
} from '@canopy/core-platform/owner-lock-file';
import { createPipelineDefinitionStore } from '@canopy/core-runtime/node/pipeline/store';
import { createDaemonPipelineDefinitionStoreEnvironment } from '@canopy/core-runtime/node/pipeline/store/daemon';
import type { PipelineIndex } from '@canopy/execution-engine/types/pipeline';

const REPOSITORY_ROOT = resolve(__dirname, '../../../../..');
const WRITER = join(__dirname, 'pipeline-definition-writer-process.ts');

let mockRoot = '';

function runWriter(
  prefix: string,
  sharedId: string,
  startAt: number,
): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', WRITER, prefix, '20', sharedId, String(startAt)],
    {
      cwd: REPOSITORY_ROOT,
      env: { ...process.env, CANOPY_DATA_DIR: mockRoot },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stderr }));
  });
}

beforeEach(() => {
  mockRoot = mkdtempSync(join(tmpdir(), 'pipeline-definitions-processes-'));
});
afterEach(() => {
  rmSync(mockRoot, { recursive: true, force: true });
});

import type * as C7524LSCoreStorageTypes from '@canopy/core-runtime/storage';
import type * as C7524LSStore from '@canopy/execution-engine/pipelines/store';
import type * as C7524LSLegacy from '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-legacy-storage';
import type * as C7524LSSeed from '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-seed';
import type * as C7524NodeFs from 'node:fs';
import type * as C7524NodeOs from 'node:os';
import type * as C7524NodePath from 'node:path';
import type * as C7524CorePlatformOwnerLockFile from '@canopy/core-platform/owner-lock-file';
import type * as C7524CorePlatformDirectoryFlush from '@canopy/core-platform/directory-flush';
import type * as C7524CoreRuntimeNodePipelineDaemon from '@canopy/core-runtime/node/pipeline/daemon';
import type * as C7524CoreRuntimeNodePipelineStore from '@canopy/core-runtime/node/pipeline/store';
import type * as C7524CoreRuntimeNodePipelineStoreDaemon from '@canopy/core-runtime/node/pipeline/store/daemon';
import type * as C7524CoreRuntimeStorage from '@canopy/core-runtime/storage';
import type * as C7524ExecutionEngineCanopyPaths from '@canopy/execution-engine/canopy-paths';
import type * as C7524ExecutionEnginePipelinesFsUtils from '@canopy/execution-engine/pipelines/fs-utils';
import type * as C7524ExecutionEnginePipelinesStore from '@canopy/execution-engine/pipelines/store';
import type * as C7524ExecutionEngineTypesPipeline from '@canopy/execution-engine/types/pipeline';
import type * as C7524CorePlatformHostPlatform from '@canopy/core-platform/host-platform';
import type * as C7524ExecutionEngineNodeLibAtomicFile from '@canopy/execution-engine/node/lib/atomic-file';
import type * as C7524NodeCrypto from 'node:crypto';
import type * as C7524NodeChildProcess from 'node:child_process';
import type * as C7524ExecutionEngineNodePipelinesTestsPipelineDefinitionsSeed from '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-seed';
describe('the pipeline definitions writer goldens (CAN-7524)', () => {
  describe('one writer per platform, from the platform-writer golden (CAN-7524)', () => {
    const {
      chmodSync,
      cpSync,
      existsSync,
      mkdirSync,
      mkdtempSync,
      readdirSync,
      realpathSync,
      rmSync,
      statSync,
      writeFileSync,
    } = jest.requireActual<typeof C7524NodeFs>('node:fs');
    const { tmpdir } = jest.requireActual<typeof C7524NodeOs>('node:os');
    const nodePath = jest.requireActual<typeof C7524NodePath>('node:path');
    const { ensurePrivateLockDirectorySync, withOwnerLockFileSync } =
      jest.requireActual<typeof C7524CorePlatformOwnerLockFile>(
        '@canopy/core-platform/owner-lock-file',
      );
    const { flushDirectorySync } = jest.requireActual<
      typeof C7524CorePlatformDirectoryFlush
    >('@canopy/core-platform/directory-flush');
    const { isDaemonPipelineDefinitionOwner } = jest.requireActual<
      typeof C7524CoreRuntimeNodePipelineDaemon
    >('@canopy/core-runtime/node/pipeline/daemon');
    type PipelineDefinitionStore =
      C7524CoreRuntimeNodePipelineStore.PipelineDefinitionStore;
    const { createPipelineDefinitionStore } = jest.requireActual<
      typeof C7524CoreRuntimeNodePipelineStore
    >('@canopy/core-runtime/node/pipeline/store');
    type DAEMON_PIPELINE_DEFINITION_STORE_MODULE =
      typeof C7524CoreRuntimeNodePipelineStoreDaemon.DAEMON_PIPELINE_DEFINITION_STORE_MODULE;
    const {
      createDaemonPipelineDefinitionStoreEnvironment,
      DAEMON_PIPELINE_DEFINITION_STORE_MODULE,
    } = jest.requireActual<typeof C7524CoreRuntimeNodePipelineStoreDaemon>(
      '@canopy/core-runtime/node/pipeline/store/daemon',
    );
    type STORAGE_OWNERSHIP = typeof C7524CoreRuntimeStorage.STORAGE_OWNERSHIP;
    type StorageHostPlatform = C7524CoreRuntimeStorage.StorageHostPlatform;
    type StorageOwnershipRow = C7524CoreRuntimeStorage.StorageOwnershipRow;
    const {
      evaluateAdmittedWriter,
      evaluateStorageWrite,
      STORAGE_OWNERSHIP,
      STORAGE_WRITER_PRINCIPALS,
    } = jest.requireActual<typeof C7524CoreRuntimeStorage>(
      '@canopy/core-runtime/storage',
    );
    const { resetResolvedCanopyDataDirCache } = jest.requireActual<
      typeof C7524ExecutionEngineCanopyPaths
    >('@canopy/execution-engine/canopy-paths');
    const { ensureDir } = jest.requireActual<
      typeof C7524ExecutionEnginePipelinesFsUtils
    >('@canopy/execution-engine/pipelines/fs-utils');
    // The production store itself, by path: jest maps the package specifier
    // to the test-only writable store (CAN-9910).
    const { pipelineDefinitionStore } = jest.requireActual<
      typeof C7524ExecutionEnginePipelinesStore
    >('../../../../execution-engine/src/pipelines/store');
    type PipelineSaveInput =
      C7524ExecutionEngineTypesPipeline.PipelineSaveInput;

    const hostPlatform = jest.requireActual<
      typeof C7524CorePlatformHostPlatform
    >('@canopy/core-platform/host-platform');
    // The in-process store decides by its host's OS, as core-platform reads it.
    beforeEach(() => {
      jest
        .spyOn(hostPlatform, 'hostOperatingSystem')
        .mockImplementation(() => mockPlatform);
    });
    afterEach(() => {
      jest.mocked(hostPlatform.hostOperatingSystem).mockRestore();
    });

    let mockPlatform: 'darwin' | 'linux' | 'win32' = 'darwin';
    // The in-process store decides by its host's OS, as core-platform reads it.

    /*
     * CAN-7524, CAN-9910: the daemon writes the pipeline definitions on
     * macOS, Linux and Windows (Windows spawns hold the owner credential since
     * CAN-5771 D19), so every platform has the one writer. The authority
     * decides with the platform its caller's host passes; this golden passes
     * each one, so it runs on every OS.
     */

    const BUNDLED = nodePath.resolve(
      __dirname,
      '../../../../../packages/desktop-shared/resources/pipelines',
    );

    const definition = (name: string): PipelineSaveInput => ({
      name,
      description: 'One writer per platform',
      icon: '',
      content: {
        name,
        on: { dispatch: {} },
        jobs: { build: { steps: [{ id: 'echo', run: 'echo hi' }] } },
      },
    });

    let root: string;
    const environment = { ...process.env };

    beforeEach(() => {
      root = realpathSync(mkdtempSync(nodePath.join(tmpdir(), 'pdp-')));
      process.env.CANOPY_DATA_DIR = nodePath.join(root, 'data');
      process.env.CANOPY_SECURE_DATA_DIR = nodePath.join(root, 'secure');
      process.env.CANOPY_BUNDLED_RESOURCES_DIR = nodePath.join(
        root,
        'resources',
      );
      resetResolvedCanopyDataDirCache();
      cpSync(BUNDLED, nodePath.join(root, 'resources', 'pipelines'), {
        recursive: true,
      });
    });

    afterEach(() => {
      mockPlatform = 'darwin';
      process.env = { ...environment };
      resetResolvedCanopyDataDirCache();
      rmSync(root, { recursive: true, force: true });
    });

    const ENGINE_STORE_MODULE =
      'packages/execution-engine/src/pipelines/store.ts';

    const admitted = (
      writer: 'daemon' | 'electron_main' | 'desktop_cli',
      module: string,
    ): ReturnType<typeof evaluateAdmittedWriter> =>
      evaluateAdmittedWriter(
        'pipeline_definitions',
        writer,
        module,
        STORAGE_OWNERSHIP,
        mockPlatform,
      );

    const daemonStore = (): PipelineDefinitionStore =>
      createPipelineDefinitionStore(
        createDaemonPipelineDefinitionStoreEnvironment({
          dataRoot: nodePath.join(root, 'data'),
          bundledPipelinesDir: nodePath.join(root, 'resources', 'pipelines'),
          lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
          flushDirectorySync,
          platform: mockPlatform,
        }),
      );

    /** A write's outcome, whether its refusal is thrown or answered. */
    function outcome(write: () => { success: boolean }): 'saved' | 'refused' {
      try {
        return write().success ? 'saved' : 'refused';
      } catch {
        return 'refused';
      }
    }

    /** Electron main's own writes (jest's default writer is the CLI's). */
    const asMain = <T>(run: () => T): T =>
      pipelineDefinitionStore.withStoredPipelineWriter(
        {
          writer: 'electron_main',
          ownership: STORAGE_OWNERSHIP,
          platform: mockPlatform,
        },
        run,
      );

    const userFiles = (): string[] =>
      existsSync(nodePath.join(root, 'data', 'pipelines'))
        ? readdirSync(nodePath.join(root, 'data', 'pipelines')).sort()
        : [];

    describe.each(['darwin', 'linux', 'win32'] as const)(
      'on %s the daemon is the only writer (CAN-7524)',
      (platform) => {
        beforeEach(() => {
          mockPlatform = platform;
        });

        it('admits the daemon and refuses Electron main and the CLI', () => {
          expect(isDaemonPipelineDefinitionOwner(mockPlatform)).toBe(true);
          expect(
            evaluateStorageWrite(
              'pipeline_definitions',
              'daemon',
              STORAGE_OWNERSHIP,
              mockPlatform,
            ),
          ).toEqual({ allowed: true });
          for (const writer of ['electron_main', 'desktop_cli'] as const)
            expect(
              evaluateStorageWrite(
                'pipeline_definitions',
                writer,
                STORAGE_OWNERSHIP,
                mockPlatform,
              ),
            ).toEqual({ allowed: false, reason: 'daemon_owned' });
        });

        it("admits only the daemon's store module: the engine store is refused for every principal", () => {
          expect(
            admitted('daemon', DAEMON_PIPELINE_DEFINITION_STORE_MODULE),
          ).toEqual({ allowed: true });
          expect(admitted('daemon', ENGINE_STORE_MODULE)).toEqual({
            allowed: false,
            reason: 'unadmitted_writer',
          });
          for (const writer of ['electron_main', 'desktop_cli'] as const)
            expect(admitted(writer, ENGINE_STORE_MODULE)).toEqual({
              allowed: false,
              reason: 'daemon_owned',
            });
        });

        it("refuses main's in-process save and writes nothing, while the daemon's commits", () => {
          expect(
            outcome(() =>
              asMain(() =>
                pipelineDefinitionStore.saveStoredPipeline(
                  definition('Main save'),
                ),
              ),
            ),
          ).toBe('refused');
          expect(userFiles()).toEqual([]);
          expect(
            outcome(() =>
              daemonStore().saveStoredPipeline(definition('Daemon save')),
            ),
          ).toBe('saved');
          expect(
            pipelineDefinitionStore
              .listStoredPipelines()
              .data?.map((p) => p.name),
          ).toContain('Daemon save');
        });
      },
    );

    describe('the platform only the host passes (CAN-7524)', () => {
      it('refuses a scoped row decided without a platform, for every principal, and writes nothing', () => {
        // No compiled row is platform-scoped since CAN-9910, so a row scoped
        // to win32 stands in for one.
        const scopedRows = STORAGE_OWNERSHIP.map((row) =>
          row.id === 'pipeline_definitions'
            ? { ...row, legacyPlatforms: ['win32' as const] }
            : row,
        );
        for (const writer of STORAGE_WRITER_PRINCIPALS)
          expect(
            evaluateStorageWrite('pipeline_definitions', writer, scopedRows),
          ).toEqual({ allowed: false, reason: 'platform_required' });
        expect(userFiles()).toEqual([]);
      });

      it('decides an unsupported host (null) as the row is written, for the daemon', () => {
        expect(isDaemonPipelineDefinitionOwner(null)).toBe(true);
        expect(
          evaluateStorageWrite(
            'pipeline_definitions',
            'electron_main',
            STORAGE_OWNERSHIP,
            null,
          ),
        ).toEqual({ allowed: false, reason: 'daemon_owned' });
      });

      it("admits a legacy row's own writer module with or without a platform", () => {
        for (const platform of [undefined, null, 'darwin', 'win32'] as const)
          expect(
            evaluateAdmittedWriter(
              'pipeline_local_metadata',
              'electron_main',
              'main/pipelines/pipeline-local-metadata-store',
              STORAGE_OWNERSHIP,
              platform,
            ),
          ).toEqual({ allowed: true });
      });

      it('decides a row without legacyPlatforms the same with or without a platform', () => {
        const platforms: (StorageHostPlatform | undefined)[] = [
          undefined,
          null,
          'darwin',
          'linux',
          'win32',
        ];
        for (const namespace of [
          'pipeline_local_metadata',
          'operation_ledger',
          'pipeline_definitions',
          'pipeline_definition_replays',
        ] as const)
          for (const writer of STORAGE_WRITER_PRINCIPALS) {
            const unscoped = evaluateStorageWrite(
              namespace,
              writer,
              STORAGE_OWNERSHIP,
            );
            for (const platform of platforms)
              expect(
                evaluateStorageWrite(
                  namespace,
                  writer,
                  STORAGE_OWNERSHIP,
                  platform,
                ),
              ).toEqual(unscoped);
          }
      });
    });

    // Modes are POSIX permissions; Windows keeps none of them.
    const itPosix = process.platform === 'win32' ? it.skip : it;
    const modeOf = (path: string): number => statSync(path).mode & 0o777;

    describe('the write receipts follow the definitions to their writer (CAN-7524)', () => {
      it.each(['darwin', 'linux', 'win32'] as const)(
        'on %s admits the daemon and refuses Electron main and the CLI',
        (platform) => {
          expect(
            evaluateStorageWrite(
              'pipeline_definition_replays',
              'daemon',
              STORAGE_OWNERSHIP,
              platform,
            ),
          ).toEqual({ allowed: true });
          for (const writer of ['electron_main', 'desktop_cli'] as const)
            expect(
              evaluateStorageWrite(
                'pipeline_definition_replays',
                writer,
                STORAGE_OWNERSHIP,
                platform,
              ),
            ).toEqual({ allowed: false, reason: 'daemon_owned' });
        },
      );

      it('is scoped exactly as the definitions row, so one host has one writer of both', () => {
        const scoped = (id: string): unknown => {
          const row = ROWS.find((candidate) => candidate.id === id);
          return {
            transitionOwner: row?.transitionOwner,
            legacyPlatforms: row?.legacyPlatforms,
          };
        };
        expect(scoped('pipeline_definition_replays')).toEqual(
          scoped('pipeline_definitions'),
        );
        expect(scoped('pipeline_definitions')).toEqual({
          transitionOwner: 'daemon',
          legacyPlatforms: undefined,
        });
      });
    });

    describe('the share-link folder main creates itself (CAN-7524)', () => {
      itPosix(
        'creates a folder with no mode exactly as before, under the umask',
        () => {
          const folder = nodePath.join(root, 'plain');
          expect(ensureDir(folder)).toBe(true);
          expect(modeOf(folder)).toBe(0o777 & ~process.umask());
        },
      );

      itPosix(
        'creates a new folder owner-only, and never changes an existing one',
        () => {
          const fresh = nodePath.join(root, 'fresh');
          expect(ensureDir(fresh, 0o700)).toBe(true);
          expect(modeOf(fresh)).toBe(0o700);
          const existing = nodePath.join(root, 'existing');
          mkdirSync(existing);
          chmodSync(existing, 0o755);
          expect(ensureDir(existing, 0o700)).toBe(true);
          expect(modeOf(existing)).toBe(0o755);
        },
      );

      itPosix(
        "leaves main's definition save refused, and the daemon's store writes into main's folder without changing it",
        () => {
          mockPlatform = 'darwin';
          const folder = nodePath.join(root, 'data', 'pipelines');
          const links = nodePath.join(folder, '.project-share-links.json');
          // As main's share-link write does: the folder, then its own file.
          expect(ensureDir(folder, 0o700)).toBe(true);
          writeFileSync(links, '{}\n');
          expect(
            outcome(() =>
              asMain(() =>
                pipelineDefinitionStore.saveStoredPipeline(
                  definition('Main save'),
                ),
              ),
            ),
          ).toBe('refused');
          expect(userFiles()).toEqual(['.project-share-links.json']);
          expect(
            outcome(() =>
              daemonStore().saveStoredPipeline(definition('Daemon save')),
            ),
          ).toBe('saved');
          expect(modeOf(folder)).toBe(0o700);
          expect(existsSync(links)).toBe(true);
        },
      );
    });

    const PLATFORMS: readonly (StorageHostPlatform | undefined)[] = [
      undefined,
      null,
      'darwin',
      'linux',
      'win32',
    ];
    const ROWS: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP;

    // a platform-scoped admission once refused every legacy row's
    // own writers (76ec7f8de8a). Every row the platform doesn't scope admits its
    // writer modules as on develop, whatever platform its caller passes.
    describe('every row without legacyPlatforms admits its writer modules as on develop (CAN-7524)', () => {
      const unscoped = ROWS.filter(
        (row) =>
          (row.admittedWriters?.length ?? 0) > 0 &&
          (row.legacyPlatforms?.length ?? 0) === 0,
      );

      it('covers every such row', () => {
        expect(unscoped.length).toBeGreaterThan(1);
      });

      it.each(unscoped.map((row) => [row.id, row] as const))(
        '%s',
        (_id, row) => {
          const principals =
            row.transitionOwner === 'daemon'
              ? (['daemon'] as const)
              : row.currentWriters.filter((writer) => writer !== 'daemon');
          const expected =
            row.transitionOwner === 'offline'
              ? { allowed: false, reason: 'offline' }
              : { allowed: true };
          for (const writer of principals)
            for (const module of row.admittedWriters ?? [])
              for (const platform of PLATFORMS)
                expect({
                  writer,
                  module,
                  platform,
                  decision: evaluateAdmittedWriter(
                    row.id,
                    writer,
                    module,
                    ROWS,
                    platform,
                  ),
                }).toEqual({ writer, module, platform, decision: expected });
        },
      );
    });

    // <data>/pipelines is a container row of its own. The daemon's share
    // links writer creates the folder on every platform (CAN-9910 S1); each
    // file beneath it is still decided by its own row.
    describe('the definitions folder as a container (CAN-7524)', () => {
      const PIPELINE_SERVICE = 'main/pipelines/pipeline-service';
      const SHARE_LINKS_WRITER =
        'packages/core-runtime/src/node/pipeline/project/share-links-store.ts';

      it.each(['darwin', 'linux', 'win32'] as const)(
        'on %s the daemon creates the folder and writes the share links under their own row; main writes neither links nor a definition',
        (platform) => {
          mockPlatform = platform;
          const folder = nodePath.join(root, 'data', 'pipelines');
          expect(ensureDir(folder, 0o700)).toBe(true);
          expect(existsSync(folder)).toBe(true);
          expect(
            evaluateAdmittedWriter(
              'pipeline_project_share_links',
              'daemon',
              SHARE_LINKS_WRITER,
              STORAGE_OWNERSHIP,
              platform,
            ),
          ).toEqual({ allowed: true });
          expect(
            evaluateAdmittedWriter(
              'pipeline_project_share_links',
              'electron_main',
              PIPELINE_SERVICE,
              STORAGE_OWNERSHIP,
              platform,
            ),
          ).toEqual({ allowed: false, reason: 'daemon_owned' });
          expect(
            evaluateAdmittedWriter(
              'pipeline_definitions',
              'electron_main',
              PIPELINE_SERVICE,
              STORAGE_OWNERSHIP,
              platform,
            ),
          ).toEqual({ allowed: false, reason: 'daemon_owned' });
        },
      );

      it('compiles no row for the folder, so it admits no file write', () => {
        expect(ROWS.map((row) => row.id)).not.toContain('pipelines_root');
      });
    });
  });

  describe('pipeline definition admission, from its qualification (CAN-7524)', () => {
    const { mkdirSync, mkdtempSync, readFileSync, rmSync } =
      jest.requireActual<typeof C7524NodeFs>('node:fs');
    const { tmpdir } = jest.requireActual<typeof C7524NodeOs>('node:os');
    const nodePath = jest.requireActual<typeof C7524NodePath>('node:path');
    type DAEMON_PIPELINE_DEFINITION_STORE_MODULE =
      typeof C7524CoreRuntimeNodePipelineStoreDaemon.DAEMON_PIPELINE_DEFINITION_STORE_MODULE;
    const { DAEMON_PIPELINE_DEFINITION_STORE_MODULE } = jest.requireActual<
      typeof C7524CoreRuntimeNodePipelineStoreDaemon
    >('@canopy/core-runtime/node/pipeline/store/daemon');
    const { writeFileAtomicallySync } = jest.requireActual<
      typeof C7524ExecutionEngineNodeLibAtomicFile
    >('@canopy/execution-engine/node/lib/atomic-file');

    let root = '';
    beforeEach(() => {
      root = mkdtempSync(
        nodePath.join(tmpdir(), 'pipeline-definition-admission-'),
      );
      mkdirSync(nodePath.join(root, 'pipelines'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("admits the daemon's store module and refuses execution-engine's store, another module or a desktop_cli principal", () => {
      const file = nodePath.join(root, 'pipelines', 'abc-123.yaml');
      writeFileAtomicallySync(file, 'stored', {
        admittedWriter: {
          namespace: 'pipeline_definitions',
          writer: 'daemon',
          module: DAEMON_PIPELINE_DEFINITION_STORE_MODULE,
        },
      });
      expect(readFileSync(file, 'utf8')).toBe('stored');
      const refusals = [
        {
          writer: 'daemon',
          module: 'packages/execution-engine/src/pipelines/store.ts',
          reason: 'unadmitted_writer',
        },
        {
          writer: 'daemon',
          module: 'shared/pipelines/other-store',
          reason: 'unadmitted_writer',
        },
        {
          writer: 'desktop_cli',
          module: DAEMON_PIPELINE_DEFINITION_STORE_MODULE,
          reason: 'daemon_owned',
        },
        {
          writer: 'desktop_cli',
          module: 'packages/execution-engine/src/pipelines/store.ts',
          reason: 'daemon_owned',
        },
      ] as const;
      for (const { writer, module, reason } of refusals) {
        let failure: unknown;
        try {
          writeFileAtomicallySync(file, 'other', {
            admittedWriter: {
              namespace: 'pipeline_definitions',
              writer,
              module,
            },
          });
        } catch (error) {
          failure = error;
        }
        expect({ writer, module, failure }).toMatchObject({
          writer,
          module,
          failure: { name: 'StorageWriteRefusedError', reason },
        });
        expect(readFileSync(file, 'utf8')).toBe('stored');
      }
    });
  });

  describe('the definitions writer, from the store qualification (CAN-7524, CAN-7690)', () => {
    const { createHash } =
      jest.requireActual<typeof C7524NodeCrypto>('node:crypto');
    const fs = jest.requireActual<typeof C7524NodeFs>('node:fs');
    const { tmpdir } = jest.requireActual<typeof C7524NodeOs>('node:os');
    const nodePath = jest.requireActual<typeof C7524NodePath>('node:path');
    const { flushDirectorySync } = jest.requireActual<
      typeof C7524CorePlatformDirectoryFlush
    >('@canopy/core-platform/directory-flush');
    const { ensurePrivateLockDirectorySync, withOwnerLockFileSync } =
      jest.requireActual<typeof C7524CorePlatformOwnerLockFile>(
        '@canopy/core-platform/owner-lock-file',
      );
    type PipelineDefinitionStore =
      C7524CoreRuntimeNodePipelineStore.PipelineDefinitionStore;
    const {
      createPipelineDefinitionStore,
      createStoredPipelineDefinitionWriter,
    } = jest.requireActual<typeof C7524CoreRuntimeNodePipelineStore>(
      '@canopy/core-runtime/node/pipeline/store',
    );
    const { createDaemonPipelineDefinitionStoreEnvironment } =
      jest.requireActual<typeof C7524CoreRuntimeNodePipelineStoreDaemon>(
        '@canopy/core-runtime/node/pipeline/store/daemon',
      );
    type PipelineIndex = C7524ExecutionEngineTypesPipeline.PipelineIndex;
    type PipelineSaveInput =
      C7524ExecutionEngineTypesPipeline.PipelineSaveInput;

    let mockRoot = '';
    let mockFailIndex = false;
    let mockOrder: string[] = [];

    /*
     * The definitions store as the daemon composes it (CAN-7524), over the
     * test root. Its index installs are recorded, and one can be made to fail.
     */
    function daemonStore(): PipelineDefinitionStore {
      const environment = createDaemonPipelineDefinitionStoreEnvironment({
        platform: 'darwin',
        dataRoot: mockRoot,
        bundledPipelinesDir: nodePath.join(mockRoot, 'bundled'),
        lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
        flushDirectorySync,
      });
      return createPipelineDefinitionStore({
        ...environment,
        installUserFile: (fileName, data, claim) => {
          if (fileName === 'index.json') {
            mockOrder.push('index');
            if (mockFailIndex) {
              mockFailIndex = false;
              throw new Error('index failed');
            }
          }
          environment.installUserFile(fileName, data, claim);
        },
      });
    }
    let store: PipelineDefinitionStore;

    const input = (name = 'Review'): PipelineSaveInput => ({
      name,
      description: '',
      icon: '',
      content: {
        name,
        on: 'dispatch',
        jobs: { build: { steps: [{ run: 'echo ok' }] } },
      },
    });
    const indexPath = (): string =>
      nodePath.join(mockRoot, 'pipelines', 'index.json');
    const bytes = (): string => fs.readFileSync(indexPath(), 'utf8');
    const index = (): PipelineIndex => JSON.parse(bytes()) as PipelineIndex;
    const document = (id: string): string =>
      nodePath.join(mockRoot, 'pipelines', `${id}.yaml`);
    function saved(name = 'Review'): string {
      const result = store.saveStoredPipeline(input(name));
      if (!result.success || !result.data) throw new Error(result.error);
      return result.data.id;
    }
    function seed(
      entries: unknown[],
      rest: Record<string, unknown> = {},
    ): void {
      fs.writeFileSync(
        indexPath(),
        JSON.stringify({ ...rest, pipelines: entries }),
      );
    }

    beforeEach(() => {
      mockRoot = fs.mkdtempSync(nodePath.join(tmpdir(), 'store-persistence-'));
      fs.mkdirSync(nodePath.join(mockRoot, 'pipelines'));
      mockFailIndex = false;
      mockOrder = [];
      store = daemonStore();
    });
    afterEach(() => {
      fs.rmSync(mockRoot, { recursive: true, force: true });
    });

    it('the definitions writer removes an unlisted document only while its bytes match, and refuses a changed or listed one as a revision conflict (CAN-7524)', async () => {
      const writer = createStoredPipelineDefinitionWriter(store);
      const context = { scope: {}, signal: new AbortController().signal };
      const sha = (text: string): string =>
        createHash('sha256').update(text).digest('hex');
      const text = 'name: Unlisted\non: dispatch\njobs: {}\n';
      fs.writeFileSync(document('unlisted-1'), text);
      await expect(
        writer.removeUnlisted?.('unlisted-1', sha('other'), context),
      ).rejects.toMatchObject({ code: 'core.pipeline.revisionConflict' });
      expect(fs.readFileSync(document('unlisted-1'), 'utf8')).toBe(text);
      await expect(
        writer.removeUnlisted?.('unlisted-1', sha(text), context),
      ).resolves.toBe(true);
      expect(fs.existsSync(document('unlisted-1'))).toBe(false);
      await expect(
        writer.removeUnlisted?.('unlisted-1', sha(text), context),
      ).resolves.toBe(false);
      const listed = saved();
      const listedText = fs.readFileSync(document(listed), 'utf8');
      await expect(
        writer.removeUnlisted?.(listed, sha(listedText), context),
      ).rejects.toMatchObject({ code: 'core.pipeline.revisionConflict' });
      expect(store.readStoredPipelinePresence(listed)).toBe('present');
      // A newer list refuses it as it refuses a delete.
      // Version 2 is the daemon's own format (CAN-9910), so a newer index is 3.
      seed(index().pipelines, { version: 3, future: true });
      fs.writeFileSync(document('unlisted-2'), text);
      await expect(
        writer.removeUnlisted?.('unlisted-2', sha(text), context),
      ).rejects.toMatchObject({ code: 'core.pipeline.sourceUnavailable' });
      expect(fs.readFileSync(document('unlisted-2'), 'utf8')).toBe(text);
    });

    it('reads the owner record under its data root, and refuses a save once it hands the row back to the app (CAN-7690)', () => {
      const record = nodePath.join(
        mockRoot,
        'storage-records',
        'pipeline_definitions',
        'owner-flip.json',
      );
      fs.mkdirSync(nodePath.join(record, '..'), { recursive: true });
      fs.writeFileSync(
        record,
        JSON.stringify({
          namespaceId: 'pipeline_definitions',
          fromOwner: 'daemon',
          toOwner: 'legacy',
          workPackage: 'W6',
          backupRecord: `storage-records/pipeline_definitions/namespace-backup.json#sha256:${'a'.repeat(64)}`,
          flippedAt: '2026-11-24T10:00:00.000Z',
        }),
      );
      expect(store.writeStoredPipeline(input('Refused'))).toMatchObject({
        ok: false,
        reason: 'owner_moved',
        owner: 'legacy',
      });
      expect(fs.readdirSync(nodePath.join(mockRoot, 'pipelines'))).toEqual([]);
    });
  });

  describe('the legacy storage fixture, from its suite (CAN-8170, CAN-7524)', () => {
    const { mkdirSync, mkdtempSync, realpathSync, rmSync } =
      jest.requireActual<typeof C7524NodeFs>('node:fs');
    const { tmpdir } = jest.requireActual<typeof C7524NodeOs>('node:os');
    const nodePath = jest.requireActual<typeof C7524NodePath>('node:path');
    const CoreStorage = jest.requireActual<typeof C7524CoreRuntimeStorage>(
      '@canopy/core-runtime/storage',
    );
    const { DAEMON_PIPELINE_DEFINITION_STORE_MODULE } = jest.requireActual<
      typeof C7524CoreRuntimeNodePipelineStoreDaemon
    >('@canopy/core-runtime/node/pipeline/store/daemon');
    const { resetResolvedCanopyDataDirCache } = jest.requireActual<
      typeof C7524ExecutionEngineCanopyPaths
    >('@canopy/execution-engine/canopy-paths');
    type PipelineSaveInput =
      C7524ExecutionEngineTypesPipeline.PipelineSaveInput;

    /*
     * CAN-8170, after CAN-7524: the fixture that keeps the definitions suites
     * green across the flip. Today's rows name the daemon's own store the only
     * writer, and this process's store writes nothing, so a seed runs through
     * the daemon's store. The legacy rows still pin the pre-flip ownership
     * decision, admitting the in-process writers.
     */

    const DAEMON_OWNED: readonly C7524LSCoreStorageTypes.StorageOwnershipRow[] =
      CoreStorage.STORAGE_OWNERSHIP.map(
        (row): C7524LSCoreStorageTypes.StorageOwnershipRow =>
          row.id === 'pipeline_definitions'
            ? { ...row, transitionOwner: 'daemon', currentWriters: [] }
            : row,
      );

    const saved: PipelineSaveInput = {
      name: 'C7524LSLegacy storage',
      description: '',
      icon: '',
      content: {
        name: 'C7524LSLegacy storage',
        on: { dispatch: {} },
        jobs: { build: { steps: [{ id: 'echo', run: 'echo hi' }] } },
      },
    };

    const definitions = (
      rows: readonly C7524LSCoreStorageTypes.StorageOwnershipRow[],
    ): C7524LSCoreStorageTypes.StorageOwnershipRow | undefined =>
      rows.find((row) => row.id === 'pipeline_definitions');

    let root: string;
    const environment = { ...process.env };
    beforeEach(() => {
      root = realpathSync(mkdtempSync(nodePath.join(tmpdir(), 'pdls-')));
      process.env.CANOPY_DATA_DIR = nodePath.join(root, 'data');
      process.env.CANOPY_SECURE_DATA_DIR = nodePath.join(root, 'secure');
      process.env.CANOPY_BUNDLED_RESOURCES_DIR = nodePath.join(
        root,
        'resources',
      );
      resetResolvedCanopyDataDirCache();
    });
    afterEach(() => {
      process.env = { ...environment };
      resetResolvedCanopyDataDirCache();
      rmSync(root, { recursive: true, force: true });
      jest.dontMock('@canopy/core-runtime/storage');
    });

    /** The store and fixture as a build whose compiled rows are `rows`. */
    interface Loaded {
      store: typeof C7524LSStore;
      legacy: typeof C7524LSLegacy;
      seed: typeof C7524LSSeed;
    }

    function loadWithRows(
      rows: readonly C7524LSCoreStorageTypes.StorageOwnershipRow[],
    ): Loaded {
      let loaded: Loaded | undefined;
      jest.isolateModules(() => {
        jest.doMock('@canopy/core-runtime/storage', () => ({
          ...jest.requireActual<typeof CoreStorage>(
            '@canopy/core-runtime/storage',
          ),
          STORAGE_OWNERSHIP: rows,
        }));
        loaded = {
          store: jest.requireActual<typeof C7524LSStore>(
            '@canopy/execution-engine/pipelines/store',
          ),
          legacy: jest.requireActual<typeof C7524LSLegacy>(
            '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-legacy-storage',
          ),
          seed: jest.requireActual<typeof C7524LSSeed>(
            '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-seed',
          ),
        };
      });
      if (!loaded) throw new Error('modules did not load');
      return loaded;
    }

    describe('pipeline definitions legacy storage fixture (CAN-8170)', () => {
      it("seeds through the daemon's store on today's rows, which name it the writer (CAN-7524)", () => {
        const { store, legacy, seed } = loadWithRows(
          CoreStorage.STORAGE_OWNERSHIP,
        );
        expect(definitions(CoreStorage.STORAGE_OWNERSHIP)).toMatchObject({
          transitionOwner: 'daemon',
          admittedWriters: [DAEMON_PIPELINE_DEFINITION_STORE_MODULE],
        });
        expect(
          definitions(
            legacy.legacyPipelineDefinitionRows(CoreStorage.STORAGE_OWNERSHIP),
          ),
        ).toMatchObject({
          transitionOwner: 'legacy',
          currentWriters: ['desktop_cli', 'electron_main'],
        });
        expect(
          seed.seedAsDefinitionsWriter((seeds) =>
            seeds.writeStoredPipeline(saved, { createId: 'today' }),
          ),
        ).toMatchObject({ ok: true });
        expect(store.getStoredPipeline('today')).toMatchObject({
          success: true,
        });
      });

      it('seeds once the rows name the daemon, where a plain write is refused', () => {
        const { store, seed } = loadWithRows(DAEMON_OWNED);
        // The folder is the daemon's to create; this process only finds it.
        mkdirSync(nodePath.join(root, 'data', 'pipelines'), {
          recursive: true,
        });
        const plain = store.writeStoredPipeline(saved, { createId: 'plain' });
        expect(plain).toMatchObject({ ok: false });
        expect(plain.ok ? '' : plain.message).toContain(
          'saved by the background service',
        );
        expect(
          seed.seedAsDefinitionsWriter((seeds) =>
            seeds.writeStoredPipeline(saved, { createId: 'seeded' }),
          ),
        ).toMatchObject({ ok: true });
        expect(store.getStoredPipeline('seeded')).toMatchObject({
          success: true,
        });
        expect(store.getStoredPipeline('plain')).toMatchObject({
          success: false,
        });
      });

      it("seeds through the daemon's store once the rows admit it, where this process's store is refused", () => {
        const rows: readonly C7524LSCoreStorageTypes.StorageOwnershipRow[] =
          DAEMON_OWNED.map(
            (row): C7524LSCoreStorageTypes.StorageOwnershipRow =>
              row.id === 'pipeline_definitions'
                ? {
                    ...row,
                    admittedWriters: [DAEMON_PIPELINE_DEFINITION_STORE_MODULE],
                  }
                : row,
          );
        const { store, seed } = loadWithRows(rows);
        expect(
          seed.seedAsDefinitionsWriter(() =>
            store.writeStoredPipeline(saved, { createId: 'in-process' }),
          ),
        ).toMatchObject({ ok: false });
        expect(
          seed.seedAsDefinitionsWriter((seeds) =>
            seeds.writeStoredPipeline(saved, { createId: 'daemon-store' }),
          ),
        ).toMatchObject({ ok: true });
        expect(store.getStoredPipeline('daemon-store')).toMatchObject({
          success: true,
        });
        expect(store.getStoredPipeline('in-process')).toMatchObject({
          success: false,
        });
      });
    });
  });

  describe('the definitions store on every host, from its suite (CAN-5092, CAN-7524)', () => {
    type ChildProcess = C7524NodeChildProcess.ChildProcess;
    const {
      cpSync,
      mkdtempSync,
      readdirSync,
      readFileSync,
      realpathSync,
      rmSync,
      writeFileSync,
    } = jest.requireActual<typeof C7524NodeFs>('node:fs');
    const { tmpdir } = jest.requireActual<typeof C7524NodeOs>('node:os');
    const nodePath = jest.requireActual<typeof C7524NodePath>('node:path');
    const { flushDirectorySync } = jest.requireActual<
      typeof C7524CorePlatformDirectoryFlush
    >('@canopy/core-platform/directory-flush');
    const { ensurePrivateLockDirectorySync, withOwnerLockFileSync } =
      jest.requireActual<typeof C7524CorePlatformOwnerLockFile>(
        '@canopy/core-platform/owner-lock-file',
      );
    type PipelineDefinitionStore =
      C7524CoreRuntimeNodePipelineStore.PipelineDefinitionStore;
    const { createPipelineDefinitionStore } = jest.requireActual<
      typeof C7524CoreRuntimeNodePipelineStore
    >('@canopy/core-runtime/node/pipeline/store');
    const { createDaemonPipelineDefinitionStoreEnvironment } =
      jest.requireActual<typeof C7524CoreRuntimeNodePipelineStoreDaemon>(
        '@canopy/core-runtime/node/pipeline/store/daemon',
      );
    const { resetResolvedCanopyDataDirCache } = jest.requireActual<
      typeof C7524ExecutionEngineCanopyPaths
    >('@canopy/execution-engine/canopy-paths');
    const { pipelineDefinitionStore } = jest.requireActual<
      typeof C7524ExecutionEnginePipelinesStore
    >('@canopy/execution-engine/pipelines/store');
    type PipelineSaveInput =
      C7524ExecutionEngineTypesPipeline.PipelineSaveInput;

    const directoryFlush = jest.requireActual<
      typeof C7524CorePlatformDirectoryFlush
    >('@canopy/core-platform/directory-flush');
    beforeEach(() => {
      const actualFlush = directoryFlush.flushDirectorySync;
      jest
        .spyOn(directoryFlush, 'flushDirectorySync')
        .mockImplementation((directory: string): 'flushed' => {
          mockFlush(directory);
          return actualFlush(directory);
        });
    });
    afterEach(() => {
      jest.mocked(directoryFlush.flushDirectorySync).mockRestore();
    });

    const mockFlush = jest.fn<void, [string]>();

    /*
     * CAN-5092 option B: the definitions store moved to core-runtime with its
     * host facts injected. The daemon gets its own environment over its data
     * root, with its own atomic install, and since CAN-7524 it is the only
     * writer. These pin that execution-engine's binding reads back what the
     * daemon writes, through the same layout and lock, and that the daemon's
     * install keeps atomic-file's outcomes.
     */

    const REPOSITORY_ROOT = nodePath.resolve(__dirname, '../../../../..');
    const BUNDLED = nodePath.resolve(
      REPOSITORY_ROOT,
      'packages/desktop-shared/resources/pipelines',
    );

    const definition = (name: string): PipelineSaveInput => ({
      name,
      description: 'Host parity',
      icon: '',
      content: {
        name,
        on: { dispatch: {} },
        jobs: { build: { steps: [{ id: 'echo', run: 'echo hi' }] } },
      },
    });

    let root: string;
    const children = new Set<ChildProcess>();
    const environment = { ...process.env };

    beforeEach(() => {
      root = realpathSync(mkdtempSync(nodePath.join(tmpdir(), 'pdh-')));
      process.env.CANOPY_DATA_DIR = nodePath.join(root, 'daemon', 'data');
      process.env.CANOPY_SECURE_DATA_DIR = nodePath.join(
        root,
        'daemon',
        'secure',
      );
      process.env.CANOPY_BUNDLED_RESOURCES_DIR = nodePath.join(
        root,
        'daemon',
        'resources',
      );
      resetResolvedCanopyDataDirCache();
      cpSync(BUNDLED, nodePath.join(root, 'daemon', 'resources', 'pipelines'), {
        recursive: true,
      });
      mockFlush.mockReset();
    });

    afterEach(async () => {
      for (const child of children) child.kill('SIGKILL');
      await Promise.all(
        [...children].map((child) =>
          child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve()
            : new Promise((done) => child.once('exit', done)),
        ),
      );
      children.clear();
      process.env = { ...environment };
      resetResolvedCanopyDataDirCache();
      rmSync(root, { recursive: true, force: true });
    });

    function daemonStore(): PipelineDefinitionStore {
      return createPipelineDefinitionStore(
        createDaemonPipelineDefinitionStoreEnvironment({
          platform: 'darwin',
          dataRoot: nodePath.join(root, 'daemon', 'data'),
          bundledPipelinesDir: nodePath.join(
            root,
            'daemon',
            'resources',
            'pipelines',
          ),
          lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
          flushDirectorySync,
        }),
      );
    }

    /** A store result with its clock fields set aside. */
    function withoutClock(value: unknown): unknown {
      return JSON.parse(
        JSON.stringify(value ?? null, (key, field: unknown) =>
          key === 'createdAt' || key === 'updatedAt' ? '-' : field,
        ),
      );
    }

    describe('definitions store over the daemon environment (CAN-5092)', () => {
      it("reads back through execution-engine's binding what the daemon writes", () => {
        const daemon = daemonStore();
        const steps: [string, () => { ok: boolean }][] = [
          [
            'create',
            () =>
              daemon.writeStoredPipeline(definition('Parity'), {
                createId: 'parity',
              }),
          ],
          [
            'update',
            () =>
              daemon.writeStoredPipeline(
                { ...definition('Parity, updated'), id: 'parity' },
                { expectedRevision: 1, requireExisting: true },
              ),
          ],
          [
            'second',
            () =>
              daemon.writeStoredPipeline(definition('Second'), {
                createId: 'second',
              }),
          ],
          [
            'remove',
            () =>
              daemon.removeStoredPipeline('second', { expectedRevision: 1 }),
          ],
        ];
        const read = (store: PipelineDefinitionStore): unknown =>
          withoutClock({
            listed: store
              .listStoredPipelines()
              .data?.map(({ id, source, revision }) => ({
                id,
                source,
                revision,
              })),
            definitions: ['parity', 'second'].map((id) => ({
              stored: store.getStoredPipeline(id),
              revision: store.readStoredPipelineRevision(id),
            })),
          });
        for (const [step, run] of steps) {
          expect({ step, ok: run().ok }).toEqual({ step, ok: true });
          expect({ step, read: read(pipelineDefinitionStore) }).toEqual({
            step,
            read: read(daemon),
          });
        }
        expect(daemon.readStoredPipelineRevision('parity')).toEqual({
          source: 'user',
          revision: 2,
        });
      });

      // On a case-insensitive disk `Case-Flow.yaml` opens `case-flow.yaml`.
      it('refuses a chosen create id that differs from a stored one only by case', () => {
        const daemon = daemonStore();
        const folder = nodePath.join(root, 'daemon', 'data', 'pipelines');
        const userIds = (): string[] =>
          (daemon.listStoredPipelines().data ?? [])
            .filter(({ source }) => source === 'user')
            .map(({ id }) => id)
            .sort();
        const documents = (): string[] =>
          readdirSync(folder)
            .filter((name) => name.endsWith('.yaml'))
            .sort();
        for (const createId of ['case-flow', 'case-orphan'])
          expect(
            daemon.writeStoredPipeline(definition('Case'), { createId }).ok,
          ).toBe(true);
        // A create killed before its index install leaves `case-orphan` unindexed.
        const indexPath = nodePath.join(folder, 'index.json');
        const index = JSON.parse(readFileSync(indexPath, 'utf8')) as {
          pipelines: { id: string }[];
        };
        writeFileSync(
          indexPath,
          JSON.stringify({
            ...index,
            pipelines: index.pipelines.filter(({ id }) => id !== 'case-orphan'),
          }),
        );
        const bytes = documents().map((name) =>
          readFileSync(nodePath.join(folder, name)),
        );

        for (const createId of ['Case-Flow', 'CASE-ORPHAN'])
          expect({
            createId,
            result: daemon.writeStoredPipeline(definition('Case'), {
              createId,
            }),
          }).toMatchObject({
            createId,
            result: { ok: false, reason: 'exists' },
          });
        expect(userIds()).toEqual(['case-flow']);
        expect(documents()).toEqual(['case-flow.yaml', 'case-orphan.yaml']);
        expect(
          documents().map((name) => readFileSync(nodePath.join(folder, name))),
        ).toEqual(bytes);

        // The same id, exactly, still adopts its unindexed document.
        expect(
          daemon.writeStoredPipeline(definition('Case'), {
            createId: 'case-orphan',
          }).ok,
        ).toBe(true);
        expect(userIds()).toEqual(['case-flow', 'case-orphan']);
      });
    });
  });

  describe('the store writer context, from its suite (CAN-5092 S1b, CAN-7524)', () => {
    const { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } =
      jest.requireActual<typeof C7524NodeFs>('node:fs');
    const { tmpdir } = jest.requireActual<typeof C7524NodeOs>('node:os');
    const nodePath = jest.requireActual<typeof C7524NodePath>('node:path');
    type StorageOwnershipRow = C7524CoreRuntimeStorage.StorageOwnershipRow;
    const { STORAGE_OWNERSHIP } = jest.requireActual<
      typeof C7524CoreRuntimeStorage
    >('@canopy/core-runtime/storage');
    const { resetResolvedCanopyDataDirCache } = jest.requireActual<
      typeof C7524ExecutionEngineCanopyPaths
    >('@canopy/execution-engine/canopy-paths');
    const {
      getStoredPipeline,
      removeStoredPipeline,
      withStoredPipelineWriter,
      writeStoredPipeline,
    } = jest.requireActual<typeof C7524ExecutionEnginePipelinesStore>(
      '@canopy/execution-engine/pipelines/store',
    );
    const { seedAsDefinitionsWriter } = jest.requireActual<
      typeof C7524ExecutionEngineNodePipelinesTestsPipelineDefinitionsSeed
    >(
      '@canopy/execution-engine/node/pipelines/__tests__/pipeline-definitions-seed',
    );
    type PipelineSaveInput =
      C7524ExecutionEngineTypesPipeline.PipelineSaveInput;

    /*
     * CAN-5092 S1b, flipped by CAN-7524: a writer context only chooses which
     * principal this process's store claims. Under the pre-flip rows, pinned
     * here, a daemon writer is refused before anything is touched. Whatever the
     * rows and writer, this process's store now writes nothing: the compiled
     * rows name the daemon's own store the only writer of pipeline_definitions,
     * so a definition is the daemon's to save, here seeded through the
     * daemon's store.
     */

    /** The rows before the flip, pinned, so their claims hold after it. */
    const LEGACY_ROWS: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP.map(
      (row): StorageOwnershipRow =>
        row.id === 'pipeline_definitions'
          ? {
              ...row,
              transitionOwner: 'legacy',
              currentWriters: ['desktop_cli', 'electron_main'],
            }
          : row,
    );

    const DAEMON_OWNED: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP.map(
      (row): StorageOwnershipRow =>
        row.id === 'pipeline_definitions'
          ? { ...row, transitionOwner: 'daemon', currentWriters: [] }
          : row,
    );

    const saved: PipelineSaveInput = {
      name: 'Writer context',
      description: '',
      icon: '',
      content: {
        name: 'Writer context',
        on: { dispatch: {} },
        jobs: {
          build: { steps: [{ id: 'echo', run: 'echo hi' }] },
        },
      },
    };

    let root: string;
    const environment = { ...process.env };
    beforeEach(() => {
      root = realpathSync(mkdtempSync(nodePath.join(tmpdir(), 'pwc-')));
      process.env.CANOPY_DATA_DIR = nodePath.join(root, 'data');
      process.env.CANOPY_SECURE_DATA_DIR = nodePath.join(root, 'secure');
      process.env.CANOPY_BUNDLED_RESOURCES_DIR = nodePath.join(
        root,
        'resources',
      );
      resetResolvedCanopyDataDirCache();
    });
    afterEach(() => {
      process.env = { ...environment };
      resetResolvedCanopyDataDirCache();
      rmSync(root, { recursive: true, force: true });
    });

    const create = { createId: 'writer-context' };

    const daemon = (ownership: readonly StorageOwnershipRow[]) =>
      ({ writer: 'daemon', ownership, platform: 'darwin' }) as const;

    describe('pipeline store writer context (CAN-5092 S1b)', () => {
      it('refuses a daemon writer under the pre-flip rows before touching anything', () => {
        const result = withStoredPipelineWriter(daemon(LEGACY_ROWS), () =>
          writeStoredPipeline(saved, create),
        );
        expect(result).toMatchObject({ ok: false });
        expect(result.ok ? '' : result.message).toContain(
          'pipeline_definitions by daemon',
        );
        expect(existsSync(nodePath.join(root, 'data', 'pipelines'))).toBe(
          false,
        );
        expect(existsSync(nodePath.join(root, 'data', 'locks'))).toBe(false);
      });

      it('refuses a daemon removal under the pre-flip rows and keeps the file', () => {
        expect(
          seedAsDefinitionsWriter((store) =>
            store.writeStoredPipeline(saved, create),
          ),
        ).toMatchObject({ ok: true });
        const removed = withStoredPipelineWriter(daemon(LEGACY_ROWS), () =>
          removeStoredPipeline('writer-context'),
        );
        expect(removed).toMatchObject({ ok: false });
        expect(getStoredPipeline('writer-context').success).toBe(true);
      });

      it('writes and removes nothing as a daemon writer where pipeline_definitions is flipped, or as a writer the pre-flip rows admit (CAN-7524)', () => {
        mkdirSync(nodePath.join(root, 'data', 'pipelines'), {
          recursive: true,
        });
        for (const context of [
          daemon(DAEMON_OWNED),
          {
            writer: 'desktop_cli',
            ownership: LEGACY_ROWS,
            platform: 'darwin',
          } as const,
        ]) {
          const written = withStoredPipelineWriter(context, () =>
            writeStoredPipeline(saved, create),
          );
          expect(written).toMatchObject({ ok: false });
          expect(
            existsSync(
              nodePath.join(root, 'data', 'pipelines', 'writer-context.yaml'),
            ),
          ).toBe(false);
        }
        expect(
          seedAsDefinitionsWriter((store) =>
            store.writeStoredPipeline(saved, create),
          ),
        ).toMatchObject({ ok: true });
        for (const context of [
          daemon(DAEMON_OWNED),
          {
            writer: 'desktop_cli',
            ownership: LEGACY_ROWS,
            platform: 'darwin',
          } as const,
        ]) {
          expect(
            withStoredPipelineWriter(context, () =>
              removeStoredPipeline('writer-context'),
            ),
          ).toMatchObject({ ok: false });
          expect(getStoredPipeline('writer-context').success).toBe(true);
        }
      });

      it('refuses the default writer without a context under the compiled rows, which name the daemon, and writes no definition (CAN-7524)', () => {
        // The folder is the daemon's to create; this process only finds it.
        mkdirSync(nodePath.join(root, 'data', 'pipelines'), {
          recursive: true,
        });
        const written = writeStoredPipeline(saved, create);
        expect(written).toMatchObject({ ok: false });
        expect(written.ok ? '' : written.message).toContain(
          'saved by the background service',
        );
        expect(
          existsSync(
            nodePath.join(root, 'data', 'pipelines', 'writer-context.yaml'),
          ),
        ).toBe(false);
        expect(getStoredPipeline('writer-context').success).toBe(false);
        expect(removeStoredPipeline('writer-context')).toMatchObject({
          ok: false,
        });
      });
    });
  });
});

it('keeps every save when two processes write at once', async () => {
  const store = createPipelineDefinitionStore(
    createDaemonPipelineDefinitionStoreEnvironment({
      platform: 'darwin',
      dataRoot: mockRoot,
      bundledPipelinesDir: join(mockRoot, 'bundled'),
      lock: { ensurePrivateLockDirectorySync, withOwnerLockFileSync },
      flushDirectorySync,
    }),
  );
  const saved = store.saveStoredPipeline({
    name: 'Shared',
    description: '',
    icon: '',
    content: { name: 'Shared', on: 'dispatch', jobs: {} },
  });
  if (!saved.success || !saved.data) throw new Error(saved.error);
  const sharedId = saved.data.id;
  const startAt = Date.now() + 4_000;
  const results = await Promise.all([
    runWriter('first', sharedId, startAt),
    runWriter('second', sharedId, startAt),
  ]);
  expect(results).toEqual([
    { code: 0, stderr: '' },
    { code: 0, stderr: '' },
  ]);
  const index = JSON.parse(
    readFileSync(join(mockRoot, 'pipelines', 'index.json'), 'utf8'),
  ) as PipelineIndex;
  expect(index.pipelines).toHaveLength(41);
  for (const prefix of ['first', 'second']) {
    for (let n = 0; n < 20; n += 1) {
      expect(
        index.pipelines.filter(
          (entry) => entry.id !== sharedId && entry.name === `${prefix}-${n}`,
        ),
      ).toHaveLength(1);
    }
  }
  expect(index.pipelines.find((entry) => entry.id === sharedId)?.revision).toBe(
    41,
  );
  for (const entry of index.pipelines) {
    expect(
      yaml.load(
        readFileSync(join(mockRoot, 'pipelines', entry.filename), 'utf8'),
      ),
    ).toEqual(expect.any(Object));
  }
}, 60_000);
