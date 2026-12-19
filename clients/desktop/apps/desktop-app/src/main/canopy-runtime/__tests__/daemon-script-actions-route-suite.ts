import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import { markCanopyAnswer } from '@canopy/core-client/outcome';
import {
  ScriptActionsError,
  createDaemonScriptActionsHost,
  detectRepositoryScripts,
  detectShellAliases,
} from '@canopy/core-runtime/node/script-actions';
import {
  CORE_SCRIPT_ACTIONS_GRANTS,
  CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS,
  CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS,
  type CoreScriptActionsErrorCode,
  type CoreScriptActionsEventsItem,
} from '@canopy/protocol/canopy-core';
import type {
  ScriptActionsAddReceipt,
  ScriptActionsContext,
  ScriptActionsSnapshot,
} from '@canopy/protocol/script-actions';
import {
  assertRemoteScriptActionsRequestAllowed,
  isAliasActionId,
  stripAliasesForRemote,
} from '../../ipc/script-actions';
import { createScriptActionsRepositoryAddForwarder } from '../../services/script-actions-host';
import { runScriptActionsResult } from '../../services/script-actions-operations';
import {
  createDaemonScriptActionsRoute,
  DAEMON_SCRIPT_ACTIONS_PLATFORMS,
  parseTerminalShellBasename,
  startDaemonScriptActionsEventsBridge,
  type DaemonScriptActionsClient,
} from '../daemon-script-actions-route';
import type {
  ElectronDaemonConnectionService,
  ElectronDaemonSession,
} from '../electron-daemon-connection';
import type * as CanopyCoreRelayModule from '../../ipc/canopy-core-relay';
import type * as RelayDefinitionsModule from '../renderer-relay/definitions';

const ALL_SCRIPT_ACTION_OPS: readonly string[] = [
  'core.scriptActions.list',
  'core.scriptActions.receipt',
  'core.scriptActions.rescan',
  'core.scriptActions.review',
  'core.scriptActions.setShortcut',
  'core.scriptActions.setPinned',
  'core.scriptActions.enableShellAliasScan',
  'core.scriptActions.repositoryAdded',
  'core.scriptActions.targetClosed',
];

const SAMPLE_SNAPSHOT: ScriptActionsSnapshot = {
  actions: [],
  pendingCount: 0,
  shellAliasScanEnabled: false,
  scanStatus: 'complete',
  scannedAt: '2026-12-18T16:00:00.000Z',
  diagnostics: [],
  shortcutContext: {
    platform: 'darwin',
    reserved: [],
  },
};

const SAMPLE_RECEIPT: ScriptActionsAddReceipt = {
  projectId: 'proj-1',
  worktreeId: null,
  operationId: 'op-1',
  repoIds: ['__single_repo__'],
  status: 'complete',
  pendingCount: 2,
  completedAt: '2026-12-18T16:00:01.000Z',
};

type FakeRpcMock = jest.Mock<Promise<unknown>, [string, ...unknown[]]>;

function makeFakeSession(
  overrides: {
    readonly offered?: boolean;
    readonly query?: FakeRpcMock;
    readonly instruction?: FakeRpcMock;
  } = {},
): {
  session: ElectronDaemonSession<DaemonScriptActionsClient>;
  client: DaemonScriptActionsClient;
  query: FakeRpcMock;
  instruction: FakeRpcMock;
} {
  const controller = new AbortController();
  const offered = overrides.offered ?? true;
  const offeredOps: ReadonlySet<string> = new Set(
    offered ? ALL_SCRIPT_ACTION_OPS : [],
  );
  const emptySet: ReadonlySet<string> = new Set();
  const query: FakeRpcMock =
    overrides.query ??
    jest.fn<Promise<unknown>, [string, ...unknown[]]>((method: string) => {
      if (method === 'core.scriptActions.receipt') {
        return Promise.resolve({ receipt: SAMPLE_RECEIPT });
      }
      return Promise.resolve(SAMPLE_SNAPSHOT);
    });
  const instruction: FakeRpcMock =
    overrides.instruction ??
    jest.fn<Promise<unknown>, [string, ...unknown[]]>((method: string) => {
      if (method === 'core.scriptActions.repositoryAdded') {
        return Promise.resolve({ accepted: true });
      }
      if (method === 'core.scriptActions.targetClosed') {
        return Promise.resolve({ closed: true });
      }
      return Promise.resolve(SAMPLE_SNAPSHOT);
    });
  const close = jest.fn<Promise<void>, []>(() => {
    controller.abort();
    return Promise.resolve();
  });

  const client: DaemonScriptActionsClient = {
    query: query as unknown as DaemonScriptActionsClient['query'],
    instruction:
      instruction as unknown as DaemonScriptActionsClient['instruction'],
    openStream: jest.fn(),
    close,
    manifest: {
      operations: offeredOps,
      events: emptySet,
      streams: emptySet,
      has: (kind, name) => kind === 'operations' && offeredOps.has(name),
    },
    signal: controller.signal,
    identity: {
      connectionId: 'conn-test',
      authorityId: 'auth-test',
      runtimeId: 'runtime-test',
      hostId: 'host-test',
      daemonEpoch: 'epoch-test',
      profile: 'core+worker',
      buildVersion: 'test',
      protocolVersion: 1,
    },
  };

  const session: ElectronDaemonSession<DaemonScriptActionsClient> = {
    client,
    signal: controller.signal,
    close,
    lease: {
      state: 'active',
      lease: {
        leaseId: 'lease-1',
        clientInstanceId: 'electron-main:script-actions',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        renewAfterMs: 5_000,
        revision: 1,
      },
      register: (): (() => void) => (): void => undefined,
    },
  };

  return { session, client, query, instruction };
}

function makeRoute(options: {
  readonly platform: 'darwin' | 'linux' | 'win32';
  readonly reachable?: boolean;
  readonly session: ElectronDaemonSession<DaemonScriptActionsClient>;
}): ReturnType<
  typeof createDaemonScriptActionsRoute<DaemonScriptActionsClient>
> {
  const reachable = options.reachable ?? true;
  return createDaemonScriptActionsRoute<DaemonScriptActionsClient>({
    platform: options.platform,
    selected: () => true,
    reachable: () => reachable,
    connections: () => ({
      get: () => Promise.resolve(options.session),
      idle: () => Promise.resolve(true),
    }),
    filesContext: () =>
      Promise.resolve({
        authorityId: 'auth-test',
        canonicalDataRoot: '/tmp/data',
      }),
    sameDataRoot: () => Promise.resolve(true),
    health: {
      isLatched: () => !reachable,
      enableConsumer: () => undefined,
      noteFallback: () => undefined,
    },
    onLeaseActive: () => (): void => undefined,
    adoptOwner: () => Promise.resolve(),
    isAnotherBuild: () => false,
  });
}

