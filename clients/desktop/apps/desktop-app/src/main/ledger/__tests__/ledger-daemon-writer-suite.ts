/**
 * CAN-9905 LG-2a: core-daemon is the only writer of the Agent Ledger store
 * and its intent journals. Electron main keeps the Ledger engine (LG-3 moves
 * it), but its store client and journal files now go over the daemon through
 * the transitional `core.ledger.store.call` and the journal operations. Main
 * never opens `<data>/ledger/`, and the `main/ledger/` exports its co-writers
 * import keep their names and signatures.
 *
 * G1 writer boundary, G2 main cannot open the store, G4 façade contract and
 * G6 route selection. G3 (crash and restart on the daemon) is in
 * apps/core-daemon/src/__tests__/ledger-host-suite.ts. G5 (workspace-deletion
 * read-back) belongs to LG-3, which moves the lifecycle engine.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import type { ArchivedContainerManifest } from '@canopy/desktop-shared/types';
import type * as LifecycleModule from '../lifecycle';
import type * as RouteModule from '../daemon-ledger-route';
import type * as SessionEndPortsModule from '../session-end-sweep-ports';
import type * as SyncHostModule from '../sync-host';
import type * as StorageClientModule from '../storage-client';
import type * as StorageHostModule from '../storage-host';
import type * as PathsModule from '../../lib/paths';

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..', '..', '..');
const MAIN_ROOT = resolve(__dirname, '..', '..');
const LEDGER_ROOT = resolve(__dirname, '..');
const OWNERSHIP_YAML =
  'docs/planning/2026-07-31-desktop-core-daemon/artifacts/storage-ownership.yaml';
const OWNERSHIP_GENERATED =
  'packages/core-runtime/src/storage/storage-ownership.generated.ts';
const LEDGER_ROWS = [
  'ledger_database',
  'ledger_guest_rebind_intents',
  'ledger_lifecycle_intents',
] as const;
/** The row resolvers: no Electron main module may import them now. */
const ROW_RESOLVERS = [
  'getLedgerDatabasePath',
  'getLedgerGuestRebindIntentsPath',
  'getLedgerLifecycleIntentsPath',
] as const;

/**
 * Every `main/ledger/` export a file outside the folder imports, by module.
 * LG-2a keeps each with its name and signature.
 */
const FAÇADE_EXPORTS: Readonly<Record<string, readonly string[]>> = {
  lifecycle: [
    'LEDGER_INTENT_REFUSING_WAIT_MS',
    'LedgerContainerIncarnation',
    'LedgerStartupPassOutcome',
    'LedgerWorkspaceCapture',
    'captureLedgerWorkspaceIncarnations',
    'discardLedgerMoveIntent',
    'ledgerDatabaseMayExist',
    'notifyLedgerContainerArchived',
    'notifyLedgerContainerMoved',
    'notifyLedgerContainerPurged',
    'notifyLedgerContainerRemovedExternally',
    'notifyLedgerContainerRestored',
    'notifyLedgerWorkspaceDeleted',
    'reconcileLedgerScopesAtStartup',
    'recordLedgerMoveIntent',
    'recordLedgerRestoreIntent',
    'whenLedgerLifecycleIdle',
  ],
  'lifecycle-containers': ['*'],
  'session-end-sweep-ports': ['*'],
  'delegate-owners': ['*'],
  'pipeline-agent-owners': ['*'],
  'core-ledger-adapter': ['*'],
  'summary-publication': ['*'],
  'summary-reconciliation': ['*'],
  'sync-host': [
    'rebindLedgerGuestScopes',
    'setLedgerSyncEnabled',
    'setLedgerSyncProhibitionHandler',
    'stopLedgerSync',
  ],
  'pending-titles': ['*'],
  service: ['*'],
  'storage-client': ['getLedgerStoreClient'],
  'storage-host': ['ledgerStorageWorkersStarted', 'shutdownLedgerStorageHost'],
  'caller-bindings': ['*'],
  'actor-directory': ['*'],
  'scope-bindings': ['*'],
  'change-events': ['*'],
  'feed-host': ['*'],
  'feed-service': ['*'],
  'source-resolver': ['*'],
  'view-scope': ['*'],
  'e2e-ledger-seeder': ['*'],
};

