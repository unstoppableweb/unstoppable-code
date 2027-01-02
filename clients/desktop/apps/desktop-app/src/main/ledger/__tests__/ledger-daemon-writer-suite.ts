import { standIn } from '@canopy/core-runtime/platform/testing';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { load } from 'js-yaml';
import ts from 'typescript';
import { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import type { ArchivedContainerManifest } from '@canopy/desktop-shared/types';
import type * as ChangeEventsModule from '@canopy/core-runtime/node/ledger/change-events';
import type * as AdapterModule from '../core-ledger-adapter';
import type * as LifecycleRouteModule from '../daemon-ledger-lifecycle-route';
import type * as RouteModule from '../daemon-ledger-route';
import type * as DelegateOwnersModule from '@canopy/core-runtime/node/ledger/delegate-owners';
import type * as ResponderModule from '../host-request-responder';
import type * as LifecycleModule from '../lifecycle';
import type * as LifecycleResponderModule from '../lifecycle-host-responder';
import type * as PipelineOwnersModule from '@canopy/core-runtime/node/ledger/pipeline-agent-owners';
import type * as MainServiceModule from '../service';
import type * as SessionEndPortsModule from '../session-end-sweep-ports';
import type * as SyncHostModule from '../sync-host';

const OWNERSHIP_PATH =
  'docs/planning/2026-07-31-desktop-core-daemon/artifacts/storage-ownership.yaml';
const MAIN_ROOT = resolve(__dirname, '..', '..');
const LEDGER_ID = '0b5c2a3e-6f0d-4c38-9f1e-2a4b6c8d0e1f';
const TASK_ID = '00000000-0000-4000-8000-000000010760';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const CREATED_AT = '2026-12-23T08:00:00.000Z';
const LATER = '2026-12-23T09:00:00.000Z';
const MOCKED = [
  '../../canopy-runtime/electron-daemon-access',
  '../../canopy-runtime/electron-daemon-health',
  '@canopy/core-platform',
  '../../lib/install-identity',
  '../../lib/installation-generation',
  '../../lib/canopy-cloud-account-store',
  '../../services/telemetry-sync-service',
];

type Incarnation = LifecycleModule.LedgerContainerIncarnation;
const at = (workspaceId: string): Incarnation => ({
  container: { kind: 'code_worktree', workspaceId, worktreeId: TASK_ID },
  containerCreatedAt: CREATED_AT,
});
const HERE = at('project');
const THERE = at('project-b');

interface Sent {
  readonly operation: string;
  readonly params: Record<string, unknown>;
  readonly metadata: Record<string, unknown>;
  readonly paramMetadata?: unknown;
}
interface FakeDaemon {
  readonly sent: Sent[];
  readonly connection: AbortController;
  readonly offered: boolean;
  readonly revision: number | undefined;
  readonly answers: Readonly<Record<string, unknown>>;
}
interface Held {
  resolve(): void;
  reject(): void;
}

const FIELDS = z.record(z.string(), z.unknown());
const ORDER = z.object({ epoch: z.string(), seq: z.number() }).partial();
const CONTROL = z
  .object({
    action: z.string(),
    enabled: z.boolean(),
    facts: z.object({ deviceId: z.string(), summaries: z.string() }),
  })
  .partial();

const turns = async (count = 25): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1)
    await new Promise((done) => setImmediate(done));
};

