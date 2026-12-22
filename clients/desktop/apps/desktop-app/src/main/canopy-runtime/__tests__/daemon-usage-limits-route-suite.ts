import type { CanopyOperationError as CanopyOperationErrorType } from '@canopy/core-runtime/runtime/errors';
import type { createWorkerAgentUsageLimitsModule as CreateWorkerAgentUsageLimitsModuleFn } from '@canopy/core-runtime/node/agent/providers';
import {
  USAGE_LIMITS_MAX_ACCOUNTS,
  type UsageLimitsSnapshot,
} from '@canopy/protocol/provider-usage';
import type * as UsageLimitsRouteModule from '../../agent-providers/daemon-usage-limits-route';
import type * as ProviderUsageLimitsIpcModule from '../../ipc/provider-usage-limits';

function makeUsageLimitsSnapshot(
  label: string,
  snapshotAt = '2026-12-19T20:00:00.000Z',
): UsageLimitsSnapshot {
  return {
    schemaVersion: 1,
    snapshotAt,
    accounts: [
      {
        accountId: 'account-1',
        provider: 'claude',
        source: 'native',
        label,
        planLabel: 'Claude Max 20x',
        authState: 'authenticated',
        inventoryObservedAt: '2026-12-19T19:59:00.000Z',
        usageObservedAt: '2026-12-19T19:59:30.000Z',
        usageSource: 'live',
        usageState: 'reported',
        limits: [
          {
            id: 'five-hour',
            label: '5-hour window',
            windows: [
              {
                kind: 'primary',
                usedPercent: 30,
                resetsAt: '2026-12-19T23:00:00.000Z',
                windowDurationMs: 18_000_000,
              },
            ],
          },
        ],
      },
    ],
    sources: [
      {
        source: 'native',
        state: 'observed',
        observedAt: '2026-12-19T19:59:30.000Z',
      },
      {
        source: 'account_proxy',
        state: 'not_configured',
        observedAt: null,
      },
      {
        source: 'opencode',
        state: 'not_configured',
        observedAt: null,
      },
    ],
    completeness: 'complete',
  };
}

function makeUnobservedSnapshot(
  snapshotAt = '2026-12-19T20:00:00.000Z',
): UsageLimitsSnapshot {
  return {
    schemaVersion: 1,
    snapshotAt,
    accounts: [],
    sources: [
      { source: 'native', state: 'not_observed', observedAt: null },
      { source: 'account_proxy', state: 'not_configured', observedAt: null },
      { source: 'opencode', state: 'not_configured', observedAt: null },
    ],
    completeness: 'partial',
  };
}

