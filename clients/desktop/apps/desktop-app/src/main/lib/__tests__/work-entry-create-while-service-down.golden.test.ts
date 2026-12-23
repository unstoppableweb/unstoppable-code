// Must load first: it installs this file's data root before any owner loads.
import { dataRoot, previousDataDir } from './fixtures/work-entry-registry-root';
/**
 * CAN-6986 guard for #11622's promise (CAN-8687): Home creates its task while
 * the background service is down. The owner connection to the daemon never
 * answers here, as in the outage, and the create still writes and lists the
 * entry without asking for it. Only the first turn's admission waits on the
 * service.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readRemoteBackgroundService } from '@canopy/protocol/remote-control/shell/background-service';
import { BackgroundServiceNotice } from '@canopy/ui-shared/components';
import type * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import type * as DaemonOwner from '../../canopy-runtime/electron-daemon-owner';
import type * as CoreClient from '@canopy/core-client';
import type * as Protocol from '@canopy/protocol/canopy-core';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
  registerWorkspaceTypes,
} from '../workspace-registry';
import {
  createWorkEntry,
  listWorkEntryIds,
  setWorkEntryRegistryReconciler,
} from '../cowork-work-entries';
import { getWorkspacesRootDir } from '../paths';
import { registerWorkEntryLifecycleDaemonRouteSuite } from './work-entry-lifecycle-daemon-route-suite';
import { registerPersonalUpgradeConversionDaemonRouteSuite } from './personal-upgrade-conversion-daemon-route-suite';
import { registerWorkspaceBoundCreateRouteSuite } from './daemon-workspace-bound-create-route-suite';

const mockOwnerConnection = jest.fn(
  (): Promise<never> => new Promise<never>(() => undefined),
);
jest.mock('../../canopy-runtime/electron-daemon-owner', () => ({
  ...jest.requireActual<typeof DaemonOwner>(
    '../../canopy-runtime/electron-daemon-owner',
  ),
  getDaemonPipelineOwnerClient: (): Promise<never> => mockOwnerConnection(),
}));
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordAppDiagnostic: (): void => undefined,
    recordUsageMetricEvent: (): void => undefined,
  }),
}));
let mockAppIsPackaged = true;
jest.mock('electron', () => ({
  // The version the restored owner takeover rows' session reports (CAN-9488).
  app: {
    getVersion: (): string => 'test',
    get isPackaged(): boolean {
      return mockAppIsPackaged;
    },
  },
  BrowserWindow: { getAllWindows: (): never[] => [] },
  dialog: { showOpenDialog: jest.fn() },
}));
jest.mock('../../ipc/register', () => ({ registerIpcHandler: jest.fn() }));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: (): void => undefined,
}));

const PERSONAL = 'cowork-default';

beforeAll(() => {
  publishWorkspaceRegistry(
    beginWorkspaceRegistryRead(getWorkspacesRootDir()),
    new Map([[PERSONAL, 'cowork']]),
    new Map([[PERSONAL, null]]),
    { completeIndex: true },
  );
  setWorkEntryRegistryReconciler((_workspaceId, entries) =>
    Promise.resolve({ rows: entries }),
  );
});
afterAll(async () => {
  registerWorkspaceTypes(new Map());
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  await rm(join(dataRoot, '..'), { recursive: true, force: true });
});

describe('creating a task while the background service is down (CAN-6986)', () => {
  test('writes and lists the entry without the owner connection', async () => {
    const created = await createWorkEntry(PERSONAL, {
      title: 'Recovery notes',
    });

    expect(created.entry).toMatchObject({ title: 'Recovery notes' });
    await expect(listWorkEntryIds(PERSONAL)).resolves.toEqual([
      created.entry.id,
    ]);
    expect(mockOwnerConnection).not.toHaveBeenCalled();
  });
});

// CAN-9488: restored from electron-daemon-owner-handover.test.ts (CAN-6986;
// #11722). This file mocks the owner module, so these rows load the real one in
// an isolated module registry, with its error classes from that same registry.
describe('Electron daemon owner takeover (CAN-6986)', () => {
  const mockIsSpawnedDaemon = jest.fn<Promise<boolean>, [AbortSignal]>();
  const mockOwnerConnect = jest.fn<Promise<unknown>, [unknown]>();
  const mockSend = jest.fn<Promise<void>, [string]>();
  const mockClaimInstruction = jest.fn<Promise<unknown>, [string, unknown]>();
  const mockClaimOffered = jest.fn<boolean, []>();
  const mockClaimClose = jest.fn<Promise<void>, []>();
  const mockConnectClaim = jest.fn<Promise<unknown>, [unknown]>();
  const mockHost = {
    authorityId: 'authority-1',
    launch: {
      dataRootHash: 'a'.repeat(64),
      ports: { descriptor: {}, supervisor: {} },
    },
    owner: {
      isSpawnedDaemon: (signal: AbortSignal): Promise<boolean> =>
        mockIsSpawnedDaemon(signal),
      hasSpawned: (): boolean => true,
      connect: (options: unknown): Promise<unknown> =>
        mockOwnerConnect(options),
      claim: async (
        _signal: AbortSignal,
        send: (secret: string) => Promise<void>,
      ): Promise<void> => {
        await send('b'.repeat(64));
        await mockSend('b'.repeat(64));
      },
      connectClaim: (options: unknown): Promise<unknown> =>
        mockConnectClaim(options),
    },
  };
  let mockNow = 1_000_000;
  const mockSleeps: number[] = [];
  let mockLeasedSession: { client: unknown } | undefined;

  let owner: typeof DaemonOwner;
  let CanopyClientError: typeof CoreClient.CanopyClientError;
  let CLAIM_CODES: typeof Protocol.CORE_RUNTIME_CLAIM_OWNER_CODES;
  let dateNow: jest.SpyInstance<number, []> | undefined;
  const ISOLATED = [
    'node:timers/promises',
    '../../canopy-runtime/electron-daemon-access',
    '@canopy/core-client/node',
    '../../canopy-runtime/electron-daemon-connection',
  ];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('node:timers/promises', () => ({
        ...jest.requireActual<object>('node:timers/promises'),
        setTimeout: (ms: number): Promise<void> => {
          mockSleeps.push(ms);
          mockNow += ms;
          return Promise.resolve();
        },
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonHost: (): Promise<unknown> =>
          Promise.resolve(mockHost),
        peekElectronDaemonHost: (): unknown => mockHost,
      }));
      jest.doMock('@canopy/core-client/node', () => ({
        ...jest.requireActual<object>('@canopy/core-client/node'),
        probeCanopyDaemon: async (options: {
          connect: (endpoint: unknown, setup: unknown) => Promise<unknown>;
        }): Promise<unknown> => ({
          kind: 'live',
          descriptor: {},
          value: await options.connect(
            { kind: 'socket', path: '/run/core.sock', auth: {} },
            { timeoutMs: 1_000, signal: new AbortController().signal },
          ),
        }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-connection', () => ({
        ...jest.requireActual<object>(
          '../../canopy-runtime/electron-daemon-connection',
        ),
        // As the real service, one leased session serves every read until
        // it fails. CAN-6995: under the compiled rows the owner session also
        // opens the agent helper channel, which reads the session again.
        createElectronDaemonConnectionService: (options: {
          attach: (signal: AbortSignal) => Promise<unknown>;
        }): unknown => ({
          get: async (): Promise<unknown> => {
            if (mockLeasedSession) return mockLeasedSession;
            const session = {
              client: await options.attach(new AbortController().signal),
            };
            mockLeasedSession = session;
            return session;
          },
          dispose: (): Promise<void> => {
            mockLeasedSession = undefined;
            return Promise.resolve();
          },
        }),
      }));
      owner = jest.requireActual<typeof DaemonOwner>(
        '../../canopy-runtime/electron-daemon-owner',
      );
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ CORE_RUNTIME_CLAIM_OWNER_CODES: CLAIM_CODES } =
        await import('@canopy/protocol/canopy-core'));
    });
    for (const name of ISOLATED) jest.dontMock(name);
  });

  const ownerClient = { close: (): Promise<void> => Promise.resolve() };

  type ClaimCode =
    (typeof Protocol.CORE_RUNTIME_CLAIM_OWNER_CODES)[keyof typeof Protocol.CORE_RUNTIME_CLAIM_OWNER_CODES];

  function refusal(code: ClaimCode, retry: 'never' | 'same_request'): Error {
    return new CanopyClientError({
      kind: retry === 'never' ? 'permission_denied' : 'unavailable',
      code,
      message: 'Refused.',
      retry:
        retry === 'never'
          ? { kind: 'never' }
          : { kind: 'same_request', delayMs: 2000 },
    });
  }

  beforeEach(() => {
    mockSleeps.length = 0;
    mockLeasedSession = undefined;
    dateNow = jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
    mockIsSpawnedDaemon.mockReset();
    mockOwnerConnect.mockReset().mockResolvedValue(ownerClient);
    mockSend.mockReset().mockResolvedValue(undefined);
    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
    mockClaimOffered.mockReset().mockReturnValue(true);
    mockClaimClose.mockReset().mockResolvedValue(undefined);
    mockConnectClaim.mockReset().mockResolvedValue({
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' &&
          name === 'core.runtime.claimOwner' &&
          mockClaimOffered(),
      },
      instruction: (name: string, params: unknown): Promise<unknown> =>
        mockClaimInstruction(name, params),
      close: (): Promise<void> => mockClaimClose(),
    });
  });

  afterEach(() => {
    dateNow?.mockRestore();
  });

  afterAll(async () => {
    await owner.disposeDaemonPipelineOwner();
  });

  it('takes over a daemon it did not spawn, then opens the owner session', async () => {
    mockIsSpawnedDaemon.mockResolvedValueOnce(false).mockResolvedValue(true);

    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
    expect(mockConnectClaim).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: { kind: 'socket', path: '/run/core.sock', auth: {} },
        clientName: 'desktop',
      }),
    );
    expect(mockClaimInstruction).toHaveBeenCalledWith(
      'core.runtime.claimOwner',
      { secret: 'b'.repeat(64) },
    );
    expect(mockClaimClose).toHaveBeenCalledTimes(1);
    expect(mockOwnerConnect).toHaveBeenCalledTimes(1);
  });

  it('waits for a quitting owner, then takes over', async () => {
    // The attach check, then the check after each of the two refusals, find
    // another owner; the check after the accepted claim finds this launch.
    mockIsSpawnedDaemon
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    mockClaimInstruction
      .mockRejectedValueOnce(refusal(CLAIM_CODES.ownerAlive, 'same_request'))
      .mockRejectedValueOnce(refusal(CLAIM_CODES.ownerUnknown, 'same_request'));

    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
    expect(mockClaimInstruction).toHaveBeenCalledTimes(3);
    expect(mockSleeps).toEqual([2_000, 2_000]);
    expect(mockClaimClose).toHaveBeenCalledTimes(1);
  });

  it('stops retrying a running owner at the cap, says so, and then fails fast', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimInstruction.mockRejectedValue(
      refusal(CLAIM_CODES.ownerAlive, 'same_request'),
    );

    const error = await owner
      .getDaemonPipelineOwnerClient()
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CanopyClientError);
    expect(error).toMatchObject({
      payload: {
        kind: 'failed_precondition',
        message:
          'Another app window still owns the background service. Quit it, then try again.',
        retry: { kind: 'never' },
      },
    });
    expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockClaimInstruction).toHaveBeenCalledTimes(
      owner.OWNER_CLAIM_RETRY.attempts,
    );
    expect(mockSleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(
      owner.OWNER_CLAIM_RETRY.budgetMs,
    );
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockOwnerConnect).not.toHaveBeenCalled();

    mockClaimInstruction.mockClear();
    mockSleeps.length = 0;
    await expect(owner.getDaemonPipelineOwnerClient()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(mockClaimInstruction).toHaveBeenCalledTimes(1);
    expect(mockSleeps).toEqual([]);

    mockIsSpawnedDaemon.mockReset();
    mockIsSpawnedDaemon.mockResolvedValueOnce(false).mockResolvedValue(true);
    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
  });

  it('treats a refused user as not the owner', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimInstruction.mockRejectedValue(
      refusal(CLAIM_CODES.peerRefused, 'never'),
    );

    const error = await owner
      .getDaemonPipelineOwnerClient()
      .catch((thrown: unknown) => thrown);
    expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockOwnerConnect).not.toHaveBeenCalled();
  });

  it('treats a daemon that does not offer the takeover as not the owner', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimOffered.mockReturnValue(false);

    const error = await owner
      .getDaemonPipelineOwnerClient()
      .catch((thrown: unknown) => thrown);
    expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockClaimInstruction).not.toHaveBeenCalled();
    expect(mockOwnerConnect).not.toHaveBeenCalled();
  });
});

// CAN-9909 PR 7a: extends the existing electron-daemon-owner golden (which
// already loads the real electron-daemon-owner module in an isolated registry)
// to verify settlement of isPackaged, scoped wake locks, and non-secret model
// routing/invocation probes on worker.agent.hostRequests.
describe('Electron daemon agent owner settlement (CAN-9909 PR 7a)', () => {
  const activeWakeLocks = new Set<string>();
  const mockWakeLockAcquire = jest.fn<void, [string, string]>();
  const mockWakeLockRelease = jest.fn<void, [string]>();
  const mockResolveAiCreditsRoutingOverride = jest.fn<
    Promise<unknown>,
    unknown[]
  >();
  const mockUnregisterRoutesForSession = jest.fn<void, [string]>();
  const mockHelperRouteResolve = jest.fn<Promise<unknown>, unknown[]>();
  // CAN-9909 B2: the shared approval service, as the owner's sessions see it.
  const mockApprovalContexts: Record<string, unknown>[] = [];
  const mockApprovalChecks: unknown[] = [];
  const mockApprovalDisposed: string[] = [];
  const mockRespond = jest.fn<
    Promise<{
      requestId: string;
      outcome: 'applied' | 'already_settled';
      settledAt: string;
    }>,
    [
      string,
      { requestId: string; result: Protocol.WorkerAgentHostResult },
      unknown,
    ]
  >();

  let onFrame:
    | ((
        frame:
          | { kind: 'item'; item: Protocol.WorkerAgentHostRequestsItem }
          | { kind: 'end' },
      ) => void)
    | undefined;
  let owner: typeof DaemonOwner;
  let clientAbort: AbortController;
  let streamClosed = false;
  // The worker's advertised `worker.agent.hostRequests` revision (QR-4).
  let hostRequestsRevision: number | undefined = 2;
  // Who answers the daemon's agent requests, by its handshake (CAN-10760).
  let agentCustody: 'desktop' | 'daemon' | undefined;
  let leaseAbort: AbortController;
  let daemonEpoch: string;
  let openParams: unknown;

  const ISOLATED = [
    '../../canopy-runtime/electron-daemon-access',
    '@canopy/core-client/node',
    '../../canopy-runtime/electron-daemon-connection',
    '../../power/wake-lock-service',
    '../../agents/ai-credits-routing',
    '../../agents/codex-gateway-proxy-service',
    '../../helper-runs/structured-helper-ports',
    '../../approvals/approval-service',
  ];

  const waitFor = async (
    predicate: () => boolean,
    label: string,
    timeoutMs = 2_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  };

  const waitForRespondId = (requestId: string): Promise<void> =>
    waitFor(
      () => mockRespond.mock.calls.some(([, p]) => p.requestId === requestId),
      `respond(${requestId})`,
    );

  beforeEach(async () => {
    activeWakeLocks.clear();
    mockWakeLockAcquire.mockReset().mockImplementation((key) => {
      activeWakeLocks.add(key);
    });
    mockWakeLockRelease.mockReset().mockImplementation((key) => {
      activeWakeLocks.delete(key);
    });
    mockResolveAiCreditsRoutingOverride.mockReset();
    mockUnregisterRoutesForSession.mockReset();
    mockHelperRouteResolve.mockReset();
    mockApprovalContexts.length = 0;
    mockApprovalChecks.length = 0;
    mockApprovalDisposed.length = 0;
    mockRespond.mockReset().mockImplementation((_op, params) =>
      Promise.resolve({
        requestId: params.requestId,
        outcome: 'applied',
        settledAt: new Date().toISOString(),
      }),
    );
    onFrame = undefined;
    streamClosed = false;
    hostRequestsRevision = 2;
    agentCustody = undefined;
    daemonEpoch = 'first';
    leaseAbort = new AbortController();
    openParams = undefined;
    mockAppIsPackaged = true;
    clientAbort = new AbortController();

    const fakeOwnerClient = {
      signal: clientAbort.signal,
      get runtime(): { agentCustody?: string } {
        return agentCustody === undefined ? {} : { agentCustody };
      },
      get manifest(): { schemaRevisions: ReadonlyMap<string, number> } {
        return {
          schemaRevisions: new Map(
            hostRequestsRevision === undefined
              ? []
              : [['worker.agent.hostRequests', hostRequestsRevision]],
          ),
        };
      },
      close: (): Promise<void> => Promise.resolve(),
      openStream: jest.fn(
        (
          _name: string,
          params: unknown,
          options: { onFrame: typeof onFrame },
        ): Promise<{ close: () => void }> => {
          openParams = params;
          onFrame = options.onFrame;
          return Promise.resolve({
            close: (): void => {
              streamClosed = true;
            },
          });
        },
      ),
      instruction: (
        op: string,
        params: { requestId: string; result: Protocol.WorkerAgentHostResult },
        options: unknown,
      ): Promise<{
        requestId: string;
        outcome: 'applied' | 'already_settled';
        settledAt: string;
      }> => mockRespond(op, params, options),
    };

    const mockHost = {
      authorityId: 'authority-7a',
      launch: {
        dataRootHash: 'c'.repeat(64),
        ports: { descriptor: {}, supervisor: {} },
      },
      owner: {
        isSpawnedDaemon: (): Promise<boolean> => Promise.resolve(true),
        hasSpawned: (): boolean => true,
        connect: (): Promise<unknown> =>
          Promise.resolve({
            ...fakeOwnerClient,
            signal: clientAbort.signal,
            identity: { runtimeId: 'daemon', daemonEpoch },
          }),
      },
    };

    await jest.isolateModulesAsync(() => {
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonHost: (): Promise<unknown> =>
          Promise.resolve(mockHost),
        peekElectronDaemonHost: (): unknown => mockHost,
      }));
      jest.doMock('@canopy/core-client/node', () => ({
        ...jest.requireActual<object>('@canopy/core-client/node'),
        probeCanopyDaemon: async (options: {
          connect: (endpoint: unknown, setup: unknown) => Promise<unknown>;
        }): Promise<unknown> => ({
          kind: 'live',
          descriptor: {},
          value: await options.connect(
            { kind: 'socket', path: '/run/core.sock', auth: {} },
            { timeoutMs: 1_000, signal: new AbortController().signal },
          ),
        }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-connection', () => ({
        ...jest.requireActual<object>(
          '../../canopy-runtime/electron-daemon-connection',
        ),
        createElectronDaemonConnectionService: (options: {
          attach: (signal: AbortSignal) => Promise<unknown>;
        }): unknown => ({
          get: async (): Promise<unknown> => ({
            signal: leaseAbort.signal,
            client: await options.attach(new AbortController().signal),
          }),
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      }));
      jest.doMock('../../power/wake-lock-service', () => ({
        getWakeLockService: (): {
          acquire: typeof mockWakeLockAcquire;
          release: typeof mockWakeLockRelease;
        } => ({
          acquire: mockWakeLockAcquire,
          release: mockWakeLockRelease,
        }),
      }));
      jest.doMock('../../agents/ai-credits-routing', () => ({
        resolveAiCreditsRoutingOverride: (
          ...args: unknown[]
        ): Promise<unknown> => mockResolveAiCreditsRoutingOverride(...args),
      }));
      jest.doMock('../../agents/codex-gateway-proxy-service', () => ({
        getCodexGatewayProxyService: (): {
          unregisterRoutesForSession: typeof mockUnregisterRoutesForSession;
        } => ({
          unregisterRoutesForSession: mockUnregisterRoutesForSession,
        }),
      }));
      jest.doMock('../../approvals/approval-service', () => ({
        createApprovalSession: (ctx: Record<string, unknown>): unknown => {
          mockApprovalContexts.push(ctx);
          return {
            // A saved deny rule answers commands; everything else is allowed.
            check: (check: { kind: string }): Promise<unknown> => {
              mockApprovalChecks.push(check);
              return Promise.resolve(
                check.kind === 'command'
                  ? {
                      decision: 'deny',
                      message: 'Denied by a saved rule.',
                      stopTurn: true,
                    }
                  : { decision: 'allow' },
              );
            },
            dispose: (): void => {
              mockApprovalDisposed.push(String(ctx.sessionKey));
            },
          };
        },
      }));
      jest.doMock('../../helper-runs/structured-helper-ports', () => ({
        createDesktopStructuredHelperPorts: (): unknown => ({
          routes: {
            resolve: (...args: unknown[]): Promise<unknown> =>
              mockHelperRouteResolve(...args),
          },
        }),
      }));
      owner = jest.requireActual<typeof DaemonOwner>(
        '../../canopy-runtime/electron-daemon-owner',
      );
      return Promise.resolve();
    });
  });

  afterEach(async () => {
    await owner.disposeDaemonPipelineOwner();
    for (const name of ISOLATED) jest.dontMock(name);
  });

  // CAN-9909 QR-4: a daemon-hosted helper never gets the owner's loopback
  // proxy env. Account-proxy, model-gateway and AI Credits leases are
  // released at once and answered `unavailable` with no env; a native
  // subscription route still resolves and is held until released.
  it('answers unavailable with no env for proxy, gateway and AI Credits helper routes, and still resolves a native route', async () => {
    const LOOPBACK = 'http://127.0.0.1:41234/proxy';
    const releases: string[] = [];
    const lease = (
      name: string,
      fields: Record<string, unknown>,
    ): Record<string, unknown> => ({
      harness: 'claude',
      providerType: 'claude',
      source: 'claude-managed',
      sdkModel: 'claude-haiku',
      release: (): void => {
        releases.push(name);
      },
      ...fields,
    });
    const leases: Record<string, Record<string, unknown>> = {
      'proxy-model': lease('proxy', {
        envOverride: { ANTHROPIC_BASE_URL: LOOPBACK },
        aiCreditsRouted: false,
        accountProxyRouted: true,
      }),
      'gateway-model': lease('gateway', {
        envOverride: { ANTHROPIC_BASE_URL: LOOPBACK },
        aiCreditsRouted: true,
        modelGatewayRouted: true,
      }),
      'credits-model': lease('credits', {
        envOverride: { ANTHROPIC_BASE_URL: LOOPBACK },
        aiCreditsRouted: true,
      }),
      'native-model': lease('native', {
        source: 'claude-subscription',
        // Ollama or E2E-mock style env still crosses on a native route.
        envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
        aiCreditsRouted: false,
      }),
    };
    mockHelperRouteResolve.mockImplementation((request) =>
      Promise.resolve(leases[(request as { model: string }).model]),
    );
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    // The worker advertises revision 2, so this owner opts in.
    expect(openParams).toEqual({ proxyFreeHelperRoutes: true });
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const resolve = async (
      requestId: string,
      model: string,
    ): Promise<Protocol.WorkerAgentHostResult | undefined> => {
      onFrame?.({
        kind: 'item',
        item: {
          requestId,
          deadlineAt,
          request: {
            kind: 'helper.route.resolve',
            model,
            routing: { onDeviceOnly: false, personalGatewaySwap: false },
          },
        },
      });
      await waitForRespondId(requestId);
      return mockRespond.mock.calls.find(
        ([, params]) => params.requestId === requestId,
      )?.[1].result;
    };

    expect(await resolve('req-route-proxy', 'proxy-model')).toEqual({
      status: 'unavailable',
      reason: 'accountProxyRouted',
    });
    expect(await resolve('req-route-gateway', 'gateway-model')).toEqual({
      status: 'unavailable',
      reason: 'modelGatewayRouted',
    });
    expect(await resolve('req-route-credits', 'credits-model')).toEqual({
      status: 'unavailable',
      reason: 'aiCreditsRouted',
    });
    // Each refused lease was released here; none is held for the daemon.
    expect(releases).toEqual(['proxy', 'gateway', 'credits']);

    const native = await resolve('req-route-native', 'native-model');
    expect(native).toEqual({
      status: 'route',
      route: {
        leaseId: expect.any(String) as string,
        harness: 'claude',
        providerType: 'claude',
        source: 'claude-subscription',
        sdkModel: 'claude-haiku',
        envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
        aiCreditsRouted: false,
      },
    });
    expect(releases).toEqual(['proxy', 'gateway', 'credits']);
    // No answer on the channel carried the loopback proxy env.
    expect(JSON.stringify(mockRespond.mock.calls)).not.toContain(LOOPBACK);

    // The native lease is held until the daemon releases it.
    const leaseId =
      native?.status === 'route' ? native.route.leaseId : 'missing';
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-route-native-release',
        deadlineAt,
        request: { kind: 'helper.route.release', leaseId },
      },
    });
    await waitForRespondId('req-route-native-release');
    expect(releases).toEqual(['proxy', 'gateway', 'credits', 'native']);
  });

  // CAN-9909 B2 (inert until B4): Claude worker tool approvals on the shared
  // approval service, one unattended session per worker session, fail closed.
  it('answers Claude worker tool approvals on an unattended shared approval session and denies unknown or dropped sessions', async () => {
    hostRequestsRevision = 3;
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    // The worker advertises revision 3, so this owner opts in to both.
    expect(openParams).toEqual({
      proxyFreeHelperRoutes: true,
      claudeWorkerToolApprovals: true,
    });
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const send = async (
      requestId: string,
      request: Protocol.WorkerAgentHostRequest['request'],
    ): Promise<Protocol.WorkerAgentHostResult | undefined> => {
      onFrame?.({ kind: 'item', item: { requestId, deadlineAt, request } });
      await waitForRespondId(requestId);
      return mockRespond.mock.calls.find(
        ([, params]) => params.requestId === requestId,
      )?.[1].result;
    };
    const cwd = join(dataRoot, 'worker-cwd');
    const check = (
      workerSessionId: string,
      toolName: string,
      toolInput: Protocol.CanopyJsonValue,
    ): Protocol.WorkerAgentHostRequest['request'] => ({
      kind: 'claudeWorker.approval.check',
      workerSessionId,
      toolName,
      toolInput,
      toolUseId: `toolu-${toolName}`,
    });

    // A check before any open is denied; no session is created for it.
    expect(
      await send('req-early', check('w-1', 'Read', { file_path: 'a' })),
    ).toEqual({
      status: 'claudeWorker.approval.decision',
      decision: 'deny',
      message: 'Approval session is unavailable.',
    });
    expect(mockApprovalContexts).toEqual([]);

    expect(
      await send('req-open', {
        kind: 'claudeWorker.approval.open',
        workerSessionId: 'w-1',
        workspaceId: 'project-1',
        worktreeId: 'worktree-1',
        cwd,
        mode: 'ask',
        planMode: false,
        allowances: ['toolSearch', 'reportStructuredResult'],
      }),
    ).toEqual({ status: 'claudeWorker.approval.opened' });
    expect(mockApprovalContexts).toHaveLength(1);
    expect(mockApprovalContexts[0]).toMatchObject({
      sessionKey: 'daemon-claude-worker:w-1',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      // Its own chat key: never a chat's approval handle.
      chatId: 'daemon-claude-worker:w-1',
      chatTurn: false,
      provider: 'claude',
      workspaceRoot: cwd,
      mode: 'ask',
      // No chat transcript is written for a worker's checks.
      trackChatTurn: false,
    });
    const ctx = mockApprovalContexts[0] as {
      getWindow: () => unknown;
      sessionRules: { behavior: string; target: unknown }[];
    };
    // Unattended: no window, so a check that would prompt is denied.
    expect(ctx.getWindow()).toBeNull();
    expect(
      ctx.sessionRules.map(({ behavior, target }) => ({ behavior, target })),
    ).toEqual([
      { behavior: 'allow', target: { kind: 'tool', toolName: 'ToolSearch' } },
      {
        behavior: 'allow',
        target: {
          kind: 'mcp',
          server: expect.any(String) as string,
          tool: 'ReportStructuredResult',
        },
      },
    ]);
    // One worker session, one approval session.
    expect(
      await send('req-open-again', {
        kind: 'claudeWorker.approval.open',
        workerSessionId: 'w-1',
        cwd,
        mode: 'full-access',
        planMode: false,
        allowances: [],
      }),
    ).toEqual({
      status: 'failure',
      message: 'This Claude worker approval session is already open.',
    });
    expect(mockApprovalContexts).toHaveLength(1);

    expect(
      await send(
        'req-read',
        check('w-1', 'Read', { file_path: join(cwd, 'a') }),
      ),
    ).toEqual({ status: 'claudeWorker.approval.decision', decision: 'allow' });
    expect(
      await send('req-bash', check('w-1', 'Bash', { command: 'rm -rf /' })),
    ).toEqual({
      status: 'claudeWorker.approval.decision',
      decision: 'deny',
      message: 'Denied by a saved rule.',
      stopTurn: true,
    });
    // An input the host guard cannot read is denied before any check.
    const checksBefore = mockApprovalChecks.length;
    expect(
      await send('req-bad', check('w-1', 'Read', 'not-an-object')),
    ).toEqual({
      status: 'claudeWorker.approval.decision',
      decision: 'deny',
      message: 'Invalid tool name or input.',
    });
    expect(mockApprovalChecks).toHaveLength(checksBefore);

    // Close disposes the session; a later check is denied.
    expect(
      await send('req-close', {
        kind: 'claudeWorker.approval.close',
        workerSessionId: 'w-1',
      }),
    ).toEqual({ status: 'claudeWorker.approval.closed' });
    expect(mockApprovalDisposed).toEqual(['daemon-claude-worker:w-1']);
    expect(
      await send('req-after-close', check('w-1', 'Read', { file_path: 'a' })),
    ).toMatchObject({ decision: 'deny' });

    // An open whose answer the daemon never got is dropped here, and only
    // that session: the worker id can open again.
    mockRespond.mockImplementationOnce(() =>
      Promise.reject(new Error('connection lost')),
    );
    const lostOpen: Protocol.WorkerAgentHostRequest['request'] = {
      kind: 'claudeWorker.approval.open',
      workerSessionId: 'w-lost',
      cwd,
      mode: 'ask',
      planMode: false,
      allowances: [],
    };
    onFrame?.({
      kind: 'item',
      item: { requestId: 'req-open-lost', deadlineAt, request: lostOpen },
    });
    await waitFor(
      () => mockApprovalDisposed.includes('daemon-claude-worker:w-lost'),
      'unacknowledged open released',
    );
    expect(await send('req-open-lost-again', lostOpen)).toEqual({
      status: 'claudeWorker.approval.opened',
    });
    expect(
      await send('req-close-lost', {
        kind: 'claudeWorker.approval.close',
        workerSessionId: 'w-lost',
      }),
    ).toEqual({ status: 'claudeWorker.approval.closed' });

    // The daemon's subscription ends: every session it opened is dropped.
    await send('req-open-2', {
      kind: 'claudeWorker.approval.open',
      workerSessionId: 'w-2',
      cwd,
      mode: 'auto',
      planMode: true,
      allowances: [],
    });
    expect(mockApprovalContexts.at(-1)).toMatchObject({
      projectId: 'workers',
      worktreeId: 'workers',
      chatId: 'daemon-claude-worker:w-2',
      mode: 'auto',
    });
    onFrame?.({ kind: 'end' });
    expect(mockApprovalDisposed).toEqual([
      'daemon-claude-worker:w-1',
      'daemon-claude-worker:w-lost',
      'daemon-claude-worker:w-lost',
      'daemon-claude-worker:w-2',
    ]);
    expect(streamClosed).toBe(true);
    // No tool input crossed into a log line or an answer.
    expect(JSON.stringify(mockRespond.mock.calls)).not.toContain('rm -rf');
  });

  it('opens no agent request channel on a daemon in daemon custody, says so, and refuses a helper with its reason (CAN-10760)', async () => {
    const seen: boolean[] = [];
    const stop = owner.onDaemonSelfCustodyChanged((self) => seen.push(self));
    agentCustody = 'daemon';
    // The daemon would refuse the subscription; it is never asked.
    await expect(
      owner.ensureDaemonAgentOwnerSettlement(() => true),
    ).resolves.toBeUndefined();
    expect(onFrame).toBeUndefined();
    expect(openParams).toBeUndefined();
    expect(seen).toEqual([false, true]);
    await expect(
      owner.ensureDaemonAgentOwnerSettlement(() => true, { forHelper: true }),
    ).rejects.toMatchObject({
      name: 'DaemonSelfCustodyHelperError',
      message: expect.stringContaining(
        'while the background service runs on its own',
      ) as string,
    });
    // Every other owner call still works: the claim itself is unaffected.
    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBeDefined();
    stop();
  });

  it('clears only the current custody notice and resets dismissal on a different daemon', async () => {
    const { createElectronDaemonHealth } = jest.requireActual<
      typeof DaemonHealth
    >('../../canopy-runtime/electron-daemon-health');
    const health = createElectronDaemonHealth({
      warn: () => undefined,
      info: () => undefined,
    });
    const stop = owner.onDaemonSelfCustodyChanged((own, id) =>
      health.noteOwnLogin(own, id, 'daemon', 'linux'),
    );
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<div id="root"></div>');
    const globals = {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
    };
    const saved = Object.keys(globals).map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    for (const [key, value] of Object.entries(globals))
      Object.defineProperty(globalThis, key, { configurable: true, value });
    try {
      const { createRoot } = await import('react-dom/client');
      const { flushSync } = await import('react-dom');
      const container = dom.window.document.getElementById('root');
      if (!container) throw new Error('Missing container');
      const root = createRoot(container);
      const show = (): void => {
        const status = readRemoteBackgroundService(health.getStatus());
        flushSync(() =>
          root.render(
            createElement(BackgroundServiceNotice, status ? { status } : {}),
          ),
        );
      };
      const dismiss = (): HTMLButtonElement | null =>
        container.querySelector(
          'button[aria-label="Dismiss Claude login notice"]',
        );
      try {
        agentCustody = 'daemon';
        await owner.getDaemonOwnerSession();
        const first = health.getStatus().chatNoticeId;
        expect(first).toBeDefined();
        show();
        expect(dismiss()).not.toBeNull();
        flushSync(() => dismiss()?.click());
        expect(dismiss()).toBeNull();
        const oldLease = leaseAbort;
        clientAbort.abort();
        expect(health.getStatus().ownLogin).toBeUndefined();
        show();
        clientAbort = new AbortController();
        leaseAbort = new AbortController();
        await owner.getDaemonOwnerSession();
        expect(health.getStatus().chatNoticeId).toBe(first);
        show();
        expect(dismiss()).toBeNull();
        clientAbort.abort();
        // Remote snapshots can coalesce the loss and the next handshake.
        clientAbort = new AbortController();
        leaseAbort = new AbortController();
        daemonEpoch = 'second';
        await owner.getDaemonOwnerSession();
        expect(health.getStatus().chatNoticeId).not.toBe(first);
        oldLease.abort();
        show();
        expect(dismiss()).not.toBeNull();
        leaseAbort.abort();
        expect(health.getStatus().ownLogin).toBeUndefined();
        leaseAbort = new AbortController();
        await owner.getDaemonOwnerSession();
        expect(health.getStatus().ownLogin).toBe(true);
        agentCustody = 'desktop';
        await owner.getDaemonOwnerSession();
        show();
        expect(dismiss()).toBeNull();
      } finally {
        flushSync(() => root.unmount());
        // React queues its last work with setImmediate; let it run while
        // `window` still exists.
        for (let turn = 0; turn < 3; turn++)
          await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      stop();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      dom.window.close();
    }
  });

  it("tells the person whose login a claimed service's chats use, here and on a paired device (CAN-10760)", () => {
    const { createElectronDaemonHealth } = jest.requireActual<
      typeof DaemonHealth
    >('../../canopy-runtime/electron-daemon-health');
    const health = createElectronDaemonHealth({
      warn: () => undefined,
      info: () => undefined,
    });
    const statuses: unknown[] = [];
    health.onStatusChanged((status) => statuses.push(status));
    const shown = (onRetry?: () => Promise<void>): string =>
      renderToStaticMarkup(
        createElement(BackgroundServiceNotice, {
          status: health.getStatus(),
          ...(onRetry && { onRetry }),
        }),
      );
    expect(shown()).not.toContain('own-login-notice');
    const route = selectAgentHostRoute(
      AGENT_HOST_NAMESPACES.map((id) => ({
        id,
        transitionOwner: 'daemon' as const,
        currentWriters: ['daemon' as const],
        schemaVersion: 1,
        backupPolicy: 'none' as const,
      })),
    );
    expect(route).toBe('daemon');
    health.noteOwnLogin(true, undefined, route, 'linux');
    health.noteOwnLogin(true, undefined, route, 'linux');
    expect(statuses).toHaveLength(1);
    // Advisory: the service is reached, and nothing is held back.
    expect(health.getStatus()).toMatchObject({ state: 'ok', ownLogin: true });
    expect(health.isLatched()).toBe(false);
    expect(shown(() => Promise.resolve())).toContain(
      'Claude login on this computer',
    );
    expect(shown()).toContain('Claude login on that computer');
    // It travels to a paired device, which drops anything but `true`.
    expect(readRemoteBackgroundService(health.getStatus())).toMatchObject({
      ownLogin: true,
    });
    expect(
      readRemoteBackgroundService({ ...health.getStatus(), ownLogin: 'yes' }),
    ).toBeUndefined();
    for (const platform of ['darwin', 'win32'] as const) {
      health.noteOwnLogin(true, undefined, route, platform);
      const paired = readRemoteBackgroundService(health.getStatus());
      expect(paired).toMatchObject({ serviceChatsUnavailable: true });
      if (!paired) throw new Error('Missing paired status');
      const local = shown(() => Promise.resolve());
      const remote = renderToStaticMarkup(
        createElement(BackgroundServiceNotice, { status: paired }),
      );
      expect(local).toContain('on this computer');
      expect(remote).toContain('on the paired computer');
      for (const markup of [local, remote]) {
        expect(markup).toContain('Claude chats are unavailable');
        expect(markup).not.toContain('Claude login');
      }
    }
    // A helpers-only service never speaks for the app's own chat route.
    health.noteOwnLogin(true);
    expect(shown(() => Promise.resolve())).not.toContain('own-login-notice');
    expect(readRemoteBackgroundService(health.getStatus())).toBeUndefined();
    health.noteOwnLogin(false);
    expect(health.getStatus()).not.toHaveProperty('ownLogin');
    expect(shown()).not.toContain('own-login-notice');
  });

  it.each([
    ['none', undefined],
    ['desktop', 'desktop'],
  ] as const)(
    'opens the channel for a daemon that asks the app (reported custody: %s)',
    async (_name, reported) => {
      agentCustody = reported;
      await owner.ensureDaemonAgentOwnerSettlement(() => true, {
        forHelper: true,
      });
      expect(onFrame).toBeDefined();
      expect(openParams).toEqual({ proxyFreeHelperRoutes: true });
      const seen: boolean[] = [];
      owner.onDaemonSelfCustodyChanged((self) => seen.push(self))();
      expect(seen).toEqual([false]);
    },
  );

  it('does not opt in to proxy-free helper routes with a worker that does not advertise revision 2', async () => {
    hostRequestsRevision = undefined;
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    expect(onFrame).toBeDefined();
    expect(openParams).toEqual({});
  });

  it('settles isPackaged, scoped wake locks, and non-secret model routing/invocation on all platforms including win32', async () => {
    expect(owner.DAEMON_AGENT_HELPER_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(
      owner.ELECTRON_DAEMON_OWNER_DEFINITIONS.streams[
        'worker.agent.hostRequests'
      ].requiredGrants,
    ).toEqual(['worker.agent.host']);
    expect(
      owner.ELECTRON_DAEMON_OWNER_DEFINITIONS.instructions[
        'worker.agent.hostRequest.respond'
      ].requiredGrants,
    ).toEqual(['worker.agent.host']);

    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    expect(onFrame).toBeDefined();
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();

    // 1. owner.app.isPackaged (true and false)
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-pkg-true',
        deadlineAt,
        request: { kind: 'owner.app.isPackaged' },
      },
    });
    await waitForRespondId('req-pkg-true');
    expect(mockRespond).toHaveBeenCalledWith(
      'worker.agent.hostRequest.respond',
      {
        requestId: 'req-pkg-true',
        result: { status: 'packaged', isPackaged: true },
      },
      { metadata: {} },
    );

    mockAppIsPackaged = false;
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-pkg-false',
        deadlineAt,
        request: { kind: 'owner.app.isPackaged' },
      },
    });
    await waitForRespondId('req-pkg-false');
    expect(mockRespond).toHaveBeenCalledWith(
      'worker.agent.hostRequest.respond',
      {
        requestId: 'req-pkg-false',
        result: { status: 'packaged', isPackaged: false },
      },
      { metadata: {} },
    );

    // 2. owner.wakeLock.acquire / release + isolation from live non-daemon holder
    activeWakeLocks.add('chat:in-process-1');
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-wl-acq',
        deadlineAt,
        request: {
          kind: 'owner.wakeLock.acquire',
          key: 'turn-1',
          reason: 'Active chat',
        },
      },
    });
    await waitForRespondId('req-wl-acq');
    expect(mockWakeLockAcquire).toHaveBeenCalledWith(
      'daemon-agent:turn-1',
      'Active chat',
    );
    expect(activeWakeLocks.has('daemon-agent:turn-1')).toBe(true);

    // Releasing a live non-daemon key must not touch it.
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-wl-foreign',
        deadlineAt,
        request: { kind: 'owner.wakeLock.release', key: 'chat:in-process-1' },
      },
    });
    await waitForRespondId('req-wl-foreign');
    expect(activeWakeLocks.has('chat:in-process-1')).toBe(true);
    expect(mockWakeLockRelease).not.toHaveBeenCalled();

    // Acquiring when daemon replies already_settled forgets and releases immediately.
    mockRespond.mockResolvedValueOnce({
      requestId: 'req-wl-stale',
      outcome: 'already_settled',
      settledAt: new Date().toISOString(),
    });
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-wl-stale',
        deadlineAt,
        request: {
          kind: 'owner.wakeLock.acquire',
          key: 'stale-turn',
          reason: 'Stale',
        },
      },
    });
    await waitForRespondId('req-wl-stale');
    expect(mockWakeLockRelease).toHaveBeenCalledWith('daemon-agent:stale-turn');
    expect(activeWakeLocks.has('daemon-agent:stale-turn')).toBe(false);

    // Withdrawing an acquire while its respond is in flight triggers forget()
    // and releases the newly acquired daemon wake lock.
    let resolveDeferredRespond:
      | ((value: {
          requestId: string;
          outcome: 'applied';
          settledAt: string;
        }) => void)
      | undefined;
    mockRespond.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeferredRespond = resolve;
        }),
    );
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-wl-withdraw',
        deadlineAt,
        request: {
          kind: 'owner.wakeLock.acquire',
          key: 'withdrawn-turn',
          reason: 'Withdrawn',
        },
      },
    });
    await waitFor(
      () => activeWakeLocks.has('daemon-agent:withdrawn-turn'),
      'withdrawn-turn acquired before withdrawal',
    );
    onFrame?.({
      kind: 'item',
      item: { withdrawn: true, requestId: 'req-wl-withdraw' },
    });
    resolveDeferredRespond?.({
      requestId: 'req-wl-withdraw',
      outcome: 'applied',
      settledAt: new Date().toISOString(),
    });
    await waitFor(
      () =>
        mockWakeLockRelease.mock.calls.some(
          ([key]) => key === 'daemon-agent:withdrawn-turn',
        ),
      'withdrawn-turn released on withdrawal',
    );
    expect(activeWakeLocks.has('daemon-agent:withdrawn-turn')).toBe(false);

    // 3. owner.model.routing strips env/codexConfig/accountProxyConnectionId and unregisters proxy route
    mockResolveAiCreditsRoutingOverride.mockResolvedValueOnce({
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'secret-never-sent' },
      codexConfig: { token: 'secret-never-sent' },
      modelGatewayRouted: true,
      accountProxyRouted: false,
      accountProxyConnectionId: 'conn-secret',
    });
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-route',
        deadlineAt,
        request: {
          kind: 'owner.model.routing',
          turnRunId: 'turn-1',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          routeSessionId: 'caller-route-1',
          workspaceId: 'ws-1',
        },
      },
    });
    await waitForRespondId('req-route');
    expect(mockResolveAiCreditsRoutingOverride).toHaveBeenCalledWith(
      'claude-sonnet-4-6',
      'claude',
      undefined,
      expect.stringMatching(/^daemon-agent-owner:/),
      expect.objectContaining({
        environmentRuntime: 'agent',
        workspaceId: 'ws-1',
      }),
    );
    const routingSessionId =
      mockResolveAiCreditsRoutingOverride.mock.calls[0]?.[3];
    expect(typeof routingSessionId).toBe('string');
    expect(routingSessionId).not.toBe('caller-route-1');
    expect(mockUnregisterRoutesForSession).toHaveBeenCalledWith(
      routingSessionId,
    );
    const routingRespondCall = mockRespond.mock.calls.find(
      ([, params]) => params.requestId === 'req-route',
    );
    expect(routingRespondCall?.[1]).toEqual({
      requestId: 'req-route',
      result: {
        status: 'model.routing',
        override: {
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          modelGatewayRouted: true,
          accountProxyRouted: false,
        },
      },
    });
    expect(JSON.stringify(routingRespondCall?.[1])).not.toContain('secret');

    // Throwing during routing still unregisters the ephemeral proxy route in
    // finally and returns a fixed redacted refusal message (never raw details).
    mockResolveAiCreditsRoutingOverride.mockRejectedValueOnce(
      new Error('internal billing token xyz-secret'),
    );
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-route-err',
        deadlineAt,
        request: {
          kind: 'owner.model.routing',
          turnRunId: 'turn-1',
          provider: 'claude',
          routeSessionId: 'caller-route-err',
        },
      },
    });
    await waitForRespondId('req-route-err');
    const errSessionId = mockResolveAiCreditsRoutingOverride.mock.calls[1]?.[3];
    expect(mockUnregisterRoutesForSession).toHaveBeenCalledWith(errSessionId);
    const errRespondCall = mockRespond.mock.calls.find(
      ([, params]) => params.requestId === 'req-route-err',
    );
    expect(errRespondCall?.[1]).toEqual({
      requestId: 'req-route-err',
      result: {
        status: 'failure',
        message: 'The desktop could not resolve model routing for this turn.',
      },
    });
    expect(JSON.stringify(errRespondCall?.[1])).not.toContain('xyz-secret');

    // 4. owner.model.invocation returns flags only (Claude + Codex default source) and unregisters proxy route
    mockResolveAiCreditsRoutingOverride.mockResolvedValueOnce({
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'secret-never-sent' },
      modelGatewayRouted: false,
      accountProxyRouted: false,
    });
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-inv',
        deadlineAt,
        request: {
          kind: 'owner.model.invocation',
          turnRunId: 'turn-1',
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          routeSessionId: 'caller-route-2',
        },
      },
    });
    await waitForRespondId('req-inv');
    const invSessionId = mockResolveAiCreditsRoutingOverride.mock.calls[2]?.[3];
    expect(typeof invSessionId).toBe('string');
    expect(mockUnregisterRoutesForSession).toHaveBeenCalledWith(invSessionId);
    const invRespondCall = mockRespond.mock.calls.find(
      ([, params]) => params.requestId === 'req-inv',
    );
    expect(invRespondCall?.[1]).toEqual({
      requestId: 'req-inv',
      result: {
        status: 'model.invocation',
        invocation: {
          source: 'claude-managed',
          harness: 'claude',
          runtimeModel: 'claude-sonnet-4-6',
          aiCreditsRouted: true,
          modelGatewayRouted: false,
          accountProxyRouted: false,
        },
      },
    });
    expect(JSON.stringify(invRespondCall?.[1])).not.toContain('secret');

    mockResolveAiCreditsRoutingOverride.mockResolvedValueOnce(null);
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-inv-codex',
        deadlineAt,
        request: {
          kind: 'owner.model.invocation',
          turnRunId: 'turn-2',
          harness: 'codex',
          routeSessionId: 'caller-route-3',
        },
      },
    });
    await waitForRespondId('req-inv-codex');
    const codexRespondCall = mockRespond.mock.calls.find(
      ([, params]) => params.requestId === 'req-inv-codex',
    );
    expect(codexRespondCall?.[1]).toEqual({
      requestId: 'req-inv-codex',
      result: {
        status: 'model.invocation',
        invocation: {
          source: 'codex-managed',
          harness: 'codex',
          runtimeModel: '',
          aiCreditsRouted: false,
          modelGatewayRouted: false,
          accountProxyRouted: false,
        },
      },
    });

    // 5. Stream close releases all daemon wake locks while leaving in-process holders intact.
    onFrame?.({ kind: 'end' });
    expect(streamClosed).toBe(true);
    expect(activeWakeLocks.has('daemon-agent:turn-1')).toBe(false);
    expect(activeWakeLocks.has('chat:in-process-1')).toBe(true);
  });

  it('enforces the wake-lock holder cap and releases held locks on disposeDaemonPipelineOwner', async () => {
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();

    for (let i = 0; i < 256; i += 1) {
      onFrame?.({
        kind: 'item',
        item: {
          requestId: `cap-${i}`,
          deadlineAt,
          request: {
            kind: 'owner.wakeLock.acquire',
            key: `k-${i}`,
            reason: 'Active',
          },
        },
      });
    }
    await waitFor(
      () => mockRespond.mock.calls.length >= 256,
      '256 wake-lock acquires',
    );

    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'cap-overflow',
        deadlineAt,
        request: {
          kind: 'owner.wakeLock.acquire',
          key: 'k-overflow',
          reason: 'Overflow',
        },
      },
    });
    await waitForRespondId('cap-overflow');
    expect(
      mockRespond.mock.calls.find(
        ([, params]) => params.requestId === 'cap-overflow',
      )?.[1],
    ).toEqual({
      requestId: 'cap-overflow',
      result: {
        status: 'failure',
        message: 'Too many wake locks are held by the agent worker.',
      },
    });

    activeWakeLocks.add('chat:survives-dispose');
    await owner.disposeDaemonPipelineOwner();
    expect(activeWakeLocks.has('daemon-agent:k-0')).toBe(false);
    expect(activeWakeLocks.has('daemon-agent:k-255')).toBe(false);
    expect(activeWakeLocks.has('chat:survives-dispose')).toBe(true);
  });
});

import type * as QuitOwnerDaemonOwner from '../../canopy-runtime/electron-daemon-owner';
import type * as QuitOwnerCoreClient from '@canopy/core-client';
import type * as QuitOwnerProtocolCanopyCore from '@canopy/protocol/canopy-core';

describe('the owner session during a quit (CAN-6986, the quit hang)', () => {
  const { CORE_RUNTIME_CLAIM_OWNER_CODES } = jest.requireActual<
    typeof QuitOwnerProtocolCanopyCore
  >('@canopy/protocol/canopy-core');
  const DAEMON_ACCESS = '../../canopy-runtime/electron-daemon-access';
  const DAEMON_CONNECTION = '../../canopy-runtime/electron-daemon-connection';
  const DAEMON_OWNER = '../../canopy-runtime/electron-daemon-owner';
  const MOCKED = [
    'node:timers/promises',
    DAEMON_ACCESS,
    '@canopy/core-client/node',
    DAEMON_CONNECTION,
  ];

  const mockIsSpawnedDaemon = jest.fn<Promise<boolean>, [AbortSignal]>();
  const mockOwnerConnect = jest.fn<Promise<unknown>, [unknown]>();
  const mockSend = jest.fn<Promise<void>, [string]>();
  const mockClaimInstruction = jest.fn<Promise<unknown>, [string, unknown]>();
  const mockClaimOffered = jest.fn<boolean, []>();
  const mockClaimClose = jest.fn<Promise<void>, []>();
  const mockClaimBefore = jest.fn<Promise<void>, []>();
  const mockConnectClaim = jest.fn<Promise<unknown>, [unknown]>();
  const mockHost = {
    authorityId: 'authority-1',
    launch: {
      dataRootHash: 'a'.repeat(64),
      ports: { descriptor: {}, supervisor: {} },
    },
    owner: {
      isSpawnedDaemon: (signal: AbortSignal): Promise<boolean> =>
        mockIsSpawnedDaemon(signal),
      hasSpawned: (): boolean => true,
      connect: (options: unknown): Promise<unknown> =>
        mockOwnerConnect(options),
      claim: async (
        _signal: AbortSignal,
        send: (secret: string) => Promise<void>,
      ): Promise<void> => {
        await mockClaimBefore();
        await send('b'.repeat(64));
        await mockSend('b'.repeat(64));
      },
      connectClaim: (options: unknown): Promise<unknown> =>
        mockConnectClaim(options),
    },
  };
  let mockNow = 1_000_000;
  const mockSleeps: number[] = [];
  const ownerClient = { close: (): Promise<void> => Promise.resolve() };

  type ClaimCode =
    (typeof CORE_RUNTIME_CLAIM_OWNER_CODES)[keyof typeof CORE_RUNTIME_CLAIM_OWNER_CODES];

  /** The real owner module, fresh, with only its own dependencies mocked. */
  async function withOwner(
    run: (
      owner: typeof QuitOwnerDaemonOwner,
      client: typeof QuitOwnerCoreClient,
    ) => Promise<void> | void,
  ): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      const owner =
        jest.requireActual<typeof QuitOwnerDaemonOwner>(DAEMON_OWNER);
      const client = jest.requireActual<typeof QuitOwnerCoreClient>(
        '@canopy/core-client',
      );
      try {
        await run(owner, client);
      } finally {
        await owner.disposeDaemonPipelineOwner();
      }
    });
  }

  function refusal(
    client: typeof QuitOwnerCoreClient,
    code: ClaimCode,
    retry: 'never' | 'same_request',
  ): Error {
    return new client.CanopyClientError({
      kind: retry === 'never' ? 'permission_denied' : 'unavailable',
      code,
      message: 'Refused.',
      retry:
        retry === 'never'
          ? { kind: 'never' }
          : { kind: 'same_request', delayMs: 2000 },
    });
  }

  beforeEach(() => {
    jest.doMock('node:timers/promises', () => ({
      ...jest.requireActual<object>('node:timers/promises'),
      setTimeout: (ms: number): Promise<void> => {
        mockSleeps.push(ms);
        mockNow += ms;
        return Promise.resolve();
      },
    }));
    jest.doMock(DAEMON_ACCESS, () => ({
      getElectronDaemonHost: (): Promise<unknown> => Promise.resolve(mockHost),
      peekElectronDaemonHost: (): unknown => mockHost,
    }));
    jest.doMock('@canopy/core-client/node', () => ({
      ...jest.requireActual<object>('@canopy/core-client/node'),
      probeCanopyDaemon: async (options: {
        connect: (endpoint: unknown, setup: unknown) => Promise<unknown>;
      }): Promise<unknown> => ({
        kind: 'live',
        descriptor: {},
        value: await options.connect(
          { kind: 'socket', path: '/run/core.sock', auth: {} },
          { timeoutMs: 1_000, signal: new AbortController().signal },
        ),
      }),
    }));
    jest.doMock(DAEMON_CONNECTION, () => ({
      ...jest.requireActual<object>(DAEMON_CONNECTION),
      createElectronDaemonConnectionService: (options: {
        attach: (signal: AbortSignal) => Promise<unknown>;
      }): unknown => ({
        get: async (): Promise<unknown> => ({
          client: await options.attach(new AbortController().signal),
        }),
        dispose: (): Promise<void> => Promise.resolve(),
      }),
    }));
    mockSleeps.length = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
    mockIsSpawnedDaemon.mockReset();
    mockOwnerConnect.mockReset().mockResolvedValue(ownerClient);
    mockSend.mockReset().mockResolvedValue(undefined);
    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
    mockClaimOffered.mockReset().mockReturnValue(true);
    mockClaimClose.mockReset().mockResolvedValue(undefined);
    mockClaimBefore.mockReset().mockResolvedValue(undefined);
    mockConnectClaim.mockReset().mockResolvedValue({
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' &&
          name === 'core.runtime.claimOwner' &&
          mockClaimOffered(),
      },
      instruction: (name: string, params: unknown): Promise<unknown> =>
        mockClaimInstruction(name, params),
      close: (): Promise<void> => mockClaimClose(),
    });
  });

  afterEach(() => {
    for (const name of MOCKED) jest.dontMock(name);
    jest.restoreAllMocks();
  });

  it('stops a takeover already retrying when the quit begins, with no further claim', async () => {
    await withOwner(async (owner, client) => {
      mockIsSpawnedDaemon.mockResolvedValue(false);
      mockClaimInstruction.mockImplementation(() => {
        owner.beginDaemonOwnerQuit();
        return Promise.reject(
          new client.CanopyClientError({
            kind: 'unavailable',
            code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown,
            message: 'Refused.',
            retry: { kind: 'same_request', delayMs: 2000 },
          }),
        );
      });

      const error = await owner
        .getDaemonPipelineOwnerClient()
        .catch((thrown: unknown) => thrown);
      expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
      expect(mockClaimInstruction).toHaveBeenCalledTimes(1);
      expect(mockOwnerConnect).not.toHaveBeenCalled();
    });
  });

  it('sends no claim when the quit begins while the claim reads its descriptor', async () => {
    await withOwner(async (owner) => {
      mockIsSpawnedDaemon.mockResolvedValue(false);
      mockClaimBefore.mockImplementation(() => {
        owner.beginDaemonOwnerQuit();
        return Promise.resolve();
      });

      const error = await owner
        .getDaemonPipelineOwnerClient()
        .catch((thrown: unknown) => thrown);
      expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
      expect(mockClaimInstruction).not.toHaveBeenCalled();
      expect(mockOwnerConnect).not.toHaveBeenCalled();
    });
  });

  it('runs each quit hook once, when the quit begins', async () => {
    await withOwner((owner) => {
      const hook = jest.fn();
      owner.onDaemonOwnerQuit(hook);
      expect(hook).not.toHaveBeenCalled();
      expect(owner.isDaemonOwnerQuitting()).toBe(false);
      owner.beginDaemonOwnerQuit();
      owner.beginDaemonOwnerQuit();
      expect(hook).toHaveBeenCalledTimes(1);
      expect(owner.isDaemonOwnerQuitting()).toBe(true);
      const late = jest.fn();
      owner.onDaemonOwnerQuit(late);
      expect(late).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses at once, without a takeover, a daemon it did not spawn whose owner is unknown', async () => {
    await withOwner(async (owner, client) => {
      owner.beginDaemonOwnerQuit();
      mockIsSpawnedDaemon.mockResolvedValue(false);
      mockClaimInstruction.mockRejectedValue(
        refusal(
          client,
          CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown,
          'same_request',
        ),
      );

      const error = await owner
        .getDaemonPipelineOwnerClient()
        .catch((thrown: unknown) => thrown);
      expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
      expect(mockConnectClaim).not.toHaveBeenCalled();
      expect(mockClaimInstruction).not.toHaveBeenCalled();
      expect(mockSleeps).toEqual([]);
      expect(mockOwnerConnect).not.toHaveBeenCalled();
    });
  });

  it('still attaches to the daemon it spawned', async () => {
    await withOwner(async (owner) => {
      owner.beginDaemonOwnerQuit();
      mockIsSpawnedDaemon.mockResolvedValue(true);

      await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
        ownerClient,
      );
      expect(mockConnectClaim).not.toHaveBeenCalled();
    });
  });
});

