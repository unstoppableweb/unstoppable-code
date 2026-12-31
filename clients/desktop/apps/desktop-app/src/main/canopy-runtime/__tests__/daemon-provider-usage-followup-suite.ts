/**
 * CAN-9909 provider-usage follow-up golden suite: pins monotonic fencing for
 * Codex account transitions and cutovers through the real ObservabilityService,
 * ordered AI Credits routing cache updates without stale overwrites,
 * synchronous foreign preference adoption with outbox overlay, proxy
 * connection/routing commit fencing on load, refresh, disconnect and route
 * lookup, and abortable source-read timeout recovery.
 */
import type * as ObservabilityServiceModule from '../../observability/service';
import type * as ProviderAuthStateModule from '../../auth/provider-auth-state';
import type * as AccountProxyPreferenceCommitsModule from '../../account-proxy/preference-commits';
import type * as AiCreditsRoutingModule from '../../agents/ai-credits-routing';
import type * as ProviderUsageRefreshModule from '../../agent-providers/provider-usage-refresh';
import type * as ProviderUsageRouteModule from '../../agent-providers/daemon-provider-usage-route';
import type * as PreferencesDaemonClientModule from '../preferences-daemon-client';
import type * as PreferenceOutboxModule from '../../lib/preference-outbox';
import type * as AccountProxyDesktopModule from '@canopy/core-runtime/node/account-proxy/desktop';
import type * as CoreRuntimeModule from '@canopy/core-runtime';
import type * as PreferencesDomainModule from '@canopy/core-runtime/node/preferences/domain';
import type * as CorePlatformModule from '@canopy/core-platform';
import type * as CoreClientOutcomeModule from '@canopy/core-client/outcome';
import type * as CoreRuntimeStorageModule from '@canopy/core-runtime/storage';
import type * as GatewayProxyModule from '@canopy/core-runtime/node/model-broker/gateway-proxy';
import type * as ClientKeyModule from '../../account-proxy/client-key';
import type { ConfigDocumentGetResult } from '@canopy/protocol/canopy-core/core';
import type { RemoteControlProviderUsageProjection } from '@canopy/protocol/remote-control/shell';
import type {
  AccountProxyAccount,
  AccountProxyStatus,
} from '@canopy/desktop-shared/types/account-proxy';
import type {
  AgentUsageOverview,
  AiCreditsRoutingMode,
  PreferencesData,
} from '@canopy/desktop-shared/types';

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeProxyAccount(
  label: string,
  authIndex = 'p1',
): AccountProxyAccount {
  return {
    authIndex,
    provider: 'codex',
    label,
    source: 'sign-in',
    fileName: `codex-${authIndex}.json`,
    planType: null,
    status: 'active',
    statusMessage: null,
    availableAt: null,
    limits: [],
  };
}

function makeProxyStatus(options: {
  readonly routeCodex: boolean;
  readonly accounts?: readonly AccountProxyAccount[];
  readonly connectionId?: string | null;
}): AccountProxyStatus {
  const connectionId =
    options.connectionId === undefined ? 'conn-1' : options.connectionId;
  return {
    available: true,
    connection:
      connectionId === null
        ? null
        : {
            id: connectionId,
            kind: 'server',
            url: 'https://proxy.example.test',
          },
    state: connectionId === null ? 'not-configured' : 'connected',
    error: null,
    version: null,
    routing: null,
    refreshedAt: Date.now(),
    accounts: options.accounts ? [...options.accounts] : [],
    keepChatOnOneAccount: true,
    routeClaude: false,
    routeCodex: options.routeCodex,
    local: {
      phase: 'stopped',
      version: null,
      install: null,
      port: null,
      startWithApp: false,
      message: null,
    },
    signIn: null,
  };
}