export function registerUsageLimitsDaemonRouteSuite(): void {
  describe('provider-usage:limits-get (worker.agent.usageLimits.get) on core-daemon (CAN-9909)', () => {
    let mockPlatform = 'darwin';
    let mockLatched = false;
    let mockIsSameRoot = true;
    const mockGet = jest.fn<Promise<unknown>, [unknown]>();
    const mockGetFilesContext = jest.fn();
    const mockSetConsumerEnabled = jest.fn();
    const mockNoteFallback = jest.fn();
    const mockAdoptOwner = jest.fn();
    let reconnectListeners = new Set<() => void>();
    let usageListeners = new Set<(event: { type: string }) => void>();
    let codexAccountListeners = new Set<() => void>();
    let proxyInventoryListeners = new Set<() => void>();
    let proxyPrefListeners = new Set<() => void>();
    let aiCreditsListeners = new Set<() => void>();
    let peekedObservability: {
      subscribe: (listener: (event: { type: string }) => void) => () => void;
      onCodexAccountUpdated: (listener: () => void) => () => void;
      getUsageOverview: () => unknown;
      getAccountProxyUsage: () => undefined;
    } | null = null;
    const mockGetObservabilityService = jest.fn(() => {
      throw new Error(
        'passive usage-limits route must never instantiate observability',
      );
    });
    const ipcHandlers = new Map<
      string,
      (event: unknown, ...args: unknown[]) => unknown
    >();
    let route: typeof UsageLimitsRouteModule;
    let ipcModule: typeof ProviderUsageLimitsIpcModule;
    let createModule: typeof CreateWorkerAgentUsageLimitsModuleFn;
    let OpError: typeof CanopyOperationErrorType;
    let currentPassiveSnapshot: UsageLimitsSnapshot | null = null;

    const fakeDaemon = (): {
      client: {
        manifest: { has: jest.Mock };
        query: jest.Mock;
        instruction: jest.Mock;
        signal: AbortSignal;
      };
      query: jest.Mock;
      instruction: jest.Mock;
      afterNextQuery: (callback: () => void) => void;
      restart: () => void;
    } => {
      let mod = createModule({
        authorityId: 'local-auth',
      });
      let onNextQuery: (() => void) | undefined;
      const offered = new Set([
        'worker.agent.usageLimits.get',
        'worker.agent.usageLimits.snapshot.publish',
      ]);
      const ctx = {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:usage-limits',
          authorityId: 'local-auth',
          interfaceKind: 'desktop' as const,
          grants: [
            'worker.agent.usage.read',
            'worker.agent.usageLimits.publish',
          ],
        },
        metadata: {},
        signal: new AbortController().signal,
        requestId: 'req-1',
      };
      const query = jest.fn(async (name: string, params: unknown) => {
        const handler = (
          mod.handlers.queries as Record<
            string,
            (p: unknown, c: typeof ctx) => Promise<unknown>
          >
        )[name];
        if (!handler) throw new Error(`unexpected query ${name}`);
        const result = await handler(params, ctx);
        const hook = onNextQuery;
        onNextQuery = undefined;
        hook?.();
        return result;
      });
      const instruction = jest.fn(async (name: string, params: unknown) => {
        const handler = (
          mod.handlers.instructions as Record<
            string,
            (p: unknown, c: typeof ctx) => Promise<unknown>
          >
        )[name];
        if (!handler) throw new Error(`unexpected instruction ${name}`);
        return handler(params, ctx);
      });
      return {
        client: {
          manifest: {
            has: jest.fn((_kind: string, op: string) => offered.has(op)),
          },
          query,
          instruction,
          signal: new AbortController().signal,
        },
        query,
        instruction,
        afterNextQuery: (callback: () => void): void => {
          onNextQuery = callback;
        },
        restart: (): void => {
          mod = createModule({
            authorityId: 'local-auth',
          });
        },
      };
    };

    afterEach(() => {
      jest.resetModules();
    });

    beforeEach(async () => {
      jest.resetModules();
      mockPlatform = 'darwin';
      mockLatched = false;
      mockIsSameRoot = true;
      mockGet.mockReset();
      mockGetFilesContext.mockReset().mockResolvedValue({
        authorityId: 'local-auth',
        canonicalDataRoot: '/data',
      });
      mockSetConsumerEnabled.mockReset();
      mockNoteFallback.mockReset();
      mockAdoptOwner.mockReset().mockResolvedValue(undefined);
      mockGetObservabilityService.mockClear();
      reconnectListeners = new Set();
      usageListeners = new Set();
      codexAccountListeners = new Set();
      proxyInventoryListeners = new Set();
      proxyPrefListeners = new Set();
      aiCreditsListeners = new Set();
      peekedObservability = null;
      currentPassiveSnapshot = makeUsageLimitsSnapshot('first@example.com');
      ipcHandlers.clear();

      jest.doMock('@canopy/core-platform', () => ({
        hostPlatformOperatingSystem: (): string => mockPlatform,
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonConnections: (): { get: typeof mockGet } => ({
          get: mockGet,
        }),
        getElectronDaemonFilesContext: mockGetFilesContext,
        isAdmittedAnotherBuildDaemon: (): boolean => false,
        onElectronDaemonLeaseActive: (listener: () => void): (() => void) => {
          reconnectListeners.add(listener);
          return (): void => {
            reconnectListeners.delete(listener);
          };
        },
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: typeof mockSetConsumerEnabled;
          noteFallback: typeof mockNoteFallback;
        } => ({
          isLatched: (): boolean => mockLatched,
          setConsumerEnabled: mockSetConsumerEnabled,
          noteFallback: mockNoteFallback,
        }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-owner', () => ({
        getDaemonOwnerSession: mockAdoptOwner,
      }));
      jest.doMock('../../lib/paths', () => ({
        getDataDir: (): string => '/data',
        isSameDataRoot: (): Promise<boolean> => Promise.resolve(mockIsSameRoot),
      }));
      jest.doMock('../../observability', () => ({
        peekObservabilityService: (): typeof peekedObservability =>
          peekedObservability,
        getObservabilityService: mockGetObservabilityService,
      }));
      jest.doMock('../../account-proxy/service', () => ({
        onAccountProxyInventoryChanged: (
          listener: () => void,
        ): (() => void) => {
          proxyInventoryListeners.add(listener);
          return (): void => {
            proxyInventoryListeners.delete(listener);
          };
        },
        getAccountProxyUsageProjectionInventory: (): {
          state: 'not_configured';
          observedAt: null;
          accounts: [];
        } => ({
          state: 'not_configured',
          observedAt: null,
          accounts: [],
        }),
      }));
      jest.doMock('../../account-proxy/preference-commits', () => ({
        onAccountProxyPreferencesCommitted: (
          listener: () => void,
        ): (() => void) => {
          proxyPrefListeners.add(listener);
          return (): void => {
            proxyPrefListeners.delete(listener);
          };
        },
      }));
      jest.doMock('../../agents/ai-credits-routing', () => ({
        subscribeAiCreditsRoutingModeChanges: (
          listener: () => void,
        ): (() => void) => {
          aiCreditsListeners.add(listener);
          return (): void => {
            aiCreditsListeners.delete(listener);
          };
        },
      }));
      jest.doMock('../../agent-providers/desktop-usage-limits-host', () => ({
        createDesktopUsageLimitsHost: (): {
          authorityId: string;
          targetId: string;
          get: () => UsageLimitsSnapshot | null;
        } => ({
          authorityId: 'local-desktop-authority',
          targetId: 'in_process_worker',
          get: (): UsageLimitsSnapshot | null => currentPassiveSnapshot,
        }),
      }));
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (
          channel: string,
          handler: (event: unknown, ...args: unknown[]) => unknown,
        ): void => {
          ipcHandlers.set(channel, handler);
        },
      }));

      ({ createWorkerAgentUsageLimitsModule: createModule } =
        await import('@canopy/core-runtime/node/agent/providers'));
      ({ CanopyOperationError: OpError } =
        await import('@canopy/core-runtime/runtime/errors'));
      route = await import('../../agent-providers/daemon-usage-limits-route');
      ipcModule = await import('../../ipc/provider-usage-limits');
    });

    it('enables core-daemon selection on darwin, linux, and win32', () => {
      expect(route.DAEMON_USAGE_LIMITS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it.each(['darwin', 'linux', 'win32'])(
      'routes provider-usage:limits-get through worker.agent.usageLimits.get on %s, deduping unchanged publishes and never calling getObservabilityService',
      async (os) => {
        mockPlatform = os;
        expect(route.selectDaemonUsageLimits()).toBe(true);
        const daemon = fakeDaemon();
        mockGet.mockResolvedValue({ client: daemon.client });
        const resolveCaller = jest.fn();
        ipcModule.registerProviderUsageLimitsHandlers({ resolveCaller });
        const handler = ipcHandlers.get('provider-usage:limits-get');
        if (!handler)
          throw new Error('provider-usage:limits-get not registered');

        // Rejects malformed payloads before touching the daemon.
        await expect(handler({})).rejects.toMatchObject({
          payload: { kind: 'invalid_argument' },
        });
        await expect(handler({}, { extra: true })).rejects.toMatchObject({
          payload: { kind: 'invalid_argument' },
        });
        expect(resolveCaller).not.toHaveBeenCalled();

        const first = makeUsageLimitsSnapshot(
          'first@example.com',
          '2026-12-19T20:00:00.000Z',
        );
        currentPassiveSnapshot = first;
        await expect(handler({ sender: 'win-1' }, {})).resolves.toEqual(first);
        expect(resolveCaller).toHaveBeenCalledTimes(1);
        expect(mockGetObservabilityService).not.toHaveBeenCalled();
        expect(mockGet.mock.calls[0]?.[0]).toEqual({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:usage-limits',
          authorityId: 'local-auth',
          interfaceKind: 'desktop',
          grants: [
            'worker.agent.usage.read',
            'worker.agent.usageLimits.publish',
          ],
        });
        expect(daemon.instruction).toHaveBeenCalledTimes(1);
        expect(daemon.query).toHaveBeenCalledWith(
          'worker.agent.usageLimits.get',
          { scope: {} },
          expect.anything(),
        );

        // Unchanged facts with a newer snapshotAt skip republishing and
        // preserve the fresh snapshotAt.
        const fresher = makeUsageLimitsSnapshot(
          'first@example.com',
          '2026-12-19T20:00:05.000Z',
        );
        currentPassiveSnapshot = fresher;
        await expect(handler({ sender: 'win-1' }, {})).resolves.toEqual(
          fresher,
        );
        expect(daemon.instruction).toHaveBeenCalledTimes(1);
      },
    );

    it('fences concurrent account changes, recovers once from a daemon restart, surfaces unobserved/over-limit refusals, and never falls back in process on outage', async () => {
      const daemon = fakeDaemon();
      mockGet.mockResolvedValue({ client: daemon.client });
      peekedObservability = {
        subscribe: (listener) => {
          usageListeners.add(listener);
          return (): void => {
            usageListeners.delete(listener);
          };
        },
        onCodexAccountUpdated: (listener) => {
          codexAccountListeners.add(listener);
          return (): void => {
            codexAccountListeners.delete(listener);
          };
        },
        getUsageOverview: (): null => null,
        getAccountProxyUsage: (): undefined => undefined,
      };
      const limitsRoute = route.getUsageLimitsDaemonRoute();
      try {
        // Account change mid-query invalidates and re-reads the new account.
        currentPassiveSnapshot = makeUsageLimitsSnapshot('first@example.com');
        daemon.afterNextQuery(() => {
          currentPassiveSnapshot =
            makeUsageLimitsSnapshot('second@example.com');
          for (const listener of proxyInventoryListeners) listener();
        });
        const loaded = await limitsRoute.get();
        expect(JSON.stringify(loaded)).toContain('second@example.com');
        expect(JSON.stringify(loaded)).not.toContain('first@example.com');

        // Daemon restart loses the in-memory snapshot; main republishes once.
        daemon.restart();
        const publishesBefore = daemon.instruction.mock.calls.length;
        const reloaded = await limitsRoute.get();
        expect(JSON.stringify(reloaded)).toContain('second@example.com');
        expect(daemon.instruction.mock.calls.length).toBe(publishesBefore + 1);

        // Unobserved passive cache publishes absent and answers unavailable
        // (retry: never) without retrying endlessly.
        currentPassiveSnapshot = makeUnobservedSnapshot();
        for (const listener of usageListeners) listener({ type: 'usage' });
        await expect(limitsRoute.get()).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'never' } },
        });

        // Over-limit snapshot (>1000 accounts) publishes absent and throws
        // resource_exhausted.
        const [templateAccount] = makeUsageLimitsSnapshot('acct').accounts;
        if (!templateAccount) throw new Error('missing template account');
        currentPassiveSnapshot = {
          ...makeUsageLimitsSnapshot('acct'),
          accounts: Array.from(
            { length: USAGE_LIMITS_MAX_ACCOUNTS + 1 },
            (_, idx) => ({
              ...templateAccount,
              accountId: `account-${idx + 1}`,
            }),
          ),
        };
        for (const listener of codexAccountListeners) listener();
        await expect(limitsRoute.get()).rejects.toMatchObject({
          payload: { kind: 'resource_exhausted', retry: { kind: 'never' } },
        });

        // Latched daemon refuses typed retryable unavailable; no in-process read.
        currentPassiveSnapshot = makeUsageLimitsSnapshot('third@example.com');
        for (const listener of usageListeners) listener({ type: 'usage' });
        mockLatched = true;
        await expect(limitsRoute.get()).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            retry: { kind: 'same_request' },
          },
        });
        expect(
          await limitsRoute.get().catch((error: unknown) => error),
        ).toBeInstanceOf(OpError);
      } finally {
        limitsRoute.dispose();
      }
    });
  });
}