import type * as RecoveryRegistry from '../usage-limited-chats-registry';
import type * as RecoverySettlement from '../persisted-chat-settle';

describe('CAN-9909 8a-5 startup recovery', () => {
  it('derives an interrupted turn from persisted state without a shutdown event', async () => {
    const registry = jest.requireActual<typeof RecoveryRegistry>(
      '../usage-limited-chats-registry',
    );
    const { buildPersistedTurnSettlement } = jest.requireActual<
      typeof RecoverySettlement
    >('../persisted-chat-settle');
    const runtime = {
      status: 'streaming' as const,
      activeTurn: { userMessageId: 'last-input', startedAt: 10 },
      queuedMessageIds: [],
    };
    const target = {
      projectId: PERSONAL,
      worktreeId: 'tree',
      chatId: 'lost-host',
    };
    const settlement = await buildPersistedTurnSettlement(
      target.chatId,
      [],
      runtime,
      100,
      [],
      undefined,
      {
        terminalActive: false,
        pendingQuestion: false,
        hasShutdownRecord: () => Promise.resolve(false),
      },
    );
    expect(settlement.outcome).toBe('interrupted');
    await registry.recordInterruptedChats([
      {
        ...target,
        provider: 'claude',
        detectedAt: 100,
        resumeReason: 'app_shutdown',
        interruptedUserMessageId: runtime.activeTurn.userMessageId,
        turnStartedAt: runtime.activeTurn.startedAt,
        workspaceName: '',
        chatTitle: 'Recovered',
      },
    ]);
    expect(await registry.readUsageLimitedChats()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...target,
          interruptedUserMessageId: 'last-input',
          resumeReason: 'app_shutdown',
        }),
      ]),
    );
  });
});

