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
 * apps/core-daemon/src/__tests__/ledger-host-suite.ts.
 *
 * CAN-9905 LG-3b1 (Rulings 16:56, 17:31 UK Dec 14): the lifecycle and the
 * session-end sweep run on the daemon; sync stays here until LG-3b2, so
 * the store call and journal operations stay too. G1 holds main to no
 * runtime import of the lifecycle and sweep engine; G2/G6 hold its
 * participants to keyed daemon operations; G5 and G8, main side: the
 * responder answers the daemon's container read-backs with main's strict
 * readers and holds an admission fence for exactly the leased write.
 *
 * CAN-9905 LG-3b2 with LG-4 (Rulings 17:31, 20:27, 21:29 UK Dec 14): sync,
 * main's bookkeeping lookups, the title orchestrator's store steps and the
 * Feed run on the daemon. G1 holds main to no runtime import of the sync
 * engine, mirror client or Feed service; G11: main sends no store call or
 * journal operation; bridges S1 and S2 are gone, and the daemon's sync
 * changes reach main's views through the change stream.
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
import type * as LifecycleRouteModule from '../daemon-ledger-lifecycle-route';
import type * as StorageHostModule from '../storage-host';
import type * as ResponderModule from '../host-request-responder';
import type * as CoreLedgerAdapterModule from '../core-ledger-adapter';
import type * as MainServiceModule from '../service';
import type * as ChangeEventsModule from '../change-events';
import type * as DelegateOwnersModule from '../delegate-owners';
import type * as PathsModule from '../../lib/paths';
import { CanopyClientError } from '@canopy/core-client';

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
  // LG-3b2/LG-4: main's bookkeeping lookups and the Feed's reads.
  'daemon-ledger-lifecycle-route': ['*'],
  service: ['*'],
  'storage-host': ['ledgerStorageWorkersStarted', 'shutdownLedgerStorageHost'],
  'caller-bindings': ['*'],
  'actor-directory': ['*'],
  'scope-bindings': ['*'],
  'change-events': ['*'],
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

    it('LG-3a G1: no Electron main module loads the Ledger service, its handlers or the host channel', () => {
      const offenders: string[] = [];
      const daemonOnly =
        /^@canopy\/core-runtime\/node\/ledger\/(?:service|core-ledger-handlers|host-channel)$/;
      for (const file of productionSources(MAIN_ROOT)) {
        const source = read(file);
        for (const match of source.matchAll(
          /^(import|export)(\s+type)?\b[^;]*?from\s+'([^']+)'/gms,
        ))
          if (match[2] === undefined && daemonOnly.test(match[3] ?? ''))
            offenders.push(`${file}: ${match[3]}`);
      }
      expect(offenders).toEqual([]);
    });
    it('LG-3b1 G1: no Electron main module loads the Ledger lifecycle or session-end sweep engine', () => {
      const offenders: string[] = [];
      const engine =
        /^@canopy\/core-runtime\/node\/ledger\/(?:lifecycle|session-end-sweep|lifecycle-intents)$/;
      for (const file of productionSources(MAIN_ROOT)) {
        const source = read(file);
        for (const match of source.matchAll(
          /^(import|export)(\s+type)?\b[^;]*?from\s+'([^']+)'/gms,
        ))
          if (match[2] === undefined && engine.test(match[3] ?? ''))
            offenders.push(`${file}: ${match[3]}`);
      }
      expect(offenders).toEqual([]);
    });

    it('LG-3b2 G1: no Electron main module loads the sync engine, the mirror client or the Feed service', () => {
      const offenders: string[] = [];
      const engine =
        /^@canopy\/core-runtime\/node\/ledger\/(?:sync-service|sync-host|mirror-client|guest-rebind-intents|feed-service|feed-mirror-reader|feed-work-context)$/;
      for (const file of productionSources(MAIN_ROOT)) {
        const source = read(file);
        for (const match of source.matchAll(
          /^(import|export)(\s+type)?\b[^;]*?from\s+'([^']+)'/gms,
        ))
          if (match[2] === undefined && engine.test(match[3] ?? ''))
            offenders.push(`${file}: ${match[3]}`);
      }
      expect(offenders).toEqual([]);
      for (const gone of [
        'feed-host.ts',
        'feed-client.ts',
        'feed-service.ts',
        'sync-client.ts',
      ])
        expect(existsSync(join(LEDGER_ROOT, gone))).toBe(false);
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
    let mockWithoutDisposeHook = false;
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
    let lifecycleRoute: typeof LifecycleRouteModule;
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

    /**
     * Waits until main has asked for the daemon's files context `count` times
     * (bounded), then lets the refused send settle. A test that starts an
     * un-awaited send drains it here, so the send cannot land in a later test.
     */
    const filesContextAsked = async (count: number): Promise<void> => {
      const deadline = Date.now() + 10_000;
      while (mockFilesContext.mock.calls.length < count) {
        if (Date.now() > deadline) {
          throw new Error(
            `main asked for the files context ${mockFilesContext.mock.calls.length} times, expected ${count}`,
          );
        }
        await new Promise((settle) => setTimeout(settle, 5));
      }
      await new Promise((settle) => setImmediate(settle));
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
        // A suite that mocks this module without the hook still loads main.
        ...(mockWithoutDisposeHook
          ? {}
          : {
              onElectronDaemonConnectionsDisposed: (): (() => void) => () =>
                undefined,
            }),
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
        lifecycleRoute = await import('../daemon-ledger-lifecycle-route');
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
      expect(route.DAEMON_LEDGER_PLATFORMS).toEqual({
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
      const askedBeforeSync = mockFilesContext.mock.calls.length;
      expect(() => sync.setLedgerSyncEnabled(true)).not.toThrow();
      await expect(sync.stopLedgerSync()).resolves.toBeUndefined();
      await expect(
        sync.rebindLedgerGuestScopes('guest', 'account'),
      ).resolves.toBeUndefined();
      await expect(
        lifecycleRoute.resolveLedgerScopeOnDaemon({
          kind: 'incarnation',
          ...INCARNATION,
        }),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      // Stop, rebind and the scope read ask once each. The enable follows an
      // un-awaited facts read that resolves after the stop, so it sends
      // nothing and never asks (the LG-3a adapter test asserts no ask at all).
      await filesContextAsked(askedBeforeSync + 3);
      expect(mockFilesContext.mock.calls.length - askedBeforeSync).toBe(3);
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
      expect(mockFilesContext.mock.calls.length - askedBeforeSync).toBe(3);
    });

    it('G2: a latched daemon is not asked and nothing runs in process', async () => {
      mockLatched = true;
      const client = daemonUp(() => Promise.resolve({ records: [] }));
      await expect(
        lifecycleRoute.LEDGER_PENDING_TITLES_ON_DAEMON.list(),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      await expect(
        lifecycle.recordLedgerMoveIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
      expect(client.instruction).not.toHaveBeenCalled();
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });
    it.each(['darwin', 'linux', 'win32'])(
      "LG-3b2 G6/G11: on %s main's bookkeeping, titles, sync and Feed are daemon operations over main's owner session, never a store call",
      async (platform) => {
        mockPlatform = platform;
        const scope = {
          ledgerId: AUTHORITY,
          authorityId: AUTHORITY,
          ...INCARNATION,
          accountId: null,
        };
        const client = daemonUp((operation) =>
          Promise.resolve(
            operation === 'core.ledger.scope.resolve'
              ? { scope }
              : operation === 'core.ledger.pendingTitle.attempt'
                ? { record: null }
                : operation === 'core.ledger.feed.search'
                  ? { result: { status: 'unavailable', reason: 'disabled' } }
                  : { accepted: true },
          ),
        );
        await expect(
          lifecycleRoute.resolveLedgerScopeOnDaemon({
            kind: 'incarnation',
            ...INCARNATION,
          }),
        ).resolves.toEqual(scope);
        await expect(
          lifecycleRoute.LEDGER_PENDING_TITLES_ON_DAEMON.attempt(AUTHORITY),
        ).resolves.toBeNull();
        await expect(
          lifecycleRoute.LEDGER_FEED_ON_DAEMON.search({
            request: {
              audience: 'mine',
              query: '',
              filters: {
                types: [],
                statuses: [],
                owner: 'anyone',
                author: 'anyone',
                period: 'any',
                includeArchived: false,
              },
            },
            clientInstanceId: 'window-1',
          }),
        ).resolves.toEqual({
          result: { status: 'unavailable', reason: 'disabled' },
        });
        await sync.rebindLedgerGuestScopes('guest', 'account');
        type Call = readonly [string, ...unknown[]];
        const calls: readonly Call[] = [
          ...(client.instruction.mock.calls as unknown as readonly Call[]),
          ...(client.query.mock.calls as unknown as readonly Call[]),
        ];
        const sent = calls.map(([operation]) => operation);
        expect(sent).toEqual(
          expect.arrayContaining([
            'core.ledger.scope.resolve',
            'core.ledger.pendingTitle.attempt',
            'core.ledger.sync.control',
            'core.ledger.feed.search',
          ]),
        );
        for (const gone of [
          'core.ledger.store.call',
          'core.ledger.journal.read',
          'core.ledger.journal.write',
        ])
          expect(sent).not.toContain(gone);
        const hostAndRead: unknown = expect.arrayContaining([
          'core.ledger.host',
          'core.ledger.read',
        ]);
        expect(mockGet).toHaveBeenCalledWith(
          expect.objectContaining({
            interfaceKind: 'desktop',
            grants: hostAndRead,
          }),
          expect.anything(),
        );
        expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
      },
    );

    it('LG-3b2 G11: main has no store call or journal sender, and no main module names those operations', () => {
      expect('callLedgerStoreOnDaemon' in route).toBe(false);
      expect('ledgerJournalOnDaemon' in route).toBe(false);
      const offenders = productionSources(MAIN_ROOT).filter((file) =>
        /core\.ledger\.(?:store\.call|journal\.(?:read|write))/.test(
          read(file),
        ),
      );
      expect(offenders).toEqual([]);
    });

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

    it('G6: a daemon from before the cutover serves no store: nothing is sent and nothing runs in process', async () => {
      const client = daemonUp(() => Promise.resolve({}));
      mockGet.mockResolvedValue({
        client: { ...client, manifest: { has: (): boolean => false } },
      });
      await expect(
        lifecycleRoute.getLedgerScopeOnDaemon({
          kind: 'ledger',
          ledgerId: AUTHORITY,
        }),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      expect(client.instruction).not.toHaveBeenCalled();
      expect(client.query).not.toHaveBeenCalled();
      expect(storage.ledgerStorageWorkersStarted()).toBe(0);
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });

    it('LG-3b1 G2: a latched daemon is asked nothing: no intent, no probe, nothing in process', async () => {
      mockLatched = true;
      const client = daemonUp(() => Promise.resolve({ recording: 'recorded' }));
      await expect(
        lifecycle.recordLedgerRestoreIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
      await expect(lifecycle.ledgerDatabaseMayExist()).resolves.toBe(true);
      lifecycle.notifyLedgerContainerArchived(INCARNATION, { retained: true });
      await lifecycle.whenLedgerLifecycleIdle();
      expect(client.instruction).not.toHaveBeenCalled();
      expect(client.query).not.toHaveBeenCalled();
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });

    it.each(['darwin', 'linux', 'win32'])(
      "LG-3b1 G6: on %s each participant is one keyed lifecycle operation over main's owner session, in order, never a store call",
      async (platform) => {
        mockPlatform = platform;
        const client = daemonUp((operation) =>
          Promise.resolve(
            operation === 'core.ledger.intent.record'
              ? { recording: 'recorded' }
              : operation === 'core.ledger.session.ended'
                ? { outcome: 'recorded' }
                : { accepted: true },
          ),
        );
        lifecycle.notifyLedgerContainerArchived(INCARNATION, {
          retained: true,
        });
        await expect(
          lifecycle.recordLedgerMoveIntent(INCARNATION, MOVED, {
            waitMs: 1_000,
          }),
        ).resolves.toBe('recorded');
        lifecycle.notifyLedgerContainerMoved(INCARNATION, MOVED);
        await lifecycle.whenLedgerLifecycleIdle();
        const TRANSITION = {
          target: { projectId: 'project-lg2', worktreeId: 'worktree-lg2' },
          actor: { kind: 'chat', originKey: 'chat-lg3b1' },
          recipient: { kind: 'user' },
          reason: 'chat_archived',
          transitionKey: 'transition-lg3b1',
          transitionAt: '2026-12-14T11:00:00.000Z',
        } as const;
        await expect(
          ports.notifyLedgerSessionEnded(
            TRANSITION as unknown as Parameters<
              typeof ports.notifyLedgerSessionEnded
            >[0],
          ),
        ).resolves.toBe('recorded');
        const sent = (
          client.instruction.mock.calls as Array<
            [string, Record<string, unknown>]
          >
        ).map(([operation, params]) => [
          operation,
          params.notice ?? params.kind ?? params.transition,
        ]);
        // In the order given: the intent never overtakes the notice before it.
        expect(sent).toEqual([
          [
            'core.ledger.lifecycle.notify',
            { kind: 'archived', incarnation: INCARNATION, retained: true },
          ],
          ['core.ledger.intent.record', 'move'],
          [
            'core.ledger.lifecycle.notify',
            { kind: 'moved', from: INCARNATION, to: MOVED },
          ],
          ['core.ledger.session.ended', TRANSITION],
        ]);
        for (const [, params, options] of client.instruction.mock
          .calls as Array<
          [string, { _meta: { idempotencyKey: string } }, { metadata: object }]
        >) {
          expect(params._meta.idempotencyKey).toEqual(expect.any(String));
          expect(options.metadata).toEqual(params._meta);
        }
        expect(mockGet).toHaveBeenCalledWith(
          expect.objectContaining({
            interfaceKind: 'desktop',
            clientInstanceId: 'electron-main:ledger',
          }),
          expect.anything(),
        );
        expect(client.query).not.toHaveBeenCalled();
        expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
      },
    );

    it("LG-3b1 G5: workspace deletion's capture sends only the manifest fields the Ledger reads", async () => {
      const client = daemonUp(() =>
        Promise.resolve({ capture: { incarnations: [INCARNATION] } }),
      );
      const manifest = {
        kind: 'worktree',
        id: 'worktree-lg2',
        projectId: 'project-lg2',
        createdAt: '2026-12-14T10:00:00.000Z',
        branch: 'not-for-the-ledger',
        originalWorktree: {
          uuid: 'worktree-lg2',
          storageKey: 'key-lg2',
          path: '/not/for/the/ledger',
        },
      } as unknown as ArchivedContainerManifest;
      await expect(
        lifecycle.captureLedgerWorkspaceIncarnations('project-lg2', [manifest]),
      ).resolves.toEqual({ incarnations: [INCARNATION] });
      expect(client.query).toHaveBeenCalledTimes(1);
      expect(client.query).toHaveBeenCalledWith(
        'core.ledger.workspace.capture',
        {
          workspaceId: 'project-lg2',
          archivedManifests: [
            {
              kind: 'worktree',
              id: 'worktree-lg2',
              projectId: 'project-lg2',
              createdAt: '2026-12-14T10:00:00.000Z',
              originalWorktree: { uuid: 'worktree-lg2', storageKey: 'key-lg2' },
            },
          ],
        },
        expect.anything(),
      );
      expect(client.instruction).not.toHaveBeenCalled();
    });

    it('LG-3b1 G6: a daemon from before the cutover runs no Ledger lifecycle: nothing is sent and nothing runs in process', async () => {
      const client = daemonUp(() => Promise.resolve({}));
      mockGet.mockResolvedValue({
        client: { ...client, manifest: { has: (): boolean => false } },
      });
      await expect(
        lifecycle.recordLedgerRestoreIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
      await expect(lifecycle.reconcileLedgerScopesAtStartup()).resolves.toBe(
        'incomplete',
      );
      lifecycle.notifyLedgerContainerPurged(INCARNATION);
      await lifecycle.whenLedgerLifecycleIdle();
      expect(client.instruction).not.toHaveBeenCalled();
      expect(client.query).not.toHaveBeenCalled();
      expect(storage.ledgerStorageWorkersStarted()).toBe(0);
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });

    it("LG-3b1 G5: the responder answers container read-backs with main's strict readers, chat tabs as metadata, and other ports not at all", async () => {
      const responder = await import('../lifecycle-host-responder');
      // No workspace index under the data root: absent proves nothing.
      await expect(
        responder.answerLedgerLifecycleHostRequest('lifecyclePersistence', {
          read: 'workspaceIndex',
        }),
      ).resolves.toBeNull();
      await expect(
        responder.answerLedgerLifecycleHostRequest('lifecyclePersistence', {
          read: 'archivedContainer',
          parentId: 'project-lg2',
          containerId: 'worktree-lg2',
        }),
      ).resolves.toEqual({ status: 'absent' });
      expect(
        responder.answerLedgerLifecycleHostRequest('liveChats', {}),
      ).toBeUndefined();
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });

    it('LG-3b1 G8: main holds the pipeline fence from acquire to release; a second release is unknown', async () => {
      const responder = await import('../lifecycle-host-responder');
      const owners = (
        await import('../pipeline-agent-owners')
      ).getLedgerPipelineAgentOwners();
      const grant = (await responder.answerLedgerLifecycleHostRequest(
        'admissionAcquire',
        { kind: 'pipeline', key: { executionId: 'exec-lg3b1' } },
      )) as { granted: boolean; leaseId: string; expiresAt: string };
      expect(grant.granted).toBe(true);
      expect(typeof grant.leaseId).toBe('string');
      // Another admission for the execution waits behind the lease.
      let entered = false;
      const queued = owners.withAdmission('exec-lg3b1', () => {
        entered = true;
        return Promise.resolve();
      });
      await new Promise((settle) => setTimeout(settle, 10));
      expect(entered).toBe(false);
      await expect(
        responder.answerLedgerLifecycleHostRequest('admissionRelease', {
          leaseId: grant.leaseId,
          outcome: 'applied',
        }),
      ).resolves.toBe('applied');
      await queued;
      expect(entered).toBe(true);
      await expect(
        responder.answerLedgerLifecycleHostRequest('admissionRelease', {
          leaseId: grant.leaseId,
          outcome: 'applied',
        }),
      ).resolves.toBe('unknown');
    });

    it('LG-3b1 G8: a superseded delegate sweep is answered as such, and nothing is held', async () => {
      const responder = await import('../lifecycle-host-responder');
      const sweepPorts = await import('../session-end-sweep-ports');
      sweepPorts.registerLedgerDelegateSweepAdmission(() =>
        Promise.resolve('superseded'),
      );
      try {
        await expect(
          responder.answerLedgerLifecycleHostRequest('admissionAcquire', {
            kind: 'delegateSweep',
            key: {
              target: { projectId: 'p', worktreeId: 'w' },
              delegationId: 'd',
              runGeneration: 1,
            },
          }),
        ).resolves.toEqual({ granted: false, outcome: 'superseded' });
      } finally {
        sweepPorts.registerLedgerDelegateSweepAdmission(undefined);
      }
    });

    it("LG-3b2: the daemon's sync changes reach main's views and its prohibition handler; bridges S1 and S2 answer nothing", async () => {
      const responder = await import('../host-request-responder');
      const changes = await import('../change-events');
      const mainSync = await import('../sync-host');
      const synced = jest.fn();
      const entryChanged = jest.fn();
      const prohibited = jest.fn();
      const stopSync = changes.onLedgerSyncChanged(synced);
      const stopEntries = changes.onLedgerEntryChanged(entryChanged);
      mainSync.setLedgerSyncProhibitionHandler(prohibited);
      try {
        responder.relayLedgerChange({
          kind: 'sync',
          change: {
            kind: 'scope',
            container: INCARNATION.container,
            ledgerId: AUTHORITY,
          },
        });
        responder.relayLedgerChange({ kind: 'syncProhibited' });
      } finally {
        stopSync();
        stopEntries();
        mainSync.setLedgerSyncProhibitionHandler(() => undefined);
      }
      expect(synced).toHaveBeenCalledWith({
        kind: 'scope',
        container: INCARNATION.container,
        ledgerId: AUTHORITY,
      });
      expect(prohibited).toHaveBeenCalledTimes(1);
      expect(entryChanged).not.toHaveBeenCalled();
      const { answerLedgerLifecycleHostRequest } =
        await import('../lifecycle-host-responder');
      for (const gone of [
        'syncRequest',
        'syncDrain',
        'syncHold',
        'audienceChangePending',
      ])
        expect(answerLedgerLifecycleHostRequest(gone, {})).toBeUndefined();
      await expect(
        answerLedgerLifecycleHostRequest('workspaceOwner', {
          container: { kind: 'global', owner: { kind: 'personal' } },
        }),
      ).resolves.toEqual({ kind: 'personal' });
      await expect(
        answerLedgerLifecycleHostRequest('workNames', {
          container: { kind: 'global', owner: { kind: 'personal' } },
        }),
      ).resolves.toEqual({ projectName: null, taskName: null });
    });

    const BINDING = {
      bindingId: 'binding-lg3a',
      role: 'user',
      container: INCARNATION.container,
      containerCreatedAt: INCARNATION.containerCreatedAt,
    } as never;
    const forwardedContext = {
      requestId: 'request-lg3a',
      caller: {
        principalId: 'binding-lg3a',
        clientInstanceId: 'renderer',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: [],
      },
      metadata: { idempotencyKey: 'key-lg3a' },
      signal: new AbortController().signal,
    } as never;

    // The dispatcher validated the params; the forwarder only reads `_meta`.
    type ForwardedParams = Parameters<
      typeof route.forwardLedgerCallToDaemon
    >[1];

    it('LG-3a G10: a core.ledger call runs on the daemon with the binding main resolved, as metadata', async () => {
      const client = daemonUp(() => Promise.resolve({ entryId: 'e' }));
      await expect(
        route.forwardLedgerCallToDaemon(
          'core.ledger.entry.add',
          {
            type: 'TASK',
            content: 'x',
            _meta: { idempotencyKey: 'key-lg3a' },
          } as ForwardedParams,
          forwardedContext,
          BINDING,
        ),
      ).resolves.toEqual({ entryId: 'e' });
      const [name, params, options] = client.instruction.mock.calls[0] as [
        string,
        Record<string, unknown>,
        { metadata: Record<string, string> },
      ];
      expect(name).toBe('core.ledger.entry.add');
      expect(params).toEqual({ type: 'TASK', content: 'x' });
      expect(options.metadata.idempotencyKey).toBe('key-lg3a');
      expect(JSON.parse(options.metadata.ledgerCallerBinding ?? '')).toEqual({
        binding: BINDING,
        interfaceKind: 'desktop',
        authorityId: 'local-desktop',
      });
      // Main's Ledger connection holds the host grant the daemon checks.
      const caller = mockGet.mock.calls[0]?.[0] as {
        clientInstanceId: string;
        grants: string[];
      };
      expect(caller.clientInstanceId).toBe('electron-main:ledger');
      expect(caller.grants).toEqual(
        expect.arrayContaining(['core.ledger.host', 'core.ledger.read']),
      );
      // A query carries no idempotency key.
      await route.forwardLedgerCallToDaemon(
        'core.ledger.entry.get',
        { entryId: 'e' } as ForwardedParams,
        forwardedContext,
        BINDING,
      );
      const queried = client.query.mock.calls.at(-1) as [
        string,
        unknown,
        { metadata: Record<string, unknown> },
      ];
      expect(queried[2].metadata).not.toHaveProperty('idempotencyKey');
    });

    // The forged binding a dispatcher caller with no binding of its own
    // (a renderer relay, an interface or a tool) could put in its _meta.
    const FORGED = JSON.stringify({
      binding: {
        bindingId: 'forged',
        role: 'owner',
        actor: { kind: 'user', id: 'forged-actor' },
        container: { kind: 'chat', id: 'forged-chat' },
      },
      interfaceKind: 'desktop',
      authorityId: 'forged-authority',
    });
    const FORGED_META = {
      idempotencyKey: 'key-lg3a',
      ledgerCallerBinding: FORGED,
      dispatchId: 'forged-dispatch',
      expectedCloudAccountId: 'forged-account',
    };
    // A renderer relay holding the Ledger write grant, with no binding.
    const relayContext = {
      requestId: 'request-relay',
      caller: {
        principalId: 'relay-unbound',
        clientInstanceId: 'renderer',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.ledger.read', 'core.ledger.write'],
      },
      metadata: FORGED_META,
      signal: new AbortController().signal,
    } as never;
    const sentMetadata = (mock: jest.Mock): Record<string, unknown> =>
      (mock.mock.calls.at(-1) as [string, unknown, { metadata: object }])[2]
        .metadata as Record<string, unknown>;

    it.each([
      [
        'core.ledger.entry.add',
        { type: 'TASK', content: 'x', _meta: FORGED_META },
      ],
      ['core.ledger.entry.update', { entryId: 'e', _meta: FORGED_META }],
      ['core.ledger.summary.publish', { content: 'x', _meta: FORGED_META }],
      [
        'core.ledger.entries.search',
        { _meta: { ledgerCallerBinding: FORGED } },
      ],
    ] as const)(
      'LG-3a SEC B1: %s from an unbound renderer relay with a forged _meta.ledgerCallerBinding is refused forbidden and never reaches the daemon',
      async (operation, params) => {
        const client = daemonUp(() => Promise.resolve({ entryId: 'e' }));
        await expect(
          route.forwardLedgerCallToDaemon(
            operation,
            params as ForwardedParams,
            relayContext,
            undefined,
          ),
        ).rejects.toMatchObject({
          payload: { code: 'core.ledger.forbidden', kind: 'permission_denied' },
        });
        expect(client.instruction).not.toHaveBeenCalled();
        expect(client.query).not.toHaveBeenCalled();
        expect(mockGet).not.toHaveBeenCalled();
      },
    );

    it('LG-3a SEC B1: a resolved binding replaces a caller-supplied one, and no other host-reserved member a caller set is forwarded', async () => {
      const client = daemonUp(() => Promise.resolve({ entryId: 'e' }));
      await expect(
        route.forwardLedgerCallToDaemon(
          'core.ledger.entry.add',
          {
            type: 'TASK',
            content: 'x',
            _meta: FORGED_META,
          } as ForwardedParams,
          forwardedContext,
          BINDING,
        ),
      ).resolves.toEqual({ entryId: 'e' });
      const sent = sentMetadata(client.instruction);
      expect(JSON.parse(String(sent.ledgerCallerBinding))).toEqual({
        binding: BINDING,
        interfaceKind: 'desktop',
        authorityId: 'local-desktop',
      });
      expect(sent).not.toHaveProperty('dispatchId');
      expect(sent).not.toHaveProperty('expectedCloudAccountId');
      expect(sent.idempotencyKey).toBe('key-lg3a');
      expect(JSON.stringify(sent)).not.toContain('forged');
    });

    it('LG-3a n1: forwarded metadata comes from the dispatch context main admitted, never from the caller params _meta; dispatchId and hookExecutionContext are never forwarded', async () => {
      const client = daemonUp(() => Promise.resolve({ entryId: 'e' }));
      const deadlineAt = new Date(Date.now() + 60_000).toISOString();
      const trustedContext = {
        ...(forwardedContext as object),
        metadata: {
          idempotencyKey: 'key-lg3a',
          traceparent: 'trusted-trace',
          deadlineAt,
          dispatchId: 'context-dispatch',
          hookExecutionContext: 'context-hook',
        },
      } as never;
      await expect(
        route.forwardLedgerCallToDaemon(
          'core.ledger.entry.add',
          {
            type: 'TASK',
            content: 'x',
            _meta: {
              idempotencyKey: 'spoofed-key',
              traceparent: 'spoofed-trace',
              tracestate: 'spoofed-state',
              dispatchId: 'spoofed-dispatch',
              hookExecutionContext: 'spoofed-hook',
            },
          } as ForwardedParams,
          trustedContext,
          BINDING,
        ),
      ).resolves.toEqual({ entryId: 'e' });
      const sent = sentMetadata(client.instruction);
      expect(Object.keys(sent).sort()).toEqual([
        'deadlineAt',
        'idempotencyKey',
        'ledgerCallerBinding',
        'traceparent',
      ]);
      expect(sent.idempotencyKey).toBe('key-lg3a');
      expect(sent.traceparent).toBe('trusted-trace');
      expect(sent.deadlineAt).toBe(deadlineAt);
      expect(JSON.stringify(sent)).not.toContain('spoofed');
      expect(JSON.stringify(sent)).not.toContain('context-');
      // A query forwards the same trusted members, without the key.
      await route.forwardLedgerCallToDaemon(
        'core.ledger.entry.get',
        {
          entryId: 'e',
          _meta: { traceparent: 'spoofed-trace' },
        } as ForwardedParams,
        trustedContext,
        BINDING,
      );
      const queried = sentMetadata(client.query);
      expect(queried.traceparent).toBe('trusted-trace');
      expect(queried).not.toHaveProperty('idempotencyKey');
      expect(queried).not.toHaveProperty('dispatchId');
      expect(queried).not.toHaveProperty('hookExecutionContext');
    });

    it('LG-3a G10: daemon down refuses as core.ledger.storageUnavailable; a daemon refusal keeps its code', async () => {
      daemonDown();
      await expect(
        route.forwardLedgerCallToDaemon(
          'core.ledger.entries.search',
          {},
          forwardedContext,
          BINDING,
        ),
      ).rejects.toMatchObject({
        payload: {
          code: 'core.ledger.storageUnavailable',
          kind: 'unavailable',
        },
      });
      daemonUp(() =>
        Promise.reject(
          new CanopyClientError({
            kind: 'permission_denied',
            code: 'core.ledger.forbidden',
            message: 'Forbidden',
            retry: { kind: 'never' },
          }),
        ),
      );
      await expect(
        route.forwardLedgerCallToDaemon(
          'core.ledger.entry.update',
          { _meta: { idempotencyKey: 'k' } },
          forwardedContext,
          BINDING,
        ),
      ).rejects.toMatchObject({ payload: { code: 'core.ledger.forbidden' } });
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });

    it('LG-3a: building the desktop Ledger adapter opens no daemon session; the host channel starts only when main starts it', async () => {
      daemonDown();
      let adapter!: typeof CoreLedgerAdapterModule;
      await jest.isolateModulesAsync(async () => {
        adapter = await import('../core-ledger-adapter');
      });
      const built = adapter.createDesktopLedgerAdapter();
      expect(Object.keys(built.queries)).toContain('core.ledger.entry.get');
      await new Promise((settle) => setImmediate(settle));
      expect(mockFilesContext).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
      // Main's startup call is what follows the daemon's streams.
      const stop = adapter.startLedgerHostResponder();
      try {
        await new Promise((settle) => setImmediate(settle));
        expect(mockFilesContext).toHaveBeenCalled();
      } finally {
        stop();
      }
    });

    it('LG-3a: the host channel follows even when the session teardown hook is missing', async () => {
      daemonDown();
      let isolated!: typeof RouteModule;
      mockWithoutDisposeHook = true;
      try {
        await jest.isolateModulesAsync(async () => {
          isolated = await import('../daemon-ledger-route');
        });
        let stop: (() => void) | undefined;
        expect(() => {
          stop = isolated.followLedgerDaemonChannel({
            respond: () => Promise.resolve(null),
            onChange: () => undefined,
            onAttached: () => undefined,
          });
        }).not.toThrow();
        await new Promise((settle) => setImmediate(settle));
        expect(mockFilesContext).toHaveBeenCalled();
        stop?.();
      } finally {
        mockWithoutDisposeHook = false;
      }
    });

    it("LG-3a G5/G9: main answers the daemon's read-backs from its readers and relays changes and pending titles by id", async () => {
      let responder!: typeof ResponderModule;
      let mainService!: typeof MainServiceModule;
      let changeEvents!: typeof ChangeEventsModule;
      let delegates!: typeof DelegateOwnersModule;
      await jest.isolateModulesAsync(async () => {
        responder = await import('../host-request-responder');
        mainService = await import('../service');
        changeEvents = await import('../change-events');
        delegates = await import('../delegate-owners');
      });
      delegates.registerLedgerDelegateLineageSource(() =>
        Promise.resolve(['delegation-1']),
      );
      try {
        await expect(
          responder.respondToLedgerHostRequest({
            requestId: 'r',
            port: 'delegateLineage',
            argsJson: JSON.stringify({
              container: INCARNATION.container,
              owner: { kind: 'chat', chatId: 'chat-1' },
            }),
          }),
        ).resolves.toEqual(['delegation-1']);
      } finally {
        delegates.registerLedgerDelegateLineageSource(undefined);
      }
      const heard: unknown[] = [];
      const off = changeEvents.onLedgerEntryChanged((change) =>
        heard.push(change),
      );
      const titles: unknown[] = [];
      mainService.setLedgerPendingTitleScheduler((record) =>
        titles.push(record),
      );
      responder.relayLedgerChange({
        kind: 'entry',
        container: INCARNATION.container,
        ledgerId: AUTHORITY,
        entryId: AUTHORITY,
        revision: 2,
      });
      responder.relayLedgerChange({
        kind: 'pendingTitle',
        ledgerId: AUTHORITY,
        entryId: AUTHORITY,
        createdAt: INCARNATION.containerCreatedAt,
        attempts: 0,
        lastAttemptAt: null,
      });
      off();
      mainService.setLedgerPendingTitleScheduler(undefined);
      expect(heard).toEqual([
        {
          container: INCARNATION.container,
          ledgerId: AUTHORITY,
          entryId: AUTHORITY,
          revision: 2,
        },
      ]);
      expect(titles).toEqual([
        {
          ledgerId: AUTHORITY,
          entryId: AUTHORITY,
          createdAt: INCARNATION.containerCreatedAt,
          attempts: 0,
          lastAttemptAt: null,
        },
      ]);
    });
  });

  describe("Agent Ledger sync: a late facts read never turns the daemon's sync back on (CAN-9905)", () => {
    const MOCKED = [
      '../daemon-ledger-lifecycle-route',
      '../daemon-ledger-route',
      '../../lib/install-identity',
      '../../lib/installation-generation',
      '../../lib/canopy-cloud-account-store',
      '../../services/telemetry-sync-service',
    ];
    const mockControls: unknown[] = [];
    /** The order sent beside each control, by index (CAN-9905 A2b). */
    const mockOrders: unknown[] = [];
    /** Each facts read waits on its own release, in call order. */
    const mockReads: Array<(deviceId: string) => void> = [];
    /** When set, each dispatched control stays in flight until settled here. */
    let mockHeldSends: Array<{
      resolve: () => void;
      reject: (error: Error) => void;
    }> | null = null;
    /** The next sharing snapshot throws, so that facts read fails. */
    let mockFailNextSharingRead = false;
    /** When set, each account read (after the sharing snapshot) waits here. */
    let mockAccountReads: Array<() => void> | null = null;
    /** The summaries visibility the next sharing snapshot reads. */
    let mockSharingVisibility = 'off';
    let mockSharingChanged: () => void = () => undefined;
    /** Main's Ledger host channel (re)attaching (CAN-9905 A2b reattach). */
    let mockHostChannelAttached: () => void = () => undefined;
    let sync: typeof SyncHostModule;

    const enables = (): unknown[] =>
      mockControls.filter(
        (control) =>
          (control as { action: string; enabled?: boolean }).action ===
            'enable' && (control as { enabled: boolean }).enabled,
      );
    const settle = (): Promise<void> =>
      new Promise((done) => setImmediate(done));

    beforeAll(() => {
      jest.doMock('../daemon-ledger-lifecycle-route', () => ({
        controlLedgerSyncOnDaemon: (
          control: unknown,
          order?: unknown,
        ): Promise<void> => {
          mockControls.push(control);
          mockOrders.push(order);
          const held = mockHeldSends;
          return held === null
            ? Promise.resolve()
            : new Promise((resolve, reject) =>
                held.push({ resolve: () => resolve(), reject }),
              );
        },
      }));
      jest.doMock('../daemon-ledger-route', () => ({
        onLedgerHostChannelAttached: (listener: () => void): (() => void) => {
          mockHostChannelAttached = listener;
          return (): void => undefined;
        },
      }));
      jest.doMock('../../lib/install-identity', () => ({
        getInstallId: (): Promise<string> =>
          new Promise((release) => mockReads.push(release)),
      }));
      jest.doMock('../../lib/installation-generation', () => ({
        readInstallationGeneration: (): Promise<number> => Promise.resolve(1),
      }));
      jest.doMock('../../lib/canopy-cloud-account-store', () => ({
        readCanopyCloudAccountWithStatus: (): Promise<null> =>
          mockAccountReads === null
            ? Promise.resolve(null)
            : new Promise((release) =>
                mockAccountReads?.push(() => release(null)),
              ),
        subscribeCanopyCloudAccountChanges: (): (() => void) => () => undefined,
      }));
      jest.doMock('../../services/telemetry-sync-service', () => ({
        getTelemetrySyncService: (): unknown => ({
          getSummariesSharing: () => {
            if (mockFailNextSharingRead) {
              mockFailNextSharingRead = false;
              throw new Error('sharing unreadable');
            }
            return { visibility: mockSharingVisibility, prohibited: false };
          },
          subscribeSummariesSharing: (listener: () => void) => {
            mockSharingChanged = listener;
            return (): void => undefined;
          },
        }),
      }));
    });

    afterAll(() => {
      for (const name of MOCKED) jest.dontMock(name);
    });

    beforeEach(async () => {
      mockControls.length = 0;
      mockOrders.length = 0;
      mockReads.length = 0;
      mockHeldSends = null;
      mockFailNextSharingRead = false;
      mockSharingVisibility = 'off';
      mockAccountReads = null;
      mockSharingChanged = (): void => undefined;
      mockHostChannelAttached = (): void => undefined;
      await jest.isolateModulesAsync(async () => {
        sync = await import('../sync-host');
      });
    });

    it('an enable whose facts read is still pending is not sent once sync is turned off', async () => {
      sync.setLedgerSyncEnabled(true);
      sync.setLedgerSyncEnabled(false);
      expect(mockReads).toHaveLength(1);
      mockReads[0]('device-a');
      await settle();
      expect(mockControls).toEqual([{ action: 'enable', enabled: false }]);
    });

    it('an enable whose facts read is still pending is not sent once sync is stopped', async () => {
      sync.setLedgerSyncEnabled(true);
      await sync.stopLedgerSync();
      mockReads[0]('device-a');
      await settle();
      expect(mockControls).toEqual([{ action: 'stop' }]);
    });

    it('off then on again while the first read is pending sends exactly one enable, with the newer facts', async () => {
      sync.setLedgerSyncEnabled(true);
      sync.setLedgerSyncEnabled(false);
      sync.setLedgerSyncEnabled(true);
      expect(mockReads).toHaveLength(2);
      mockReads[0]('device-old');
      await settle();
      mockReads[1]('device-new');
      await settle();
      expect(enables()).toHaveLength(1);
      expect(enables()[0]).toMatchObject({
        action: 'enable',
        enabled: true,
        facts: { deviceId: 'device-new' },
      });
    });

    it('a facts send whose read is still pending is not sent once sync is stopped', async () => {
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockSharingChanged();
      expect(mockReads).toHaveLength(2);
      await sync.stopLedgerSync();
      mockReads[1]('device-a');
      await settle();
      expect(
        mockControls.map((control) => (control as { action: string }).action),
      ).toEqual(['enable', 'stop']);
    });

    /** Each control as `action:deviceId`, so send order is visible. */
    const sent = (): string[] =>
      mockControls.map((control) => {
        const { action, facts } = control as {
          action: string;
          facts?: { deviceId: string | null };
        };
        return facts ? `${action}:${facts.deviceId}` : action;
      });

    it('n1: a facts refresh whose read finishes first never reaches the daemon before the enable, which goes out once with the newer facts', async () => {
      sync.setLedgerSyncEnabled(true);
      mockSharingChanged();
      expect(mockReads).toHaveLength(2);
      mockReads[1]('device-b');
      await settle();
      expect(mockControls).toEqual([]);
      mockReads[0]('device-a');
      await settle();
      expect(sent()).toEqual(['enable:device-b']);
      expect(mockControls[0]).toMatchObject({
        action: 'enable',
        enabled: true,
      });
    });

    it('n1: an enable whose read saw sharing before a newer change goes out with the newer facts, never the stale ones', async () => {
      const accountReads: Array<() => void> = [];
      mockAccountReads = accountReads;
      mockSharingVisibility = 'organization';
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      expect(accountReads).toHaveLength(1);
      mockSharingVisibility = 'off';
      mockSharingChanged();
      mockReads[1]('device-a');
      await settle();
      accountReads[0]();
      await settle();
      expect(mockControls).toEqual([]);
      accountReads[1]();
      await settle();
      expect(mockControls).toHaveLength(1);
      expect(mockControls[0]).toMatchObject({
        action: 'enable',
        enabled: true,
        facts: { summaries: 'off' },
      });
    });

    it('n1: a failed enable read never falls back to sharing a newer pending change replaces', async () => {
      sync.setLedgerSyncEnabled(true);
      mockSharingVisibility = 'organization';
      mockSharingChanged();
      mockReads[1]('device-a');
      await settle();
      mockSharingVisibility = 'off';
      mockSharingChanged();
      mockFailNextSharingRead = true;
      mockReads[0]('device-a');
      await settle();
      expect(mockControls).toEqual([]);
      mockReads[2]('device-a');
      await settle();
      expect(mockControls).toHaveLength(1);
      expect(mockControls[0]).toMatchObject({
        action: 'enable',
        enabled: true,
        facts: { summaries: 'off' },
      });
    });

    it('n1: an older refresh never follows a newer one: when the later read finishes first, only the newer facts are sent', async () => {
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockSharingChanged();
      mockSharingChanged();
      expect(mockReads).toHaveLength(3);
      mockReads[2]('device-c');
      await settle();
      expect(sent()).toEqual(['enable:device-a']);
      mockReads[1]('device-b');
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'facts:device-c']);
    });

    it('n1: refreshes read while a send is in flight go out once, with the newest facts only', async () => {
      const held: NonNullable<typeof mockHeldSends> = [];
      mockHeldSends = held;
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockSharingChanged();
      mockSharingChanged();
      mockReads[1]('device-b');
      mockReads[2]('device-c');
      await settle();
      expect(sent()).toEqual(['enable:device-a']);
      held[0].resolve();
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'facts:device-c']);
      expect(held).toHaveLength(2);
    });

    it('n1: stop is sent at once, not held behind a send still in flight', async () => {
      const held: NonNullable<typeof mockHeldSends> = [];
      mockHeldSends = held;
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockSharingChanged();
      mockReads[1]('device-b');
      let stopped = false;
      const stopping = sync.stopLedgerSync().then(() => {
        stopped = true;
      });
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'stop']);
      held[0].resolve();
      await settle();
      expect(stopped).toBe(false);
      held[1].resolve();
      await stopping;
      expect(stopped).toBe(true);
      expect(sent()).toEqual(['enable:device-a', 'stop']);
    });

    it('n1: sharing read while a send is in flight is never sent ahead of a newer change whose read is still pending', async () => {
      const held: NonNullable<typeof mockHeldSends> = [];
      mockHeldSends = held;
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockSharingVisibility = 'organization';
      mockSharingChanged();
      mockReads[1]('device-a');
      await settle();
      mockSharingVisibility = 'off';
      mockSharingChanged();
      held[0].resolve();
      await settle();
      expect(sent()).toEqual(['enable:device-a']);
      mockReads[2]('device-a');
      await settle();
      expect(mockControls).toHaveLength(2);
      expect(mockControls[1]).toMatchObject({
        action: 'facts',
        facts: { summaries: 'off' },
      });
    });

    it('n1: when the newest refresh read fails, the newest facts read successfully still go out', async () => {
      const held: NonNullable<typeof mockHeldSends> = [];
      mockHeldSends = held;
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockSharingChanged();
      mockReads[1]('device-b');
      await settle();
      mockFailNextSharingRead = true;
      mockSharingChanged();
      mockReads[2]('device-c');
      await settle();
      expect(sent()).toEqual(['enable:device-a']);
      held[0].resolve();
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'facts:device-b']);
      expect(mockControls[1]).toEqual({
        action: 'facts',
        facts: {
          deviceId: 'device-b',
          installationGeneration: 1,
          summaries: 'off',
          summariesProhibited: false,
          lapsedOrganizationIds: [],
          fastTiming: false,
        },
      });
    });

    it('n1: when the enable read fails, the next facts this generation reads go out as the enable', async () => {
      mockFailNextSharingRead = true;
      sync.setLedgerSyncEnabled(true);
      mockSharingChanged();
      mockReads[0]('device-a');
      await settle();
      expect(mockControls).toEqual([]);
      mockReads[1]('device-b');
      await settle();
      expect(sent()).toEqual(['enable:device-b']);
      expect(mockControls[0]).toMatchObject({
        action: 'enable',
        enabled: true,
      });
      mockSharingChanged();
      mockReads[2]('device-c');
      await settle();
      expect(sent()).toEqual(['enable:device-b', 'facts:device-c']);
    });

    it('n1: a send waits until the previous one settles, and an enable the daemon refused goes out again with the next facts', async () => {
      const held: NonNullable<typeof mockHeldSends> = [];
      mockHeldSends = held;
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      expect(sent()).toEqual(['enable:device-a']);
      mockSharingChanged();
      mockReads[1]('device-b');
      await settle();
      expect(sent()).toEqual(['enable:device-a']);
      held[0].reject(new Error('daemon refused'));
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'enable:device-b']);
      mockSharingChanged();
      mockReads[2]('device-c');
      await settle();
      expect(sent()).toHaveLength(2);
      held[1].resolve();
      await settle();
      expect(sent()).toEqual([
        'enable:device-a',
        'enable:device-b',
        'facts:device-c',
      ]);
    });

    it('n1: a refresh queued behind a pending read sends nothing once sync is turned off', async () => {
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockSharingChanged();
      mockSharingChanged();
      mockReads[2]('device-c');
      await settle();
      expect(sent()).toEqual(['enable:device-a']);
      sync.setLedgerSyncEnabled(false);
      mockReads[1]('device-b');
      await settle();
      expect(mockControls).toEqual([
        expect.objectContaining({ action: 'enable', enabled: true }),
        { action: 'enable', enabled: false },
      ]);
    });

    it('n1: a new enable is not held up by a read the previous generation still waits on', async () => {
      sync.setLedgerSyncEnabled(true);
      mockSharingChanged();
      mockReads[1]('device-b');
      sync.setLedgerSyncEnabled(false);
      sync.setLedgerSyncEnabled(true);
      expect(mockReads).toHaveLength(3);
      mockReads[2]('device-new');
      await settle();
      expect(sent()).toEqual(['enable', 'enable:device-new']);
      mockReads[0]('device-old');
      await settle();
      expect(sent()).toEqual(['enable', 'enable:device-new']);
    });

    it('n1: a refresh whose facts read fails sends nothing, leaves no unhandled rejection and does not hold up the next one', async () => {
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockFailNextSharingRead = true;
      mockSharingChanged();
      mockSharingChanged();
      mockReads[1]('device-b');
      mockReads[2]('device-c');
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'facts:device-c']);
    });

    it("A2b: On, Off and stop carry this run's epoch with their generation as seq; facts, request and rebind carry none", async () => {
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockSharingChanged();
      mockReads[1]('device-b');
      await settle();
      sync.requestLedgerSync();
      await sync.rebindLedgerGuestScopes('guest', 'account');
      sync.setLedgerSyncEnabled(false);
      sync.setLedgerSyncEnabled(true);
      mockReads[2]('device-c');
      await settle();
      await sync.stopLedgerSync();
      expect(sent()).toEqual([
        'enable:device-a',
        'facts:device-b',
        'request',
        'rebindGuest',
        'enable',
        'enable:device-c',
        'stop',
      ]);
      const epoch = (mockOrders[0] as { epoch: string }).epoch;
      expect(epoch).toMatch(/^[0-9a-f-]{36}$/);
      expect(mockOrders).toEqual([
        { epoch, seq: 1 },
        undefined,
        undefined,
        undefined,
        { epoch, seq: 2 },
        { epoch, seq: 3 },
        { epoch, seq: 4 },
      ]);
    });

    it('A2b: an On that failed is owed again with the same seq (an equal seq, which A1 admits as a retry)', async () => {
      mockHeldSends = [];
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockHeldSends[0].reject(new Error('daemon unavailable'));
      await settle();
      mockSharingChanged();
      mockReads[1]('device-b');
      await settle();
      mockHeldSends[1].resolve();
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'enable:device-b']);
      const epoch = (mockOrders[0] as { epoch: string }).epoch;
      expect(mockOrders).toEqual([
        { epoch, seq: 1 },
        { epoch, seq: 1 },
      ]);
    });

    it("A2b: a host channel reattach re-sends the On with its generation's seq, and sends nothing after Off", async () => {
      sync.setLedgerSyncEnabled(true);
      mockReads[0]('device-a');
      await settle();
      mockHostChannelAttached();
      mockReads[1]('device-b');
      await settle();
      sync.setLedgerSyncEnabled(false);
      mockHostChannelAttached();
      await settle();
      expect(mockReads).toHaveLength(2);
      expect(sent()).toEqual(['enable:device-a', 'enable:device-b', 'enable']);
      const epoch = (mockOrders[0] as { epoch: string }).epoch;
      expect(mockOrders).toEqual([
        { epoch, seq: 1 },
        { epoch, seq: 1 },
        { epoch, seq: 2 },
      ]);
    });
  });

  describe('Agent Ledger sync order reaches only a daemon that serves it, and only with On, Off or stop (CAN-9905 A2b)', () => {
    const mockParams: unknown[] = [];
    let mockRevision: number | undefined;
    let route: typeof LifecycleRouteModule;
    const order = { epoch: 'main-run', seq: 3 };
    const facts = {
      deviceId: 'device-a',
      installationGeneration: 1,
      summaries: 'off' as const,
      summariesProhibited: false,
      lapsedOrganizationIds: [],
      fastTiming: false,
    };

    beforeAll(() => {
      jest.doMock('../daemon-ledger-route', () => ({
        onLedgerStore: (
          _operation: string,
          call: (session: unknown) => Promise<unknown>,
        ): Promise<unknown> =>
          call({
            signal: new AbortController().signal,
            manifest: {
              schemaRevisions:
                mockRevision === undefined
                  ? undefined
                  : new Map([['core.ledger.sync.control', mockRevision]]),
            },
            instruction: (_name: string, params: unknown) => {
              mockParams.push(params);
              return Promise.resolve({ accepted: true });
            },
          }),
      }));
    });

    afterAll(() => {
      jest.dontMock('../daemon-ledger-route');
    });

    beforeEach(async () => {
      mockParams.length = 0;
      await jest.isolateModulesAsync(async () => {
        route = await import('../daemon-ledger-lifecycle-route');
      });
    });

    const stripMeta = (): unknown[] =>
      mockParams.map((params) => {
        const { _meta, ...rest } = params as {
          _meta: { idempotencyKey: unknown };
        };
        expect(typeof _meta.idempotencyKey).toBe('string');
        return rest;
      });

    it('a daemon without revision 2 gets exactly the control, never order', async () => {
      for (const revision of [undefined, 1]) {
        mockRevision = revision;
        await route.controlLedgerSyncOnDaemon({ action: 'stop' }, order);
        await route.controlLedgerSyncOnDaemon(
          { action: 'enable', enabled: true, facts },
          order,
        );
      }
      expect(stripMeta()).toEqual([
        { control: { action: 'stop' } },
        { control: { action: 'enable', enabled: true, facts } },
        { control: { action: 'stop' } },
        { control: { action: 'enable', enabled: true, facts } },
      ]);
    });

    it('a daemon serving revision 2 gets order with On, Off and stop only; facts stay facts, unordered', async () => {
      mockRevision = 2;
      await route.controlLedgerSyncOnDaemon(
        { action: 'enable', enabled: true, facts },
        order,
      );
      await route.controlLedgerSyncOnDaemon(
        { action: 'enable', enabled: false },
        order,
      );
      await route.controlLedgerSyncOnDaemon({ action: 'stop' }, order);
      await route.controlLedgerSyncOnDaemon({ action: 'facts', facts }, order);
      await route.controlLedgerSyncOnDaemon({ action: 'request' });
      expect(stripMeta()).toEqual([
        { control: { action: 'enable', enabled: true, facts }, order },
        { control: { action: 'enable', enabled: false }, order },
        { control: { action: 'stop' }, order },
        { control: { action: 'facts', facts } },
        { control: { action: 'request' } },
      ]);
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