/** The co-writers LG-2a leaves byte-identical: every importer outside main/ledger/. */
const UNCHANGED_CO_WRITERS = [
  'agents/delegation/ledger-tools.ts',
  'agents/delegation/service-host-ports.ts',
  'canopy-runtime/core-summary-schedule-host.ts',
  'canopy-runtime/desktop-runtime.ts',
  'canopy-tools/ledger-tools-runtime.ts',
  'index.ts',
  'ipc/chat-persistence.ts',
  'ipc/ledger.ts',
  'ipc/settings.ts',
  'lib/adhoc-combine-core.ts',
  'lib/archived-container-ledger.ts',
  'lib/archived-container-restore.ts',
  'lib/archived-container-retention.ts',
  'lib/chat-archive-bookkeeping.ts',
  'lib/daemon-bots-route.ts',
  'lib/split-temporary-workspace.ts',
  'lib/work-entry-archive.ts',
  'lib/work-entry-delete.ts',
  'lib/workspace-deletion.ts',
  'lib/worktree-registry-reconciliation.ts',
  'lib/worktree-service.ts',
  'lib/worktree-summary-scheduler.ts',
  'pipelines/pipeline-ledger.ts',
  'pipelines/pipeline-worker-host.ts',
  'startup-background-tasks.ts',
] as const;

function read(path: string): string {
  return readFileSync(resolve(REPO_ROOT, path), 'utf8');
}

/** Every production source file under [root], repo-relative. */
function productionSources(root: string): string[] {
  return ts.sys
    .readDirectory(
      root,
      ['.ts', '.tsx'],
      ['**/__tests__/**', '**/*.test.ts', '**/*.test.tsx', '**/*.d.ts'],
      ['**/*'],
    )
    .map((entry) => relative(REPO_ROOT, entry).split(sep).join('/'));
}