describe('CAN-9909 8a-5 desktop owner writers', () => {
  it('resolves display snapshots locally and dispatches each reduced event once', async () => {
    const usage = jest.fn(),
      mark = jest.fn(),
      recordSessionDiagnostic = jest.fn(),
      flushWorktreeNow = jest.fn(),
      ended = jest.fn(),
      retry = jest.fn();
    const bindings: Record<string, object> = {
      '../usage-limited-chats-registry': { recordUsageLimitedChat: usage },
      '../resolve-workspace-display-name': {
        resolveWorkspaceRecordingSnapshot: () =>
          Promise.resolve({
            name: 'Local workspace',
          }),
      },
      '../../agent-runs/turn-worker-host': {
        servedTurnRunIdForChat: () => 'run',
        servedTurnRun: () => ({ turnId: 'message' }),
      },
      '../chat-tabs-reader': {
        readChatTabsFile: () =>
          Promise.resolve({
            tabs: [
              {
                id: 'chat',
                title: 'Local tab',
                lastAcceptedUserMessageId: 'message',
                messages: [{ role: 'user', id: 'message' }],
              },
            ],
          }),
      },
      '../transient-error-retry-service': {
        noteChatSessionEvent: retry,
      },
      '../session-ended-background-tasks': {
        emitSessionEndedBackgroundTaskNotification: ended,
      },
      '../../services/attention-tracker': {
        getAttentionTracker: () => ({ mark }),
      },
      '../../services/telemetry-sync-service': {
        getTelemetrySyncService: () => ({ flushWorktreeNow }),
      },
      '../../observability/ingest': {
        getExecutionObservabilityIngest: () => ({ recordSessionDiagnostic }),
      },
      '@canopy/core-runtime/node/agent/session': {
        buildChatSessionKey: () => 'key',
        getLiveBackgroundTasksForChat: () => [{ taskId: 'task' }],
      },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [path, value] of Object.entries(bindings))
          jest.doMock(path, () => value);
        const { writeDaemonSessionEvent: write } =
          await import('../../canopy-runtime/daemon-agent-session-events');
        const scope = {
          workspaceId: PERSONAL,
          worktreeId: 'tree',
          chatId: 'chat',
          turnRunId: 'run',
        };
        await write({
          kind: 'usageLimited',
          scope,
          provider: 'claude',
          limit: 'session',
          resetAtMs: 1000,
        });
        await write({ kind: 'attention', scope, reason: 'error' });
        await write({
          kind: 'diagnostic',
          scope,
          code: 'claude_binding_limit',
          severity: 'error',
          count: 3,
        });
        await write({
          kind: 'sessionEnded',
          scope,
          reason: 'failed',
          flushTelemetry: true,
        });
        await write({
          kind: 'transientRetry',
          turnId: 'message',
          scope,
          attempt: 1,
          retryAfterMs: null,
          verdict: 'retryable',
          errorClass: 'provider_temporarily_unavailable',
        });
      });
      for (const sink of [
        usage,
        mark,
        recordSessionDiagnostic,
        flushWorktreeNow,
        ended,
      ])
        expect(sink).toHaveBeenCalledTimes(1);
      // CAN-9908: the daemon's own scheduler reads its turns' retry signals.
      expect(retry).not.toHaveBeenCalled();
      expect(usage).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: PERSONAL,
          workspaceName: 'Local workspace',
          chatTitle: 'Local tab',
          resetsAt: 1000,
        }),
      );
      expect(mark).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'blocked', reason: 'error' }),
      );
      expect(recordSessionDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'chat_event_dropped',
          severity: 'error',
          count: 3,
        }),
      );
      expect(flushWorktreeNow).toHaveBeenCalledWith(PERSONAL, 'tree');
    } finally {
      for (const path of Object.keys(bindings)) jest.dontMock(path);
    }
  });
});