export function registerLedgerDaemonWriterSuite(): void {
  let dataDir: string;
  let previousDataDir: string | undefined;
  let mockDaemon: FakeDaemon | null = null;
  let mockLatched = false;
  let mockAsked = 0;
  let mockPlatform = 'darwin';
  let mockHeldSends: Held[] | null = null;
  let mockDeviceId = 'd0';
  let mockReads: Array<(deviceId: string) => void> | null = null;
  let mockAccountReads: Array<() => void> | null = null;
  let mockFailSharingRead = false;
  let mockVisibility = 'private';
  let mockSharingChanged = (): void => undefined;
  const mockCallers: unknown[] = [];
  let adapter: typeof AdapterModule;
  let lifecycle: typeof LifecycleModule;
  let route: typeof RouteModule;
  let lifecycleRoute: typeof LifecycleRouteModule;
  let ports: typeof SessionEndPortsModule;
  let sync: typeof SyncHostModule;
  let responder: typeof ResponderModule;
  let answerRead: (typeof LifecycleResponderModule)['answerLedgerLifecycleHostRequest'];
  let changes: typeof ChangeEventsModule;
  let delegates: typeof DelegateOwnersModule;
  let mainService: typeof MainServiceModule;
  let pipelines: typeof PipelineOwnersModule;

  const startDaemon = (options: Partial<FakeDaemon> = {}): FakeDaemon => {
    mockDaemon = {
      sent: [],
      connection: new AbortController(),
      offered: true,
      revision: 2,
      answers: {},
      ...options,
    };
    return mockDaemon;
  };
  const seed = (path: string, value: unknown): void => {
    const full = join(dataDir, 'workspaces', path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(
      full,
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  };

  beforeAll(async () => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'ledger-main-')));
    process.env.CANOPY_DATA_DIR = dataDir;
    const mockRefused = (): Promise<never> =>
      Promise.reject(
        Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }),
      );
    const mockSend =
      (daemon: FakeDaemon) =>
      (
        operation: string,
        params: Record<string, unknown>,
        options: { metadata?: Record<string, unknown> } = {},
      ): Promise<unknown> => {
        if (daemon.connection.signal.aborted) return mockRefused();
        const { _meta, ...rest } = params;
        daemon.sent.push({
          operation,
          params: rest,
          metadata: options.metadata ?? {},
          ...(_meta !== undefined && { paramMetadata: _meta }),
        });
        const answer = daemon.answers[operation] ?? { accepted: true };
        if (answer instanceof Error) return Promise.reject(answer);
        const held = mockHeldSends;
        return held === null
          ? Promise.resolve(answer)
          : new Promise((done, fail) =>
              held.push({
                resolve: () => done(answer),
                reject: () => fail(new Error('refused')),
              }),
            );
      };
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonConnections: (): {
        get: (caller: unknown) => Promise<unknown>;
      } => ({
        get: (caller: unknown): Promise<unknown> => {
          const daemon = mockDaemon;
          if (daemon === null) return mockRefused();
          mockCallers.push(caller);
          return Promise.resolve({
            client: {
              manifest: {
                has: () => daemon.offered,
                schemaRevisions:
                  daemon.revision &&
                  new Map([
                    ['core.ledger.sync.control', daemon.revision],
                    ['core.ledger.entry.get', daemon.revision],
                  ]),
              },
              signal: daemon.connection.signal,
              openStream: () =>
                Promise.resolve({
                  onFrame: () => () => undefined,
                  close: () => undefined,
                }),
              instruction: mockSend(daemon),
              query: mockSend(daemon),
            },
          });
        },
      }),
      getElectronDaemonFilesContext: (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> => {
        mockAsked += 1;
        return mockDaemon === null
          ? mockRefused()
          : Promise.resolve({
              authorityId: 'local',
              canonicalDataRoot: dataDir,
            });
      },
      onElectronDaemonConnectionsDisposed: () => (): undefined => undefined,
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): {
        setConsumerEnabled: () => undefined;
        isLatched: () => boolean;
        noteFallback: () => undefined;
      } => ({
        setConsumerEnabled: (): undefined => undefined,
        isLatched: (): boolean => mockLatched,
        noteFallback: (): undefined => undefined,
      }),
    }));
    jest.doMock('@canopy/core-platform', () => ({
      ...jest.requireActual<object>('@canopy/core-platform'),
      hostPlatformOperatingSystem: (): string => mockPlatform,
    }));
    jest.doMock('../../lib/install-identity', () => ({
      getInstallId: (): Promise<string> =>
        new Promise((release) =>
          mockReads === null ? release(mockDeviceId) : mockReads.push(release),
        ),
    }));
    jest.doMock('../../lib/installation-generation', () => ({
      readInstallationGeneration: (): Promise<number> => Promise.resolve(1),
    }));
    jest.doMock('../../lib/canopy-cloud-account-store', () => ({
      readCanopyCloudAccountWithStatus: (): Promise<null> =>
        new Promise((release) =>
          mockAccountReads === null
            ? release(null)
            : mockAccountReads.push(() => release(null)),
        ),
      subscribeCanopyCloudAccountChanges: () => (): undefined => undefined,
    }));
    jest.doMock('../../services/telemetry-sync-service', () => ({
      getTelemetrySyncService: (): {
        getSummariesSharing: () => { visibility: string; prohibited: boolean };
        subscribeSummariesSharing: (listener: () => void) => () => undefined;
      } => ({
        getSummariesSharing: (): {
          visibility: string;
          prohibited: boolean;
        } => {
          const failing = mockFailSharingRead;
          mockFailSharingRead = false;
          if (failing) throw new Error('sharing unreadable');
          return { visibility: mockVisibility, prohibited: false };
        },
        subscribeSummariesSharing: (listener: () => void) => {
          mockSharingChanged = listener;
          return (): undefined => undefined;
        },
      }),
    }));
    await jest.isolateModulesAsync(async () => {
      adapter = await import('../core-ledger-adapter');
      route = await import('../daemon-ledger-route');
      lifecycle = await import('../lifecycle');
      lifecycleRoute = await import('../daemon-ledger-lifecycle-route');
      ports = await import('../session-end-sweep-ports');
      sync = await import('../sync-host');
      responder = await import('../host-request-responder');
      ({ answerLedgerLifecycleHostRequest: answerRead } =
        await import('../lifecycle-host-responder'));
      changes = await import('@canopy/core-runtime/node/ledger/change-events');
      delegates =
        await import('@canopy/core-runtime/node/ledger/delegate-owners');
      mainService = await import('../service');
      pipelines =
        await import('@canopy/core-runtime/node/ledger/pipeline-agent-owners');
      const { nodeW5FileStore } = await import('../../lib/w5-file-store');
      const { __setDesktopW5FileStoreForTests } =
        await import('../../lib/w5-commit-log-file-store');
      __setDesktopW5FileStoreForTests(nodeW5FileStore);
    });
  });
  afterAll(() => {
    for (const name of MOCKED) jest.dontMock(name);
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    mockDaemon = null;
    mockLatched = false;
    mockAsked = 0;
    mockPlatform = 'darwin';
    mockHeldSends = null;
    mockReads = null;
    mockDeviceId = 'd0';
    mockAccountReads = null;
    mockFailSharingRead = false;
    mockVisibility = 'private';
    mockCallers.length = 0;
  });
  afterEach(() => {
    expect(existsSync(join(dataDir, 'ledger'))).toBe(false);
  });

  type Forwarded = Parameters<typeof route.forwardLedgerCallToDaemon>;
  const deadlineAt = new Date(Date.now() + 60_000).toISOString();
  const CONTEXT = standIn<Forwarded[2]>({
    requestId: 'request',
    caller: {
      principalId: 'binding',
      clientInstanceId: 'renderer',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.ledger.read', 'core.ledger.write'],
    },
    metadata: {
      idempotencyKey: 'key',
      deadlineAt,
      traceparent: 'trace',
      dispatchId: 'context-dispatch',
      hookExecutionContext: 'context-hook',
      ledgerCallerBinding: 'forged',
    },
    signal: new AbortController().signal,
  });
  const BINDING = standIn<NonNullable<Forwarded[3]>>({
    bindingId: 'binding',
    role: 'user',
    ...HERE,
  });
  const forward = (
    operation: Forwarded[0],
    params: object,
    binding: Forwarded[3],
  ): Promise<unknown> =>
    route.forwardLedgerCallToDaemon(operation, params, CONTEXT, binding);

  it('never opens the Ledger database from the app, which would add a second writer', () => {
    const root = resolve(MAIN_ROOT, '../../../..');
    const { rows } = z
      .object({ rows: z.array(FIELDS) })
      .parse(load(readFileSync(join(root, OWNERSHIP_PATH), 'utf8')));
    const generated = readFileSync(
      join(
        root,
        'packages/core-runtime/src/storage/storage-ownership.generated.ts',
      ),
      'utf8',
    );
    for (const id of [
      'ledger_database',
      'ledger_guest_rebind_intents',
      'ledger_lifecycle_intents',
    ]) {
      const expected = {
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        admittedWriters: [
          'packages/core-runtime/src/node/ledger/store-custody.ts',
        ],
      };
      expect(rows.filter((row) => row.id === id)).toMatchObject([
        { ...expected, undiscoveredWriters: ['daemon'] },
      ]);
      const start = generated.indexOf('"id": "' + id + '"');
      expect(start).toBeGreaterThan(-1);
      const entry = generated.slice(start, generated.indexOf('}', start));
      expect(entry).not.toContain('electron_main');
      expect(JSON.parse('{' + entry + '}')).toMatchObject(expected);
    }
    const engine =
      /^@canopy\/core-runtime\/node\/ledger\/(?:service|core-ledger-handlers|host-channel|lifecycle|session-end-sweep|lifecycle-intents|sync-service|sync-host|mirror-client|guest-rebind-intents|feed-service|feed-mirror-reader|feed-work-context)$/;
    const offenders = readdirSync(MAIN_ROOT, { recursive: true })
      .map(String)
      .filter(
        (file) =>
          /\.tsx?$/.test(file) &&
          !/__tests__|\.test\.|\.d\.ts$|^lib[\\/]paths\.ts$/.test(file),
      )
      .filter((file) => {
        const text = readFileSync(join(MAIN_ROOT, file), 'utf8');
        if (
          /\bgetLedger(?:DatabasePath|GuestRebindIntentsPath|LifecycleIntentsPath)\b/.test(
            text,
          ) ||
          /core\.ledger\.(?:store\.call|journal\.(?:read|write))/.test(text)
        )
          return true;
        if (!/ledger|node:(?:sqlite|worker_threads)/.test(text)) return false;
        const storage = /^ledger[\\/]/.test(file)
          ? /^node:(?:sqlite|worker_threads)$/
          : /^@canopy\/core-runtime\/node\/ledger\/(?:storage|store)/;
        const forbidden = (node: ts.Node): boolean => {
          const specifier =
            ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
              ? node.moduleSpecifier
              : ts.isCallExpression(node) &&
                  node.expression.kind === ts.SyntaxKind.ImportKeyword
                ? node.arguments[0]
                : undefined;
          if (specifier && ts.isStringLiteralLike(specifier)) {
            const typeOnly = ts.isImportDeclaration(node)
              ? node.importClause?.isTypeOnly
              : ts.isExportDeclaration(node) && node.isTypeOnly;
            return (
              (!typeOnly && engine.test(specifier.text)) ||
              /ledger\/(?:storage-worker|storage-dispatch|store-custody)$/.test(
                specifier.text,
              ) ||
              storage.test(specifier.text)
            );
          }
          return ts.forEachChild(node, forbidden) ?? false;
        };
        return forbidden(
          ts.createSourceFile(file, text, ts.ScriptTarget.Latest),
        );
      });
    expect(offenders).toEqual([]);
  });

  it('answers the background service only once the app asks it to', async () => {
    expect(adapter.createDesktopLedgerAdapter().queries).toHaveProperty([
      'core.ledger.entry.get',
    ]);
    await turns();
    expect(mockAsked).toBe(0);
    const stop = adapter.startLedgerHostResponder();
    adapter.startLedgerHostResponder();
    expect(mockAsked).toBe(2);
    stop();
  });

  it.each<[string, () => FakeDaemon | null]>([
    ['is down', (): null => null],
    [
      'was given up on',
      (): FakeDaemon => {
        mockLatched = true;
        return startDaemon();
      },
    ],
    ['is too old', (): FakeDaemon => startDaemon({ offered: false })],
  ])(
    'lets tasks move, archive and end without the Ledger while the background service %s',
    async (_case, start) => {
      const daemon = start();
      lifecycle.notifyLedgerContainerArchived(HERE, { retained: true });
      lifecycle.notifyLedgerContainerRestored(HERE, THERE);
      lifecycle.notifyLedgerContainerMoved(HERE, THERE);
      lifecycle.notifyLedgerContainerPurged(HERE);
      lifecycle.discardLedgerMoveIntent(HERE, THERE);
      lifecycle.notifyLedgerWorkspaceDeleted(null);
      await lifecycle.whenLedgerLifecycleIdle();
      expect(await lifecycle.recordLedgerMoveIntent(HERE, THERE)).toBe(
        'not_durable',
      );
      expect(await lifecycle.recordLedgerRestoreIntent(HERE, THERE)).toBe(
        'not_durable',
      );
      expect(await lifecycle.ledgerDatabaseMayExist()).toBe(true);
      expect(
        await lifecycle.captureLedgerWorkspaceIncarnations('project', []),
      ).toBeNull();
      expect(await lifecycle.reconcileLedgerScopesAtStartup()).toBe(
        'incomplete',
      );
      expect(
        await ports.notifyLedgerSessionEnded(
          standIn<Parameters<typeof ports.notifyLedgerSessionEnded>[0]>({
            reason: 'chat_archived',
          }),
        ),
      ).toBe('failed');
      await sync.rebindLedgerGuestScopes('guest', 'account');
      await expect(
        lifecycleRoute.LEDGER_PENDING_TITLES_ON_DAEMON.list(),
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
      await expect(
        forward('core.ledger.entries.search', {}, BINDING),
      ).rejects.toMatchObject({
        payload: {
          code: 'core.ledger.storageUnavailable',
          kind: 'unavailable',
        },
      });
      expect(daemon?.sent ?? []).toEqual([]);
    },
  );

  it.each(['darwin', 'linux', 'win32'])(
    'records what happens to a task through the background service, in order, on %s',
    async (platform) => {
      mockPlatform = platform;
      const scope = { ledgerId: LEDGER_ID, accountId: null, ...HERE };
      const feed = { result: { status: 'unavailable', reason: 'disabled' } };
      const { sent } = startDaemon({
        answers: {
          'core.ledger.intent.record': { recording: 'recorded' },
          'core.ledger.session.ended': { outcome: 'recorded' },
          'core.ledger.scope.resolve': { scope },
          'core.ledger.pendingTitle.attempt': { record: null },
          'core.ledger.feed.search': feed,
          'core.ledger.store.exists': { mayExist: false },
          'core.ledger.workspace.capture': {
            capture: { incarnations: [HERE] },
          },
        },
      });
      lifecycle.notifyLedgerContainerArchived(HERE, { retained: true });
      expect(
        await lifecycle.recordLedgerMoveIntent(HERE, THERE, { waitMs: 1_000 }),
      ).toBe('recorded');
      lifecycle.notifyLedgerContainerMoved(HERE, THERE);
      await lifecycle.whenLedgerLifecycleIdle();
      const transition = { reason: 'chat_archived', transitionKey: 'key' };
      expect(
        await ports.notifyLedgerSessionEnded(
          standIn<Parameters<typeof ports.notifyLedgerSessionEnded>[0]>(
            transition,
          ),
        ),
      ).toBe('recorded');
      const { container } = HERE;
      expect(sent.map(({ operation }) => operation)).toEqual([
        'core.ledger.lifecycle.notify',
        'core.ledger.intent.record',
        'core.ledger.lifecycle.notify',
        'core.ledger.session.ended',
      ]);
      expect(sent.map(({ params }) => params)).toMatchObject([
        { notice: { kind: 'archived', incarnation: HERE, retained: true } },
        { kind: 'move' },
        { notice: { kind: 'moved', from: HERE, to: THERE } },
        { transition },
      ]);
      expect(sent).toHaveLength(4);
      for (const { metadata, paramMetadata } of sent) {
        expect(metadata.idempotencyKey).toEqual(expect.any(String));
        expect(paramMetadata).toEqual(metadata);
      }
      const keys = sent.map(({ metadata }) => metadata.idempotencyKey);
      expect(new Set(keys).size).toBe(4);
      expect(keys).not.toContain(undefined);

      expect(await lifecycle.ledgerDatabaseMayExist()).toBe(false);
      expect(
        await lifecycleRoute.resolveLedgerScopeOnDaemon({
          kind: 'incarnation',
          container,
          containerCreatedAt: CREATED_AT,
        }),
      ).toEqual(scope);
      expect(
        await lifecycleRoute.LEDGER_PENDING_TITLES_ON_DAEMON.attempt(LEDGER_ID),
      ).toBeNull();
      expect(
        await lifecycleRoute.LEDGER_FEED_ON_DAEMON.search({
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
      ).toEqual(feed);
      const kept = {
        kind: 'worktree',
        id: TASK_ID,
        projectId: 'project',
        createdAt: CREATED_AT,
      };
      const originalWorktree = { uuid: TASK_ID, storageKey: 'fox' };
      const withPrivateDetails = {
        ...kept,
        branch: 'private',
        originalWorktree: { ...originalWorktree, path: '/private' },
      };
      expect(
        await lifecycle.captureLedgerWorkspaceIncarnations('project', [
          standIn<ArchivedContainerManifest>(withPrivateDetails),
        ]),
      ).toEqual({ incarnations: [HERE] });
      expect(sent.at(-1)?.params).toEqual({
        workspaceId: 'project',
        archivedManifests: [{ ...kept, originalWorktree }],
      });
      const grants: unknown = expect.arrayContaining([
        'core.ledger.host',
        'core.ledger.read',
      ]);
      expect(mockCallers).toContainEqual(
        expect.objectContaining({
          clientInstanceId: 'electron-main:ledger',
          grants,
        }),
      );
      const clientInstanceId: unknown = expect.stringContaining(
        'electron-main:ledger',
      );
      for (const caller of mockCallers)
        expect(caller).toMatchObject({
          interfaceKind: 'desktop',
          clientInstanceId,
        });
    },
  );

  it('sends a Ledger call as the caller the app admitted, never as who the call says it is', async () => {
    const forged = {
      _meta: {
        idempotencyKey: 'spoofed',
        traceparent: 'spoofed',
        tracestate: 'spoofed',
        dispatchId: 'spoofed',
        expectedCloudAccountId: 'spoofed',
        ledgerCallerBinding: JSON.stringify({ binding: { role: 'owner' } }),
      },
    };
    const { sent } = startDaemon();
    for (const operation of [
      'core.ledger.entry.add',
      'core.ledger.entry.update',
      'core.ledger.summary.publish',
      'core.ledger.entries.search',
    ] as const)
      await expect(forward(operation, forged, undefined)).rejects.toMatchObject(
        {
          payload: { code: 'core.ledger.forbidden', kind: 'permission_denied' },
        },
      );
    expect(mockCallers).toEqual([]);

    await forward(
      'core.ledger.entry.add',
      { type: 'TASK', content: 'x', ...forged },
      BINDING,
    );
    await forward(
      'core.ledger.entry.get',
      { entryId: 'e', ...forged },
      BINDING,
    );
    const trusted = {
      deadlineAt,
      traceparent: 'trace',
      ledgerCallerBinding: JSON.stringify({
        binding: BINDING,
        interfaceKind: 'desktop',
        authorityId: 'local-desktop',
      }),
    };
    expect(sent).toEqual([
      {
        operation: 'core.ledger.entry.add',
        params: { type: 'TASK', content: 'x' },
        metadata: { ...trusted, idempotencyKey: 'key' },
      },
      {
        operation: 'core.ledger.entry.get',
        params: { entryId: 'e' },
        metadata: trusted,
      },
    ]);

    startDaemon({
      answers: {
        'core.ledger.entry.update': new CanopyClientError({
          kind: 'permission_denied',
          code: 'core.ledger.forbidden',
          message: 'Forbidden',
          retry: { kind: 'never' },
        }),
      },
    });
    await expect(
      forward('core.ledger.entry.update', {}, BINDING),
    ).rejects.toMatchObject({ payload: { code: 'core.ledger.forbidden' } });
  });

  it('holds a pipeline still while the service ends its records, and lets a newer delegate run go on', async () => {
    const admission = { kind: 'pipeline', key: { executionId: 'run' } };
    const grant = await answerRead('admissionAcquire', admission);
    expect(grant).toMatchObject({ granted: true });
    let entered = false;
    const queued = pipelines
      .getLedgerPipelineAgentOwners()
      .withAdmission('run', () => {
        entered = true;
        return Promise.resolve();
      });
    await turns();
    expect(entered).toBe(false);
    const release = { ...FIELDS.parse(grant), outcome: 'applied' };
    expect(await answerRead('admissionRelease', release)).toBe('applied');
    await queued;
    expect(entered).toBe(true);
    expect(await answerRead('admissionRelease', release)).toBe('unknown');

    ports.registerLedgerDelegateSweepAdmission(() =>
      Promise.resolve('superseded'),
    );
    const target = { projectId: 'p', worktreeId: 'w' };
    const sweep = answerRead('admissionAcquire', {
      kind: 'delegateSweep',
      key: { target, delegationId: 'd', runGeneration: 1 },
    });
    expect(await sweep).toEqual({ granted: false, outcome: 'superseded' });
    ports.registerLedgerDelegateSweepAdmission(undefined);
  });

  it('asks for the source of an entry only from a service that knows sources, and answers none itself', async () => {
    const sent = async (revision?: number): Promise<unknown> => {
      const daemon = startDaemon({ revision });
      const params = { entryId: LEDGER_ID, revision: 2 };
      await forward('core.ledger.entry.get', params, BINDING);
      return daemon.sent[0]?.params;
    };
    const old = { entryId: LEDGER_ID };
    expect(await sent(2)).toEqual({ ...old, revision: 2 });
    expect([await sent(1), await sent()]).toEqual([old, old]);
    await expect(
      responder.respondToLedgerHostRequest({
        requestId: 'r',
        port: 'sourceAvailability',
        argsJson: '{}',
      }),
    ).rejects.toThrow('Unknown Ledger host port');
  });

  it("passes the service's changes, untitled records and sharing ban on to the app, and answers who a chat delegated to", async () => {
    const heard: unknown[] = [];
    const note = (change: unknown): void => {
      heard.push(change);
    };
    const { container } = HERE;
    const off = [
      changes.onLedgerEntryChanged(note),
      changes.onLedgerSyncChanged(note),
    ];
    mainService.setLedgerPendingTitleScheduler(note);
    sync.setLedgerSyncProhibitionHandler(() => note('prohibited'));
    delegates.registerLedgerDelegateLineageSource(() =>
      Promise.resolve(['delegation']),
    );
    const id = { ledgerId: LEDGER_ID, entryId: LEDGER_ID };
    const entry = { container, ...id, revision: 2 };
    const title = {
      ...id,
      createdAt: CREATED_AT,
      attempts: 0,
      lastAttemptAt: null,
    };
    const scope = { kind: 'scope' as const, container, ledgerId: LEDGER_ID };
    responder.relayLedgerChange({ kind: 'entry', ...entry });
    responder.relayLedgerChange({ kind: 'pendingTitle', ...title });
    responder.relayLedgerChange({ kind: 'sync', change: scope });
    responder.relayLedgerChange({ kind: 'syncProhibited' });
    expect(heard).toEqual([entry, title, scope, 'prohibited']);
    expect(
      await responder.respondToLedgerHostRequest({
        requestId: 'r',
        port: 'delegateLineage',
        argsJson: JSON.stringify({
          container,
          owner: { kind: 'chat', chatId: 'chat' },
        }),
      }),
    ).toEqual(['delegation']);
    for (const stop of off) stop();
    mainService.setLedgerPendingTitleScheduler(undefined);
    sync.setLedgerSyncProhibitionHandler(() => undefined);
    delegates.registerLedgerDelegateLineageSource(undefined);
  });

  describe('syncing the Ledger to a team', () => {
    let base = 0;
    const orderOf = (params: Sent['params']): z.infer<typeof ORDER> =>
      ORDER.parse(params.order ?? {});
    const shown = ({ params }: Sent): string => {
      const { action, enabled, facts } = CONTROL.parse(params.control ?? {});
      const { seq } = orderOf(params);
      const what = action === 'enable' ? (enabled ? 'on' : 'off') : action;
      return [
        what,
        ...(facts ? [facts.deviceId, facts.summaries] : []),
        ...(seq === undefined ? [] : [`#${seq - base}`]),
      ].join(' ');
    };
    beforeEach(async () => {
      const { sent } = startDaemon();
      await sync.stopLedgerSync();
      base = orderOf(sent[0]?.params ?? {}).seq ?? Number.NaN;
    });
    afterEach(async () => {
      mockHeldSends = null;
      await sync.stopLedgerSync();
    });

    it.each([
      ['off during the first read', 'on off r1', 'off #2'],
      ['stopped during the first read', 'on stop r1', 'stop #2'],
      [
        'off and on during the first read',
        'on off on r2 r1',
        'off #2, on d2 private #3',
      ],
      [
        'stopped while a change is read',
        'on r1 change stop r2',
        'on d1 private #1, stop #2',
      ],
      [
        'sharing turned off during the first read',
        'team slow on r1 private change r2 a1 a2',
        'on d2 private #1',
      ],
      [
        'sharing turned off after the first read failed',
        'on team change r2 private change fail r1 r3',
        'on d3 private #1',
      ],
      [
        'sharing turned off while a send is out',
        'hold on r1 team change r2 private change ok1 r3',
        'on d1 private #1, facts d3 private',
      ],
      [
        'two changes read out of order',
        'on r1 change change r3 r2',
        'on d1 private #1, facts d3 private',
      ],
      [
        'the newest change unreadable',
        'hold on r1 change r2 fail change r3 ok1',
        'on d1 private #1, facts d2 private',
      ],
      [
        'the first read failed',
        'fail on change r1 r2 change r3',
        'on d2 private #1, facts d3 private',
      ],
      [
        'refused, then changed',
        'hold on r1 change r2 no1 change r3 ok2',
        'on d1 private #1, on d2 private #1, facts d3 private',
      ],
      [
        'a change read before the first read',
        'on change r2 r1',
        'on d2 private #1',
      ],
      [
        'off while an older change is still read',
        'on r1 change change r3 off r2',
        'on d1 private #1, off #2',
      ],
      [
        'an older change unreadable',
        'on r1 fail change change r2 r3',
        'on d1 private #1, facts d3 private',
      ],
      [
        'asked to sync and moved to another account',
        'request on r1 request rebind',
        'on d1 private #1, request, rebindGuest',
      ],
      [
        'stopped while a send is out',
        'hold on r1 change r2 stop',
        'on d1 private #1, stop #2',
      ],
    ])(
      'never undoes a later Off or widens sharing again: %s',
      async (_case, steps, expected) => {
        const { sent } = startDaemon();
        const reads: NonNullable<typeof mockReads> = [];
        const accounts: Array<() => void> = [];
        const sends: Held[] = [];
        mockReads = reads;
        let stopped = false;
        let stopping: Promise<void> | undefined;
        const acts: Record<string, (n: number) => void> = {
          on: () => sync.setLedgerSyncEnabled(true),
          off: () => sync.setLedgerSyncEnabled(false),
          stop: (): void => {
            stopping = sync.stopLedgerSync().then((): void => {
              stopped = true;
            });
          },
          change: () => mockSharingChanged(),
          request: () => sync.requestLedgerSync(),
          rebind: () => void sync.rebindLedgerGuestScopes('guest', 'account'),
          team: () => (mockVisibility = 'organization'),
          private: () => (mockVisibility = 'private'),
          fail: () => (mockFailSharingRead = true),
          slow: () => (mockAccountReads = accounts),
          hold: () => (mockHeldSends = sends),
          r: (n) => reads[n - 1]?.(`d${n}`),
          a: (n) => accounts[n - 1]?.(),
          ok: (n) => sends[n - 1]?.resolve(),
          no: (n) => sends[n - 1]?.reject(),
        };
        for (const step of steps.split(' ')) {
          acts[step.replace(/\d+$/, '')]?.(Number(/\d+$/.exec(step)?.[0]));
          await turns();
        }
        expect(sent.map(shown).join(', ')).toBe(expected);
        if (_case === 'stopped while a send is out') {
          expect(sends).toHaveLength(2);
          sends[0]?.resolve();
          await turns();
          expect(stopped).toBe(false);
          sends[1]?.resolve();
          await stopping;
          expect(stopped).toBe(true);
          expect(sent.map(shown).join(', ')).toBe(expected);
        }
        const epochs = sent.flatMap(
          ({ params }) => orderOf(params).epoch ?? [],
        );
        expect(new Set(epochs).size).toBe(1);
      },
    );

    it.each([undefined, 1])(
      'sends no ordering to a service that would refuse it: revision %s',
      async (revision) => {
        const { sent } = startDaemon({ revision });
        sync.setLedgerSyncEnabled(true);
        await turns();
        await sync.stopLedgerSync();
        const control: unknown = expect.objectContaining({ enabled: true });
        expect(sent.map(({ params }) => params)).toEqual([
          { control },
          { control: { action: 'stop' } },
        ]);
      },
    );

    it('turns sync back on in a service that starts late or restarts, but not once it is off or stopped', async () => {
      let attached = 0;
      const until = async (count: number): Promise<void> => {
        for (let waited = 0; waited < 200 && attached < count; waited += 1)
          await new Promise((done) => setTimeout(done, 25));
        await turns();
        expect(attached).toBe(count);
      };
      const restart = (): Sent[] => {
        mockDaemon?.connection.abort();
        return startDaemon().sent;
      };
      mockDaemon = null;
      const stop = route.followLedgerDaemonChannel({
        respond: () => Promise.resolve(null),
        onChange: () => undefined,
        onAttached: () => {
          attached += 1;
        },
      });
      try {
        sync.setLedgerSyncEnabled(true);
        await turns();
        for (const count of [1, 2]) {
          if (count === 2) mockDeviceId = 'd1';
          const sent = restart();
          await until(count);
          expect(sent.map(shown)).toEqual([
            `on ${count === 1 ? 'd0' : 'd1'} private #1`,
          ]);
        }
        sync.setLedgerSyncEnabled(false);
        await turns();
        const whileOff = restart();
        await until(3);
        expect(whileOff).toEqual([]);
        sync.setLedgerSyncEnabled(true);
        await turns();
        await sync.stopLedgerSync();
        const afterStop = restart();
        await until(4);
        expect(afterStop).toEqual([]);
      } finally {
        stop();
      }
    });
  });

  it('reads projects, tasks, archives, owners and names alike in the app and the service', async () => {
    const project = { type: 'single-repo', color: '#fff', collapsed: false };
    const task = { uuid: TASK_ID, displayName: 'fox', createdAt: CREATED_AT };
    const archived = (id: string, fields: object): unknown => ({
      version: 1,
      kind: 'worktree',
      id,
      projectId: 'code',
      name: id,
      createdAt: CREATED_AT,
      archivedAt: LATER,
      retentionDays: 7,
      expiresAt: '2099-01-01T00:00:00.000Z',
      chatCount: 0,
      archivedChatCount: 0,
      executionCount: 0,
      ...fields,
    });
    seed('index.json', {
      version: 1,
      workspaces: [
        { ...project, id: 'code', name: 'Code', order: 0 },
        { ...project, id: 'cowork', name: 'Work', type: 'cowork', order: 1 },
        { ...project, id: 'team', name: 'Team', order: 2 },
      ],
    });
    seed('code/workspace.json', { version: 1, type: 'single-repo' });
    seed('team/workspace.json', {
      version: 1,
      type: 'single-repo',
      owner: {
        type: 'organization',
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
        instanceId: '33333333-3333-4333-8333-333333333333',
        bindingGeneration: 1,
      },
    });
    seed('odd/workspace.json', {
      version: 1,
      type: 'single-repo',
      owner: { type: 'personal' },
    });
    for (const file of ['workspace', 'worktrees', 'work-entries'])
      seed(`damaged/${file}.json`, '{not-json');
    seed('code/worktrees.json', {
      version: 2,
      worktrees: [
        { ...task, storageKey: 'fox', label: 'Label', branchName: 'topic' },
      ],
    });
    seed('partial/worktrees.json', {
      version: 2,
      worktrees: [{ ...task, branchName: 'main' }, { uuid: 'bad' }],
    });
    const summary = { version: 1, title: 'Summary', chatCount: 0, chats: [] };
    seed('cowork/work-entries.json', {
      version: 1,
      entries: [
        { id: 'one', createdAt: CREATED_AT, title: 'Titled' },
        { id: 'two', createdAt: LATER, summary },
      ],
    });
    seed('../app-workspaces/app-advisor/work-entries.json', {
      version: 1,
      entries: [{ id: 'adv', createdAt: CREATED_AT, title: 'Advice' }],
    });
    const restoredTo = { kind: 'worktree', id: TASK_ID, createdAt: CREATED_AT };
    const original = { id: 'x', createdAt: CREATED_AT };
    seed(
      'code/archived-containers/old/container.json',
      archived('old', {
        label: 'Old label',
        branchName: 'topic',
        originalWorktree: { ...original, branchName: 'topic' },
        restoredTo: { ...restoredTo, restoredAt: LATER },
      }),
    );
    const branchName = 'otter-1700000000000';
    seed(
      'code/archived-containers/otter/container.json',
      archived('otter', {
        expiresAt: '2020-01-01T00:00:00.000Z',
        branchName,
        originalWorktree: { ...original, id: 'otter', branchName },
      }),
    );
    seed('code/archived-containers/damaged/container.json', '{not-json');
    mkdirSync(join(dataDir, 'workspaces/code/archived-containers/empty'));

    const { answerLedgerLifecycleRead } =
      await import('@canopy/core-runtime/node/ledger/lifecycle-persistence');
    const { createDaemonLedgerLocalReads } =
      await import('../../../../../core-daemon/src/ledger-local-reads');
    const service = createDaemonLedgerLocalReads({ dataRoot: dataDir });
    type Container = Parameters<typeof service.workNames>[0];
    const code = (workspaceId: string, worktreeId = TASK_ID): Container => ({
      kind: 'code_worktree',
      workspaceId,
      worktreeId,
    });
    const work = (entryId: string): Container => ({
      kind: 'cowork_entry',
      workspaceId: 'cowork',
      entryId,
    });
    const advice: Container = {
      kind: 'advisor_entry',
      appWorkspaceId: 'app-advisor',
      entryId: 'adv',
    };
    const mine: Container = { kind: 'global', owner: { kind: 'personal' } };
    const both = async (
      port: string,
      args: unknown,
      answer: Promise<unknown>,
      expected: unknown,
    ): Promise<void> => {
      expect([port, args, await answer]).toEqual([port, args, expected]);
      expect([port, args, await answerRead(port, args)]).toEqual([
        port,
        args,
        expected,
      ]);
    };
    for (const [workspaceId, worktreeId, expected] of [
      ['code', TASK_ID, CREATED_AT],
      ['code', LEDGER_ID, null],
      ['missing', TASK_ID, null],
      ['damaged', TASK_ID, null],
    ] as const)
      await both(
        'worktreeCreatedAt',
        { workspaceId, worktreeId },
        service.worktreeCreatedAt(workspaceId, worktreeId),
        expected,
      );
    const one = { id: 'one', createdAt: CREATED_AT };
    const two = { id: 'two', createdAt: LATER };
    const adv = { id: 'adv', createdAt: CREATED_AT };
    for (const [workspaceId, entries] of [
      ['cowork', [one, two]],
      ['app-advisor', [adv]],
      ['missing', []],
      ['damaged', []],
    ] as const)
      await both(
        'workEntries',
        { workspaceId },
        service.workEntries(workspaceId),
        { entries },
      );
    for (const [container, expected] of [
      [code('code'), { kind: 'personal' }],
      [
        code('team'),
        { kind: 'organization', organizationId: ORG_ID, projectId: PROJECT_ID },
      ],
      [code('missing'), { kind: 'unknown' }],
      [code('odd'), { kind: 'unknown' }],
      [code('damaged'), { kind: 'unknown' }],
      [advice, { kind: 'personal' }],
      [mine, { kind: 'personal' }],
    ] as const)
      await both(
        'workspaceOwner',
        { container },
        service.workspaceOwner(container),
        expected,
      );
    for (const [container, projectName, taskName] of [
      [code('code'), 'Code', 'Label'],
      [code('code', 'fox'), 'Code', 'Label'],
      [code('code', 'old'), 'Code', 'Old label'],
      [code('code', 'otter'), 'Code', 'New Task'],
      [code('damaged'), null, null],
      [work('one'), 'Work', 'Titled'],
      [work('two'), 'Work', 'Summary'],
      [advice, null, 'Advice'],
      [mine, null, null],
    ] as const)
      await both('workNames', { container }, service.workNames(container), {
        projectName,
        taskName,
      });
    const registry = (
      kind: 'worktrees' | 'work_entries',
      parentId: string,
    ): Parameters<typeof answerLedgerLifecycleRead>[0] => ({
      read: 'containerRegistry',
      registry: kind,
      parentId,
    });
    const archive = (
      containerId: string,
    ): Parameters<typeof answerLedgerLifecycleRead>[0] => ({
      read: 'archivedContainer',
      parentId: 'code',
      containerId,
    });
    const record = (id: string, restored: unknown): unknown => ({
      status: 'ok',
      record: {
        kind: 'worktree',
        id,
        projectId: 'code',
        createdAt: CREATED_AT,
        restoredTo: restored,
      },
    });
    const entries = (...rows: Array<typeof one>): unknown => ({
      status: 'ok',
      createdAtById: rows.map(({ id, createdAt }) => [id, createdAt]),
      idBySavedReference: rows.map(({ id }) => [id, id]),
      rows,
    });
    for (const [request, expected] of [
      [
        { read: 'workspaceIndex' },
        [
          ['code', 'single-repo'],
          ['cowork', 'cowork'],
          ['team', 'single-repo'],
        ],
      ],
      [
        registry('worktrees', 'code'),
        {
          status: 'ok',
          createdAtById: [
            [TASK_ID, CREATED_AT],
            ['fox', CREATED_AT],
          ],
          idBySavedReference: [
            [TASK_ID, TASK_ID],
            ['fox', TASK_ID],
          ],
          rows: [{ id: TASK_ID, createdAt: CREATED_AT }],
        },
      ],
      [registry('worktrees', 'missing'), { status: 'absent' }],
      [registry('worktrees', 'damaged'), { status: 'unreadable' }],
      [registry('worktrees', 'partial'), { status: 'unreadable' }],
      [registry('work_entries', 'cowork'), entries(one, two)],
      [registry('work_entries', 'app-advisor'), entries(adv)],
      [registry('work_entries', 'missing'), { status: 'absent' }],
      [registry('work_entries', 'damaged'), { status: 'unreadable' }],
      [archive('old'), record('old', restoredTo)],
      [archive('otter'), record('otter', null)],
      [archive('gone'), { status: 'absent' }],
      [archive('damaged'), { status: 'unreadable' }],
      [archive('empty'), { status: 'unreadable' }],
    ] as const)
      await both(
        'lifecyclePersistence',
        request,
        answerLedgerLifecycleRead(request, service.lifecyclePersistence),
        expected,
      );
  });
}
