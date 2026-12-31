import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
import type * as MainServiceModule from '../service';
import type * as ChangeEventsModule from '../change-events';
import type * as DelegateOwnersModule from '../delegate-owners';
import type * as PathsModule from '../../lib/paths';
import { CanopyClientError } from '@canopy/core-client';

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..', '..', '..');
const MAIN_ROOT = resolve(__dirname, '..', '..');
const OWNERSHIP_YAML =
  'docs/planning/2026-07-31-desktop-core-daemon/artifacts/storage-ownership.yaml';
const OWNERSHIP_GENERATED =
  'packages/core-runtime/src/storage/storage-ownership.generated.ts';
const LEDGER_ROWS = [
  'ledger_database',
  'ledger_guest_rebind_intents',
  'ledger_lifecycle_intents',
] as const;
const ROW_RESOLVERS = [
  'getLedgerDatabasePath',
  'getLedgerGuestRebindIntentsPath',
  'getLedgerLifecycleIntentsPath',
] as const;

function read(path: string): string {
  return readFileSync(resolve(REPO_ROOT, path), 'utf8');
}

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
        const generated = read(OWNERSHIP_GENERATED);
        const start = generated.indexOf(`"id": "${id}"`);
        expect(start).toBeGreaterThan(-1);
        const entry = generated.slice(start, generated.indexOf('}', start));
        expect(entry).toContain('"transitionOwner": "daemon"');
        expect(entry).not.toContain('electron_main');
      },
    );

    it('main and its co-writers cannot import Ledger storage directly or load Ledger engines', () => {
      const offenders: string[] = [];
      for (const file of productionSources(MAIN_ROOT)) {
        if (
          /core\.ledger\.(?:store\.call|journal\.(?:read|write))/.test(
            read(file),
          )
        )
          offenders.push(file);
        for (const match of read(file).matchAll(
          /^(import|export)(\s+type)?\b[^;]*?from\s+'([^']+)'/gms,
        ))
          if (
            match[2] === undefined &&
            /^@canopy\/core-runtime\/node\/ledger\/(?:service|core-ledger-handlers|host-channel|lifecycle|session-end-sweep|lifecycle-intents|sync-service|sync-host|mirror-client|guest-rebind-intents|feed-service|feed-mirror-reader|feed-work-context)$/.test(
              match[3] ?? '',
            )
          )
            offenders.push(`${file}: ${match[3]}`);
        const insideLedger = file.startsWith(
          'apps/desktop-app/src/main/ledger/',
        );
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
            !insideLedger &&
            /^@canopy\/core-runtime\/node\/ledger\/(?:storage|store)/.test(
              specifier,
            )
          )
            offenders.push(`${file}: ${specifier}`);
          if (
            insideLedger &&
            (specifier === 'node:sqlite' || specifier === 'node:worker_threads')
          )
            offenders.push(`${file}: ${specifier}`);
        }
      }
      expect(offenders).toEqual([]);
    });
  });

  describe('Agent Ledger store in Electron main over the daemon (CAN-9905 LG-2a G2, G6)', () => {
    const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
    const mockFilesContext = jest.fn<Promise<unknown>, []>();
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
          noteFallback: jest.fn(),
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
      mockLatched = false;
      mockPlatform = 'win32';
    });

    afterEach(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    it('LG-3a: building the desktop Ledger adapter opens no daemon session; the host channel starts only when main starts it', async () => {
      daemonDown();
      await jest.isolateModulesAsync(async () => {
        const adapter = await import('../core-ledger-adapter');
        const built = adapter.createDesktopLedgerAdapter();
        expect(built.queries).toHaveProperty(['core.ledger.entry.get']);
        await new Promise((settle) => setImmediate(settle));
        expect(mockFilesContext).not.toHaveBeenCalled();
        expect(mockGet).not.toHaveBeenCalled();
        const stop = adapter.startLedgerHostResponder();
        try {
          adapter.startLedgerHostResponder();
          expect(mockFilesContext).toHaveBeenCalledTimes(2);
        } finally {
          stop();
        }
      });
    });

    it('G2: with the daemon down, every participant keeps its contract and main creates no ledger file', async () => {
      daemonDown();
      lifecycle.notifyLedgerContainerArchived(INCARNATION, { retained: true });
      lifecycle.notifyLedgerContainerRestored(INCARNATION, MOVED);
      lifecycle.notifyLedgerContainerMoved(INCARNATION, MOVED);
      lifecycle.notifyLedgerContainerPurged(INCARNATION);
      lifecycle.discardLedgerMoveIntent(INCARNATION, MOVED);
      lifecycle.notifyLedgerWorkspaceDeleted(null);
      await expect(
        lifecycle.recordLedgerMoveIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
      await expect(
        lifecycle.recordLedgerRestoreIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
      await expect(lifecycle.ledgerDatabaseMayExist()).resolves.toBe(true);
      await expect(
        lifecycle.captureLedgerWorkspaceIncarnations('ws-down', []),
      ).resolves.toBeNull();
      await expect(
        ports.notifyLedgerSessionEnded({
          ownerKind: 'chat',
          ownerId: 'chat-lg2',
        } as unknown as Parameters<typeof ports.notifyLedgerSessionEnded>[0]),
      ).resolves.toBe('failed');
      await lifecycle.whenLedgerLifecycleIdle();
      const beforeSync = mockFilesContext.mock.calls.length;
      sync.setLedgerSyncEnabled(true);
      await sync.stopLedgerSync();
      await sync.rebindLedgerGuestScopes('guest', 'account');
      await expect(
        lifecycleRoute.resolveLedgerScopeOnDaemon({
          kind: 'incarnation',
          ...INCARNATION,
        }),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      await lifecycle.whenLedgerLifecycleIdle();
      expect(storage.ledgerStorageWorkersStarted()).toBe(0);
      await storage.shutdownLedgerStorageHost();
      await new Promise((settle) => setTimeout(settle, 0));
      expect(mockFilesContext).toHaveBeenCalledTimes(beforeSync + 3);
      expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
    });

    it('A latched Ledger refuses reads and intents without a local write', async () => {
      mockLatched = true;
      const client = daemonUp(() => Promise.resolve({ records: [] }));
      await expect(
        lifecycleRoute.LEDGER_PENDING_TITLES_ON_DAEMON.list(),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      await expect(
        lifecycle.recordLedgerMoveIntent(INCARNATION, MOVED),
      ).resolves.toBe('not_durable');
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

    it('A pre-cutover daemon cannot acknowledge intents or serve Ledger scopes', async () => {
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

    it("LG-3b1 G5: the responder answers container read-backs with main's strict readers, chat tabs as metadata, and other ports not at all", async () => {
      const responder = await import('../lifecycle-host-responder');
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

    it('Ledger sync and prohibition changes reach their own listeners', async () => {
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
      const caller = mockGet.mock.calls[0]?.[0] as {
        clientInstanceId: string;
        grants: string[];
      };
      expect(caller.clientInstanceId).toBe('electron-main:ledger');
      expect(caller.grants).toEqual(
        expect.arrayContaining(['core.ledger.host', 'core.ledger.read']),
      );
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

    it('asks for a source only a daemon that advertises it, and answers none itself (CAN-9905)', async () => {
      const client = daemonUp(() => Promise.resolve({ entryId: 'e' }));
      const sent = async (
        schemaRevisions?: ReadonlyMap<string, number>,
      ): Promise<unknown> => {
        Object.assign(client, {
          manifest: { has: (): boolean => true, schemaRevisions },
        });
        await route.forwardLedgerCallToDaemon(
          'core.ledger.entry.get',
          { entryId: 'e', revision: 2 } as ForwardedParams,
          forwardedContext,
          BINDING,
        );
        const [, params] = client.query.mock.calls.at(-1) as [string, unknown];
        return params;
      };
      await expect(
        sent(new Map([['core.ledger.entry.get', 2]])),
      ).resolves.toEqual({ entryId: 'e', revision: 2 });
      await expect(sent()).resolves.toEqual({ entryId: 'e' });
      await expect(
        sent(new Map([['core.ledger.entry.get', 1]])),
      ).resolves.toEqual({ entryId: 'e' });
      let responder!: typeof ResponderModule;
      await jest.isolateModulesAsync(async () => {
        responder = await import('../host-request-responder');
      });
      await expect(
        responder.respondToLedgerHostRequest({
          requestId: AUTHORITY,
          port: 'sourceAvailability',
          argsJson: '{}',
        }),
      ).rejects.toThrow('Unknown Ledger host port');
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
    const mockOrders: unknown[] = [];
    const mockReads: Array<(deviceId: string) => void> = [];
    let mockHeldSends: Array<{
      resolve: () => void;
      reject: (error: Error) => void;
    }> | null = null;
    let mockFailNextSharingRead = false;
    let mockAccountReads: Array<() => void> | null = null;
    let mockSharingVisibility = 'off';
    let mockSharingChanged: () => void = () => undefined;
    let mockHostChannelAttached: () => void = () => undefined;
    let sync: typeof SyncHostModule;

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
      mockSharingChanged();
      expect(mockReads).toHaveLength(1);
      await finishRead(0);
      expect(mockControls).toEqual([{ action: 'enable', enabled: false }]);
    });

    it('an enable whose facts read is still pending is not sent once sync is stopped', async () => {
      sync.setLedgerSyncEnabled(true);
      await sync.stopLedgerSync();
      await finishRead(0);
      expect(mockControls).toEqual([{ action: 'stop' }]);
    });

    it('a facts send whose read is still pending is not sent once sync is stopped', async () => {
      await enable();
      mockSharingChanged();
      await sync.stopLedgerSync();
      await finishRead(1);
      expect(
        mockControls.map((control) => (control as { action: string }).action),
      ).toEqual(['enable', 'stop']);
    });

    const finishRead = async (
      index: number,
      device = 'device-a',
    ): Promise<void> => {
      mockReads[index](device);
      await settle();
    };
    const enable = async (): Promise<void> => {
      sync.setLedgerSyncEnabled(true);
      await finishRead(0);
    };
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
      await finishRead(1, 'device-b');
      expect(mockControls).toEqual([]);
      await finishRead(0);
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
      await enable();
      expect(accountReads).toHaveLength(1);
      mockSharingVisibility = 'off';
      mockSharingChanged();
      await finishRead(1);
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
      await finishRead(1);
      mockSharingVisibility = 'off';
      mockSharingChanged();
      mockFailNextSharingRead = true;
      await finishRead(0);
      expect(mockControls).toEqual([]);
      await finishRead(2);
      expect(mockControls).toHaveLength(1);
      expect(mockControls[0]).toMatchObject({
        action: 'enable',
        enabled: true,
        facts: { summaries: 'off' },
      });
    });

    it('n1: an older refresh never follows a newer one: when the later read finishes first, only the newer facts are sent', async () => {
      await enable();
      mockSharingChanged();
      mockSharingChanged();
      await finishRead(2, 'device-c');
      expect(sent()).toEqual(['enable:device-a']);
      await finishRead(1, 'device-b');
      expect(sent()).toEqual(['enable:device-a', 'facts:device-c']);
    });

    it('n1: stop is sent at once, not held behind a send still in flight', async () => {
      const held: NonNullable<typeof mockHeldSends> = [];
      mockHeldSends = held;
      await enable();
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
      await enable();
      mockSharingVisibility = 'organization';
      mockSharingChanged();
      await finishRead(1);
      mockSharingVisibility = 'off';
      mockSharingChanged();
      held[0].resolve();
      await settle();
      expect(sent()).toEqual(['enable:device-a']);
      await finishRead(2);
      expect(mockControls).toHaveLength(2);
      expect(mockControls[1]).toMatchObject({
        action: 'facts',
        facts: { summaries: 'off' },
      });
    });

    it('n1: when the newest refresh read fails, the newest facts read successfully still go out', async () => {
      const held: NonNullable<typeof mockHeldSends> = [];
      mockHeldSends = held;
      await enable();
      mockSharingChanged();
      await finishRead(1, 'device-b');
      mockFailNextSharingRead = true;
      mockSharingChanged();
      await finishRead(2, 'device-c');
      expect(sent()).toEqual(['enable:device-a']);
      held[0].resolve();
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'facts:device-b']);
      expect(mockControls[1]).toMatchObject({
        facts: {
          summaries: 'off',
          summariesProhibited: false,
          lapsedOrganizationIds: [],
        },
      });
    });

    it('n1: when the enable read fails, the next facts this generation reads go out as the enable', async () => {
      mockFailNextSharingRead = true;
      sync.setLedgerSyncEnabled(true);
      mockSharingChanged();
      await finishRead(0);
      expect(mockControls).toEqual([]);
      await finishRead(1, 'device-b');
      expect(sent()).toEqual(['enable:device-b']);
      expect(mockControls[0]).toMatchObject({
        action: 'enable',
        enabled: true,
      });
      mockSharingChanged();
      await finishRead(2, 'device-c');
      expect(sent()).toEqual(['enable:device-b', 'facts:device-c']);
    });

    it('An unacknowledged enable retries with the same sequence before newer facts', async () => {
      const held: NonNullable<typeof mockHeldSends> = [];
      mockHeldSends = held;
      await enable();
      expect(sent()).toEqual(['enable:device-a']);
      mockSharingChanged();
      await finishRead(1, 'device-b');
      expect(sent()).toEqual(['enable:device-a']);
      held[0].reject(new Error('daemon refused'));
      await settle();
      expect(sent()).toEqual(['enable:device-a', 'enable:device-b']);
      expect(mockOrders[1]).toEqual(mockOrders[0]);
      expect(mockOrders[1]).toMatchObject({ seq: 1 });
      mockSharingChanged();
      await finishRead(2, 'device-c');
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
      await enable();
      mockSharingChanged();
      mockSharingChanged();
      await finishRead(2, 'device-c');
      expect(sent()).toEqual(['enable:device-a']);
      sync.setLedgerSyncEnabled(false);
      await finishRead(1, 'device-b');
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
      mockReads[2]('device-new');
      await settle();
      expect(sent()).toEqual(['enable', 'enable:device-new']);
      mockReads[0]('device-old');
      await settle();
      expect(sent()).toEqual(['enable', 'enable:device-new']);
    });

    it('n1: a refresh whose facts read fails sends nothing, leaves no unhandled rejection and does not hold up the next one', async () => {
      await enable();
      mockFailNextSharingRead = true;
      mockSharingChanged();
      mockSharingChanged();
      mockReads[1]('device-b');
      await finishRead(2, 'device-c');
      expect(sent()).toEqual(['enable:device-a', 'facts:device-c']);
    });

    it("A2b: On, Off and stop carry this run's epoch with their generation as seq; facts, request and rebind carry none", async () => {
      await enable();
      mockSharingChanged();
      await finishRead(1, 'device-b');
      sync.requestLedgerSync();
      await sync.rebindLedgerGuestScopes('guest', 'account');
      sync.setLedgerSyncEnabled(false);
      sync.setLedgerSyncEnabled(true);
      await finishRead(2, 'device-c');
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

    it("A2b: a host channel reattach re-sends the On with its generation's seq, and sends nothing after Off", async () => {
      await enable();
      mockHostChannelAttached();
      await finishRead(1, 'device-b');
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

  it('Ledger readers isolate projects and preserve damaged, archived and expired records (CAN-10760)', async () => {
    const createdAt = '2026-12-23T08:00:00.000Z';
    const archivedAt = '2026-12-23T09:00:00.000Z';
    const uuid = '00000000-0000-4000-8000-000000010760';
    const organizationId = '11111111-1111-4111-8111-111111111111';
    const projectId = '22222222-2222-4222-8222-222222222222';
    const previous = process.env.CANOPY_DATA_DIR;
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ledger-reads-')));
    const seed = (path: string, data: unknown): void => {
      const file = join(root, path);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(
        file,
        typeof data === 'string' ? data : JSON.stringify(data),
      );
    };
    try {
      const workspace = { version: 1, type: 'single-repo' };
      seed('workspaces/index.json', {
        version: 1,
        workspaces: ['personal', 'cowork', 'org'].map((id, order) => ({
          id,
          name: `Project ${id}`,
          order,
          collapsed: false,
          color: '#3b82f6',
          type: id === 'cowork' ? 'cowork' : 'single-repo',
        })),
      });
      seed('workspaces/personal/workspace.json', workspace);
      seed('workspaces/org/workspace.json', {
        ...workspace,
        owner: {
          type: 'organization',
          organizationId,
          projectId,
          instanceId: '33333333-3333-4333-8333-333333333333',
          bindingGeneration: 1,
        },
      });
      seed('workspaces/malformed/workspace.json', {
        ...workspace,
        owner: { type: 'personal' },
      });
      const tree = {
        uuid,
        displayName: 'fox',
        storageKey: 'fox',
        branchName: 'main',
        label: 'Private task',
        createdAt,
      };
      seed('workspaces/personal/worktrees.json', {
        version: 2,
        worktrees: [tree],
      });
      seed('workspaces/partial/worktrees.json', {
        version: 2,
        worktrees: [tree, { uuid: 'invalid', branchName: 99 }],
      });
      for (const file of ['workspace', 'worktrees', 'work-entries'])
        seed('workspaces/damaged/' + file + '.json', '{');
      const entries = {
        cowork: { id: 'entry-1', createdAt },
        'app-advisor': { id: 'adv-1', createdAt },
      };
      for (const [id, entry] of Object.entries(entries)) {
        const parent = id === 'cowork' ? 'workspaces' : 'app-workspaces';
        seed(`${parent}/${id}/work-entries.json`, {
          version: 1,
          entries: [{ ...entry, title: `Entry ${id}` }],
        });
      }
      const archive = 'workspaces/personal/archived-containers/';
      for (const id of ['wt-archived', 'otter']) {
        const current = id === 'wt-archived';
        const branchName = current ? 'feat/archived' : 'otter-1700000000000';
        seed(archive + id + '/container.json', {
          version: 1,
          kind: 'worktree',
          id,
          projectId: 'personal',
          name: current ? 'Archived' : 'Otter',
          createdAt,
          archivedAt,
          retentionDays: 7,
          expiresAt: current
            ? '2099-01-01T00:00:00.000Z'
            : '2020-01-01T00:00:00.000Z',
          chatCount: 0,
          archivedChatCount: 0,
          executionCount: 0,
          branchName,
          originalWorktree: { id, branchName, createdAt },
          ...(current && {
            label: 'Saved',
            restoredTo: {
              kind: 'worktree',
              id: uuid,
              restoredAt: archivedAt,
              createdAt,
            },
          }),
        });
      }
      seed(archive + 'corrupt/container.json', '{');
      mkdirSync(join(root, archive, 'empty'));
      process.env.CANOPY_DATA_DIR = root;
      await jest.isolateModulesAsync(async () => {
        const { nodeW5FileStore } = await import('../../lib/w5-file-store');
        const { __setDesktopW5FileStoreForTests } =
          await import('../../lib/w5-commit-log-file-store');
        __setDesktopW5FileStoreForTests(nodeW5FileStore);

        const { answerLedgerLifecycleHostRequest } =
          await import('../lifecycle-host-responder');
        const { answerLedgerLifecycleRead } =
          await import('@canopy/core-runtime/node/ledger/lifecycle-persistence');
        const { createDaemonLedgerLocalReads } =
          await import('../../../../../core-daemon/src/ledger-local-reads');
        const reads = createDaemonLedgerLocalReads({ dataRoot: root });
        const check = async (
          port: string,
          args: unknown,
          local: Promise<unknown>,
          expected: unknown,
        ): Promise<void> => {
          const [app, daemon] = await Promise.all([
            answerLedgerLifecycleHostRequest(port, args),
            local,
          ]);
          expect(daemon).toEqual(expected);
          expect(app).toEqual(daemon);
        };
        const lifecycle = (
          req: Parameters<typeof answerLedgerLifecycleRead>[0],
          expected: unknown,
        ): Promise<void> =>
          check(
            'lifecyclePersistence',
            req,
            answerLedgerLifecycleRead(req, reads.lifecyclePersistence),
            expected,
          );
        await lifecycle({ read: 'workspaceIndex' }, [
          ['personal', 'single-repo'],
          ['cowork', 'cowork'],
          ['org', 'single-repo'],
        ]);
        type Container = Parameters<typeof reads.workspaceOwner>[0];
        const treeScope = (
          workspaceId: string,
          worktreeId = uuid,
        ): Container => ({
          kind: 'code_worktree',
          workspaceId,
          worktreeId,
        });
        const owner = (
          container: Container,
          expected: unknown,
        ): Promise<void> =>
          check(
            'workspaceOwner',
            { container },
            reads.workspaceOwner(container),
            expected,
          );
        const names = (
          container: Container,
          projectName: string | null,
          taskName: string | null,
        ): Promise<void> =>
          check('workNames', { container }, reads.workNames(container), {
            projectName,
            taskName,
          });
        const created = (
          workspaceId: string,
          worktreeId: string,
          expected: string | null,
        ): Promise<void> =>
          check(
            'worktreeCreatedAt',
            { workspaceId, worktreeId },
            reads.worktreeCreatedAt(workspaceId, worktreeId),
            expected,
          );
        await owner(treeScope('org'), {
          kind: 'organization',
          organizationId,
          projectId,
        });
        await owner(treeScope('personal'), { kind: 'personal' });
        await created('personal', uuid, createdAt);
        await created('personal', '00000000-0000-4000-8000-000000010799', null);
        for (const id of ['missing', 'damaged', 'malformed']) {
          await owner(treeScope(id), { kind: 'unknown' });
          await created(id, uuid, null);
        }
        const globalScope: Container = {
          kind: 'global',
          owner: { kind: 'personal' },
        };
        await owner(globalScope, { kind: 'personal' });
        await names(globalScope, null, null);
        await names(treeScope('damaged'), null, null);
        const registry = (
          kind: 'worktrees' | 'work_entries',
          parentId: string,
          expected: unknown,
        ): Promise<void> =>
          lifecycle(
            { read: 'containerRegistry', registry: kind, parentId },
            expected,
          );
        const workEntries = (
          workspaceId: string,
          rows: unknown[],
        ): Promise<void> =>
          check(
            'workEntries',
            { workspaceId },
            reads.workEntries(workspaceId),
            { entries: rows },
          );
        for (const id of ['missing', 'damaged']) {
          const status = id === 'missing' ? 'absent' : 'unreadable';
          await registry('worktrees', id, { status });
          await registry('work_entries', id, { status });
          await workEntries(id, []);
        }
        await registry('worktrees', 'partial', { status: 'unreadable' });
        await registry('worktrees', 'personal', {
          status: 'ok',
          createdAtById: [
            [uuid, createdAt],
            ['fox', createdAt],
          ],
          idBySavedReference: [
            [uuid, uuid],
            ['fox', uuid],
          ],
          rows: [{ id: uuid, createdAt }],
        });
        for (const [workspaceId, entry] of Object.entries(entries)) {
          await workEntries(workspaceId, [entry]);
          await registry('work_entries', workspaceId, {
            status: 'ok',
            createdAtById: [[entry.id, createdAt]],
            idBySavedReference: [[entry.id, entry.id]],
            rows: [entry],
          });
        }
        const advisor: Container = {
          kind: 'advisor_entry',
          appWorkspaceId: 'app-advisor',
          entryId: entries['app-advisor'].id,
        };
        await owner(advisor, { kind: 'personal' });
        await names(advisor, null, 'Entry app-advisor');
        await names(
          {
            kind: 'cowork_entry',
            workspaceId: 'cowork',
            entryId: entries.cowork.id,
          },
          'Project cowork',
          'Entry cowork',
        );
        const archived = (
          containerId: string,
          expected: unknown,
        ): Promise<void> =>
          lifecycle(
            { read: 'archivedContainer', parentId: 'personal', containerId },
            expected,
          );
        await archived('missing', { status: 'absent' });
        for (const id of ['corrupt', 'empty'])
          await archived(id, { status: 'unreadable' });
        for (const id of ['wt-archived', 'otter']) {
          await archived(id, {
            status: 'ok',
            record: {
              id,
              kind: 'worktree',
              projectId: 'personal',
              createdAt,
              restoredTo:
                id === 'otter'
                  ? null
                  : { kind: 'worktree', id: uuid, createdAt },
            },
          });
        }
        for (const [id, title] of Object.entries({
          [uuid]: 'Private task',
          fox: 'Private task',
          'wt-archived': 'Saved',
          otter: 'New Task',
        }))
          await names(treeScope('personal', id), 'Project personal', title);
      });
    } finally {
      if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
}