describe('CAN-9909 8a-5 writer failure isolation', () => {
  it('continues past a failed writer and acknowledges the batch without logging payloads', async () => {
    const warn = jest.fn();
    const mark = jest.fn().mockImplementationOnce(() => {
      throw new Error('private payload');
    });
    const close = jest.fn();
    const controller = new AbortController();
    const scope = {
      workspaceId: PERSONAL,
      worktreeId: 'tree',
      chatId: 'chat',
      turnRunId: 'run',
    };
    const openStream = jest
      .fn()
      .mockResolvedValueOnce({
        close,
        frames: [
          ...[1, 2].map((seq) => ({
            kind: 'item',
            item: { seq, event: { kind: 'attention', scope, reason: 'error' } },
          })),
          { kind: 'end', outcome: 'completed' },
        ],
      })
      .mockResolvedValueOnce({
        close,
        frames: [{ kind: 'end', outcome: 'cancelled' }],
      });
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../main-process-logging', () => ({
          logMainProcessWarn: warn,
        }));
        jest.doMock('../../services/attention-tracker', () => ({
          getAttentionTracker: (): { mark: typeof mark } => ({ mark }),
        }));
        const { subscribeDaemonSessionEvents } =
          await import('../../canopy-runtime/daemon-agent-session-events');
        await Reflect.apply(subscribeDaemonSessionEvents, undefined, [
          {
            identity: { daemonEpoch: 'epoch' },
            signal: controller.signal,
            openStream,
          },
          controller.signal,
        ]);
        for (const daemonEpoch of ['epoch', 'restarted']) {
          openStream.mockResolvedValueOnce({
            close,
            frames: [
              {
                kind: 'item',
                item: {
                  seq: 1,
                  event: { kind: 'attention', scope, reason: 'error' },
                },
              },
              { kind: 'end', outcome: 'cancelled' },
            ],
          });
          await Reflect.apply(subscribeDaemonSessionEvents, undefined, [
            {
              identity: { daemonEpoch },
              signal: controller.signal,
              openStream,
            },
            controller.signal,
          ]);
        }
      });
      expect(mark).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private payload');
      expect(openStream).toHaveBeenNthCalledWith(
        2,
        'worker.agent.session.events',
        { ack: 2 },
      );
      expect(openStream).toHaveBeenNthCalledWith(
        3,
        'worker.agent.session.events',
        { ack: 2 },
      );
      expect(openStream).toHaveBeenNthCalledWith(
        4,
        'worker.agent.session.events',
        { ack: undefined },
      );
      expect(close).toHaveBeenCalledTimes(4);
    } finally {
      jest.dontMock('../main-process-logging');
      jest.dontMock('../../services/attention-tracker');
    }
  });
});