export function registerDaemonProviderUsageFollowupSuite(): void {
  describe('provider usage monotonic fencing and timeout recovery (CAN-9909 follow-up)', () => {
    it('keeps a failed Codex cutover fenced against late in-flight usage reads (success and rate-limit error) and withholds desktop current usage until a newer confirmed cutover', async () => {
      const { ObservabilityService } =
        await import('../../observability/service');
      const { beginCodexAccountCutover } =
        await import('../../auth/codex-account-transition');

      let accountReadHandler: () => Promise<unknown> = () =>
        Promise.resolve({
          account: {
            type: 'chatgpt',
            email: 'old@example.com',
            planType: 'plus',
          },
          requiresOpenaiAuth: false,
        });
      let rateLimitsReadHandler: () => Promise<unknown> = () =>
        Promise.resolve({
          rateLimits: {
            limitId: 'codex',
            primary: { usedPercent: 35, windowDurationMins: 300 },
          },
        });
      const requestMock = jest.fn(async (method: string): Promise<unknown> => {
        if (method === 'account/read') return accountReadHandler();
        if (method === 'account/rateLimits/read')
          return rateLimitsReadHandler();
        throw new Error(`unexpected method: ${method}`);
      });

      const noop = (): unknown =>
        new Proxy(() => undefined, {
          get: (_target, key) => (key === 'then' ? undefined : noop()),
          apply: () => noop(),
        });
      const given = new Map<string | symbol, unknown>([
        [
          'codexAdmin',
          (): Record<string, unknown> => ({
            request: requestMock,
            onAccountUpdated: (): (() => void) => () => undefined,
            onRateLimitsUpdated: (): (() => void) => () => undefined,
          }),
        ],
        [
          'openCode',
          {
            peekAccounts: (): undefined => undefined,
            onAccountsChanged: (): (() => void) => () => undefined,
          },
        ],
        [
          'copilot',
          {
            onUsageChanged: (): (() => void) => () => undefined,
          },
        ],
        [
          'pricing',
          {
            prewarm: (): void => undefined,
          },
        ],
      ]);
      const host = new Proxy(
        {},
        {
          get: (_target, key): unknown => {
            if (given.has(key)) return given.get(key);
            return key === 'then' ? undefined : noop();
          },
        },
      ) as ConstructorParameters<
        typeof ObservabilityServiceModule.ObservabilityService
      >[0];

      const service = new ObservabilityService(host);
      const emitted: AgentUsageOverview[] = [];
      const stopEvents = service.subscribe((event) => {
        if (event.type === 'usage') emitted.push(event.usage);
      });

      try {
        // Seed account A.
        await service.refreshProviderUsage('codex');
        expect(JSON.stringify(service.getUsageOverview())).toContain(
          'old@example.com',
        );
        expect(service.isCodexAccountUsagePending()).toBe(false);

        // Start a Codex usage read that resolves account A and stalls on rate limits.
        const lateSuccessRateLimits = Promise.withResolvers<unknown>();
        rateLimitsReadHandler = (): Promise<unknown> =>
          lateSuccessRateLimits.promise;
        const inFlightSuccess = service.refreshProviderUsage('codex');
        await settle();
        await settle();

        // Terminal cutover starts, then suspend fails -> cutoverConfirmed: false.
        const failedCutover = beginCodexAccountCutover();
        service.noteCodexAccountTransition();
        failedCutover.end();
        emitted.length = 0;
        service.noteCodexAccountTransition({
          cutoverConfirmed: false,
          cutoverGeneration: failedCutover.generation,
        });

        // Desktop current usage, auto-resume reader and emitted usage event
        // immediately withhold A, and throwing account/usage subscribers never
        // strand the fence.
        const stopThrowing = service.onCodexAccountUpdated(() => {
          throw new Error('observability subscriber boom');
        });
        const stopThrowingUsage = service.subscribe(() => {
          throw new Error('usage subscriber boom');
        });
        expect(() => service.noteCodexAccountTransition()).not.toThrow();
        stopThrowing();
        stopThrowingUsage();
        expect(service.isCodexAccountUsagePending()).toBe(true);
        expect(JSON.stringify(service.getUsageOverview())).not.toContain(
          'old@example.com',
        );
        expect(
          JSON.stringify(service.nativeUsageForResume('codex')),
        ).not.toContain('old@example.com');
        expect(service.nativeUsageReadObservation('codex')).toBeUndefined();
        expect(emitted.length).toBeGreaterThan(0);
        expect(JSON.stringify(emitted.at(-1))).not.toContain('old@example.com');

        // Late completion of the pre-fence read (success path) cannot clear
        // the fence or republish account A.
        lateSuccessRateLimits.resolve({
          rateLimits: {
            limitId: 'codex',
            primary: { usedPercent: 55, windowDurationMins: 300 },
          },
        });
        await inFlightSuccess;
        expect(service.isCodexAccountUsagePending()).toBe(true);
        expect(JSON.stringify(service.getUsageOverview())).not.toContain(
          'old@example.com',
        );

        // New refreshes while cutover is unconfirmed are suppressed without
        // querying the unsuspended app-server.
        const callsBeforeSuppressed = requestMock.mock.calls.length;
        await service.refreshProviderUsage('codex');
        expect(requestMock.mock.calls.length).toBe(callsBeforeSuppressed);
        expect(service.isCodexAccountUsagePending()).toBe(true);

        // Now confirm a newer cutover (account B) and also test late
        // CodexRateLimitsReadError from an in-flight read overtaken by a later
        // failed cutover.
        accountReadHandler = (): Promise<unknown> =>
          Promise.resolve({
            account: {
              type: 'chatgpt',
              email: 'old@example.com',
              planType: 'plus',
            },
            requiresOpenaiAuth: false,
          });
        const lateErrorRateLimits = Promise.withResolvers<unknown>();
        rateLimitsReadHandler = (): Promise<unknown> =>
          lateErrorRateLimits.promise;

        const midCutover = beginCodexAccountCutover();
        midCutover.end();
        service.noteCodexAccountTransition({
          cutoverConfirmed: true,
          cutoverGeneration: midCutover.generation,
        });
        await settle();
        await settle();

        // Another failed cutover overtakes the in-flight read before its error settles.
        const secondFailedCutover = beginCodexAccountCutover();
        secondFailedCutover.end();
        service.noteCodexAccountTransition({
          cutoverConfirmed: false,
          cutoverGeneration: secondFailedCutover.generation,
        });
        lateErrorRateLimits.reject(new Error('HTTP 500 upstream'));
        await settle();
        await settle();

        expect(service.isCodexAccountUsagePending()).toBe(true);
        expect(JSON.stringify(service.getUsageOverview())).not.toContain(
          'old@example.com',
        );

        // Confirm a newer cutover against account B: clears the fence cleanly.
        accountReadHandler = (): Promise<unknown> =>
          Promise.resolve({
            account: {
              type: 'chatgpt',
              email: 'new@example.com',
              planType: 'pro',
            },
            requiresOpenaiAuth: false,
          });
        rateLimitsReadHandler = (): Promise<unknown> =>
          Promise.resolve({
            rateLimits: {
              limitId: 'codex',
              primary: { usedPercent: 12, windowDurationMins: 300 },
            },
          });
        const confirmedCutover = beginCodexAccountCutover();
        confirmedCutover.end();
        service.noteCodexAccountTransition({
          cutoverConfirmed: true,
          cutoverGeneration: confirmedCutover.generation,
        });
        await settle();
        await settle();

        expect(service.isCodexAccountUsagePending()).toBe(false);
        expect(JSON.stringify(service.getUsageOverview())).toContain(
          'new@example.com',
        );

        // An in-flight read whose `account/read` is fenced before it resolves
        // must never start `account/rateLimits/read`.
        const stalledAccountRead = Promise.withResolvers<unknown>();
        accountReadHandler = (): Promise<unknown> => stalledAccountRead.promise;
        const rateLimitCallsBeforeFence = requestMock.mock.calls.filter(
          (call) => call[0] === 'account/rateLimits/read',
        ).length;
        const fencedMidAccountRead = service.refreshProviderUsage('codex');
        await settle();
        const midAccountCutover = beginCodexAccountCutover();
        service.noteCodexAccountTransition();
        stalledAccountRead.resolve({
          account: {
            type: 'chatgpt',
            email: 'new@example.com',
            planType: 'pro',
          },
          requiresOpenaiAuth: false,
        });
        await fencedMidAccountRead;
        midAccountCutover.end();
        const rateLimitCallsAfterFence = requestMock.mock.calls.filter(
          (call) => call[0] === 'account/rateLimits/read',
        ).length;
        expect(rateLimitCallsAfterFence).toBe(rateLimitCallsBeforeFence);

        // Restore confirmed state on account B so out-of-order check runs next.
        accountReadHandler = (): Promise<unknown> =>
          Promise.resolve({
            account: {
              type: 'chatgpt',
              email: 'new@example.com',
              planType: 'pro',
            },
            requiresOpenaiAuth: false,
          });
        const reconfirmedCutover = beginCodexAccountCutover();
        reconfirmedCutover.end();
        service.noteCodexAccountTransition({
          cutoverConfirmed: true,
          cutoverGeneration: reconfirmedCutover.generation,
        });
        await settle();
        await settle();
        expect(service.isCodexAccountUsagePending()).toBe(false);

        // An older failed cutover settling out of order cannot re-latch over
        // the newer confirmed cutover generation.
        service.noteCodexAccountTransition({
          cutoverConfirmed: false,
          cutoverGeneration: secondFailedCutover.generation,
        });
        await settle();
        await settle();
        expect(service.isCodexAccountUsagePending()).toBe(false);
        expect(JSON.stringify(service.getUsageOverview())).toContain(
          'new@example.com',
        );
      } finally {
        stopEvents();
      }
    });

    it('keeps AI Credits routing mode cache monotonic across ordered commits and racing background preference reads', async () => {
      let pendingRead: Promise<{
        aiCreditsRoutingMode: AiCreditsRoutingMode;
      }> | null = null;
      const MOCKED = ['../../lib/preferences-store'] as const;
      jest.doMock('../../lib/preferences-store', () => ({
        readPreferencesFile: (): Promise<unknown> =>
          pendingRead ?? Promise.resolve({ aiCreditsRoutingMode: 'off' }),
      }));

      try {
        await jest.isolateModulesAsync(async () => {
          const commits: typeof AccountProxyPreferenceCommitsModule =
            await import('../../account-proxy/preference-commits');
          const routing: typeof AiCreditsRoutingModule =
            await import('../../agents/ai-credits-routing');

          routing.clearAiCreditsRoutingModeCache();
          commits.resetAccountProxyPreferenceCommitsForTests();

          // Start a background cache refresh that reads stale 'off'.
          const staleFileRead = Promise.withResolvers<{
            aiCreditsRoutingMode: AiCreditsRoutingMode;
          }>();
          pendingRead = staleFileRead.promise;
          routing.prewarmAiCreditsRoutingMode();
          await settle();

          // A durable commit switches routing mode to 'on' before the read returns.
          commits.noteAccountProxyPreferenceCommit({
            previous: { aiCreditsRoutingMode: 'off' },
            next: { aiCreditsRoutingMode: 'on' },
          });
          expect(routing.isAiCreditsChosenOverAccountProxy(undefined)).toBe(
            true,
          );

          // The stale background read finishes with 'off': must not overwrite 'on'.
          staleFileRead.resolve({ aiCreditsRoutingMode: 'off' });
          await settle();
          await settle();
          expect(routing.isAiCreditsChosenOverAccountProxy(undefined)).toBe(
            true,
          );

          // A subsequent commit back to 'off' applies immediately.
          commits.noteAccountProxyPreferenceCommit({
            previous: { aiCreditsRoutingMode: 'on' },
            next: { aiCreditsRoutingMode: 'off' },
          });
          expect(routing.isAiCreditsChosenOverAccountProxy(undefined)).toBe(
            false,
          );

          // Async billing decision race: if a cold-cache read starts with 'on',
          // an 'off' commit + cache clear lands before it resolves, the
          // decision re-reads instead of falling back to the superseded 'on'.
          routing.clearAiCreditsRoutingModeCache();
          const staleDecisionRead = Promise.withResolvers<{
            aiCreditsRoutingMode: AiCreditsRoutingMode;
          }>();
          let decisionReadCount = 0;
          pendingRead = null;
          const stalePromise = staleDecisionRead.promise;
          pendingRead = stalePromise;
          const decisionPromise = routing.resolveAiCreditsRoutingDecision(
            undefined,
            'codex',
            () => Promise.resolve(false),
          );
          await settle();
          commits.noteAccountProxyPreferenceCommit({
            previous: { aiCreditsRoutingMode: 'on' },
            next: { aiCreditsRoutingMode: 'off' },
          });
          routing.clearAiCreditsRoutingModeCache();
          // Subsequent re-read observes the committed 'off'.
          pendingRead = Promise.resolve<{
            aiCreditsRoutingMode: AiCreditsRoutingMode;
          }>({
            aiCreditsRoutingMode: 'off',
          }).then((result) => {
            decisionReadCount += 1;
            return result;
          });
          staleDecisionRead.resolve({ aiCreditsRoutingMode: 'on' });
          const decision = await decisionPromise;
          expect(decision).toEqual({ kind: 'no-billing-source' });
          expect(decisionReadCount).toBeGreaterThanOrEqual(1);
        });
      } finally {
        for (const name of MOCKED) jest.dontMock(name);
      }
    });

    it('fences foreign preference revisions synchronously at daemon adoption (with outbox overlay) before the queued commit consumer runs', async () => {
      const commits: typeof AccountProxyPreferenceCommitsModule =
        await import('../../account-proxy/preference-commits');
      const daemonClientMod: typeof PreferencesDaemonClientModule =
        await import('../preferences-daemon-client');
      const outboxMod: typeof PreferenceOutboxModule =
        await import('../../lib/preference-outbox');
      const { CanopyClientError } = await import('@canopy/core-client');

      const basePrefs: PreferencesData = {
        accountProxyEnabled: true,
        accountProxyRouteCodex: true,
        accountProxyRouteClaude: false,
        accountProxyConnection: {
          id: 'conn-1',
          kind: 'server',
          url: 'https://proxy.example.test',
        },
        aiCreditsRoutingMode: 'off',
      } as PreferencesData;

      let listener:
        | ((
            event: PreferencesDaemonClientModule.PreferencesDocumentEvent,
          ) => void)
        | undefined;
      const rev = (n: number): string =>
        `sha256:${String(n).padStart(64, '0')}`;
      let serverRevision = rev(1);
      let serverDoc: PreferencesData = { ...basePrefs };
      const foreignCommitStarted = jest.fn();
      const blockForeignQueue = Promise.withResolvers<void>();

      let proxyFenceCalls = 0;
      const stopProxyFence = commits.onAccountProxyPreferencesCommitted(() => {
        proxyFenceCalls += 1;
      });
      const routingApplied: AiCreditsRoutingMode[] = [];
      const stopRoutingApplier =
        commits.registerAiCreditsRoutingModeCommitApplier((mode) => {
          routingApplied.push(mode);
        });

      let storeWriteImpl: () => Promise<void> = () => Promise.resolve();
      let routeUpdateImpl: () => Promise<never> = () =>
        Promise.reject(
          Object.assign(new Error('daemon unavailable'), {
            payload: { kind: 'unavailable', code: 'daemon_unavailable' },
          }),
        );
      let serverGetAvailable = true;
      const serverSession = {};
      const toPreferenceRecord = (
        doc: PreferencesData,
      ): ConfigDocumentGetResult['value'] =>
        JSON.parse(JSON.stringify(doc)) as ConfigDocumentGetResult['value'];

      const outbox = outboxMod.createPreferenceOutboxPort<PreferencesData>({
        createClient: (seam) =>
          daemonClientMod.createDaemonPreferencesClient<PreferencesData>({
            route: {
              clientInstanceId: 'electron-main:test',
              ownerClientInstanceId: 'electron-main:owner-test',
              session: () => (serverGetAvailable ? serverSession : null),
              get: () => {
                if (!serverGetAvailable) {
                  return Promise.reject(
                    new CanopyClientError({
                      kind: 'unavailable',
                      message: 'The daemon is not running.',
                      retry: { kind: 'same_request' },
                    }),
                  );
                }
                const record = toPreferenceRecord(serverDoc);
                return Promise.resolve({
                  revision: serverRevision,
                  value: record,
                  stored: record,
                  enforcedPaths: [],
                  loadError: null,
                  legacyClientLocal: { kind: 'missing' as const },
                });
              },
              update: () => routeUpdateImpl(),
              ownerUpdate: () => routeUpdateImpl(),
              acknowledgeLoadError: () => Promise.resolve({}),
              subscribe: (cb) => {
                listener = cb;
                return (): void => {
                  listener = undefined;
                };
              },
            },
            codec: {
              defaults: basePrefs,
              normalize: (raw) => Object.assign({ ...basePrefs }, raw),
              project: (stored) => stored,
            },
            hooks: seam.hooks,
            applyForeignCommit: seam.applyForeignCommit,
            onWritesOpened: seam.onWritesOpened,
            onSnapshotChanged: seam.onSnapshotChanged,
            beforeDiscoveredServed: seam.beforeDiscoveredServed,
            paths: { document: '/tmp/p.json', lastGood: '/tmp/p.lg.json' },
            log: { error: (): void => undefined },
          }),
        applyForeignCommit: async () => {
          foreignCommitStarted();
          await blockForeignQueue.promise;
        },
        codec: {
          defaults: basePrefs,
          normalize: (raw) => Object.assign({ ...basePrefs }, raw),
          project: (stored) => stored,
        },
        store: {
          claim: () => (): void => undefined,
          currentPath: () => '/tmp/preference-outbox.json',
          read: () =>
            Promise.resolve({
              kind: 'read',
              file: { version: 1, entries: [], revocations: [] },
            }),
          write: () => storeWriteImpl(),
        } as unknown as PreferenceOutboxModule.PreferenceOutboxStore,
        readProjection: () =>
          Promise.resolve({
            kind: 'read',
            source: 'primary',
            preferences: { ...serverDoc },
          }),
        usageDataKeys: [],
        warn: (): void => undefined,
        onReconnect: () => (): void => undefined,
        beforeDiscoveredServed: (previous, next) => {
          commits.noteAccountProxyPreferenceCommit({ previous, next });
        },
        beforeBaseChanges: (previous, next) => {
          commits.noteAccountProxyPreferenceCommit({ previous, next });
        },
        log: { error: (): void => undefined },
      });

      try {
        // Initial read populates the client snapshot at revision 1.
        await outbox.read('runtime');
        proxyFenceCalls = 0;
        routingApplied.length = 0;

        // A foreign client disables Codex proxy routing and enables AI Credits.
        serverRevision = rev(2);
        serverDoc = {
          ...basePrefs,
          accountProxyRouteCodex: false,
          aiCreditsRoutingMode: 'on',
        };
        listener?.({
          name: 'core.config.committed',
          payload: {
            commit: 'commit-2',
            previousRevision: rev(1),
            revision: rev(2),
            keys: ['accountProxyRouteCodex', 'aiCreditsRoutingMode'],
            publishedBy: 'other-client',
          },
        });
        await settle();
        await settle();

        // Both the routing cache applier and the proxy fence fired at adoption
        // even while applyForeignCommit is still blocked in the queue.
        expect(routingApplied).toContain('on');
        expect(proxyFenceCalls).toBe(1);
        expect(foreignCommitStarted).toHaveBeenCalledTimes(1);

        // Disconnecting accountProxyConnection to null also fences synchronously.
        serverRevision = rev(3);
        serverDoc = {
          ...serverDoc,
          accountProxyConnection: null,
        };
        listener?.({
          name: 'core.config.committed',
          payload: {
            commit: 'commit-3',
            previousRevision: rev(2),
            revision: rev(3),
            keys: ['accountProxyConnection'],
            publishedBy: 'other-client',
          },
        });
        await settle();
        await settle();
        expect(proxyFenceCalls).toBe(2);

        blockForeignQueue.resolve();
        await settle();

        // Reset serverDoc back to aiCreditsRoutingMode='off', then start a
        // local off->on save whose outbox store.write stalls. A foreign daemon
        // commit to 'on' arriving during the stalled write must NOT be masked
        // by the tentative overlay, and failing the local write leaves the
        // consumer at 'on'.
        serverRevision = rev(4);
        serverDoc = {
          ...basePrefs,
          aiCreditsRoutingMode: 'off',
        };
        listener?.({
          name: 'core.config.committed',
          payload: {
            commit: 'commit-4',
            previousRevision: rev(3),
            revision: rev(4),
            keys: ['aiCreditsRoutingMode'],
            publishedBy: 'other-client',
          },
        });
        await settle();
        await settle();
        routingApplied.length = 0;

        const stallWrite = Promise.withResolvers<void>();
        const writeStarted = Promise.withResolvers<void>();
        let outboxWriteStarted = false;
        storeWriteImpl = (): Promise<void> => {
          outboxWriteStarted = true;
          writeStarted.resolve();
          return stallWrite.promise;
        };
        routeUpdateImpl = (): Promise<never> =>
          Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'The daemon is not running.',
              retry: { kind: 'same_request' },
            }),
          );
        // Daemon is briefly unreachable when the local save starts, so it
        // queues into the outbox and stalls in store.write with a tentative overlay.
        serverGetAvailable = false;
        const failedLocalSave = outbox
          .update(
            (current) => ({ ...current, aiCreditsRoutingMode: 'on' }),
            undefined,
            { route: 'internal' },
          )
          .catch((error: unknown) => error);
        const raceResult = await Promise.race([
          writeStarted.promise.then(() => 'started'),
          failedLocalSave,
        ]);
        expect(raceResult).toBe('started');
        expect(outboxWriteStarted).toBe(true);

        // While store.write is stalled, daemon comes back and adopts foreign 'on'.
        serverGetAvailable = true;
        serverRevision = rev(5);
        serverDoc = {
          ...serverDoc,
          aiCreditsRoutingMode: 'on',
        };
        listener?.({
          name: 'core.config.committed',
          payload: {
            commit: 'commit-5',
            previousRevision: rev(4),
            revision: rev(5),
            keys: ['aiCreditsRoutingMode'],
            publishedBy: 'other-client',
          },
        });
        await settle();
        await settle();
        expect(routingApplied).toContain('on');

        // Local outbox write now fails and rolls back; consumers still saw 'on'.
        stallWrite.reject(new Error('disk full'));
        await failedLocalSave;
        await settle();
        expect(routingApplied.at(-1)).toBe('on');

        // Lost daemon reply on a direct save combining a usage-data opt-out
        // with aiCreditsRoutingMode: 'off' stalls in store.write; a concurrent
        // daemon resync adopting 'off' during the write must NOT be masked by
        // the tentative overlay, so `beforeDiscoveredServed` delivers 'off'
        // immediately before store.write even settles.
        const stallRequeueWrite = Promise.withResolvers<void>();
        const requeueWriteStarted = Promise.withResolvers<void>();
        storeWriteImpl = (): Promise<void> => {
          requeueWriteStarted.resolve();
          return stallRequeueWrite.promise;
        };
        serverGetAvailable = true;
        routingApplied.length = 0;
        routeUpdateImpl = (): Promise<never> =>
          Promise.reject(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'reply lost after send',
              retry: { kind: 'never' },
            }),
          );
        const lostReplySave = outbox
          .update(
            (current) => ({
              ...current,
              aiCreditsRoutingMode: 'off',
              usageData: {
                productAnalytics: false,
                sessionReplay: true,
                errorReports: true,
                activeUseSignal: true,
                featureFlagIdentity: true,
                skillSafetyCheck: true,
              },
            }),
            undefined,
            { route: 'internal' },
          )
          .catch(() => undefined);
        await requeueWriteStarted.promise;
        // Daemon resync adopts 'off' while requeue's store.write is stalled.
        serverRevision = rev(6);
        serverDoc = {
          ...serverDoc,
          aiCreditsRoutingMode: 'off',
        };
        listener?.({
          name: 'core.config.committed',
          payload: {
            commit: 'commit-6',
            previousRevision: rev(5),
            revision: rev(6),
            keys: ['aiCreditsRoutingMode'],
            publishedBy: 'other-client',
          },
        });
        await settle();
        await settle();
        expect(routingApplied).toContain('off');
        stallRequeueWrite.resolve();
        await lostReplySave;
        storeWriteImpl = (): Promise<void> => Promise.resolve();

        // Also exercise real `createDaemonDomainPreferences` wiring in
        // `preferences-store.ts` (default seam, no test-supplied hooks).
        const prefsStoreMod = await import('../../lib/preferences-store');
        let storeListener:
          | ((
              event: PreferencesDaemonClientModule.PreferencesDocumentEvent,
            ) => void)
          | undefined;
        let storeRev = rev(1);
        let storeDoc: PreferencesData = { ...basePrefs };
        const wiredSession = {};
        const wiredClient = prefsStoreMod.createDaemonDomainPreferences({
          clientInstanceId: 'electron-main:wired-test',
          ownerClientInstanceId: 'electron-main:wired-owner',
          session: () => wiredSession,
          get: () => {
            const record = toPreferenceRecord(storeDoc);
            return Promise.resolve({
              revision: storeRev,
              value: record,
              stored: record,
              enforcedPaths: [],
              loadError: null,
              legacyClientLocal: { kind: 'missing' as const },
            });
          },
          update: () => Promise.reject(new Error('unused')),
          ownerUpdate: () => Promise.reject(new Error('unused')),
          acknowledgeLoadError: () => Promise.resolve({}),
          subscribe: (cb) => {
            storeListener = cb;
            return (): void => {
              storeListener = undefined;
            };
          },
        });
        try {
          await wiredClient.read('runtime');
          const fenceBeforeWired = proxyFenceCalls;
          routingApplied.length = 0;
          storeRev = rev(2);
          storeDoc = {
            ...storeDoc,
            accountProxyRouteCodex: false,
            aiCreditsRoutingMode: 'on',
          };
          storeListener?.({
            name: 'core.config.committed',
            payload: {
              commit: 'wired-commit-2',
              previousRevision: rev(1),
              revision: rev(2),
              keys: ['accountProxyRouteCodex', 'aiCreditsRoutingMode'],
              publishedBy: 'other-wired-client',
            },
          });
          await settle();
          await settle();
          expect(proxyFenceCalls).toBeGreaterThan(fenceBeforeWired);
          expect(routingApplied).toContain('on');
        } finally {
          wiredClient.dispose();
        }
        serverGetAvailable = true;
      } finally {
        stopProxyFence();
        stopRoutingApplier();
        outbox.dispose();
        commits.resetAccountProxyPreferenceCommitsForTests();
      }
    });

    it('fences load on connection disconnect, prevents refresh from dispatching to a superseded source, retries if routing flips mid-refresh, and returns typed retryable unavailable when rechecks are exhausted', async () => {
      const commits: typeof AccountProxyPreferenceCommitsModule =
        await import('../../account-proxy/preference-commits');
      const refreshMod: typeof ProviderUsageRefreshModule =
        await import('../../agent-providers/provider-usage-refresh');

      const currentOverview: AgentUsageOverview = {
        updatedAt: '2026-12-18T10:00:00.000Z',
        providers: [
          {
            provider: 'codex',
            authState: 'authenticated',
            accountEmail: 'native@example.com',
            hasRemainingLimits: true,
          },
        ],
      };

      const refreshProxyMock = jest.fn<Promise<void>, [unknown]>(() =>
        Promise.resolve(),
      );
      const refreshNativeMock = jest.fn<Promise<void>, [unknown, unknown]>(() =>
        Promise.resolve(),
      );
      let proxySourceImpl: () => Promise<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }> = () =>
        Promise.resolve({
          status: makeProxyStatus({
            routeCodex: true,
            accounts: [makeProxyAccount('retired@example.com')],
          }),
          aiCreditsChosen: false,
        });

      const host = refreshMod.createProviderUsageReader({
        usageOverview: () => currentOverview,
        accountProxySource: () => proxySourceImpl(),
        refreshAccountProxyUsage: refreshProxyMock,
        refreshProviderUsage: refreshNativeMock,
      });

      const { createProviderUsageDaemonRoute } =
        await import('../../agent-providers/daemon-provider-usage-route');
      const { createWorkerAgentProviderUsageModule } =
        await import('@canopy/core-runtime/node/agent/providers');
      const worker = createWorkerAgentProviderUsageModule();
      const route = createProviderUsageDaemonRoute({
        source: {
          read: host.load.bind(host),
          readQuota: host.readQuota,
          onChanged: () => (): void => undefined,
          onSignInChanged: () => (): void => undefined,
          onAccountsChanged: refreshMod.onProxyAccountsChanged,
        },
        sessions: {
          run: (_op, fn) =>
            fn(
              {
                instruction: (
                  name: string,
                  params: unknown,
                ): Promise<unknown> => {
                  const handler = worker.handlers.instructions[name];
                  if (!handler) throw new Error('Unknown usage instruction');
                  const result: unknown = Reflect.apply(handler, undefined, [
                    params,
                  ]);
                  return Promise.resolve(result);
                },
              } as unknown as Parameters<typeof fn>[0],
              {
                metadata: {
                  deadlineAt: new Date(Date.now() + 5000).toISOString(),
                },
                signal: new AbortController().signal,
              },
            ),
        },
        onReconnect: () => (): void => undefined,
      });
      const reader = {
        load: host.load.bind(host),
        refresh: route.refresh.bind(route),
      };
      // 1. Disconnect (`accountProxyConnection: null`) fences an in-flight load.
      const beforeDisconnect = Promise.withResolvers<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }>();
      let loadCalls = 0;
      proxySourceImpl = (): Promise<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }> => {
        loadCalls += 1;
        return loadCalls === 1
          ? beforeDisconnect.promise
          : Promise.resolve({
              status: makeProxyStatus({
                routeCodex: true,
                connectionId: null,
                accounts: [],
              }),
              aiCreditsChosen: false,
            });
      };
      const loadPending = reader.load();
      await settle();
      commits.noteAccountProxyPreferenceCommit({
        previous: {
          accountProxyConnection: {
            id: 'conn-1',
            kind: 'server',
            url: 'https://proxy.example.test',
          },
        },
        next: { accountProxyConnection: null },
      });
      beforeDisconnect.resolve({
        status: makeProxyStatus({
          routeCodex: true,
          accounts: [makeProxyAccount('retired@example.com')],
        }),
        aiCreditsChosen: false,
      });
      const afterDisconnect = await loadPending;
      expect(JSON.stringify(afterDisconnect)).not.toContain(
        'retired@example.com',
      );

      // 2. Refresh lookup overtaken before dispatch never refreshes the old source.
      refreshProxyMock.mockClear();
      refreshNativeMock.mockClear();
      const staleRefreshLookup = Promise.withResolvers<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }>();
      let refreshLookupCount = 0;
      proxySourceImpl = (): Promise<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }> => {
        refreshLookupCount += 1;
        if (refreshLookupCount === 1) return staleRefreshLookup.promise;
        return Promise.resolve({
          status: makeProxyStatus({
            routeCodex: true,
            accounts: [makeProxyAccount('proxy-active@example.com')],
          }),
          aiCreditsChosen: false,
        });
      };
      const refreshPending = reader.refresh('codex');
      await settle();
      commits.noteAccountProxyPreferenceCommit({
        previous: { accountProxyRouteCodex: false },
        next: { accountProxyRouteCodex: true },
      });
      staleRefreshLookup.resolve({
        status: makeProxyStatus({ routeCodex: false, accounts: [] }),
        aiCreditsChosen: false,
      });
      const refreshedProjection = await refreshPending;
      expect(refreshNativeMock).not.toHaveBeenCalled();
      expect(refreshProxyMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(refreshedProjection)).toContain(
        'proxy-active@example.com',
      );

      // 3. Routing flips from native -> proxy DURING native refresh:
      // refresh retries against the newly active proxy source before returning.
      refreshProxyMock.mockClear();
      refreshNativeMock.mockClear();
      let routedToProxy = false;
      proxySourceImpl = (): Promise<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }> =>
        Promise.resolve({
          status: makeProxyStatus({
            routeCodex: routedToProxy,
            accounts: routedToProxy
              ? [makeProxyAccount('flipped-proxy@example.com')]
              : [],
          }),
          aiCreditsChosen: false,
        });
      refreshNativeMock.mockImplementationOnce(() => {
        routedToProxy = true;
        commits.noteAccountProxyPreferenceCommit({
          previous: { accountProxyRouteCodex: false },
          next: { accountProxyRouteCodex: true },
        });
        return Promise.resolve();
      });
      const flipped = await reader.refresh('codex');
      expect(refreshNativeMock).toHaveBeenCalledTimes(1);
      expect(refreshProxyMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(flipped)).toContain('flipped-proxy@example.com');

      // 3b. Proxy A -> Proxy B switch during refresh re-refreshes B and
      // single-flight does not join A's in-flight refresh for B.
      refreshProxyMock.mockClear();
      refreshNativeMock.mockClear();
      let activeConnId = 'conn-A';
      proxySourceImpl = (): Promise<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }> =>
        Promise.resolve({
          status: makeProxyStatus({
            routeCodex: true,
            connectionId: activeConnId,
            accounts: [
              makeProxyAccount(
                activeConnId === 'conn-A'
                  ? 'proxy-a@example.com'
                  : 'proxy-b@example.com',
              ),
            ],
          }),
          aiCreditsChosen: false,
        });
      const holdProxyARefresh = Promise.withResolvers<void>();
      refreshProxyMock.mockImplementationOnce(() => {
        activeConnId = 'conn-B';
        commits.noteAccountProxyPreferenceCommit({
          previous: {
            accountProxyConnection: {
              id: 'conn-A',
              kind: 'server',
              url: 'https://proxy.example.test',
            },
          },
          next: {
            accountProxyConnection: {
              id: 'conn-B',
              kind: 'server',
              url: 'https://proxy.example.test',
            },
          },
        });
        return holdProxyARefresh.promise;
      });
      const refreshA = reader.refresh('codex');
      await settle();
      await settle();
      // Start a concurrent refresh while conn-A is still stalled, now on conn-B:
      // must NOT join conn-A's in-flight promise (starts its own refresh for B).
      const refreshB = reader.refresh('codex');
      const resultB = await refreshB;
      expect(refreshProxyMock).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(resultB)).toContain('proxy-b@example.com');
      holdProxyARefresh.resolve();
      const resultA = await refreshA;
      // Original refresh detected conn-A -> conn-B and re-refreshed conn-B.
      expect(refreshProxyMock).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(resultA)).toContain('proxy-b@example.com');

      // 3c. Provider-only routing disable aborts an in-flight proxy refresh's
      // AbortSignal synchronously, and a same-server reconnect (same id/url)
      // does not reuse the retired single-flight refresh.
      refreshProxyMock.mockClear();
      let capturedRefreshSignal: AbortSignal | undefined;
      const holdAbortedRefresh = Promise.withResolvers<void>();
      let proxyStillRouted = true;
      proxySourceImpl = (): Promise<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }> =>
        Promise.resolve({
          status: makeProxyStatus({
            routeCodex: proxyStillRouted,
            connectionId: 'conn-same',
            accounts: proxyStillRouted
              ? [makeProxyAccount('same-server@example.com')]
              : [],
          }),
          aiCreditsChosen: false,
        });
      refreshProxyMock.mockImplementationOnce((opts) => {
        capturedRefreshSignal = (opts as { readonly signal?: AbortSignal })
          .signal;
        return holdAbortedRefresh.promise;
      });
      const refreshBeforeDisable = reader.refresh('codex');
      await settle();
      await settle();
      expect(capturedRefreshSignal?.aborted).toBe(false);
      proxyStillRouted = false;
      commits.noteAccountProxyPreferenceCommit({
        previous: { accountProxyRouteCodex: true },
        next: { accountProxyRouteCodex: false },
      });
      expect(capturedRefreshSignal?.aborted).toBe(true);
      holdAbortedRefresh.resolve();
      const afterDisableRefresh = await refreshBeforeDisable;
      expect(JSON.stringify(afterDisableRefresh)).not.toContain(
        'same-server@example.com',
      );

      // 3d. Same-server reconnect (same id & url, generation/commit advances):
      // concurrent refresh does not join the retired single-flight refresh,
      // and the original refresh retries against the new generation.
      refreshProxyMock.mockClear();
      let reconnectGenerationLabel = 'before-reconnect@example.com';
      proxySourceImpl = (): Promise<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }> =>
        Promise.resolve({
          status: makeProxyStatus({
            routeCodex: true,
            connectionId: 'conn-same',
            accounts: [makeProxyAccount(reconnectGenerationLabel)],
          }),
          aiCreditsChosen: false,
        });
      const holdPreReconnect = Promise.withResolvers<void>();
      let preReconnectSignal: AbortSignal | undefined;
      refreshProxyMock.mockImplementationOnce((opts) => {
        preReconnectSignal = (opts as { readonly signal?: AbortSignal }).signal;
        return holdPreReconnect.promise;
      });
      const refreshPreReconnect = reader.refresh('codex');
      await settle();
      await settle();
      // Same-server reconnect advances generation/commit while keeping conn-same.
      reconnectGenerationLabel = 'after-reconnect@example.com';
      commits.notifyAccountProxyPreferencesCommitted();
      expect(preReconnectSignal?.aborted).toBe(true);
      const refreshPostReconnect = reader.refresh('codex');
      const postReconnectResult = await refreshPostReconnect;
      expect(refreshProxyMock).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(postReconnectResult)).toContain(
        'after-reconnect@example.com',
      );
      holdPreReconnect.resolve();
      const retriedPreReconnect = await refreshPreReconnect;
      expect(refreshProxyMock).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(retriedPreReconnect)).toContain(
        'after-reconnect@example.com',
      );

      route.dispose();
      // 4. Exhausting all 3 rechecks in load() throws a typed retryable
      // CanopyOperationError (not a plain Error).
      proxySourceImpl = (): Promise<{
        readonly status: AccountProxyStatus | null;
        readonly aiCreditsChosen: boolean;
      }> => {
        commits.notifyAccountProxyPreferencesCommitted();
        return Promise.resolve({
          status: makeProxyStatus({ routeCodex: false, accounts: [] }),
          aiCreditsChosen: false,
        });
      };
      const exhausted = await reader.load().catch((error: unknown) => error);
      expect(exhausted).toMatchObject({
        payload: {
          kind: 'unavailable',
          code: 'worker.agent.providerUsage.daemonUnavailable',
          retry: { kind: 'same_request' },
        },
      });
    });

    it('withdraws a prior snapshot on source timeout, aborts the source signal to clean up listeners, answers retryable unavailable, and succeeds on the next load', async () => {
      jest.useFakeTimers({
        doNotFake: [
          'performance',
          'nextTick',
          'setImmediate',
          'queueMicrotask',
        ],
      });
      const routeMod: typeof ProviderUsageRouteModule =
        await import('../../agent-providers/daemon-provider-usage-route');
      const refreshMod: typeof ProviderUsageRefreshModule =
        await import('../../agent-providers/provider-usage-refresh');
      const commits: typeof AccountProxyPreferenceCommitsModule =
        await import('../../account-proxy/preference-commits');
      const platformMod: typeof CorePlatformModule =
        await import('@canopy/core-platform');

      const platformSpy = jest
        .spyOn(platformMod, 'hostPlatformOperatingSystem')
        .mockReturnValue('darwin');

      let held: {
        publisherId: string;
        revision: number;
        state: {
          kind: string;
          projection?: RemoteControlProviderUsageProjection;
        };
      } | null = null;
      const getHeld = (): typeof held => held;
      const instruction = jest.fn(
        (
          _name: string,
          params: {
            publisherId: string;
            revision: number;
            state: {
              kind: string;
              projection?: RemoteControlProviderUsageProjection;
            };
          },
        ) => {
          held = params;
          return Promise.resolve({
            publisherId: params.publisherId,
            revision: params.revision,
          });
        },
      );
      const query = jest.fn(() => {
        if (!held || held.state.kind !== 'present' || !held.state.projection) {
          return Promise.reject(new Error('absent'));
        }
        return Promise.resolve({
          revision: held.revision,
          projection: held.state.projection,
        });
      });

      let mode: 'seed' | 'stall' | 'recover' = 'seed';
      const signals: AbortSignal[] = [];
      let changeListener: (() => void) | undefined;
      let activeCommitListeners = 0;
      const origOnCommitted = commits.onAccountProxyPreferencesCommitted;
      const commitSubSpy = jest
        .spyOn(commits, 'onAccountProxyPreferencesCommitted')
        .mockImplementation((cb) => {
          activeCommitListeners += 1;
          const stop = origOnCommitted(cb);
          let stopped = false;
          return (): void => {
            if (!stopped) {
              stopped = true;
              activeCommitListeners -= 1;
            }
            stop();
          };
        });

      const reader = refreshMod.createProviderUsageReader({
        usageOverview: (): AgentUsageOverview => ({
          updatedAt:
            mode === 'recover'
              ? '2026-12-18T10:15:00.000Z'
              : '2026-12-18T10:00:00.000Z',
          providers: [
            {
              provider: 'codex',
              authState: 'authenticated',
              accountEmail:
                mode === 'recover' ? 'new@example.com' : 'old@example.com',
              hasRemainingLimits: true,
            },
          ],
        }),
        accountProxySource: () =>
          mode === 'stall'
            ? new Promise(() => undefined)
            : Promise.resolve({ status: null, aiCreditsChosen: false }),
        refreshAccountProxyUsage: () => Promise.resolve(),
        refreshProviderUsage: () => Promise.resolve(),
      });

      const usageRoute = routeMod.createProviderUsageDaemonRoute({
        source: {
          read: (signal) => {
            if (signal) signals.push(signal);
            return reader.load(signal);
          },
          onChanged: (listener) => {
            changeListener = listener;
            return (): void => {
              changeListener = undefined;
            };
          },
          onSignInChanged: () => (): void => undefined,
          onAccountsChanged: () => (): void => undefined,
        },
        sessions: {
          run: (_op, fn) =>
            fn(
              {
                instruction,
                query,
                signal: new AbortController().signal,
                manifest: { has: () => true },
                identity: {},
              } as unknown as Parameters<typeof fn>[0],
              {
                metadata: {
                  deadlineAt: new Date(Date.now() + 5_000).toISOString(),
                },
                signal: new AbortController().signal,
              },
            ),
        },
        onReconnect: () => (): void => undefined,
      });

      try {
        // Seed a prior snapshot holding old@example.com.
        const seeded = await usageRoute.load();
        expect(JSON.stringify(seeded)).toContain('old@example.com');

        // Switch to a stalled read and trigger a change so sync re-reads.
        mode = 'stall';
        changeListener?.();
        const timedOut = usageRoute.load().then(
          (): unknown => 'answered',
          (error: unknown): unknown => error,
        );
        for (let step = 0; step < 4; step += 1) {
          await jest.advanceTimersByTimeAsync(5_000);
          await settle();
        }

        const refusal = await timedOut;
        expect(refusal).toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'worker.agent.providerUsage.daemonUnavailable',
            retry: { kind: 'same_request' },
          },
        });
        // Prior snapshot was withdrawn with an absent unavailable revision.
        expect(getHeld()?.state).toEqual({
          kind: 'absent',
          reason: 'unavailable',
        });
        // AbortSignal fired immediately on timeout, cleaning up reader listeners
        // even while the stalled accountProxySource promise never settles.
        expect(signals.at(-1)?.aborted).toBe(true);
        expect(activeCommitListeners).toBe(0);
        // Committing a proxy preference after abort must not throw or resurrect stalled reads.
        commits.notifyAccountProxyPreferencesCommitted();

        // Next load succeeds cleanly with new@example.com.
        mode = 'recover';
        const recovered = await usageRoute.load();
        expect(JSON.stringify(recovered)).toContain('new@example.com');
        expect(JSON.stringify(recovered)).not.toContain('old@example.com');
      } finally {
        usageRoute.dispose();
        commitSubSpy.mockRestore();
        platformSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('holds a terminal Codex sign-in fence across failed suspend, handles throwing fence listeners, and keeps cutover unconfirmed when managed suspension fails', async () => {
      const MOCKED = [
        '@canopy/core-runtime/node/agent/session',
        '../../codex/runtime-service',
        '../../observability',
        '../../auth/daemon-provider-auth-route',
      ] as const;

      let suspendImpl: () => Promise<number> = () =>
        Promise.reject(new Error('suspend failed'));
      const suspendMock = jest.fn((): Promise<number> => suspendImpl());
      const transitionCalls: Array<{
        readonly cutoverConfirmed?: boolean;
        readonly cutoverGeneration?: number;
      }> = [];
      let shouldThrowOnFence = false;

      jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
        agentSessionRuntime: (): Record<string, unknown> => ({
          invalidateProviderAuthSessions: (): Promise<void> =>
            Promise.resolve(),
        }),
      }));
      jest.doMock('../../codex/runtime-service', () => ({
        getCodexRuntimeService: (): Record<string, unknown> => ({
          admin: (): Record<string, unknown> => ({
            suspendWorkersForExternalAuthChange: suspendMock,
            request: (): Promise<never> =>
              Promise.reject(new Error('no probe in test')),
          }),
        }),
      }));
      jest.doMock('../../observability', () => ({
        peekObservabilityService: (): Record<string, unknown> => ({
          noteCodexAccountTransition: (options?: {
            readonly cutoverConfirmed?: boolean;
            readonly cutoverGeneration?: number;
          }): void => {
            transitionCalls.push(options ?? {});
            if (shouldThrowOnFence) {
              shouldThrowOnFence = false;
              throw new Error('listener boom');
            }
          },
        }),
      }));
      jest.doMock('../../auth/daemon-provider-auth-route', () => ({
        selectDaemonProviderAuth: (): boolean => false,
        observeProviderAuthOnDaemon: (): Promise<never> =>
          Promise.reject(new Error('offline')),
      }));

      try {
        await jest.isolateModulesAsync(async () => {
          const providerAuth: typeof ProviderAuthStateModule =
            await import('../../auth/provider-auth-state');
          const transition =
            await import('../../auth/codex-account-transition');

          // 1. Failed suspend (reaching suspendWorkersForExternalAuthChange)
          // releases active holds and records cutoverConfirmed: false.
          await providerAuth
            .checkCodexAuthStatusObserved('terminal-sign-in', {
              forceAuthenticatedInvalidation: true,
              prepareExplicitTransitionBeforeProbe: true,
            })
            .catch(() => undefined);

          expect(suspendMock).toHaveBeenCalledTimes(1);
          expect(transition.isCodexAccountTransitionDraining()).toBe(false);
          expect(transition.isCodexAccountCutoverPending()).toBe(false);
          expect(transitionCalls.at(-1)?.cutoverConfirmed).toBe(false);
          expect(transitionCalls.at(-1)?.cutoverGeneration).toBeGreaterThan(0);

          // 2. A throwing fence listener still reaches suspend and releases
          // active holds cleanly.
          shouldThrowOnFence = true;
          await providerAuth
            .checkCodexAuthStatusObserved('terminal-sign-in', {
              forceAuthenticatedInvalidation: true,
              prepareExplicitTransitionBeforeProbe: true,
            })
            .catch(() => undefined);

          expect(suspendMock).toHaveBeenCalledTimes(2);
          expect(transition.isCodexAccountTransitionDraining()).toBe(false);
          expect(transition.isCodexAccountCutoverPending()).toBe(false);
          expect(transitionCalls.at(-1)?.cutoverConfirmed).toBe(false);

          // 3. Subsequent successful suspend records cutoverConfirmed: true
          // with a strictly newer cutover generation.
          const failedGen = transitionCalls.at(-1)?.cutoverGeneration ?? 0;
          suspendImpl = (): Promise<number> => Promise.resolve(1);
          await providerAuth
            .checkCodexAuthStatusObserved('terminal-sign-in', {
              forceAuthenticatedInvalidation: true,
              prepareExplicitTransitionBeforeProbe: true,
            })
            .catch(() => undefined);

          expect(suspendMock).toHaveBeenCalledTimes(3);
          expect(transition.isCodexAccountTransitionDraining()).toBe(false);
          expect(transition.isCodexAccountCutoverPending()).toBe(false);
          expect(transitionCalls.at(-1)?.cutoverConfirmed).toBe(true);
          expect(
            transitionCalls.at(-1)?.cutoverGeneration ?? 0,
          ).toBeGreaterThan(failedGen);

          // 4. Managed verification after failed lease readiness passes
          // cutoverConfirmed: false into commitVerifiedCodexAccount so the
          // shared usage fence stays latched.
          await providerAuth.commitVerifiedCodexAccount(
            {
              authenticated: true,
              accountLabel: 'managed@example.com',
              detail: null,
              error: null,
              accountEmail: 'managed@example.com',
              accountKind: 'subscription',
            },
            { cutoverConfirmed: false },
          );
          expect(transitionCalls.at(-1)?.cutoverConfirmed).toBe(false);
        });
      } finally {
        for (const name of MOCKED) jest.dontMock(name);
      }
    });

    it('revalidates proxy route targets and first broker requests, fences disconnect/opt-out synchronously, prevents reconnect from restoring deleted accounts, and ignores late DELETE replies on replaced connections', async () => {
      const MOCKED = [
        '../../lib/daemon-account-proxy-route',
        '../../lib/preferences-store',
        '../../lib/account-proxy-credential-store',
        '../../account-proxy/management-client',
        '../../lib/window-send',
        '../../lib/model-gateway-state',
        '../../account-proxy/chat-pins-lazy',
        '@canopy/core-runtime/node/agent/providers/codex',
      ] as const;

      interface CapturedBrokerRoute {
        readonly resolveToken: () => Promise<unknown>;
        readonly prepareRequest?: (request: {
          readonly path: string;
          readonly body: Buffer;
        }) => Promise<unknown>;
        readonly beforeDispatch?: (dispatchTag?: unknown) => unknown;
      }
      const tagOf = (resolved: unknown): unknown =>
        typeof resolved === 'object' && resolved !== null
          ? (resolved as { readonly dispatchTag?: unknown }).dispatchTag
          : undefined;
      let lastRegisteredRoute: CapturedBrokerRoute | null = null;
      const getCapturedRoute = (): CapturedBrokerRoute | null =>
        lastRegisteredRoute;

      const conn = {
        id: 'conn-race',
        kind: 'server' as const,
        url: 'https://proxy.example.test',
      };
      let currentPrefs = {
        accountProxyEnabled: true,
        accountProxyConnection: conn as typeof conn | null,
        accountProxyKeepChatOnOneAccount: true,
        accountProxyRouteClaude: false,
        accountProxyRouteCodex: true,
        accountProxyLocalStartWithApp: false,
      };
      let credLoadGate: Promise<unknown> | null = null;
      let mgmtRefreshGate: Promise<unknown> | null = null;
      let deleteGate: Promise<unknown> | null = null;
      let saveCredsGate: Promise<unknown> | null = null;
      let saveCredsStarted: (() => void) | null = null;
      let storedClientKey: string | null = 'client-key-1';
      let apiKeys: string[] = [];
      let apiKeysGetGate: Promise<unknown> | null = null;
      let apiKeysGetStarted: (() => void) | null = null;
      let credentialsStarted: (() => void) | null = null;
      let prefsWriteGate: Promise<unknown> | null = null;
      let prefsWriteStarted: (() => void) | null = null;
      let prefsWriteError: Error | null = null;
      let restoreCredsGate: Promise<unknown> | null = null;
      let restoreCredsStarted: (() => void) | null = null;
      let restoreCredsError: Error | null = null;
      let storedKeyRejection: {
        readonly code: 'unauthorized';
        readonly at: number;
      } | null = null;
      const credRestores: Array<{
        readonly id: string;
        readonly credentials: unknown;
      }> = [];
      const credSaves: Array<{
        readonly id: string;
        readonly credentials: unknown;
      }> = [];
      const credDeletes: string[] = [];
      const mgmtRequests: Array<{
        readonly method: string;
        readonly path: string;
      }> = [];
      const mgmtFilesByUrl = new Map<string, Array<Record<string, unknown>>>([
        [
          conn.url,
          [
            {
              auth_index: 'a1a1a1a1',
              provider: 'codex',
              email: 'retired-del@example.com',
              name: 'codex-a1a1a1a1.json',
              status: 'active',
            },
          ],
        ],
      ]);

      let canonicalPrefs: typeof currentPrefs | undefined;
      // Preserve the real account-proxy decision handlers while the
      // preference and credential ports below exercise commit races.
      jest.doMock('../../lib/daemon-account-proxy-route', () => {
        const { createAccountProxyDesktopModule } = jest.requireActual<
          typeof AccountProxyDesktopModule
        >('@canopy/core-runtime/node/account-proxy/desktop');
        const { DESKTOP_DISPATCH_TAG_PRINCIPAL } = jest.requireActual<
          typeof CoreRuntimeModule
        >('@canopy/core-runtime');
        const { DEFAULT_PREFERENCES } = jest.requireActual<
          typeof PreferencesDomainModule
        >('@canopy/core-runtime/node/preferences/domain');
        const { handlers } = createAccountProxyDesktopModule(
          () =>
            Promise.resolve({
              ...DEFAULT_PREFERENCES,
              ...(canonicalPrefs ?? currentPrefs),
            }),
          { root: 'unused', platform: 'linux' },
        );
        const invoke = (action: string, params: unknown): unknown => {
          const handle = (
            action === 'status' ? handlers.queries : handlers.instructions
          )['core.integration.accountProxy.desktop.' + action];
          if (!handle) throw new Error('Missing account proxy operation');
          return handle(params, {
            caller: {
              principalId: 'desktop',
              authorityId: 'local-desktop',
              clientInstanceId: 'electron-main:account-proxy',
              interfaceKind: 'desktop',
              dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
              grants: ['core.integration.accountProxy.desktop.host'],
            },
            metadata: {},
            signal: new AbortController().signal,
            requestId: 'proxy-race',
          });
        };
        return {
          daemonAccountProxy: {
            status: (refresh: boolean, refreshUsage: boolean): unknown =>
              invoke('status', { refresh, refreshUsage }),
            connect: (url: string, hasKey: boolean): unknown =>
              invoke('connect', { url, hasKey }),
            removeAccount: (facts: unknown): unknown =>
              invoke('removeAccount', facts),
          },
        };
      });
      jest.doMock('../../lib/preferences-store', () => ({
        readPreferencesFile: (): Promise<typeof currentPrefs> =>
          Promise.resolve({ ...currentPrefs }),
        readPreferencesFileDetailed: (): Promise<{
          readonly authority: string;
          readonly preferences: typeof currentPrefs;
        }> =>
          Promise.resolve({
            authority: 'ok',
            preferences: { ...currentPrefs },
          }),
        updatePreferencesFile: async (
          updater: (p: typeof currentPrefs) => typeof currentPrefs | null,
        ): Promise<typeof currentPrefs> => {
          prefsWriteStarted?.();
          if (prefsWriteGate) await prefsWriteGate;
          const next = updater({ ...currentPrefs });
          if (prefsWriteError) throw prefsWriteError;
          // A null update saves nothing, as the real store does.
          currentPrefs = next ?? currentPrefs;
          return { ...currentPrefs };
        },
      }));
      jest.doMock('../../lib/account-proxy-credential-store', () => ({
        AccountProxyStorageUnavailableError: class extends Error {},
        loadAccountProxyCredentials: async (): Promise<{
          readonly managementKey: string;
          readonly clientKey: string | null;
          readonly keyRejection: typeof storedKeyRejection;
        }> => {
          if (credLoadGate) await credLoadGate;
          return {
            managementKey: 'mgmt-key',
            clientKey: storedClientKey,
            keyRejection: storedKeyRejection,
          };
        },
        restoreAccountProxyCredentials: async (
          id: string,
          credentials: unknown,
        ): Promise<void> => {
          credRestores.push({ id, credentials });
          restoreCredsStarted?.();
          if (restoreCredsGate) await restoreCredsGate;
          if (restoreCredsError) throw restoreCredsError;
        },
        deleteAccountProxyCredentials: (id: string): Promise<void> => {
          credDeletes.push(id);
          return Promise.resolve();
        },
        markAccountProxyKeyRejected: (): Promise<void> => Promise.resolve(),
        saveAccountProxyCredentials: async (
          id: string,
          credentials: unknown,
        ): Promise<void> => {
          credSaves.push({ id, credentials });
          saveCredsStarted?.();
          if (saveCredsGate) await saveCredsGate;
        },
      }));
      jest.doMock('../../account-proxy/management-client', () => ({
        AccountProxyManagementError: class extends Error {
          code = 'unexpected';
        },
        requestAccountProxyManagement: async (req: {
          baseUrl?: string;
          method: string;
          path: string;
          body?: unknown;
        }): Promise<{
          readonly body: unknown;
          readonly version: string;
        }> => {
          const urlKey = req.baseUrl ?? conn.url;
          mgmtRequests.push({ method: req.method, path: req.path });
          if (req.path === '/config/access/api-keys') {
            if (req.method === 'PUT') {
              apiKeys = Array.isArray(req.body)
                ? (req.body as unknown[]).filter(
                    (value): value is string => typeof value === 'string',
                  )
                : [];
              return { body: {}, version: '1.0.0' };
            }
            apiKeysGetStarted?.();
            if (apiKeysGetGate) await apiKeysGetGate;
            return { body: [...apiKeys], version: '1.0.0' };
          }
          if (req.method === 'DELETE') {
            if (deleteGate) await deleteGate;
            mgmtFilesByUrl.set(urlKey, []);
            return { body: {}, version: '1.0.0' };
          }
          if (req.path === '/credentials') {
            credentialsStarted?.();
            if (mgmtRefreshGate) await mgmtRefreshGate;
            return {
              body: { files: mgmtFilesByUrl.get(urlKey) ?? [] },
              version: '1.0.0',
            };
          }
          if (req.path === '/config') {
            return {
              body: {
                routing: {
                  strategy: 'round-robin',
                  'session-affinity': true,
                },
              },
              version: '1.0.0',
            };
          }
          return { body: {}, version: '1.0.0' };
        },
      }));
      jest.doMock('../../lib/window-send', () => ({
        sendToAllWindows: (): void => undefined,
      }));
      jest.doMock('../../lib/model-gateway-state', () => ({
        getModelGatewayRequirementForOwner: (): Promise<{
          readonly kind: 'unrestricted';
        }> => Promise.resolve({ kind: 'unrestricted' }),
      }));
      jest.doMock('../../account-proxy/chat-pins-lazy', () => ({
        chatPins: (): Record<string, unknown> => ({
          usesNativeClaudeSignIn: (): Promise<boolean> =>
            Promise.resolve(false),
          refuseUnservedPin: (): Promise<void> => Promise.resolve(),
          noteAccountProxyResponse: (): void => undefined,
          prepareChatPinRequest: (
            _options: unknown,
            _connectionId: unknown,
            request: { readonly body: Buffer },
          ): Promise<{ readonly kind: 'forward'; readonly body: Buffer }> =>
            Promise.resolve({ kind: 'forward', body: request.body }),
        }),
      }));
      jest.doMock('@canopy/core-runtime/node/agent/providers/codex', () => ({
        getCodexGatewayProxyService: (): Record<string, unknown> => ({
          registerRoute: (
            registered: CapturedBrokerRoute,
          ): Promise<{
            readonly baseUrl: string;
            readonly token: string;
          }> => {
            lastRegisteredRoute = registered;
            return Promise.resolve({
              baseUrl: 'http://127.0.0.1:43210/route',
              token: 'broker-token',
            });
          },
        }),
      }));

      try {
        await jest.isolateModulesAsync(async () => {
          const commits: typeof AccountProxyPreferenceCommitsModule =
            await import('../../account-proxy/preference-commits');
          const proxyService = await import('../../account-proxy/service');
          const proxyRouting = await import('../../account-proxy/routing');

          // A pending preference write can change routing before the commit
          // revision advances, even on the same connection.
          canonicalPrefs = { ...currentPrefs, accountProxyRouteCodex: false };
          await expect(
            proxyService.readAccountProxyDesktopStatus(false, false),
          ).rejects.toThrow('The connection changed');
          canonicalPrefs = undefined;

          // Warm snapshot with account a1.
          const initial = await proxyService.getAccountProxyStatus({
            refresh: true,
          });
          expect(JSON.stringify(initial.accounts)).toContain(
            'retired-del@example.com',
          );

          // 1. Disabling routeCodex while getAccountProxyRouteTarget awaits
          // credentials forces re-evaluation and returns null.
          const holdCreds = Promise.withResolvers<void>();
          credLoadGate = holdCreds.promise;
          const targetPending = proxyService.getAccountProxyRouteTarget(
            'codex',
            { allowRepair: false },
          );
          await settle();
          await settle();
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: false };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: true },
            next: { accountProxyRouteCodex: false },
          });
          credLoadGate = null;
          holdCreds.resolve();
          await expect(targetPending).resolves.toBeNull();

          // Restore routeCodex=true for broker first-request checks.
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: true };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: false },
            next: { accountProxyRouteCodex: true },
          });

          // 1b. Broker first-request revalidation: disabling routeCodex while
          // resolveToken awaits client-key load returns null.
          lastRegisteredRoute = null;
          const routeForTokenRace =
            await proxyRouting.resolveAccountProxySessionRoute({
              harness: 'codex',
              model: undefined,
              sessionId: 'sess-token-race',
              resolveWorkOwner: () => Promise.resolve(undefined),
            });
          expect(routeForTokenRace).not.toBeNull();
          const capturedTokenRoute = getCapturedRoute();
          if (!capturedTokenRoute) {
            throw new Error('expected broker route to be registered');
          }
          const holdTokenCreds = Promise.withResolvers<void>();
          credLoadGate = holdTokenCreds.promise;
          const tokenPromise = capturedTokenRoute.resolveToken();
          await settle();
          await settle();
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: false };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: true },
            next: { accountProxyRouteCodex: false },
          });
          credLoadGate = null;
          holdTokenCreds.resolve();
          await expect(tokenPromise).resolves.toBeNull();

          // 1c. Broker first-request revalidation: disabling routeCodex after
          // resolveToken succeeds and before prepareRequest returns 503.
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: true };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: false },
            next: { accountProxyRouteCodex: true },
          });
          lastRegisteredRoute = null;
          const routeForPrepRace =
            await proxyRouting.resolveAccountProxySessionRoute({
              harness: 'codex',
              model: undefined,
              sessionId: 'sess-prep-race',
              resolveWorkOwner: () => Promise.resolve(undefined),
            });
          expect(routeForPrepRace).not.toBeNull();
          const capturedPrepRoute = getCapturedRoute();
          if (!capturedPrepRoute) {
            throw new Error('expected broker route to be registered');
          }
          const resolvedToken = await capturedPrepRoute.resolveToken();
          expect(resolvedToken).toMatchObject({ token: 'client-key-1' });
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: false };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: true },
            next: { accountProxyRouteCodex: false },
          });
          const prepared = await capturedPrepRoute.prepareRequest?.({
            path: '/v1/responses',
            body: Buffer.from('{}'),
          });
          expect(prepared).toMatchObject({ kind: 'respond', status: 503 });

          // 1d. Broker same-tick beforeDispatch gate: prepareRequest succeeds
          // without flipping firstRequestDispatched; disabling routing AFTER
          // prepareRequest (or after a cancelled client skips dispatch) blocks
          // dispatch with 503 before fetch() runs.
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: true };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: false },
            next: { accountProxyRouteCodex: true },
          });
          lastRegisteredRoute = null;
          await proxyRouting.resolveAccountProxySessionRoute({
            harness: 'codex',
            model: undefined,
            sessionId: 'sess-dispatch-race',
            resolveWorkOwner: () => Promise.resolve(undefined),
          });
          const capturedDispatchRoute = getCapturedRoute();
          if (!capturedDispatchRoute) {
            throw new Error('expected broker route to be registered');
          }
          const dispatchToken = await capturedDispatchRoute.resolveToken();
          expect(dispatchToken).toMatchObject({ token: 'client-key-1' });
          const readyPrepared = await capturedDispatchRoute.prepareRequest?.({
            path: '/v1/responses',
            body: Buffer.from('{}'),
          });
          expect(readyPrepared).toMatchObject({ kind: 'forward' });
          // Disable routing after prepareRequest returned, before beforeDispatch:
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: false };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: true },
            next: { accountProxyRouteCodex: false },
          });
          expect(
            capturedDispatchRoute.beforeDispatch?.(tagOf(dispatchToken)),
          ).toMatchObject({
            kind: 'respond',
            status: 503,
          });

          // 1e. Same-server reconnect rotating credentials between resolveToken
          // and beforeDispatch blocks dispatch with 503 without sending the
          // retired bearer.
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: true };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: false },
            next: { accountProxyRouteCodex: true },
          });
          lastRegisteredRoute = null;
          await proxyRouting.resolveAccountProxySessionRoute({
            harness: 'codex',
            model: undefined,
            sessionId: 'sess-reconnect-key-race',
            resolveWorkOwner: () => Promise.resolve(undefined),
          });
          const capturedReconnectRoute = getCapturedRoute();
          if (!capturedReconnectRoute) {
            throw new Error('expected broker route to be registered');
          }
          const reconnectToken = await capturedReconnectRoute.resolveToken();
          expect(reconnectToken).toMatchObject({ token: 'client-key-1' });
          // Reconnect to the same server URL (same id & url, advances connectionEpoch).
          const reconnectDuringRoute = await proxyService.connectAccountProxy({
            url: conn.url,
            managementKey: 'mgmt-key',
          });
          expect(reconnectDuringRoute.ok).toBe(true);
          expect(
            capturedReconnectRoute.beforeDispatch?.(tagOf(reconnectToken)),
          ).toMatchObject({
            kind: 'respond',
            status: 503,
          });

          // Restore routeCodex=true for synchronous disconnect/opt-out check.
          currentPrefs = { ...currentPrefs, accountProxyRouteCodex: true };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyRouteCodex: false },
            next: { accountProxyRouteCodex: true },
          });

          // 2. Synchronous disconnect/opt-out commit immediately retires
          // synchronous usage inventory before async reconciliation runs.
          await proxyService.getAccountProxyStatus({ refresh: true });
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(1);
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyConnection: conn },
            next: { accountProxyConnection: null },
          });
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(0);

          // Re-warm and verify opt-out (`accountProxyEnabled: false`) also
          // clears synchronous usage inventory immediately.
          await proxyService.getAccountProxyStatus({ refresh: true });
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(1);
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyEnabled: true },
            next: { accountProxyEnabled: false },
          });
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(0);

          // 3. Same-server reconnect racing with concurrent DELETE re-reads
          // inside the persistence lock and never restores the deleted account.
          await proxyService.getAccountProxyStatus({ refresh: true });
          const holdSave = Promise.withResolvers<void>();
          saveCredsGate = holdSave.promise;
          const reconnectPromise = proxyService.connectAccountProxy({
            url: conn.url,
            managementKey: 'mgmt-key',
          });
          await settle();
          await settle();
          // While reconnect holds before persistence completes, DELETE removes a1.
          await proxyService.removeAccountProxyAccount('a1a1a1a1');
          expect(mgmtFilesByUrl.get(conn.url)).toHaveLength(0);
          saveCredsGate = null;
          holdSave.resolve();
          const reconnectResult = await reconnectPromise;
          expect(reconnectResult.ok).toBe(true);
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(0);

          // 4a. removeAccountProxyAccount evicts immediately after DELETE even
          // while the follow-up refresh is still pending.
          mgmtFilesByUrl.set(conn.url, [
            {
              auth_index: 'd4d4d4d4',
              provider: 'codex',
              email: 'evict-mid-refresh@example.com',
              name: 'codex-d4d4d4d4.json',
              status: 'active',
            },
          ]);
          await proxyService.getAccountProxyStatus({ refresh: true });
          const holdRefresh = Promise.withResolvers<void>();
          mgmtRefreshGate = holdRefresh.promise;
          const removalMidRefresh =
            proxyService.removeAccountProxyAccount('d4d4d4d4');
          await settle();
          await settle();
          await settle();
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(0);
          mgmtRefreshGate = null;
          holdRefresh.resolve();
          await removalMidRefresh;

          // 4b. A late DELETE settling after connection replacement leaves the
          // replacement connection's inventory intact.
          mgmtFilesByUrl.set(conn.url, [
            {
              auth_index: 'b2b2b2b2',
              provider: 'codex',
              email: 'old-conn@example.com',
              name: 'codex-b2b2b2b2.json',
              status: 'active',
            },
          ]);
          await proxyService.getAccountProxyStatus({ refresh: true });
          const holdDelete = Promise.withResolvers<void>();
          deleteGate = holdDelete.promise;
          const staleDelete = proxyService
            .removeAccountProxyAccount('b2b2b2b2')
            .catch(() => undefined);
          await settle();
          await settle();
          // Replace connection with conn-2 and warm its inventory.
          const conn2 = {
            id: 'conn-2',
            kind: 'server' as const,
            url: 'https://proxy-2.example.test',
          };
          currentPrefs = { ...currentPrefs, accountProxyConnection: conn2 };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyConnection: conn },
            next: { accountProxyConnection: conn2 },
          });
          mgmtFilesByUrl.set(conn2.url, [
            {
              auth_index: 'c3c3c3c3',
              provider: 'codex',
              email: 'replacement@example.com',
              name: 'codex-c3c3c3c3.json',
              status: 'active',
            },
          ]);
          await proxyService.getAccountProxyStatus({ refresh: true });
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(1);
          // Old conn-1 DELETE settles late: must NOT wipe conn-2 inventory.
          deleteGate = null;
          holdDelete.resolve();
          await staleDelete;
          const afterLateDelete =
            proxyService.getAccountProxyUsageProjectionInventory();
          expect(afterLateDelete.accounts).toHaveLength(1);
          expect(afterLateDelete.accounts[0]?.label).toBe(
            'replacement@example.com',
          );

          // 4c. Concurrent DELETEs on the same active connection share
          // connectionEpoch, so both evict their deleted accounts cleanly.
          mgmtFilesByUrl.set(conn2.url, [
            {
              auth_index: 'e1e1e1e1',
              provider: 'codex',
              email: 'concurrent-1@example.com',
              name: 'codex-e1e1e1e1.json',
              status: 'active',
            },
            {
              auth_index: 'e2e2e2e2',
              provider: 'codex',
              email: 'concurrent-2@example.com',
              name: 'codex-e2e2e2e2.json',
              status: 'active',
            },
          ]);
          await proxyService.getAccountProxyStatus({ refresh: true });
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(2);
          const holdSecondRefresh = Promise.withResolvers<void>();
          mgmtRefreshGate = holdSecondRefresh.promise;
          const del1 = proxyService.removeAccountProxyAccount('e1e1e1e1');
          const del2 = proxyService.removeAccountProxyAccount('e2e2e2e2');
          await settle();
          await settle();
          await settle();
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(0);
          mgmtRefreshGate = null;
          holdSecondRefresh.resolve();
          await Promise.all([del1, del2]);

          // 4d. A DELETE that acknowledges after a same-server reconnect still
          // evicts the deleted account from the reconnected snapshot.
          mgmtFilesByUrl.set(conn2.url, [
            {
              auth_index: 'f1f1f1f1',
              provider: 'codex',
              email: 'delete-after-reconnect@example.com',
              name: 'codex-f1f1f1f1.json',
              status: 'active',
            },
          ]);
          await proxyService.getAccountProxyStatus({ refresh: true });
          const holdDeleteAcrossReconnect = Promise.withResolvers<void>();
          deleteGate = holdDeleteAcrossReconnect.promise;
          const deleteAcrossReconnect =
            proxyService.removeAccountProxyAccount('f1f1f1f1');
          await settle();
          await settle();
          // Same-server reconnect installs pre-DELETE snapshot containing f1.
          const sameServerReconnect = await proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key',
          });
          expect(sameServerReconnect.ok).toBe(true);
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(1);
          // Now DELETE acknowledges on the same server: must evict f1.
          deleteGate = null;
          holdDeleteAcrossReconnect.resolve();
          await deleteAcrossReconnect;
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(0);

          // 5a. Overlapping broker requests across a reconnect that rotates the
          // client key: request B loading the new key and dispatching first
          // cannot vouch for request A, which still holds the retired key.
          mgmtFilesByUrl.set(conn2.url, [
            {
              auth_index: '0a0a0a0a',
              provider: 'codex',
              email: 'overlap@example.com',
              name: 'codex-0a0a0a0a.json',
              status: 'active',
            },
          ]);
          await proxyService.getAccountProxyStatus({ refresh: true });
          lastRegisteredRoute = null;
          await proxyRouting.resolveAccountProxySessionRoute({
            harness: 'codex',
            model: undefined,
            sessionId: 'sess-overlap-rotation',
            resolveWorkOwner: () => Promise.resolve(undefined),
          });
          const overlapRoute = getCapturedRoute();
          if (!overlapRoute) {
            throw new Error('expected broker route to be registered');
          }
          storedClientKey = 'client-key-1';
          const tokenA = await overlapRoute.resolveToken();
          expect(tokenA).toMatchObject({ token: 'client-key-1' });
          apiKeys = ['client-key-2'];
          storedClientKey = 'client-key-2';
          const rotateReconnect = await proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key',
          });
          expect(rotateReconnect.ok).toBe(true);
          const tokenB = await overlapRoute.resolveToken();
          expect(tokenB).toMatchObject({ token: 'client-key-2' });
          expect(overlapRoute.beforeDispatch?.(tagOf(tokenB))).toBeNull();
          expect(overlapRoute.beforeDispatch?.(tagOf(tokenA))).toMatchObject({
            kind: 'respond',
            status: 503,
          });

          // 5b. A key read while a reconnect is checking (and may be
          // rotating) it is refused at dispatch, during and after the
          // rotation.
          const holdKeyCheck = Promise.withResolvers<void>();
          const keyCheckStarted = Promise.withResolvers<void>();
          apiKeysGetGate = holdKeyCheck.promise;
          apiKeysGetStarted = (): void => keyCheckStarted.resolve();
          const rotatingReconnect = proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key',
          });
          await keyCheckStarted.promise;
          apiKeysGetStarted = null;
          const tokenDuringRotation = await overlapRoute.resolveToken();
          expect(tokenDuringRotation).toMatchObject({ token: 'client-key-2' });
          expect(
            overlapRoute.beforeDispatch?.(tagOf(tokenDuringRotation)),
          ).toMatchObject({ kind: 'respond', status: 503 });
          apiKeysGetGate = null;
          holdKeyCheck.resolve();
          await expect(rotatingReconnect).resolves.toMatchObject({ ok: true });
          expect(
            overlapRoute.beforeDispatch?.(tagOf(tokenDuringRotation)),
          ).toMatchObject({ kind: 'respond', status: 503 });
          const tokenAfterRotation = await overlapRoute.resolveToken();
          expect(
            overlapRoute.beforeDispatch?.(tagOf(tokenAfterRotation)),
          ).toBeNull();

          // 5c. An opt-out that lands while a reconnect saves its key stops
          // the reconnect's inventory re-read and install: no management
          // request follows the opt-out and no account rows are published.
          const holdSaveForOptOut = Promise.withResolvers<void>();
          const saveForOptOutStarted = Promise.withResolvers<void>();
          saveCredsGate = holdSaveForOptOut.promise;
          saveCredsStarted = (): void => saveForOptOutStarted.resolve();
          const reconnectAcrossOptOut = proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key',
          });
          await saveForOptOutStarted.promise;
          saveCredsStarted = null;
          const requestsAtOptOut = mgmtRequests.length;
          currentPrefs = { ...currentPrefs, accountProxyEnabled: false };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyEnabled: true },
            next: { accountProxyEnabled: false },
          });
          saveCredsGate = null;
          holdSaveForOptOut.resolve();
          await reconnectAcrossOptOut;
          expect(mgmtRequests.slice(requestsAtOptOut)).toEqual([]);
          expect(
            proxyService.getAccountProxyUsageProjectionInventory().accounts,
          ).toHaveLength(0);
          currentPrefs = { ...currentPrefs, accountProxyEnabled: true };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyEnabled: false },
            next: { accountProxyEnabled: true },
          });

          // 5c'. An opt-out while the reconnect's key check is in flight
          // saves nothing and sends nothing more.
          const holdConnectKeyCheck = Promise.withResolvers<void>();
          const connectKeyCheckStarted = Promise.withResolvers<void>();
          apiKeysGetGate = holdConnectKeyCheck.promise;
          apiKeysGetStarted = (): void => connectKeyCheckStarted.resolve();
          let savesAfterOptOut = 0;
          const reconnectKeyCheckOptOut = proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key',
          });
          await connectKeyCheckStarted.promise;
          apiKeysGetStarted = null;
          const requestsAtKeyCheckOptOut = mgmtRequests.length;
          saveCredsStarted = (): void => {
            savesAfterOptOut += 1;
          };
          currentPrefs = { ...currentPrefs, accountProxyEnabled: false };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyEnabled: true },
            next: { accountProxyEnabled: false },
          });
          apiKeysGetGate = null;
          holdConnectKeyCheck.resolve();
          await expect(reconnectKeyCheckOptOut).resolves.toMatchObject({
            ok: false,
          });
          saveCredsStarted = null;
          expect(savesAfterOptOut).toBe(0);
          expect(mgmtRequests.slice(requestsAtKeyCheckOptOut)).toEqual([]);
          currentPrefs = { ...currentPrefs, accountProxyEnabled: true };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyEnabled: false },
            next: { accountProxyEnabled: true },
          });

          // 5d. Key repair in a route lookup: an opt-out that lands while the
          // first key-list GET is pending stops the repair before its PUT and
          // verification GETs.
          await proxyService.getAccountProxyStatus({ refresh: true });
          storedClientKey = null;
          apiKeys = ['other-device-key'];
          const holdRepairList = Promise.withResolvers<void>();
          const repairListStarted = Promise.withResolvers<void>();
          apiKeysGetGate = holdRepairList.promise;
          apiKeysGetStarted = (): void => repairListStarted.resolve();
          const repairLookup = proxyService.getAccountProxyRouteTarget(
            'codex',
            { allowRepair: true },
          );
          await repairListStarted.promise;
          apiKeysGetStarted = null;
          const requestsAtRepairOptOut = mgmtRequests.length;
          currentPrefs = { ...currentPrefs, accountProxyEnabled: false };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyEnabled: true },
            next: { accountProxyEnabled: false },
          });
          apiKeysGetGate = null;
          holdRepairList.resolve();
          await expect(repairLookup).resolves.toBeNull();
          expect(mgmtRequests.slice(requestsAtRepairOptOut)).toEqual([]);
          expect(apiKeys).toEqual(['other-device-key']);

          const optIn = (): void => {
            currentPrefs = { ...currentPrefs, accountProxyEnabled: true };
            commits.noteAccountProxyPreferenceCommit({
              previous: { accountProxyEnabled: false },
              next: { accountProxyEnabled: true },
            });
          };
          const optOut = (): void => {
            currentPrefs = { ...currentPrefs, accountProxyEnabled: false };
            commits.noteAccountProxyPreferenceCommit({
              previous: { accountProxyEnabled: true },
              next: { accountProxyEnabled: false },
            });
          };
          optIn();
          // An open server (no client keys): connects below check it in one
          // request, without the key-write settle wait.
          apiKeys = [];

          // 6a. An opt-out while a connect's first `/credentials` read is
          // pending sends no `/config` with the management key.
          const holdFirstCredentials = Promise.withResolvers<void>();
          const firstCredentialsStarted = Promise.withResolvers<void>();
          mgmtRefreshGate = holdFirstCredentials.promise;
          credentialsStarted = (): void => firstCredentialsStarted.resolve();
          const connectAcrossFirstRead = proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key',
          });
          await firstCredentialsStarted.promise;
          credentialsStarted = null;
          const requestsAtFirstRead = mgmtRequests.length;
          optOut();
          mgmtRefreshGate = null;
          holdFirstCredentials.resolve();
          await expect(connectAcrossFirstRead).resolves.toMatchObject({
            ok: false,
          });
          expect(mgmtRequests.slice(requestsAtFirstRead)).toEqual([]);
          optIn();

          // 6b. The same for the connect's re-read after an account
          // deletion: an opt-out while its `/credentials` is pending sends
          // no `/config`.
          mgmtFilesByUrl.set(conn2.url, [
            {
              auth_index: '0b0b0b0b',
              provider: 'codex',
              email: 'reread@example.com',
              name: 'codex-0b0b0b0b.json',
              status: 'active',
            },
          ]);
          await proxyService.getAccountProxyStatus({ refresh: true });
          const holdRereadSave = Promise.withResolvers<void>();
          const rereadSaveStarted = Promise.withResolvers<void>();
          saveCredsGate = holdRereadSave.promise;
          saveCredsStarted = (): void => rereadSaveStarted.resolve();
          const connectWithReread = proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key',
          });
          await rereadSaveStarted.promise;
          saveCredsStarted = null;
          await proxyService.removeAccountProxyAccount('0b0b0b0b');
          const holdReread = Promise.withResolvers<void>();
          const rereadStarted = Promise.withResolvers<void>();
          mgmtRefreshGate = holdReread.promise;
          credentialsStarted = (): void => rereadStarted.resolve();
          saveCredsGate = null;
          holdRereadSave.resolve();
          await rereadStarted.promise;
          credentialsStarted = null;
          const requestsAtReread = mgmtRequests.length;
          optOut();
          mgmtRefreshGate = null;
          holdReread.resolve();
          await connectWithReread;
          expect(mgmtRequests.slice(requestsAtReread)).toEqual([]);
          optIn();

          // 6c. An opt-out while a connect to another server saves its
          // credentials keeps the saved connection and its credentials, and
          // removes the new server's staged credentials.
          const savedConnection = currentPrefs.accountProxyConnection;
          expect(savedConnection?.id).toBe('conn-2');
          const holdOtherSave = Promise.withResolvers<void>();
          const otherSaveStarted = Promise.withResolvers<void>();
          saveCredsGate = holdOtherSave.promise;
          saveCredsStarted = (): void => otherSaveStarted.resolve();
          const savesBeforeOther = credSaves.length;
          const deletesBeforeOther = credDeletes.length;
          const connectOther = proxyService.connectAccountProxy({
            url: 'https://proxy-3.example.test',
            managementKey: 'mgmt-key-3',
          });
          await otherSaveStarted.promise;
          saveCredsStarted = null;
          optOut();
          saveCredsGate = null;
          holdOtherSave.resolve();
          await expect(connectOther).resolves.toMatchObject({ ok: false });
          expect(currentPrefs.accountProxyConnection).toEqual(savedConnection);
          const stagedId = credSaves[savesBeforeOther]?.id;
          expect(stagedId).toBeDefined();
          expect(stagedId).not.toBe('conn-2');
          expect(credDeletes.slice(deletesBeforeOther)).toEqual([stagedId]);
          optIn();

          // 6d. A cancelled same-server reconnect puts back the credentials
          // its save replaced, with the server's refusal of the old key.
          storedKeyRejection = { code: 'unauthorized', at: 1 };
          const restoresBeforeSame = credRestores.length;
          const holdSameSave = Promise.withResolvers<void>();
          const sameSaveStarted = Promise.withResolvers<void>();
          saveCredsGate = holdSameSave.promise;
          saveCredsStarted = (): void => sameSaveStarted.resolve();
          const savesBeforeSame = credSaves.length;
          const connectSame = proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key-new',
          });
          await sameSaveStarted.promise;
          saveCredsStarted = null;
          optOut();
          saveCredsGate = null;
          holdSameSave.resolve();
          await expect(connectSame).resolves.toMatchObject({ ok: false });
          const sameSaves = credSaves.slice(savesBeforeSame);
          expect(sameSaves).toHaveLength(1);
          expect(sameSaves[0]).toMatchObject({
            id: 'conn-2',
            credentials: {
              managementKey: 'mgmt-key-new',
            },
          });
          expect(credRestores.slice(restoresBeforeSame)).toEqual([
            {
              id: 'conn-2',
              credentials: {
                managementKey: 'mgmt-key',
                clientKey: storedClientKey,
                keyRejection: { code: 'unauthorized', at: 1 },
              },
            },
          ]);
          storedKeyRejection = null;
          optIn();

          // 6e. A preference write that fails before commit discards the
          // staged credentials: restoring the prior record (with its
          // rejection) on a same-server reconnect, or deleting a new server's
          // staged record, before releasing the rotation fence.
          storedKeyRejection = { code: 'unauthorized', at: 2 };
          const savesBeforePrefsFail = credSaves.length;
          const restoresBeforePrefsFail = credRestores.length;
          prefsWriteError = new Error('preferences write failed');
          await expect(
            proxyService.connectAccountProxy({
              url: conn2.url,
              managementKey: 'mgmt-key-prefs-fail',
            }),
          ).rejects.toThrow('preferences write failed');
          prefsWriteError = null;
          const prefsFailSaves = credSaves.slice(savesBeforePrefsFail);
          expect(prefsFailSaves).toHaveLength(1);
          expect(prefsFailSaves[0]).toMatchObject({
            id: 'conn-2',
            credentials: {
              managementKey: 'mgmt-key-prefs-fail',
            },
          });
          expect(credRestores.slice(restoresBeforePrefsFail)).toEqual([
            {
              id: 'conn-2',
              credentials: {
                managementKey: 'mgmt-key',
                clientKey: storedClientKey,
                keyRejection: { code: 'unauthorized', at: 2 },
              },
            },
          ]);
          expect(
            proxyService.isAccountProxyKeyEpochCurrent(
              proxyService.getAccountProxyConnectionEpoch(),
            ),
          ).toBe(true);
          storedKeyRejection = null;

          const savesBeforeOtherPrefsFail = credSaves.length;
          const deletesBeforeOtherPrefsFail = credDeletes.length;
          prefsWriteError = new Error('preferences write failed');
          await expect(
            proxyService.connectAccountProxy({
              url: 'https://proxy-4.example.test',
              managementKey: 'mgmt-key-4',
            }),
          ).rejects.toThrow('preferences write failed');
          prefsWriteError = null;
          const failedStagedId = credSaves[savesBeforeOtherPrefsFail]?.id;
          expect(failedStagedId).toBeDefined();
          expect(failedStagedId).not.toBe('conn-2');
          expect(credDeletes.slice(deletesBeforeOtherPrefsFail)).toEqual([
            failedStagedId,
          ]);
          expect(
            proxyService.isAccountProxyKeyEpochCurrent(
              proxyService.getAccountProxyConnectionEpoch(),
            ),
          ).toBe(true);

          // When the preference write fails with an uncertain outcome (e.g. a
          // lost daemon acknowledgement or outbox directory-flush failure),
          // even if a readable primary file still shows the old connection, do
          // NOT delete the staged credentials (the write may still land or
          // replay) and keep the affected connection fenced against routing.
          const { CanopyOutcomeUnknownError }: typeof CoreClientOutcomeModule =
            await import('@canopy/core-client/outcome');
          const {
            StorageOutcomeUnknownError,
          }: typeof CoreRuntimeStorageModule =
            await import('@canopy/core-runtime/storage');
          const savesBeforeUnknown = credSaves.length;
          const deletesBeforeUnknown = credDeletes.length;
          prefsWriteError = new CanopyOutcomeUnknownError();
          await expect(
            proxyService.connectAccountProxy({
              url: 'https://proxy-5.example.test',
              managementKey: 'mgmt-key-5',
            }),
          ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
          prefsWriteError = null;
          const unknownStagedId = credSaves[savesBeforeUnknown]?.id;
          expect(unknownStagedId).toBeDefined();
          expect(currentPrefs.accountProxyConnection?.id).toBe('conn-2');
          expect(credDeletes.slice(deletesBeforeUnknown)).toEqual([]);
          await expect(
            proxyService.loadAccountProxyClientKey({
              id: unknownStagedId ?? '',
              kind: 'server',
              url: 'https://proxy-5.example.test',
            }),
          ).resolves.toBeUndefined();

          const savesBeforeStorageUnknown = credSaves.length;
          const deletesBeforeStorageUnknown = credDeletes.length;
          prefsWriteError = new StorageOutcomeUnknownError(
            'directory_flush',
            undefined,
          );
          await expect(
            proxyService.connectAccountProxy({
              url: 'https://proxy-6.example.test',
              managementKey: 'mgmt-key-6',
            }),
          ).rejects.toBeInstanceOf(StorageOutcomeUnknownError);
          prefsWriteError = null;
          const storageUnknownStagedId =
            credSaves[savesBeforeStorageUnknown]?.id;
          expect(storageUnknownStagedId).toBeDefined();
          expect(credDeletes.slice(deletesBeforeStorageUnknown)).toEqual([]);
          await expect(
            proxyService.loadAccountProxyClientKey({
              id: storageUnknownStagedId ?? '',
              kind: 'server',
              url: 'https://proxy-6.example.test',
            }),
          ).resolves.toBeUndefined();

          // If credential restore itself fails after a failed same-server
          // preference write, keep the connection fenced until a clean connect
          // commits.
          prefsWriteError = new Error('preferences write failed');
          restoreCredsError = new Error('storage unavailable');
          await expect(
            proxyService.connectAccountProxy({
              url: conn2.url,
              managementKey: 'mgmt-key-restore-fail',
            }),
          ).rejects.toThrow('preferences write failed');
          prefsWriteError = null;
          restoreCredsError = null;
          await expect(
            proxyService.loadAccountProxyClientKey(conn2),
          ).resolves.toBeUndefined();
          await expect(
            proxyService.connectAccountProxy({
              url: conn2.url,
              managementKey: 'mgmt-key',
            }),
          ).resolves.toMatchObject({ ok: true });
          await expect(
            proxyService.loadAccountProxyClientKey(conn2),
          ).resolves.toBe(storedClientKey);

          // 7. A route whose affinity setting changed before its first
          // request is refused rather than sent with the old session headers.
          storedClientKey = 'client-key-7';
          apiKeys = ['client-key-7'];
          mgmtFilesByUrl.set(conn2.url, [
            {
              auth_index: '0c0c0c0c',
              provider: 'codex',
              email: 'affinity@example.com',
              name: 'codex-0c0c0c0c.json',
              status: 'active',
            },
          ]);
          await proxyService.getAccountProxyStatus({ refresh: true });
          lastRegisteredRoute = null;
          await proxyRouting.resolveAccountProxySessionRoute({
            harness: 'codex',
            model: undefined,
            sessionId: 'sess-affinity-change',
            resolveWorkOwner: () => Promise.resolve(undefined),
          });
          const affinityRoute = getCapturedRoute();
          if (!affinityRoute) {
            throw new Error('expected broker route to be registered');
          }
          await expect(affinityRoute.resolveToken()).resolves.toMatchObject({
            token: 'client-key-7',
          });
          currentPrefs = {
            ...currentPrefs,
            accountProxyKeepChatOnOneAccount: false,
          };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyKeepChatOnOneAccount: true },
            next: { accountProxyKeepChatOnOneAccount: false },
          });
          await expect(affinityRoute.resolveToken()).resolves.toBeNull();
          currentPrefs = {
            ...currentPrefs,
            accountProxyKeepChatOnOneAccount: true,
          };
          commits.noteAccountProxyPreferenceCommit({
            previous: { accountProxyKeepChatOnOneAccount: false },
            next: { accountProxyKeepChatOnOneAccount: true },
          });

          // 7b. A key a request loads while a reconnect is still deciding
          // whether to commit (or roll back) its saved key is refused at
          // dispatch, then and afterwards.
          lastRegisteredRoute = null;
          await proxyRouting.resolveAccountProxySessionRoute({
            harness: 'codex',
            model: undefined,
            sessionId: 'sess-commit-fence',
            resolveWorkOwner: () => Promise.resolve(undefined),
          });
          const commitFenceRoute = getCapturedRoute();
          if (!commitFenceRoute) {
            throw new Error('expected broker route to be registered');
          }
          const firstToken = await commitFenceRoute.resolveToken();
          expect(
            commitFenceRoute.beforeDispatch?.(tagOf(firstToken)),
          ).toBeNull();
          const holdCommit = Promise.withResolvers<void>();
          const commitStarted = Promise.withResolvers<void>();
          prefsWriteGate = holdCommit.promise;
          prefsWriteStarted = (): void => commitStarted.resolve();
          const reconnectHeldAtCommit = proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key',
          });
          await commitStarted.promise;
          prefsWriteStarted = null;
          const tokenAtCommit = await commitFenceRoute.resolveToken();
          expect(tokenAtCommit).toMatchObject({ token: 'client-key-7' });
          expect(
            commitFenceRoute.beforeDispatch?.(tagOf(tokenAtCommit)),
          ).toMatchObject({ kind: 'respond', status: 503 });
          prefsWriteGate = null;
          holdCommit.resolve();
          await expect(reconnectHeldAtCommit).resolves.toMatchObject({
            ok: true,
          });
          expect(
            commitFenceRoute.beforeDispatch?.(tagOf(tokenAtCommit)),
          ).toMatchObject({ kind: 'respond', status: 503 });

          // Also when an opt-out advances the connection epoch while a
          // same-server reconnect is rolling back its staged credentials: an
          // already-dispatched route that loads the staged key during the held
          // rollback must not pass its dispatch gate before or after rollback.
          const holdRollbackCommit = Promise.withResolvers<void>();
          const rollbackCommitStarted = Promise.withResolvers<void>();
          const holdRollback = Promise.withResolvers<void>();
          const rollbackStarted = Promise.withResolvers<void>();
          prefsWriteGate = holdRollbackCommit.promise;
          prefsWriteStarted = (): void => rollbackCommitStarted.resolve();
          restoreCredsGate = holdRollback.promise;
          restoreCredsStarted = (): void => rollbackStarted.resolve();
          const reconnectHeldAtRollback = proxyService.connectAccountProxy({
            url: conn2.url,
            managementKey: 'mgmt-key-staged',
          });
          await rollbackCommitStarted.promise;
          prefsWriteStarted = null;
          storedClientKey = 'client-key-staged';
          optOut();
          prefsWriteGate = null;
          holdRollbackCommit.resolve();
          await rollbackStarted.promise;
          restoreCredsStarted = null;
          const tokenDuringRollback = await commitFenceRoute.resolveToken();
          expect(tokenDuringRollback).toMatchObject({
            token: 'client-key-staged',
          });
          expect(
            commitFenceRoute.beforeDispatch?.(tagOf(tokenDuringRollback)),
          ).toMatchObject({ kind: 'respond', status: 503 });
          storedClientKey = 'client-key-7';
          restoreCredsGate = null;
          holdRollback.resolve();
          await expect(reconnectHeldAtRollback).resolves.toMatchObject({
            ok: false,
          });
          expect(
            commitFenceRoute.beforeDispatch?.(tagOf(tokenDuringRollback)),
          ).toMatchObject({ kind: 'respond', status: 503 });
          optIn();
          await proxyService.getAccountProxyStatus({ refresh: true });

          // 8. Key repair in a route lookup retires the replaced key: a
          // request still holding it fails its dispatch gate.
          lastRegisteredRoute = null;
          await proxyRouting.resolveAccountProxySessionRoute({
            harness: 'codex',
            model: undefined,
            sessionId: 'sess-repair-rotation',
            resolveWorkOwner: () => Promise.resolve(undefined),
          });
          const repairRoute = getCapturedRoute();
          if (!repairRoute) {
            throw new Error('expected broker route to be registered');
          }
          const tokenBeforeRepair = await repairRoute.resolveToken();
          expect(tokenBeforeRepair).toMatchObject({ token: 'client-key-7' });
          const clientKeys: typeof ClientKeyModule =
            await import('../../account-proxy/client-key');
          apiKeys = [];
          proxyService.reportAccountProxyClientKeyRejected(
            clientKeys.accountProxyClientKeyFingerprint('client-key-7'),
          );
          const savesBeforeRepair = credSaves.length;
          await proxyService.getAccountProxyRouteTarget('codex', {
            allowRepair: true,
          });
          expect(credSaves.length).toBe(savesBeforeRepair + 1);
          expect(
            repairRoute.beforeDispatch?.(tagOf(tokenBeforeRepair)),
          ).toMatchObject({ kind: 'respond', status: 503 });
        });
      } finally {
        for (const name of MOCKED) jest.dontMock(name);
      }
    });

    it('resolves parallel provider refreshes when another provider publishes a usage revision mid-refresh (CAN-9909)', async () => {
      const {
        createProviderUsageDaemonRoute,
      }: typeof ProviderUsageRouteModule =
        await import('../../agent-providers/daemon-provider-usage-route');
      const { createWorkerAgentProviderUsageModule } =
        await import('@canopy/core-runtime/node/agent/providers');
      const worker = createWorkerAgentProviderUsageModule();
      const usage = { claude: 10, codex: 20 };
      const usageListeners = new Set<() => void>();
      const projection = (): RemoteControlProviderUsageProjection => ({
        updatedAt: '2026-12-20T10:00:00.000Z',
        providers: (['claude', 'codex'] as const).map((provider) => ({
          provider,
          authState: 'authenticated' as const,
          windows: [
            { id: 'primary', label: 'Session', usedPercent: usage[provider] },
          ],
        })),
      });
      const publishUsage = (provider: 'claude' | 'codex'): void => {
        usage[provider] += 1;
        for (const listener of usageListeners) listener();
      };
      let heldRevision = 0;
      const published = async (above: number): Promise<void> => {
        for (let turn = 0; turn < 50 && heldRevision <= above; turn += 1)
          await settle();
        expect(heldRevision).toBeGreaterThan(above);
      };
      const codexRead = Promise.withResolvers<undefined>();
      const readQuota = jest.fn(async (provider: string): Promise<void> => {
        if (provider === 'codex') await codexRead.promise;
        publishUsage(provider === 'codex' ? 'codex' : 'claude');
      });
      let overtakeCodex = true;
      const call = async (name: string, params: unknown): Promise<unknown> => {
        const request = params as {
          readonly provider?: string;
          readonly action?: { readonly kind: string };
        };
        // Claude publishes a newer revision after Codex synced its read.
        if (
          overtakeCodex &&
          request.provider === 'codex' &&
          request.action?.kind === 'complete'
        ) {
          overtakeCodex = false;
          const before = heldRevision;
          publishUsage('claude');
          await published(before);
        }
        const handler = worker.handlers.instructions[name];
        if (!handler) throw new Error('Unknown usage instruction');
        const result: unknown = await Reflect.apply(handler, undefined, [
          params,
        ]);
        if (name === 'worker.agent.providerUsage.snapshot.publish')
          heldRevision = (result as { revision: number }).revision;
        return result;
      };
      const route = createProviderUsageDaemonRoute({
        source: {
          read: () => Promise.resolve(projection()),
          readQuota: (provider) => readQuota(provider),
          onChanged: (listener) => {
            usageListeners.add(listener);
            return (): void => {
              usageListeners.delete(listener);
            };
          },
          onSignInChanged: () => (): void => undefined,
          onAccountsChanged: () => (): void => undefined,
        },
        sessions: {
          run: (_op, fn) =>
            fn(
              {
                instruction: call,
                query: (name: string, params: unknown): Promise<unknown> => {
                  const handler = worker.handlers.queries[name];
                  if (!handler) throw new Error('Unknown usage query');
                  return Promise.resolve(
                    Reflect.apply(handler, undefined, [params]),
                  );
                },
              } as unknown as Parameters<typeof fn>[0],
              {
                metadata: {
                  deadlineAt: new Date(Date.now() + 5000).toISOString(),
                },
                signal: new AbortController().signal,
              },
            ),
        },
        onReconnect: () => (): void => undefined,
      });
      try {
        const results = Promise.allSettled([
          route.refresh('claude'),
          route.refresh('codex'),
        ]);
        await settle();
        codexRead.resolve(undefined);
        const [claude, codex] = await results;
        expect(claude).toMatchObject({ status: 'fulfilled' });
        expect(codex).toMatchObject({ status: 'fulfilled' });
        expect(overtakeCodex).toBe(false);
        expect(readQuota).toHaveBeenCalledTimes(2);
        // Both answers carry every read the provider asked for.
        const usedOf = (
          outcome: PromiseSettledResult<RemoteControlProviderUsageProjection>,
          provider: string,
        ): number | undefined =>
          outcome.status === 'fulfilled'
            ? outcome.value.providers.find(
                (entry) => entry.provider === provider,
              )?.windows[0]?.usedPercent
            : undefined;
        expect(usedOf(claude, 'claude')).toBeGreaterThanOrEqual(11);
        expect(usedOf(codex, 'codex')).toBe(21);
        expect(usedOf(codex, 'claude')).toBe(12);
        // The race left a live refresh path, not a fenced snapshot.
        await expect(route.load()).resolves.toMatchObject({
          providers: [
            { provider: 'claude', windows: [{ usedPercent: 12 }] },
            { provider: 'codex', windows: [{ usedPercent: 21 }] },
          ],
        });
      } finally {
        route.dispose();
      }
    });

    it('observability:refresh-usage reads each provider through worker.agent.providerUsage.refresh with scope native: the own sign-in, never the account proxy, never joining a routed read (CAN-9905)', async () => {
      const {
        createProviderUsageDaemonRoute,
      }: typeof ProviderUsageRouteModule =
        await import('../../agent-providers/daemon-provider-usage-route');
      const { createProviderUsageReader }: typeof ProviderUsageRefreshModule =
        await import('../../agent-providers/provider-usage-refresh');
      const {
        WorkerAgentProviderUsageRefreshParamsSchema,
        WorkerAgentProviderUsageRefreshResultSchema,
      } = await import('@canopy/protocol/canopy-core');
      const { createWorkerAgentProviderUsageModule } =
        await import('@canopy/core-runtime/node/agent/providers');
      const worker = createWorkerAgentProviderUsageModule();
      // The account proxy serves Claude (it lists accounts); Codex and
      // Copilot read their native sign-ins.
      const projection: RemoteControlProviderUsageProjection = {
        updatedAt: '2026-12-21T10:00:00.000Z',
        providers: [
          {
            provider: 'claude',
            authState: 'authenticated',
            windows: [],
            accounts: [],
          },
          { provider: 'codex', authState: 'authenticated', windows: [] },
          { provider: 'copilot', authState: 'authenticated', windows: [] },
        ],
      };
      const codexRead = Promise.withResolvers<undefined>();
      let holdCodex = false;
      // Records each read's provider and its join choice.
      const refreshProviderUsage = jest.fn(
        async (provider: string): Promise<void> => {
          if (holdCodex && provider === 'codex') await codexRead.promise;
        },
      );
      const refreshAccountProxyUsage = jest.fn(
        (): Promise<void> => Promise.resolve(),
      );
      const reader = createProviderUsageReader({
        usageOverview: () => ({
          updatedAt: projection.updatedAt,
          providers: [],
        }),
        accountProxySource: () =>
          Promise.resolve({ status: null, aiCreditsChosen: false }),
        refreshAccountProxyUsage,
        refreshProviderUsage,
      });
      const begins: { provider: string; scope?: string; source?: string }[] =
        [];
      const call = async (name: string, params: unknown): Promise<unknown> => {
        const handler = worker.handlers.instructions[name];
        if (!handler) throw new Error('Unknown usage instruction');
        const result: unknown = await Reflect.apply(handler, undefined, [
          params,
        ]);
        if (name === 'worker.agent.providerUsage.refresh') {
          // Both sides of the wire hold to the published contract.
          const request =
            WorkerAgentProviderUsageRefreshParamsSchema.parse(params);
          const reply =
            WorkerAgentProviderUsageRefreshResultSchema.parse(result);
          if (request.action.kind === 'begin')
            begins.push({
              provider: request.provider,
              ...(request.scope ? { scope: request.scope } : {}),
              ...(reply.kind === 'read' ? { source: reply.source } : {}),
            });
        }
        return result;
      };
      const route = createProviderUsageDaemonRoute({
        source: {
          read: () => Promise.resolve(projection),
          readQuota: (provider, port, signal, scope) =>
            reader.readQuota(provider, port, signal, scope),
          onChanged: () => (): void => undefined,
          onSignInChanged: () => (): void => undefined,
          onAccountsChanged: () => (): void => undefined,
        },
        sessions: {
          run: (_op, fn) =>
            fn(
              {
                instruction: call,
                query: (name: string, params: unknown): Promise<unknown> => {
                  const handler = worker.handlers.queries[name];
                  if (!handler) throw new Error('Unknown usage query');
                  return Promise.resolve(
                    Reflect.apply(handler, undefined, [params]),
                  );
                },
              } as unknown as Parameters<typeof fn>[0],
              {
                metadata: {
                  deadlineAt: new Date(Date.now() + 5000).toISOString(),
                },
                signal: new AbortController().signal,
              },
            ),
        },
        onReconnect: () => (): void => undefined,
      });
      try {
        // The desktop Usage refresh of a proxy-served provider reads its own
        // sign-in, as a newer read; Remote Control's routed one reads the proxy.
        await expect(
          route.refresh('claude', { scope: 'native' }),
        ).resolves.toHaveProperty('providers');
        expect(refreshProviderUsage.mock.calls).toEqual([
          ['claude', { joinInFlight: false }],
        ]);
        expect(refreshAccountProxyUsage).not.toHaveBeenCalled();
        await route.refresh('claude');
        expect(refreshAccountProxyUsage).toHaveBeenCalledWith(
          expect.objectContaining({ provider: 'claude', interactive: true }),
        );
        expect(refreshProviderUsage).toHaveBeenCalledTimes(1);

        // Every desktop provider, Cursor and Antigravity included.
        refreshProviderUsage.mockClear();
        for (const provider of [
          'codex',
          'copilot',
          'cursor',
          'opencode',
          'antigravity',
        ] as const)
          await route.refresh(provider, { scope: 'native' });
        expect(refreshProviderUsage.mock.calls).toEqual(
          ['codex', 'copilot', 'cursor', 'opencode', 'antigravity'].map(
            (provider) => [provider, { joinInFlight: false }],
          ),
        );
        expect(begins).toEqual([
          { provider: 'claude', scope: 'native', source: 'subscription' },
          { provider: 'claude', source: 'proxy' },
          { provider: 'codex', scope: 'native', source: 'subscription' },
          { provider: 'copilot', scope: 'native', source: 'copilotQuota' },
          { provider: 'cursor', scope: 'native', source: 'subscription' },
          { provider: 'opencode', scope: 'native', source: 'openCodeAccounts' },
          {
            provider: 'antigravity',
            scope: 'native',
            source: 'subscription',
          },
        ]);

        // A native read never joins a routed one in flight: both are ticketed.
        refreshProviderUsage.mockClear();
        holdCodex = true;
        const both = Promise.all([
          route.refresh('codex'),
          route.refresh('codex', { scope: 'native' }),
        ]);
        for (
          let turn = 0;
          turn < 50 && refreshProviderUsage.mock.calls.length < 2;
          turn += 1
        )
          await settle();
        expect(refreshProviderUsage.mock.calls).toEqual([
          ['codex', { joinInFlight: true }],
          ['codex', { joinInFlight: false }],
        ]);
        codexRead.resolve(undefined);
        await expect(both).resolves.toHaveLength(2);
      } finally {
        route.dispose();
      }
    });

    it('routes the observability:refresh-usage IPC through worker.agent.providerUsage.refresh and refuses typed on a daemon outage, with no in-process read (CAN-9905)', async () => {
      const registered = new Map<string, (...args: unknown[]) => unknown>();
      const inProcessRead = jest.fn((): Promise<void> => Promise.resolve());
      const refresh = jest.fn();
      const spies: jest.SpyInstance[] = [];
      let unavailable: (() => Error) | undefined;
      try {
        await jest.isolateModulesAsync(async () => {
          const ipcRegister = await import('../../ipc/register');
          const observability = await import('../../observability');
          const diagnostics = await import('../../ipc/renderer-diagnostics');
          const usageRefresh: typeof ProviderUsageRefreshModule =
            await import('../../agent-providers/provider-usage-refresh');
          const usageRoute: typeof ProviderUsageRouteModule =
            await import('../../agent-providers/daemon-provider-usage-route');
          unavailable = (): Error =>
            usageRoute.createProviderUsageUnavailableError();
          spies.push(
            jest
              .spyOn(ipcRegister, 'registerIpcHandler')
              .mockImplementation((channel, handler) => {
                registered.set(
                  channel,
                  handler as (...args: unknown[]) => unknown,
                );
              }),
            jest
              .spyOn(observability, 'getObservabilityService')
              .mockReturnValue({
                subscribe: (): (() => void) => (): void => undefined,
                refreshProviderUsage: inProcessRead,
              } as unknown as ReturnType<
                (typeof observability)['getObservabilityService']
              >),
            jest
              .spyOn(diagnostics, 'registerRendererDiagnosticsHandler')
              .mockImplementation((): (() => void) => (): void => undefined),
            jest
              .spyOn(usageRefresh, 'getProviderUsageDaemonRoute')
              .mockReturnValue({
                refresh,
                load: jest.fn(),
                dispose: jest.fn(),
              }),
          );
          (
            await import('../../ipc/observability')
          ).registerObservabilityHandlers(
            () => null,
            { query: jest.fn() },
            jest.fn(),
          );
        });
        const handler = registered.get('observability:refresh-usage');
        if (!handler) throw new Error('observability:refresh-usage missing');
        refresh.mockResolvedValue({ updatedAt: 'x', providers: [] });
        await expect(handler({}, 'cursor')).resolves.toBeUndefined();
        await expect(handler({}, 'antigravity')).resolves.toBeUndefined();
        expect(refresh.mock.calls).toEqual([
          ['cursor', { scope: 'native' }],
          ['antigravity', { scope: 'native' }],
        ]);
        refresh.mockRejectedValue(unavailable?.());
        await expect(handler({}, 'claude')).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            code: 'worker.agent.providerUsage.daemonUnavailable',
          },
        });
        await expect(handler({}, 'gemini')).rejects.toThrow(
          'Invalid provider: gemini',
        );
        expect(refresh).toHaveBeenCalledTimes(3);
        expect(inProcessRead).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    it('refuses an account proxy dispatch once its broker route was released while the request was prepared (CAN-9909)', async () => {
      const { createServer } = await import('node:http');
      let upstreamHits = 0;
      const upstream = createServer((_request, response) => {
        upstreamHits += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
      await new Promise<void>((resolve) => {
        upstream.listen(0, '127.0.0.1', () => resolve());
      });
      const address = upstream.address();
      if (!address || typeof address === 'string')
        throw new Error('upstream did not bind');
      const { CodexGatewayProxyService } = jest.requireActual<
        typeof GatewayProxyModule
      >('@canopy/core-runtime/node/model-broker/gateway-proxy');
      const service = new CodexGatewayProxyService({ retryDelaysMs: [] });
      const beforeDispatch = jest.fn(() => null);
      try {
        const lease = await service.registerRoute({
          sessionId: 'sess-released-route',
          upstreamUrl: `http://127.0.0.1:${String(address.port)}/v1`,
          allowedPaths: ['/responses'],
          forwardCanopyHeaders: false,
          unlimitedRequestBody: true,
          resolveToken: () =>
            Promise.resolve({ token: 'client-key', dispatchTag: 1 }),
          prepareRequest: (request) => {
            // The session lets its route go while the request is prepared.
            service.unregisterRoutesForSession('sess-released-route');
            return Promise.resolve({ kind: 'forward', body: request.body });
          },
          beforeDispatch,
        });
        const reply = await fetch(`${lease.baseUrl}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        await reply.text();
        expect(reply.status).toBe(404);
        expect(beforeDispatch).not.toHaveBeenCalled();
        expect(upstreamHits).toBe(0);
      } finally {
        await service.shutdown({ closeActiveConnections: true });
        await new Promise<void>((resolve) => {
          upstream.close(() => resolve());
        });
      }
    });
  });
}