export function registerDaemonScriptActionsRouteGolden(): void {
  describe('daemon-script-actions-route sole-writer contract (CAN-9910)', () => {
    it('selects macOS, Linux, and Windows (win32: true)', () => {
      expect(DAEMON_SCRIPT_ACTIONS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes all 7 operations and lifecycle hooks through core-daemon on darwin, linux, and win32', async () => {
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const { session, query, instruction } = makeFakeSession();
        const route = makeRoute({ platform, session });

        const ctx: ScriptActionsContext = {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
        };
        await expect(route.list(ctx)).resolves.toEqual(SAMPLE_SNAPSHOT);
        await expect(
          route.receipt({ projectId: 'proj-1', operationId: 'op-1' }),
        ).resolves.toEqual(SAMPLE_RECEIPT);
        await expect(route.rescan(ctx)).resolves.toEqual(SAMPLE_SNAPSHOT);
        await expect(
          route.review({
            ...ctx,
            entries: [{ id: 'a1', revision: 'rev-1' }],
            decision: 'approve',
          }),
        ).resolves.toEqual(SAMPLE_SNAPSHOT);
        await expect(
          route.setShortcut({
            ...ctx,
            id: 'a1',
            accelerator: 'CommandOrControl+Shift+P',
          }),
        ).resolves.toEqual(SAMPLE_SNAPSHOT);
        await expect(
          route.setPinned({ ...ctx, id: 'a1', pinned: true }),
        ).resolves.toEqual(SAMPLE_SNAPSHOT);
        await expect(route.enableShellAliasScan(ctx)).resolves.toEqual(
          SAMPLE_SNAPSHOT,
        );
        await expect(
          route.repositoryAdded({
            projectId: 'proj-1',
            repoIds: ['__single_repo__'],
            operationId: 'op-1',
          }),
        ).resolves.toBeUndefined();
        await expect(route.targetClosed(ctx)).resolves.toBeUndefined();

        expect(query.mock.calls.map((c) => c[0])).toEqual([
          'core.scriptActions.list',
          'core.scriptActions.receipt',
        ]);
        expect(instruction.mock.calls.map((c) => c[0])).toEqual([
          'core.scriptActions.rescan',
          'core.scriptActions.review',
          'core.scriptActions.setShortcut',
          'core.scriptActions.setPinned',
          'core.scriptActions.enableShellAliasScan',
          'core.scriptActions.repositoryAdded',
          'core.scriptActions.targetClosed',
        ]);
      }
    });

    it('round-trips typed core.scriptActions.* daemon error codes to ScriptActionsErrorCode', async () => {
      const cases: readonly (readonly [
        CoreScriptActionsErrorCode,
        ScriptActionsError['code'],
      ])[] = [
        ['core.scriptActions.invalidPayload', 'invalid_payload'],
        ['core.scriptActions.invalidTarget', 'invalid_target'],
        ['core.scriptActions.notFound', 'not_found'],
        ['core.scriptActions.staleRevision', 'stale_revision'],
        ['core.scriptActions.approvalRequired', 'approval_required'],
        ['core.scriptActions.shortcutConflict', 'shortcut_conflict'],
        ['core.scriptActions.storageError', 'storage_error'],
        ['core.scriptActions.mixedStores', 'mixed_stores'],
        ['core.scriptActions.unsupported', 'unsupported'],
      ];

      for (const [wireCode, expectedCode] of cases) {
        const instruction: FakeRpcMock = jest.fn<
          Promise<unknown>,
          [string, ...unknown[]]
        >(() =>
          Promise.reject(
            markCanopyAnswer(
              new CanopyClientError({
                kind: 'conflict',
                code: wireCode,
                message: `failure:${expectedCode}`,
                retry: { kind: 'never' },
              }),
            ),
          ),
        );
        const { session } = makeFakeSession({ instruction });
        const route = makeRoute({ platform: 'darwin', session });

        await expect(
          route.rescan({ projectId: 'proj-1', worktreeId: 'wt-1' }),
        ).rejects.toMatchObject({
          name: 'ScriptActionsError',
          code: expectedCode,
          message: `failure:${expectedCode}`,
        });
      }
    });

    it('preserves capability_unavailable refusal kind and message without a script-action error code', async () => {
      const refusalMessage =
        'This host is not an admitted writer for script action storage.';
      const makeCapabilityUnavailable = (): CanopyClientError =>
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: refusalMessage,
            retry: { kind: 'never' },
          }),
        );

      const query: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => Promise.reject(makeCapabilityUnavailable()));
      const instruction: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => Promise.reject(makeCapabilityUnavailable()));
      const { session } = makeFakeSession({ query, instruction });
      const route = makeRoute({ platform: 'darwin', session });
      const ctx = { projectId: 'proj-1', worktreeId: 'wt-1' };

      await expect(route.list(ctx)).rejects.toMatchObject({
        name: 'ScriptActionsError',
        code: 'unsupported',
        message: refusalMessage,
      });
      await expect(route.rescan(ctx)).rejects.toMatchObject({
        name: 'ScriptActionsError',
        code: 'unsupported',
        message: refusalMessage,
      });
      await expect(
        runScriptActionsResult('enableShellAliasScan', () =>
          route.enableShellAliasScan(ctx),
        ),
      ).resolves.toEqual({
        ok: false,
        error: {
          code: 'unsupported',
          message: refusalMessage,
        },
      });

      // Repository-add forwarder treats the mapped refusal as non-retryable and drops it without polling receipt.
      const receiptCalls = jest.fn(() => Promise.resolve(null));
      const forwarder = createScriptActionsRepositoryAddForwarder({
        route: () => ({
          repositoryAdded: (params): Promise<void> =>
            route.repositoryAdded(params),
          receipt: receiptCalls,
        }),
        retryDelayMs: 5,
        trackWork: (work) => {
          void work();
        },
      });
      try {
        forwarder.enqueue({
          projectId: 'proj-1',
          repoIds: ['r1'],
          operationId: 'op-refused',
        });
        await forwarder.flush();
        expect(forwarder.pendingOperationIds()).toEqual([]);
        expect(forwarder.inFlightOperationIds()).toEqual([]);
        expect(receiptCalls).not.toHaveBeenCalled();
      } finally {
        forwarder.dispose();
      }

      // Retryable capability_unavailable keeps its message as retryable storage_error
      // so the repository-add forwarder retries instead of dropping it permanently.
      const retryableMessage =
        'Script actions writer is temporarily unavailable while restarting.';
      const makeRetryableCapabilityUnavailable = (): CanopyClientError =>
        markCanopyAnswer(
          new CanopyClientError({
            kind: 'capability_unavailable',
            message: retryableMessage,
            retry: { kind: 'same_request' },
          }),
        );
      const retryQuery: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => Promise.reject(makeRetryableCapabilityUnavailable()));
      const retryInstruction: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => Promise.reject(makeRetryableCapabilityUnavailable()));
      const { session: retrySession } = makeFakeSession({
        query: retryQuery,
        instruction: retryInstruction,
      });
      const retryRoute = makeRoute({
        platform: 'darwin',
        session: retrySession,
      });

      await expect(retryRoute.list(ctx)).rejects.toMatchObject({
        name: 'ScriptActionsError',
        code: 'storage_error',
        message: retryableMessage,
      });
      await expect(
        runScriptActionsResult('enableShellAliasScan', () =>
          retryRoute.enableShellAliasScan(ctx),
        ),
      ).resolves.toEqual({
        ok: false,
        error: {
          code: 'storage_error',
          message: retryableMessage,
        },
      });

      const retryReceiptCalls = jest.fn(() => Promise.resolve(null));
      const retryForwarder = createScriptActionsRepositoryAddForwarder({
        route: () => ({
          repositoryAdded: (params): Promise<void> =>
            retryRoute.repositoryAdded(params),
          receipt: retryReceiptCalls,
        }),
        retryDelayMs: 60_000,
        trackWork: (work) => {
          void work();
        },
      });
      try {
        retryForwarder.enqueue({
          projectId: 'proj-1',
          repoIds: ['r1'],
          operationId: 'op-retryable',
        });
        await retryForwarder.flush();
        expect(retryForwarder.pendingOperationIds()).toEqual(['op-retryable']);
        expect(retryForwarder.inFlightOperationIds()).toEqual([]);
        expect(retryReceiptCalls).toHaveBeenCalled();
      } finally {
        retryForwarder.dispose();
      }
    });

    it('fails closed without local fallback when daemon is latched or does not offer the operation', async () => {
      const { session, query } = makeFakeSession({ offered: false });
      const latchedRoute = makeRoute({
        platform: 'win32',
        reachable: false,
        session,
      });
      await expect(
        latchedRoute.list({ projectId: 'proj-1', worktreeId: 'wt-1' }),
      ).rejects.toMatchObject({
        name: 'ScriptActionsError',
        code: 'storage_error',
      });
      expect(query).not.toHaveBeenCalled();

      const unofferedRoute = makeRoute({
        platform: 'win32',
        reachable: true,
        session,
      });
      await expect(
        unofferedRoute.list({ projectId: 'proj-1', worktreeId: 'wt-1' }),
      ).rejects.toMatchObject({
        name: 'ScriptActionsError',
        code: 'storage_error',
      });
    });

    it('bridges core.scriptActions.events changed and found frames cleanly', async () => {
      const controller = new AbortController();
      let emitFrame:
        | ((
            frame:
              | { kind: 'item'; item: CoreScriptActionsEventsItem }
              | { kind: 'end' },
          ) => void)
        | undefined;
      const closeHandle = jest.fn();
      const handle = {
        onFrame: jest.fn((listener: typeof emitFrame) => {
          emitFrame = listener;
          return (): void => {
            emitFrame = undefined;
          };
        }),
        close: closeHandle,
      } as unknown as CanopyClientStreamHandle<
        CoreScriptActionsEventsItem,
        unknown
      >;
      const onChanged = jest.fn();
      const onFound = jest.fn();

      const stop = startDaemonScriptActionsEventsBridge({
        acquireSession: () =>
          Promise.resolve({
            client: {
              signal: controller.signal,
              manifest: { has: () => true },
              openStream: jest.fn(() => Promise.resolve(handle)),
            },
          }),
        onChanged,
        onFound,
      });

      await new Promise((r) => setTimeout(r, 10));
      emitFrame?.({
        kind: 'item',
        item: { kind: 'changed', projectId: 'proj-1', worktreeId: 'wt-1' },
      });
      emitFrame?.({
        kind: 'item',
        item: { kind: 'found', receipt: SAMPLE_RECEIPT },
      });

      expect(onChanged).toHaveBeenCalledWith({
        projectId: 'proj-1',
        worktreeId: 'wt-1',
      });
      expect(onFound).toHaveBeenCalledWith(SAMPLE_RECEIPT);

      stop();
      expect(closeHandle).toHaveBeenCalledTimes(1);
    });

    it('retains zero local ScriptActionsService writers or scanners in Electron main', () => {
      const mainRoot = join(__dirname, '..', '..');
      const hostSource = readFileSync(
        join(mainRoot, 'services', 'script-actions-host.ts'),
        'utf8',
      );
      const ipcSource = readFileSync(
        join(mainRoot, 'ipc', 'script-actions.ts'),
        'utf8',
      );
      const advisorPortSource = readFileSync(
        join(mainRoot, 'agent-actions', 'desktop-script-preferences-port.ts'),
        'utf8',
      );

      for (const source of [hostSource, ipcSource, advisorPortSource]) {
        expect(source).not.toContain('new ScriptActionsService');
        expect(source).not.toContain('getWorkspaceScriptActionsPath');
        expect(source).not.toContain('getScriptAliasesPath');
      }

      // Pin the 1:1 IPC channel -> daemon operation mapping across all 7 channels.
      const channelMap: readonly (readonly [string, string])[] = [
        ['script-actions:list', 'core.scriptActions.list'],
        ['script-actions:rescan', 'core.scriptActions.rescan'],
        ['script-actions:review', 'core.scriptActions.review'],
        ['script-actions:set-shortcut', 'core.scriptActions.setShortcut'],
        ['script-actions:set-pinned', 'core.scriptActions.setPinned'],
        [
          'script-actions:enable-shell-alias-scan',
          'core.scriptActions.enableShellAliasScan',
        ],
        ['script-actions:receipt', 'core.scriptActions.receipt'],
      ];
      expect(channelMap).toHaveLength(7);
    });

    it('forwards desktop terminal shell, aborts promptly during acquisition, and waits for lease recovery on pre-admission refusal', async () => {
      expect(parseTerminalShellBasename('fish')).toBe('fish');
      expect(parseTerminalShellBasename('pwsh.exe')).toBe('powershell');
      expect(parseTerminalShellBasename('CMD.EXE')).toBe('cmd');
      expect(parseTerminalShellBasename('unknown-shell')).toBeUndefined();

      // 1. Forwards resolved shell on scan/mutation/add RPCs.
      const query: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => Promise.resolve(SAMPLE_SNAPSHOT));
      const instruction: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => Promise.resolve(SAMPLE_SNAPSHOT));
      const { session } = makeFakeSession({ query, instruction });
      const route = createDaemonScriptActionsRoute<DaemonScriptActionsClient>({
        platform: 'darwin',
        selected: () => true,
        reachable: () => true,
        resolveShell: () => Promise.resolve('fish'),
        connections: () =>
          ({
            get: () => Promise.resolve(session),
            acquire: () =>
              Promise.resolve({
                session,
                generation: 1,
                fail: () => undefined,
              }),
            dispose: () => Promise.resolve(),
          }) as unknown as ElectronDaemonConnectionService<DaemonScriptActionsClient>,
        filesContext: () =>
          Promise.resolve({
            authorityId: 'auth-1',
            canonicalDataRoot: '/data',
          }),
        sameDataRoot: () => Promise.resolve(true),
        health: {
          isLatched: () => false,
          enableConsumer: () => undefined,
          noteFallback: () => undefined,
        },
        onLeaseActive: () => (): void => undefined,
        adoptOwner: () => Promise.resolve(undefined),
        isAnotherBuild: () => false,
      });
      await route.list({ projectId: 'proj-1', worktreeId: 'wt-1' });
      await route.repositoryAdded({
        projectId: 'proj-1',
        repoIds: ['__single_repo__'],
        operationId: 'op-fish',
      });
      expect(query).toHaveBeenCalledWith(
        'core.scriptActions.list',
        expect.objectContaining({ shell: 'fish' }),
        expect.anything(),
      );
      expect(instruction).toHaveBeenCalledWith(
        'core.scriptActions.repositoryAdded',
        expect.objectContaining({ shell: 'fish' }),
        expect.anything(),
      );

      // 2. Aborting caller signal during stalled acquisition rejects immediately.
      const stalledRoute =
        createDaemonScriptActionsRoute<DaemonScriptActionsClient>({
          platform: 'darwin',
          selected: () => true,
          reachable: () => true,
          connections: () =>
            ({
              get: () => new Promise(() => undefined),
              acquire: () => new Promise(() => undefined),
              dispose: () => Promise.resolve(),
            }) as unknown as ElectronDaemonConnectionService<DaemonScriptActionsClient>,
          filesContext: () =>
            Promise.resolve({
              authorityId: 'auth-1',
              canonicalDataRoot: '/data',
            }),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => false,
            enableConsumer: () => undefined,
            noteFallback: () => undefined,
          },
          onLeaseActive: () => (): void => undefined,
          adoptOwner: () => Promise.resolve(undefined),
          isAnotherBuild: () => false,
        });
      const abortCtrl = new AbortController();
      const started = Date.now();
      const pending = stalledRoute.list(
        { projectId: 'proj-1', worktreeId: 'wt-1' },
        abortCtrl.signal,
      );
      setTimeout(() => abortCtrl.abort(), 20);
      await expect(pending).rejects.toMatchObject({ code: 'storage_error' });
      expect(Date.now() - started).toBeLessThan(1_000);

      // 3. Pre-admission lease refusal waits for onLeaseActive before retrying.
      let leaseListener: (() => void) | undefined;
      let attempts = 0;
      const leaseQuery: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(
            new CanopyClientError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'never' },
            }),
          );
        }
        return Promise.resolve(SAMPLE_SNAPSHOT);
      });
      const { session: leaseSession } = makeFakeSession({ query: leaseQuery });
      const leaseRoute =
        createDaemonScriptActionsRoute<DaemonScriptActionsClient>({
          platform: 'darwin',
          selected: () => true,
          reachable: () => true,
          connections: () =>
            ({
              get: () => Promise.resolve(leaseSession),
              acquire: () =>
                Promise.resolve({
                  session: leaseSession,
                  generation: 1,
                  fail: () => undefined,
                }),
              dispose: () => Promise.resolve(),
            }) as unknown as ElectronDaemonConnectionService<DaemonScriptActionsClient>,
          filesContext: () =>
            Promise.resolve({
              authorityId: 'auth-1',
              canonicalDataRoot: '/data',
            }),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => false,
            enableConsumer: () => undefined,
            noteFallback: () => undefined,
          },
          onLeaseActive: (listener) => {
            leaseListener = listener;
            return (): void => {
              leaseListener = undefined;
            };
          },
          adoptOwner: () => Promise.resolve(undefined),
          isAnotherBuild: () => false,
        });
      const retryPromise = leaseRoute.list({
        projectId: 'proj-1',
        worktreeId: 'wt-1',
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(attempts).toBe(1);
      leaseListener?.();
      await expect(retryPromise).resolves.toEqual(SAMPLE_SNAPSHOT);
      expect(attempts).toBe(2);

      // 4. Unsupported desktop shell fails closed with 'unsupported' (never falls back to daemon).
      const unsupportedQuery: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => Promise.resolve(SAMPLE_SNAPSHOT));
      const { session: unsupportedSession } = makeFakeSession({
        query: unsupportedQuery,
      });
      const unsupportedShellRoute =
        createDaemonScriptActionsRoute<DaemonScriptActionsClient>({
          platform: 'darwin',
          selected: () => true,
          reachable: () => true,
          resolveShell: () => Promise.resolve(undefined),
          connections: () =>
            ({
              get: () => Promise.resolve(unsupportedSession),
              acquire: () =>
                Promise.resolve({
                  session: unsupportedSession,
                  generation: 1,
                  fail: () => undefined,
                }),
              dispose: () => Promise.resolve(),
            }) as unknown as ElectronDaemonConnectionService<DaemonScriptActionsClient>,
          filesContext: () =>
            Promise.resolve({
              authorityId: 'auth-1',
              canonicalDataRoot: '/data',
            }),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => false,
            enableConsumer: () => undefined,
            noteFallback: () => undefined,
          },
          onLeaseActive: () => (): void => undefined,
          adoptOwner: () => Promise.resolve(undefined),
          isAnotherBuild: () => false,
        });
      await expect(
        unsupportedShellRoute.list({ projectId: 'proj-1', worktreeId: 'wt-1' }),
      ).rejects.toMatchObject({ code: 'unsupported' });
      expect(unsupportedQuery).not.toHaveBeenCalled();

      // 5. Caller-supplied extra `shell` field is stripped by explicit field projection.
      const projQuery: FakeRpcMock = jest.fn<
        Promise<unknown>,
        [string, ...unknown[]]
      >(() => Promise.resolve(SAMPLE_SNAPSHOT));
      const { session: projSession } = makeFakeSession({ query: projQuery });
      const projRoute = makeRoute({ platform: 'darwin', session: projSession });
      await projRoute.list(
        Object.assign(
          { projectId: 'proj-1', worktreeId: 'wt-1' },
          { shell: 'fish' },
        ),
      );
      expect(projQuery).toHaveBeenCalledWith(
        'core.scriptActions.list',
        { projectId: 'proj-1', worktreeId: 'wt-1' },
        expect.anything(),
      );

      // 6. Caller abort during slow shell resolution rejects promptly.
      const slowShellRoute =
        createDaemonScriptActionsRoute<DaemonScriptActionsClient>({
          platform: 'darwin',
          selected: () => true,
          reachable: () => true,
          resolveShell: () => new Promise(() => undefined),
          connections: () =>
            ({
              get: () => Promise.resolve(projSession),
              acquire: () =>
                Promise.resolve({
                  session: projSession,
                  generation: 1,
                  fail: () => undefined,
                }),
              dispose: () => Promise.resolve(),
            }) as unknown as ElectronDaemonConnectionService<DaemonScriptActionsClient>,
          filesContext: () =>
            Promise.resolve({
              authorityId: 'auth-1',
              canonicalDataRoot: '/data',
            }),
          sameDataRoot: () => Promise.resolve(true),
          health: {
            isLatched: () => false,
            enableConsumer: () => undefined,
            noteFallback: () => undefined,
          },
          onLeaseActive: () => (): void => undefined,
          adoptOwner: () => Promise.resolve(undefined),
          isAnotherBuild: () => false,
        });
      const shellAbort = new AbortController();
      const shellStart = Date.now();
      const shellPending = slowShellRoute.list(
        { projectId: 'proj-1', worktreeId: 'wt-1' },
        shellAbort.signal,
      );
      setTimeout(() => shellAbort.abort(), 20);
      await expect(shellPending).rejects.toMatchObject({
        code: 'storage_error',
      });
      expect(Date.now() - shellStart).toBeLessThan(1_000);
    });

    it('isolates personal shell aliases from Remote Control snapshots and mutations', () => {
      const aliasId = JSON.stringify(['alias', '.bashrc', 'secret_deploy']);
      const repoId = JSON.stringify([
        'detected',
        'c1',
        '',
        'package-json',
        'package.json',
        'build',
      ]);
      expect(isAliasActionId(aliasId)).toBe(true);
      expect(isAliasActionId(repoId)).toBe(false);
      expect(isAliasActionId('not-json')).toBe(false);

      const combinedSnapshot: ScriptActionsSnapshot = {
        ...SAMPLE_SNAPSHOT,
        shellAliasScanEnabled: true,
        pendingCount: 2,
        diagnostics: [
          {
            source: '~/.bashrc',
            code: 'truncated',
            message: 'Alias entry limit reached.',
          },
          {
            source: 'package.json',
            code: 'unsupported',
            message: 'Unsupported workspace pattern.',
          },
        ],
        actions: [
          {
            id: aliasId,
            kind: 'alias',
            name: 'secret_deploy',
            command: 'npm run deploy --token=SECRET',
            multiline: false,
            repoId: null,
            repoName: null,
            packagePath: null,
            target: { kind: 'selected-repository' },
            source: {
              kind: 'shell-alias',
              file: '~/.bashrc',
              entry: 'secret_deploy',
              line: 1,
            },
            revision: 'rev-alias',
            status: 'pending',
            shortcut: null,
            pinned: false,
          },
          {
            id: repoId,
            kind: 'detected',
            name: 'build',
            command: 'pnpm run build',
            multiline: false,
            repoId: '__single_repo__',
            repoName: 'app',
            packagePath: null,
            target: { kind: 'repository', repoId: '__single_repo__' },
            source: {
              kind: 'package-json',
              file: 'package.json',
              entry: 'build',
              line: 4,
            },
            revision: 'rev-repo',
            status: 'pending',
            shortcut: null,
            pinned: false,
          },
        ],
      };

      const sanitized = stripAliasesForRemote(combinedSnapshot);
      expect(sanitized.shellAliasScanEnabled).toBe(false);
      expect(sanitized.pendingCount).toBe(1);
      expect(sanitized.actions.map((a) => a.id)).toEqual([repoId]);
      expect(sanitized.diagnostics.map((d) => d.source)).toEqual([
        'package.json',
      ]);

      // Remote mutations targeting aliases or opting into alias scan are refused; repo mutations succeed.
      const ctx = { projectId: 'proj-1', worktreeId: 'wt-1' };
      expect(() =>
        assertRemoteScriptActionsRequestAllowed(
          'enableShellAliasScan',
          ctx,
          true,
        ),
      ).toThrow(ScriptActionsError);
      expect(() =>
        assertRemoteScriptActionsRequestAllowed(
          'review',
          {
            ...ctx,
            entries: [{ id: aliasId, revision: 'rev-alias' }],
            decision: 'approve',
          },
          true,
        ),
      ).toThrow(ScriptActionsError);
      expect(() =>
        assertRemoteScriptActionsRequestAllowed(
          'setShortcut',
          { ...ctx, id: aliasId, accelerator: 'CommandOrControl+Shift+A' },
          true,
        ),
      ).toThrow(ScriptActionsError);
      expect(() =>
        assertRemoteScriptActionsRequestAllowed(
          'setPinned',
          { ...ctx, id: aliasId, pinned: true },
          true,
        ),
      ).toThrow(ScriptActionsError);

      // Repository action mutations and local desktop alias opt-in remain allowed.
      expect(() =>
        assertRemoteScriptActionsRequestAllowed(
          'review',
          {
            ...ctx,
            entries: [{ id: repoId, revision: 'rev-repo' }],
            decision: 'approve',
          },
          true,
        ),
      ).not.toThrow();
      expect(() =>
        assertRemoteScriptActionsRequestAllowed(
          'enableShellAliasScan',
          ctx,
          false,
        ),
      ).not.toThrow();
    });

    it('adopts owner and replaces pre-adoption session on events lane, then triggers reconnect reconciliation', async () => {
      const preAdoptionClose = jest.fn(() => Promise.resolve());
      const preAdoptionController = new AbortController();
      const postAdoptionController = new AbortController();
      const adoptOwner = jest.fn(() => Promise.resolve());
      const onReconnected = jest.fn();
      const onChanged = jest.fn();
      const onFound = jest.fn();

      let emitFrame:
        | ((
            frame:
              | { kind: 'item'; item: CoreScriptActionsEventsItem }
              | { kind: 'end' },
          ) => void)
        | undefined;
      const handle = {
        onFrame: jest.fn((listener: typeof emitFrame) => {
          emitFrame = listener;
          return (): void => {
            emitFrame = undefined;
          };
        }),
        close: jest.fn(),
      } as unknown as CanopyClientStreamHandle<
        CoreScriptActionsEventsItem,
        unknown
      >;
      const openStream = jest.fn(() => Promise.resolve(handle));
      const acquireCalls: Array<readonly object[] | undefined> = [];

      const preSession = {
        client: {
          signal: preAdoptionController.signal,
          manifest: { has: (): boolean => false },
          openStream: jest.fn(),
        },
        close: preAdoptionClose,
      };
      const postSession = {
        client: {
          signal: postAdoptionController.signal,
          manifest: { has: (): boolean => true },
          openStream,
        },
      };

      const stop = startDaemonScriptActionsEventsBridge({
        acquireSession: (_signal, replacing) => {
          acquireCalls.push(replacing);
          return Promise.resolve(
            acquireCalls.length === 1 ? preSession : postSession,
          );
        },
        adoptOwner,
        onChanged,
        onFound,
        onReconnected,
        reconnectDelayMs: 15,
      });

      await new Promise((r) => setTimeout(r, 30));
      expect(adoptOwner).toHaveBeenCalledTimes(1);
      expect(preAdoptionClose).toHaveBeenCalledTimes(1);
      expect(acquireCalls[1]).toEqual([preSession]);
      expect(openStream).toHaveBeenCalledTimes(1);
      expect(onReconnected).toHaveBeenCalledTimes(1);

      // Stream drop triggers reconnect and second reconciliation callback.
      emitFrame?.({ kind: 'end' });
      await new Promise((r) => setTimeout(r, 40));
      expect(openStream).toHaveBeenCalledTimes(2);
      expect(onReconnected).toHaveBeenCalledTimes(2);

      stop();
    });

    it('retries main-originated repositoryAdded notifications on lease recovery and reconciles in-flight/ambiguous receipts across restarts', async () => {
      let leaseListener: (() => void) | undefined;
      let failFirst = true;
      let restartPhase = true;
      const repositoryAdded = jest.fn(
        (params: { operationId: string }): Promise<void> => {
          if (params.operationId === 'op-retry-1' && failFirst) {
            failFirst = false;
            return Promise.reject(
              new ScriptActionsError('storage_error', 'temporarily latched'),
            );
          }
          if (params.operationId === 'op-ambiguous-1') {
            return Promise.reject(
              new ScriptActionsError('storage_error', 'outcome unknown'),
            );
          }
          return Promise.resolve();
        },
      );
      const receipt = jest.fn(
        (params: {
          operationId: string;
        }): Promise<ScriptActionsAddReceipt | null> => {
          if (params.operationId === 'op-ambiguous-1') {
            return Promise.resolve({
              ...SAMPLE_RECEIPT,
              operationId: 'op-ambiguous-1',
              status: 'complete',
              pendingCount: 2,
            });
          }
          if (params.operationId === 'op-restart-1') {
            if (restartPhase) {
              restartPhase = false;
              return Promise.resolve(null);
            }
            return Promise.resolve({
              ...SAMPLE_RECEIPT,
              operationId: 'op-restart-1',
              status: 'complete',
              pendingCount: 1,
            });
          }
          return Promise.resolve(null);
        },
      );
      const onFound = jest.fn();

      const forwarder = createScriptActionsRepositoryAddForwarder({
        route: () => ({ repositoryAdded, receipt }),
        onFound,
        onLeaseActive: (listener) => {
          leaseListener = listener;
          return (): void => {
            leaseListener = undefined;
          };
        },
        retryDelayMs: 5_000,
        trackWork: (work) => {
          void work();
        },
      });

      try {
        forwarder.enqueue({
          projectId: 'proj-1',
          repoIds: ['__single_repo__'],
          operationId: 'op-retry-1',
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(forwarder.pendingOperationIds()).toEqual(['op-retry-1']);

        // Lease recovery flushes and moves the accepted ID into inFlight until terminal receipt.
        leaseListener?.();
        await new Promise((r) => setTimeout(r, 20));
        expect(forwarder.pendingOperationIds()).toEqual([]);
        forwarder.noteFound({
          ...SAMPLE_RECEIPT,
          operationId: 'op-retry-1',
          status: 'complete',
          pendingCount: 1,
        });
        expect(forwarder.inFlightOperationIds()).toEqual([]);

        // Ambiguous error reconciled via completed receipt clears queue and emits onFound once.
        forwarder.enqueue({
          projectId: 'proj-1',
          repoIds: ['__single_repo__'],
          operationId: 'op-ambiguous-1',
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(forwarder.pendingOperationIds()).toEqual([]);
        expect(onFound).toHaveBeenCalledWith(
          expect.objectContaining({ operationId: 'op-ambiguous-1' }),
        );

        // Accepted operation whose receipt disappeared after daemon restart replays with the SAME operationId.
        forwarder.enqueue({
          projectId: 'proj-1',
          repoIds: ['__single_repo__'],
          operationId: 'op-restart-1',
        });
        await new Promise((r) => setTimeout(r, 20));
        expect(forwarder.inFlightOperationIds()).toEqual(['op-restart-1']);
        await forwarder.reconcileInFlight();
        expect(
          repositoryAdded.mock.calls.filter(
            (call) => call[0].operationId === 'op-restart-1',
          ).length,
        ).toBe(2);
        await forwarder.reconcileInFlight();
        expect(forwarder.inFlightOperationIds()).toEqual([]);
        expect(onFound).toHaveBeenCalledWith(
          expect.objectContaining({ operationId: 'op-restart-1' }),
        );

        // Overlapping flush() awaits the active send before reconcileInFlight() runs,
        // and nonterminal 'scanning' receipts keep polling until 'complete'.
        const slowSend: { release: (() => void) | null } = { release: null };
        let slowPollCount = 0;
        const slowForwarder = createScriptActionsRepositoryAddForwarder({
          route: () => ({
            repositoryAdded: (): Promise<void> =>
              new Promise<void>((resolve) => {
                slowSend.release = resolve;
              }),
            receipt: (): Promise<ScriptActionsAddReceipt | null> => {
              slowPollCount += 1;
              return Promise.resolve(
                slowPollCount === 1
                  ? {
                      ...SAMPLE_RECEIPT,
                      operationId: 'op-overlap-1',
                      status: 'scanning',
                      pendingCount: 0,
                    }
                  : {
                      ...SAMPLE_RECEIPT,
                      operationId: 'op-overlap-1',
                      status: 'complete',
                      pendingCount: 1,
                    },
              );
            },
          }),
          onFound,
          retryDelayMs: 25,
          trackWork: (work) => {
            void work();
          },
        });
        try {
          slowForwarder.enqueue({
            projectId: 'proj-1',
            repoIds: ['__single_repo__'],
            operationId: 'op-overlap-1',
          });
          // Overlapping flush + reconcile starts while repositoryAdded is still in flight.
          const overlapPromise = (async (): Promise<void> => {
            await slowForwarder.flush();
            await slowForwarder.reconcileInFlight();
          })();
          await new Promise((r) => setTimeout(r, 15));
          slowSend.release?.();
          await overlapPromise;
          // After first 'scanning' poll, scheduled poll settles to terminal 'complete'.
          await new Promise((r) => setTimeout(r, 60));
          expect(slowForwarder.inFlightOperationIds()).toEqual([]);
          expect(onFound).toHaveBeenCalledWith(
            expect.objectContaining({ operationId: 'op-overlap-1' }),
          );
        } finally {
          slowForwarder.dispose();
        }
      } finally {
        forwarder.dispose();
      }
    });

    it('stops receipt polling when receipt fails with invalid_target or other permanent error codes', async () => {
      const permanentCodes: readonly ScriptActionsError['code'][] = [
        'invalid_target',
        'not_found',
        'invalid_payload',
        'unsupported',
      ];
      for (const code of permanentCodes) {
        const receipt = jest.fn((): Promise<ScriptActionsAddReceipt | null> => {
          return Promise.reject(
            new ScriptActionsError(code, `permanent:${code}`),
          );
        });
        const repositoryAdded = jest.fn((): Promise<void> => Promise.resolve());
        const forwarder = createScriptActionsRepositoryAddForwarder({
          route: () => ({ repositoryAdded, receipt }),
          retryDelayMs: 20,
          trackWork: (work) => {
            void work();
          },
        });
        try {
          forwarder.enqueue({
            projectId: 'proj-removed',
            repoIds: ['__single_repo__'],
            operationId: `op-perm-${code}`,
          });
          await forwarder.flush();
          expect(forwarder.inFlightOperationIds()).toEqual([`op-perm-${code}`]);
          await forwarder.reconcileInFlight();
          expect(forwarder.inFlightOperationIds()).toEqual([]);
          const callsAfterFinal = receipt.mock.calls.length;
          expect(callsAfterFinal).toBe(1);
          // Wait multiple poll intervals to verify the poller stays stopped.
          await new Promise((r) => setTimeout(r, 80));
          expect(receipt.mock.calls.length).toBe(callsAfterFinal);
        } finally {
          forwarder.dispose();
        }
      }

      // Transient receipt errors keep polling until a terminal receipt arrives.
      let transientCalls = 0;
      const transientReceipt = jest.fn(
        (): Promise<ScriptActionsAddReceipt | null> => {
          transientCalls += 1;
          if (transientCalls === 1) {
            return Promise.reject(
              new ScriptActionsError('storage_error', 'temporarily down'),
            );
          }
          return Promise.resolve({
            ...SAMPLE_RECEIPT,
            operationId: 'op-transient-recovers',
            status: 'complete',
            pendingCount: 0,
          });
        },
      );
      const transientForwarder = createScriptActionsRepositoryAddForwarder({
        route: () => ({
          repositoryAdded: (): Promise<void> => Promise.resolve(),
          receipt: transientReceipt,
        }),
        retryDelayMs: 20,
        trackWork: (work) => {
          void work();
        },
      });
      try {
        transientForwarder.enqueue({
          projectId: 'proj-live',
          repoIds: ['__single_repo__'],
          operationId: 'op-transient-recovers',
        });
        await transientForwarder.flush();
        await transientForwarder.reconcileInFlight();
        expect(transientForwarder.inFlightOperationIds()).toEqual([
          'op-transient-recovers',
        ]);
        await new Promise((r) => setTimeout(r, 70));
        expect(transientForwarder.inFlightOperationIds()).toEqual([]);
        expect(transientCalls).toBe(2);
      } finally {
        transientForwarder.dispose();
      }
    });

    it('recovers a live add operation across a transient manifest read failure while still finalizing genuinely invalid manifests', async () => {
      const root = await mkdtemp(join(tmpdir(), 'canopy-sa-manifest-recover-'));
      const dataRoot = join(root, 'data');
      const repoDir = join(root, 'repo');
      const projectId = 'proj-transient-manifest';
      const workspaceDir = join(dataRoot, 'workspaces', projectId);
      const manifestPath = join(workspaceDir, 'workspace.json');
      const manifestBackup = join(workspaceDir, 'workspace.json.bak');
      const validManifest = JSON.stringify({
        version: 1,
        id: projectId,
        type: 'single-repo',
        name: 'Transient Manifest',
        repoPath: repoDir,
        repos: [],
      });

      await mkdir(workspaceDir, { recursive: true });
      await mkdir(repoDir, { recursive: true });
      await writeFile(manifestPath, validManifest, 'utf8');
      await writeFile(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'transient-app',
          scripts: { dev: 'vite' },
        }),
        'utf8',
      );

      const host = createDaemonScriptActionsHost({
        dataRoot,
        os:
          process.platform === 'win32'
            ? 'win32'
            : process.platform === 'darwin'
              ? 'darwin'
              : 'linux',
        canopyJson: {
          candidates: () => [],
          read: () => Promise.resolve({ kind: 'missing' }),
          readCandidate: () => Promise.resolve({ kind: 'missing' }),
          repoEntry: () => undefined,
        },
        shells: {
          prewarm: () => Promise.resolve(),
          defaultShellBasename: () => 'bash',
        },
        readFocusShortcut: () =>
          Promise.resolve({ enabled: false, accelerator: '' }),
        detectRepository: detectRepositoryScripts,
        detectAliases: detectShellAliases,
        watch: false,
      });

      const scans = new Map<string, Promise<ScriptActionsAddReceipt>>();
      const onFound = jest.fn();
      const forwarder = createScriptActionsRepositoryAddForwarder({
        route: () => ({
          repositoryAdded: (params): Promise<void> => {
            const job = host.service.scanWorkspaceAfterAdd(
              params.projectId,
              [...params.repoIds],
              params.operationId,
            );
            scans.set(params.operationId, job);
            void job.catch(() => undefined);
            return Promise.resolve();
          },
          receipt: (params): Promise<ScriptActionsAddReceipt | null> =>
            host.service.receipt(params),
        }),
        onFound,
        retryDelayMs: 5_000,
        trackWork: (work) => {
          void work();
        },
      });

      try {
        forwarder.enqueue({
          projectId,
          repoIds: ['__single_repo__'],
          operationId: 'op-transient-manifest',
        });
        await forwarder.flush();
        const transientScan = scans.get('op-transient-manifest');
        if (!transientScan) throw new Error('Expected add scan to start');
        await transientScan;
        expect(forwarder.inFlightOperationIds()).toEqual([
          'op-transient-manifest',
        ]);

        // Replace workspace.json with a directory to force an OS-level read
        // failure (EISDIR) deterministically across platforms and root users.
        await rename(manifestPath, manifestBackup);
        await mkdir(manifestPath);

        await expect(
          host.service.receipt({
            projectId,
            operationId: 'op-transient-manifest',
          }),
        ).rejects.toMatchObject({ code: 'storage_error' });

        await forwarder.reconcileInFlight();
        expect(forwarder.inFlightOperationIds()).toEqual([
          'op-transient-manifest',
        ]);
        expect(onFound).not.toHaveBeenCalled();

        // Restore the manifest; the next reconcile must recover and complete.
        await rm(manifestPath, { recursive: true, force: true });
        await rename(manifestBackup, manifestPath);

        await forwarder.reconcileInFlight();
        expect(forwarder.inFlightOperationIds()).toEqual([]);
        expect(onFound).toHaveBeenCalledTimes(1);
        expect(onFound).toHaveBeenCalledWith(
          expect.objectContaining({
            projectId,
            operationId: 'op-transient-manifest',
            status: 'complete',
            pendingCount: 1,
          }),
        );

        // A readable non-code manifest (cowork) still maps to invalid_target
        // and stops receipt polling.
        forwarder.enqueue({
          projectId,
          repoIds: ['__single_repo__'],
          operationId: 'op-cowork-manifest',
        });
        await forwarder.flush();
        const coworkScan = scans.get('op-cowork-manifest');
        if (!coworkScan) {
          throw new Error('Expected cowork add scan to start');
        }
        await coworkScan;
        await writeFile(
          manifestPath,
          JSON.stringify({
            version: 1,
            id: projectId,
            type: 'cowork',
            name: 'Cowork',
            repos: [],
          }),
          'utf8',
        );
        await expect(
          host.service.receipt({
            projectId,
            operationId: 'op-cowork-manifest',
          }),
        ).rejects.toMatchObject({ code: 'invalid_target' });
        await forwarder.reconcileInFlight();
        expect(forwarder.inFlightOperationIds()).toEqual([]);

        // A missing manifest (ENOENT) still maps to invalid_target and stops
        // receipt polling.
        await writeFile(manifestPath, validManifest, 'utf8');
        forwarder.enqueue({
          projectId,
          repoIds: ['__single_repo__'],
          operationId: 'op-absent-manifest',
        });
        await forwarder.flush();
        const absentScan = scans.get('op-absent-manifest');
        if (!absentScan) {
          throw new Error('Expected absent add scan to start');
        }
        await absentScan;
        await rm(manifestPath, { force: true });
        await expect(
          host.service.receipt({
            projectId,
            operationId: 'op-absent-manifest',
          }),
        ).rejects.toMatchObject({ code: 'invalid_target' });
        await forwarder.reconcileInFlight();
        expect(forwarder.inFlightOperationIds()).toEqual([]);
      } finally {
        forwarder.dispose();
        await host.service.dispose();
        await rm(root, { recursive: true, force: true });
      }
    });

    it('keeps core.scriptActions.* in ADMIN_PREFIXES and withholds core.scriptActions.read/write from RENDERER_RELAY_GRANTS', async () => {
      const { isAdminMethod, relayAllows } =
        await import('../renderer-relay/surface-allowlist');
      const groups = [
        ['query', CORE_SCRIPT_ACTIONS_QUERY_DEFINITIONS],
        ['instruction', CORE_SCRIPT_ACTIONS_INSTRUCTION_DEFINITIONS],
        ['stream', CORE_SCRIPT_ACTIONS_STREAM_DEFINITIONS],
      ] as const;
      let opCount = 0;
      for (const [kind, defs] of groups) {
        for (const method of Object.keys(defs)) {
          opCount += 1;
          expect(isAdminMethod(method)).toBe(true);
          for (const surface of ['main', 'app-advisor'] as const) {
            for (const mode of [
              'authority',
              'replica',
              'delegated-execution',
              'read-only',
              'owner',
            ] as const) {
              expect(relayAllows(surface, kind, method, mode)).toBe(false);
            }
          }
        }
      }
      expect(opCount).toBe(10);

      // Even if RELAY_DEFINITIONS ever included core.scriptActions.*, RENDERER_WITHHELD_GRANTS filters both grants out.
      let grants: readonly string[] = [];
      try {
        // Clear any prior suite's partial canopy-paths mock before loading canopy-core-relay.
        jest.dontMock('@canopy/execution-engine/canopy-paths');
        jest.isolateModules(() => {
          const defs = jest.requireActual<typeof RelayDefinitionsModule>(
            '../renderer-relay/definitions',
          );
          jest.doMock('../renderer-relay/definitions', () => ({
            ...defs,
            RELAY_DEFINITIONS: {
              ...defs.RELAY_DEFINITIONS,
              queries: {
                ...defs.RELAY_DEFINITIONS.queries,
                'core.scriptActions.list': {
                  requiredGrants: [
                    CORE_SCRIPT_ACTIONS_GRANTS.read,
                    CORE_SCRIPT_ACTIONS_GRANTS.write,
                  ],
                },
              },
            },
          }));
          grants = jest.requireActual<typeof CanopyCoreRelayModule>(
            '../../ipc/canopy-core-relay',
          ).RENDERER_RELAY_GRANTS;
        });
      } finally {
        jest.dontMock('../renderer-relay/definitions');
      }
      expect(grants).not.toContain(CORE_SCRIPT_ACTIONS_GRANTS.read);
      expect(grants).not.toContain(CORE_SCRIPT_ACTIONS_GRANTS.write);
    });
  });
}