describe('CAN-9909 8a-5 retry ownership', () => {
  it("never feeds main's scheduler a daemon turn's retry signal: the daemon schedules its own (CAN-9908)", async () => {
    const retry = jest.fn();
    const readChatTabsFile = jest.fn();
    const scope = {
      workspaceId: PERSONAL,
      worktreeId: 'tree',
      chatId: 'chat',
      turnRunId: 'run-A',
    };
    const bindings: Record<string, object> = {
      '../transient-error-retry-service': { noteChatSessionEvent: retry },
      '../chat-tabs-reader': { readChatTabsFile },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [path, value] of Object.entries(bindings))
          jest.doMock(path, () => value);
        const { writeDaemonSessionEvent: write } =
          await import('../../canopy-runtime/daemon-agent-session-events');
        for (const errorClass of [
          'provider_temporarily_unavailable',
          'activity',
          'completed',
        ] as const)
          await write({
            kind: 'transientRetry',
            scope,
            turnId: 'message-A',
            verdict: 'retryable',
            attempt: 1,
            retryAfterMs: null,
            errorClass,
          });
      });
      expect(retry).not.toHaveBeenCalled();
      // Nor does main read the daemon's chat for it.
      expect(readChatTabsFile).not.toHaveBeenCalled();
    } finally {
      for (const path of Object.keys(bindings)) jest.dontMock(path);
    }
  });
});