/** Each module specifier and the names [path] imports from it. */
function importsOf(
  path: string,
): Array<{ specifier: string; names: string[] | '*' }> {
  const source = ts.createSourceFile(
    path,
    read(path),
    ts.ScriptTarget.Latest,
    true,
  );
  const out: Array<{ specifier: string; names: string[] | '*' }> = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const bindings = ts.isImportDeclaration(node)
        ? node.importClause?.namedBindings
        : node.exportClause;
      const names =
        bindings !== undefined &&
        (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
          ? bindings.elements.map((element) =>
              (element.propertyName ?? element.name).getText(),
            )
          : '*';
      out.push({ specifier: node.moduleSpecifier.text, names });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      out.push({ specifier: node.arguments[0].text, names: '*' });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** The `main/ledger/` module a specifier in [from] names, or null. */
function ledgerModuleOf(from: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const target = relative(
    LEDGER_ROOT,
    resolve(REPO_ROOT, from, '..', specifier),
  );
  return target.startsWith('..') || target.includes(sep) || target === ''
    ? null
    : target;
}

/** One YAML flow-mapping row of the ownership manifest, by id. */
function ownershipRow(id: string): string {
  const line = read(OWNERSHIP_YAML)
    .split('\n')
    .find((candidate) => candidate.startsWith(`  - {id: ${id},`));
  if (line === undefined) throw new Error(`No ownership row ${id}`);
  return line;
}

function flowList(row: string, key: string): string[] | null {
  const match = new RegExp(`[{ ]${key}: \\[([^\\]]*)\\]`).exec(row);
  return match === null
    ? null
    : match[1]
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
}

function flowScalar(row: string, key: string): string | null {
  return new RegExp(`[{ ]${key}: ([^,}]+)`).exec(row)?.[1]?.trim() ?? null;
}

export function registerLedgerDaemonWriterSuite(): void {
  describe('Agent Ledger writer boundary: core-daemon is the only writer (CAN-9905 LG-2a G1)', () => {
    it.each(LEDGER_ROWS)(
      '%s is owned and written by the daemon alone, by core-runtime ledger modules',
      (id) => {
        const row = ownershipRow(id);
        expect(flowScalar(row, 'transitionOwner')).toBe('daemon');
        expect(flowList(row, 'currentWriters')).toEqual(['daemon']);
        expect(flowList(row, 'undiscoveredWriters')).toEqual(['daemon']);
        const admitted = flowList(row, 'admittedWriters');
        expect(admitted?.length).toBeGreaterThan(0);
        for (const writer of admitted ?? [])
          expect(writer).toMatch(
            /^packages\/core-runtime\/src\/node\/ledger\//,
          );
        // The row joins the runtime ownership table as the daemon's.
        const generated = read(OWNERSHIP_GENERATED);
        const start = generated.indexOf(`"id": "${id}"`);
        expect(start).toBeGreaterThan(-1);
        const entry = generated.slice(start, generated.indexOf('}', start));
        expect(entry).toContain('"transitionOwner": "daemon"');
        expect(entry).not.toContain('electron_main');
      },
    );

    it('no Electron main module imports a ledger row resolver, the store custody, the storage worker or node:sqlite for the ledger', () => {
      const offenders: string[] = [];
      for (const file of productionSources(MAIN_ROOT)) {
        for (const { specifier, names } of importsOf(file)) {
          if (
            names !== '*' &&
            /(?:^|\/)lib\/paths$/.test(specifier) &&
            names.some((name) =>
              (ROW_RESOLVERS as readonly string[]).includes(name),
            )
          )
            offenders.push(`${file}: ${specifier}`);
          if (
            /(?:^|\/)ledger\/(?:storage-worker|storage-dispatch|store-custody)$/.test(
              specifier,
            )
          )
            offenders.push(`${file}: ${specifier}`);
          if (
            file.startsWith('apps/desktop-app/src/main/ledger/') &&
            (specifier === 'node:sqlite' || specifier === 'node:worker_threads')
          )
            offenders.push(`${file}: ${specifier}`);
        }
      }
      expect(offenders).toEqual([]);
    });
  });

  describe('Agent Ledger façade contract for the co-writers (CAN-9905 LG-2a G4)', () => {
    it('every import from main/ledger/ outside the folder names a kept façade export', () => {
      const importers = productionSources(MAIN_ROOT).filter(
        (file) => !file.startsWith('apps/desktop-app/src/main/ledger/'),
      );
      const seen = new Set<string>();
      const unknown: string[] = [];
      for (const file of importers) {
        for (const { specifier, names } of importsOf(file)) {
          const module = ledgerModuleOf(file, specifier);
          if (module === null) continue;
          seen.add(file.replace('apps/desktop-app/src/main/', ''));
          const kept = FAÇADE_EXPORTS[module];
          if (kept === undefined) {
            unknown.push(`${file}: ${module}`);
            continue;
          }
          if (kept.includes('*')) continue;
          for (const name of names === '*' ? ['*'] : names)
            if (!kept.includes(name))
              unknown.push(`${file}: ${module}.${name}`);
        }
      }
      expect(unknown).toEqual([]);
      expect([...seen].sort()).toEqual([...UNCHANGED_CO_WRITERS].sort());
    });

    it('the façade signatures stay exactly what the co-writers call', () => {
      // Type-level pin: compiled by `tsc --project apps/desktop-app` with the
      // tests, so a changed parameter or result fails the typecheck.
      const pin = <T>(value: T): T => value;
      type Lifecycle = typeof LifecycleModule;
      type Ports = typeof SessionEndPortsModule;
      type Sync = typeof SyncHostModule;
      type Storage = typeof StorageHostModule;
      type Incarnation = LifecycleModule.LedgerContainerIncarnation;
      type Recording = LifecycleModule.LedgerIntentRecording;
      const signatures = pin<{
        notifyLedgerContainerArchived: (
          incarnation: Incarnation,
          options: { readonly retained: boolean },
        ) => void;
        notifyLedgerContainerRestored: (
          archived: Incarnation,
          restored: Incarnation,
        ) => void;
        notifyLedgerContainerMoved: (
          from: Incarnation,
          to: Incarnation,
        ) => void;
        notifyLedgerContainerPurged: (incarnation: Incarnation) => void;
        notifyLedgerContainerRemovedExternally: (
          container: Incarnation['container'],
          containerCreatedAt: string | null,
        ) => void;
        recordLedgerRestoreIntent: (
          archived: Incarnation,
          restored: Incarnation,
          options?: { readonly waitMs?: number },
        ) => Promise<Recording>;
        recordLedgerMoveIntent: (
          from: Incarnation,
          to: Incarnation,
          options?: { readonly waitMs?: number },
        ) => Promise<Recording>;
        discardLedgerMoveIntent: (from: Incarnation, to: Incarnation) => void;
        captureLedgerWorkspaceIncarnations: (
          workspaceId: string,
          archivedManifests: readonly ArchivedContainerManifest[],
        ) => Promise<LifecycleModule.LedgerWorkspaceCapture | null>;
        notifyLedgerWorkspaceDeleted: (
          capture: LifecycleModule.LedgerWorkspaceCapture | null,
        ) => void;
        ledgerDatabaseMayExist: () => Promise<boolean>;
        reconcileLedgerScopesAtStartup: () => Promise<LifecycleModule.LedgerStartupPassOutcome>;
        whenLedgerLifecycleIdle: () => Promise<void>;
        notifyLedgerSessionEnded: Ports['notifyLedgerSessionEnded'];
        setLedgerSyncEnabled: (next: boolean) => void;
        stopLedgerSync: () => Promise<void>;
        rebindLedgerGuestScopes: Sync['rebindLedgerGuestScopes'];
        ledgerStorageWorkersStarted: () => number;
        shutdownLedgerStorageHost: () => Promise<void>;
      }>({} as Lifecycle & Ports & Sync & Storage);
      expect(signatures).toBeDefined();
    });

    it('the untouched co-writers reach the Ledger only through those façades', () => {
      for (const file of UNCHANGED_CO_WRITERS) {
        const path = `apps/desktop-app/src/main/${file}`;
        expect(existsSync(resolve(REPO_ROOT, path))).toBe(true);
        for (const { specifier } of importsOf(path)) {
          expect(specifier).not.toMatch(
            /(?:^|\/)ledger\/storage-(?:worker|dispatch)/,
          );
          expect(specifier).not.toMatch(/(?:^|\/)ledger\/store-custody$/);
          expect(specifier).not.toMatch(
            /^@canopy\/core-runtime\/node\/ledger\/(?:storage|store)/,
          );
        }
      }
    });
  });

  describe('Agent Ledger store in Electron main over the daemon (CAN-9905 LG-2a G2, G6)', () => {
    const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
    const mockFilesContext = jest.fn<Promise<unknown>, []>();
    const mockNoteFallback = jest.fn();
    let mockLatched = false;
    let mockPlatform: string | undefined;
    let dataDir: string;
    const MOCKED = [
      '../../canopy-runtime/electron-daemon-access',
      '../../canopy-runtime/electron-daemon-health',
      '@canopy/core-platform',
      '../../lib/paths',
    ];
    let lifecycle: typeof LifecycleModule;
    let route: typeof RouteModule;
    let ports: typeof SessionEndPortsModule;
    let sync: typeof SyncHostModule;
    let storeClient: typeof StorageClientModule;
    let storage: typeof StorageHostModule;

    const INCARNATION: LifecycleModule.LedgerContainerIncarnation = {
      container: {
        kind: 'code_worktree',
        workspaceId: 'project-lg2',
        worktreeId: 'worktree-lg2',
      },
      containerCreatedAt: '2026-12-14T10:00:00.000Z',
    };
    const MOVED: LifecycleModule.LedgerContainerIncarnation = {
      container: {
        kind: 'code_worktree',
        workspaceId: 'project-lg2-b',
        worktreeId: 'worktree-lg2',
      },
      containerCreatedAt: '2026-12-14T10:00:00.000Z',
    };
    const AUTHORITY = '0b5c2a3e-6f0d-4c38-9f1e-2a4b6c8d0e1f';

    const daemonDown = (): void => {
      mockFilesContext.mockRejectedValue(
        Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }),
      );
      mockGet.mockRejectedValue(
        Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }),
      );
    };

    const daemonUp = (
      answer: (operation: string, params: unknown) => Promise<unknown>,
    ): { query: jest.Mock; instruction: jest.Mock } => {
      const client = {
        query: jest.fn((operation: string, params: unknown) =>
          answer(operation, params),
        ),
        instruction: jest.fn((operation: string, params: unknown) =>
          answer(operation, params),
        ),
        manifest: { has: (): boolean => true },
        signal: new AbortController().signal,
      };
      mockFilesContext.mockResolvedValue({
        authorityId: 'local',
        canonicalDataRoot: dataDir,
      });
      mockGet.mockResolvedValue({ client });
      return client;
    };

    beforeAll(async () => {
      const paths = jest.requireActual<typeof PathsModule>('../../lib/paths');
      jest.doMock('../../lib/paths', () => ({
        ...paths,
        getDataDir: (): string => dataDir,
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({
          get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          mockFilesContext(),
        onElectronDaemonConnectionsDisposed: (): (() => void) => () =>
          undefined,
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => mockLatched,
          noteFallback: (...args: unknown[]): void => {
            mockNoteFallback(...args);
          },
        }),
      }));
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string | undefined => mockPlatform,
      }));
      await jest.isolateModulesAsync(async () => {
        route = await import('../daemon-ledger-route');
        lifecycle = await import('../lifecycle');
        ports = await import('../session-end-sweep-ports');
        sync = await import('../sync-host');
        storeClient = await import('../storage-client');
        storage = await import('../storage-host');
      });
    });

    afterAll(() => {
      for (const name of MOCKED) jest.dontMock(name);
    });

    beforeEach(() => {
      dataDir = mkdtempSync(join(tmpdir(), 'ledger-lg2a-main-'));
      mockGet.mockReset();
      mockFilesContext.mockReset();
      mockNoteFallback.mockReset();
      mockLatched = false;
      mockPlatform = 'win32';
    });

    afterEach(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('G6: every host keeps the Agent Ledger store on the daemon, win32 included', () => {
      expect(route.DAEMON_LEDGER_STORE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    // G2 runs first: the engine keeps a database it has once seen as present.
    it('G2: with the daemon down, every participant keeps its contract and main creates no ledger file', async () => {
      daemonDown();
      expect(() =>
        lifecycle.notifyLedgerContainerArchived(INCARNATION, {
          retained: true,
        }),
      ).not.toThrow();
      expect(() =>
        lifecycle.notifyLedgerContainerRestored(INCARNATION, MOVED),
      ).not.toThrow();
      expect(() =>
        lifecycle.notifyLedgerContainerMoved(INCARNATION, MOVED),
      ).not.toThrow();
      expect(() =>
        lifecycle.notifyLedgerContainerPurged(INCARNATION),
      ).not.toThrow();
      expect(() =>
        lifecycle.notifyLedgerContainerRemovedExternally(
          INCARNATION.container,
          null,
        ),
      ).not.toThrow();
      expect(() =>
        lifecycle.discardLedgerMoveIntent(INCARNATION, MOVED),
      ).not.toThrow();
      expect(() => lifecycle.notifyLedgerWorkspaceDeleted(null)).not.toThrow();
      // A host that must not go ahead without a durable intent refuses.
      await expect(
        lifecycle.recordLedgerMoveIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
      await expect(
        lifecycle.recordLedgerRestoreIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
      // Cannot tell: the database may exist.
      await expect(lifecycle.ledgerDatabaseMayExist()).resolves.toBe(true);
      // Workspace deletion goes ahead with no capture, as today.
      await expect(
        lifecycle.captureLedgerWorkspaceIncarnations('ws-down', []),
      ).resolves.toBeNull();
      await expect(
        ports.notifyLedgerSessionEnded({
          ownerKind: 'chat',
          ownerId: 'chat-lg2',
        } as unknown as Parameters<typeof ports.notifyLedgerSessionEnded>[0]),
      ).resolves.toBe('failed');
      expect(() => sync.setLedgerSyncEnabled(true)).not.toThrow();
      await expect(sync.stopLedgerSync()).resolves.toBeUndefined();
      await expect(
        storeClient.getLedgerStoreClient().getAuthorityId(),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      await expect(
        lifecycle.whenLedgerLifecycleIdle(),
      ).resolves.toBeUndefined();
      // Main runs no storage worker, ever.
      expect(storage.ledgerStorageWorkersStarted()).toBe(0);
      await expect(
        storage.shutdownLedgerStorageHost(),
      ).resolves.toBeUndefined();
      await new Promise((settle) => setTimeout(settle, 0));
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });

    it('G2: a latched daemon is not asked and nothing runs in process', async () => {
      mockLatched = true;
      const client = daemonUp(() =>
        Promise.resolve({ outcome: { ok: true, result: AUTHORITY } }),
      );
      await expect(
        storeClient.getLedgerStoreClient().getAuthorityId(),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      await expect(
        lifecycle.recordLedgerMoveIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
      expect(client.instruction).not.toHaveBeenCalled();
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });
    it.each(['darwin', 'linux', 'win32'])(
      "G6: on %s a store call is one typed contract call over main's owner session",
      async (platform) => {
        mockPlatform = platform;
        const client = daemonUp((operation) =>
          Promise.resolve(
            operation === 'core.ledger.store.call'
              ? { outcome: { ok: true, result: AUTHORITY } }
              : { mayExist: true },
          ),
        );
        await expect(
          storeClient.getLedgerStoreClient().getAuthorityId(),
        ).resolves.toBe(AUTHORITY);
        expect(client.instruction).toHaveBeenCalledWith(
          'core.ledger.store.call',
          { method: 'getAuthorityId', args: [] },
          expect.anything(),
        );
        expect(mockGet).toHaveBeenCalledWith(
          expect.objectContaining({ interfaceKind: 'desktop' }),
          expect.anything(),
        );
        expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
      },
    );

    it('G6: the database probe asks the daemon, never the file system', async () => {
      const client = daemonUp(() => Promise.resolve({ mayExist: true }));
      await expect(lifecycle.ledgerDatabaseMayExist()).resolves.toBe(true);
      expect(client.query).toHaveBeenCalledWith(
        'core.ledger.store.exists',
        {},
        expect.anything(),
      );
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });

    it("G6: the daemon's typed store refusal reaches the engine with its reason and details", async () => {
      daemonUp(() =>
        Promise.resolve({
          outcome: {
            ok: false,
            error: {
              reason: 'NOT_FOUND',
              message: 'Ledger scope not found',
              details: { reason: 'NOT_FOUND' },
            },
          },
        }),
      );
      await expect(
        storeClient.getLedgerStoreClient().purgeScope('scope-lg2'),
      ).rejects.toMatchObject({
        name: 'LedgerStorageHostError',
        reason: 'NOT_FOUND',
        details: { reason: 'NOT_FOUND' },
      });
    });

    it('G6: a daemon from before the cutover serves no store: nothing is sent and nothing runs in process', async () => {
      const client = daemonUp(() => Promise.resolve({}));
      mockGet.mockResolvedValue({
        client: { ...client, manifest: { has: (): boolean => false } },
      });
      await expect(
        storeClient.getLedgerStoreClient().getAuthorityId(),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      expect(client.instruction).not.toHaveBeenCalled();
      expect(storage.ledgerStorageWorkersStarted()).toBe(0);
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });
  });

  describe('Agent Ledger quit order (CAN-9905 LG-2a G2)', () => {
    /** Where main's quit runs the named stage, in source order. */
    function quitStageAt(name: string): number {
      const index = read('apps/desktop-app/src/main/index.ts');
      const quit = index.slice(
        index.indexOf('async function cleanupRuntimeResources('),
      );
      const at = quit.search(
        new RegExp(`\\.(?:run|bestEffort)\\(\\s*'${name}'`),
      );
      expect(at).toBeGreaterThan(-1);
      return at;
    }

    it('G2: the Ledger stops after the runtime and before its daemon session closes at quit', () => {
      const sessionsClose = quitStageAt('electron-daemon-connections');
      const runtimeStops = quitStageAt('core-runtime');
      const sync = quitStageAt('ledger-sync');
      const lifecycle = quitStageAt('ledger-lifecycle');
      const storage = quitStageAt('ledger-storage');
      expect(runtimeStops).toBeLessThan(sync);
      expect(sync).toBeLessThan(lifecycle);
      expect(lifecycle).toBeLessThan(storage);
      expect(storage).toBeLessThan(sessionsClose);
    });
  });
}