// CAN-9908: the 8a-5 preceding failure evidence cases drive the daemon's own
// retry scheduler now (core-daemon chat-host-sessions-suite.ts).

describe('cowork empty-entry reuse panel-layout verification (CAN-9905)', () => {
  it('skips reusing candidates whose panel-layout.json is oversized, corrupt, or a symlink, and reuses only confirmed absent or uncustomized layouts', async () => {
    const { mkdir, symlink, writeFile } = await import('node:fs/promises');
    const { getWorktreeDataDir } = await import('../paths');
    const { CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES } =
      await import('@canopy/protocol/canopy-core');

    const wsOversized = 'cowork-reuse-oversized';
    const wsCorrupt = 'cowork-reuse-corrupt';
    const wsSymlink = 'cowork-reuse-symlink';
    const wsDeep = 'cowork-reuse-deep';
    const wsLiteralNull = 'cowork-reuse-null';
    const wsAbsent = 'cowork-reuse-absent';
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map([
        [PERSONAL, 'cowork'],
        [wsOversized, 'cowork'],
        [wsCorrupt, 'cowork'],
        [wsSymlink, 'cowork'],
        [wsDeep, 'cowork'],
        [wsLiteralNull, 'cowork'],
        [wsAbsent, 'cowork'],
      ]),
      new Map([
        [PERSONAL, null],
        [wsOversized, null],
        [wsCorrupt, null],
        [wsSymlink, null],
        [wsDeep, null],
        [wsLiteralNull, null],
        [wsAbsent, null],
      ]),
      { completeIndex: true },
    );

    // 1) Oversized panel-layout.json (>4 MiB) must NOT be treated as absent/reusable.
    const firstOversized = await createWorkEntry(wsOversized);
    const oversizedDir = getWorktreeDataDir(
      wsOversized,
      firstOversized.entry.id,
    );
    await mkdir(oversizedDir, { recursive: true });
    await writeFile(
      join(oversizedDir, 'panel-layout.json'),
      JSON.stringify({
        pad: 'a'.repeat(CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES + 64),
      }),
      'utf8',
    );
    const secondOversized = await createWorkEntry(wsOversized);
    expect(secondOversized.entry.id).not.toBe(firstOversized.entry.id);

    // 2) Corrupt JSON panel-layout.json must NOT be treated as absent/reusable.
    const firstCorrupt = await createWorkEntry(wsCorrupt);
    const corruptDir = getWorktreeDataDir(wsCorrupt, firstCorrupt.entry.id);
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, 'panel-layout.json'), '{bad-json', 'utf8');
    const secondCorrupt = await createWorkEntry(wsCorrupt);
    expect(secondCorrupt.entry.id).not.toBe(firstCorrupt.entry.id);

    // 3) Symlinked panel-layout.json (confinement failure) must NOT be reused.
    const firstSymlink = await createWorkEntry(wsSymlink);
    const symlinkDir = getWorktreeDataDir(wsSymlink, firstSymlink.entry.id);
    await mkdir(symlinkDir, { recursive: true });
    const outsideTarget = join(dataRoot, '..', 'outside-panel-layout.json');
    await writeFile(
      outsideTarget,
      JSON.stringify({ hasUserChanges: false }),
      'utf8',
    );
    await symlink(outsideTarget, join(symlinkDir, 'panel-layout.json'));
    const secondSymlink = await createWorkEntry(wsSymlink);
    expect(secondSymlink.entry.id).not.toBe(firstSymlink.entry.id);

    // 4) Over-depth (>64) JSON panel-layout.json must fail CorePanelLayoutWorktreeRawSchema offline and skip reuse.
    const firstDeep = await createWorkEntry(wsDeep);
    const deepDir = getWorktreeDataDir(wsDeep, firstDeep.entry.id);
    await mkdir(deepDir, { recursive: true });
    let deep: unknown = { leaf: true };
    for (let i = 0; i < 70; i += 1) deep = { child: deep };
    await writeFile(
      join(deepDir, 'panel-layout.json'),
      JSON.stringify(deep),
      'utf8',
    );
    const secondDeep = await createWorkEntry(wsDeep);
    expect(secondDeep.entry.id).not.toBe(firstDeep.entry.id);

    // 5) Literal JSON `null` is a present file, NOT confirmed absence, so reuse must skip it.
    const firstNull = await createWorkEntry(wsLiteralNull);
    const nullDir = getWorktreeDataDir(wsLiteralNull, firstNull.entry.id);
    await mkdir(nullDir, { recursive: true });
    await writeFile(join(nullDir, 'panel-layout.json'), 'null', 'utf8');
    const secondNull = await createWorkEntry(wsLiteralNull);
    expect(secondNull.entry.id).not.toBe(firstNull.entry.id);

    // 6) Confirmed absent panel-layout.json (ENOENT) IS eligible for reuse unless skipEmptyEntryReuse is set.
    const firstAbsent = await createWorkEntry(wsAbsent);
    const secondAbsent = await createWorkEntry(wsAbsent);
    expect(secondAbsent.entry.id).toBe(firstAbsent.entry.id);
    const forcedFresh = await createWorkEntry(wsAbsent, {
      skipEmptyEntryReuse: true,
    });
    expect(forcedFresh.entry.id).not.toBe(firstAbsent.entry.id);
  });
});

registerWorkEntryLifecycleDaemonRouteSuite();
registerPersonalUpgradeConversionDaemonRouteSuite();
registerWorkspaceBoundCreateRouteSuite();
