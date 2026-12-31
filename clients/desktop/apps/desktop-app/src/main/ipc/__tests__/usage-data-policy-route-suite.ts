import {
  CanopyClientError,
  type CanopyEventFrame,
  type CanopyEventHandle,
} from '@canopy/core-client';
import * as platform from '@canopy/core-platform';
import type { BackgroundServiceStatus } from '@canopy/desktop-shared/lib/background-service-status';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CANOPY_NOT_ADMITTED_CODE,
  CORE_CONFIG_USAGE_DATA_POLICY_GRANTS,
} from '@canopy/protocol/canopy-core';
import type { UsageDataPolicySnapshot } from '@canopy/protocol/usage-data';
import * as cloudProvisioning from '../../canopy-cloud/daemon-account-provisioning';
import {
  createDaemonCloudAccountRoute,
  type DaemonCloudAccountClient,
  type DaemonCloudAccountSession,
} from '../../canopy-cloud/daemon-account-route';
import * as daemonPreferencesRoute from '../../canopy-runtime/daemon-preferences-route';
import { DESKTOP_QUERY_DEFINITIONS } from '../../canopy-runtime/desktop-query-definitions';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import * as daemonHealth from '../../canopy-runtime/electron-daemon-health';
import * as daemonOwner from '../../canopy-runtime/electron-daemon-owner';
import {
  DAEMON_USAGE_DATA_POLICY_PLATFORMS,
  narrowUsageDataPolicySnapshotWithPendingRestrictions,
  readUsageDataPolicySnapshotOnDaemon,
  resetDaemonUsageDataPolicyRouteForTests,
  subscribeDaemonUsageDataPolicyForRenderer,
} from '../../lib/daemon-usage-data-policy-route';
import * as paths from '../../lib/paths';
import {
  notifyHostAuthorityChanged,
  registerHostAuthoritySource,
  type HostAuthority,
} from '../../lib/preference-host-authority';
import * as usageDataPolicy from '../../lib/usage-data-policy';
import * as workspaceContextService from '../../lib/workspace-context-service';
import * as observabilityModule from '../../observability';
import { registerObservabilityHandlers } from '../observability';
import * as ipcRegister from '../register';
import * as rendererDiagnostics from '../renderer-diagnostics';

const DAEMON_SNAPSHOT: UsageDataPolicySnapshot = {
  preferences: {
    productAnalytics: true,
    sessionReplay: true,
    errorReports: true,
    activeUseSignal: true,
    featureFlagIdentity: true,
    skillSafetyCheck: true,
  },
  effective: {
    productAnalytics: true,
    sessionReplay: false,
    errorReports: true,
    activeUseSignal: true,
    featureFlagIdentity: true,
    skillSafetyCheck: true,
  },
  prohibitedBy: {
    sessionReplay: { organizationName: 'Acme Corp' },
  },
};

const ALL_ALLOWED_SNAPSHOT: UsageDataPolicySnapshot = {
  preferences: {
    productAnalytics: true,
    sessionReplay: true,
    errorReports: true,
    activeUseSignal: true,
    featureFlagIdentity: true,
    skillSafetyCheck: true,
  },
  effective: {
    productAnalytics: true,
    sessionReplay: true,
    errorReports: true,
    activeUseSignal: true,
    featureFlagIdentity: true,
    skillSafetyCheck: true,
  },
  prohibitedBy: {},
};

const DAEMON_UNREADABLE_CUSTODY_SNAPSHOT: UsageDataPolicySnapshot = {
  preferences: {
    productAnalytics: true,
    sessionReplay: true,
    errorReports: true,
    activeUseSignal: true,
    featureFlagIdentity: true,
    skillSafetyCheck: true,
  },
  effective: {
    productAnalytics: false,
    sessionReplay: false,
    errorReports: false,
    activeUseSignal: false,
    featureFlagIdentity: false,
    skillSafetyCheck: true,
  },
  prohibitedBy: {
    productAnalytics: { organizationName: null },
    sessionReplay: { organizationName: null },
    errorReports: { organizationName: null },
    activeUseSignal: { organizationName: null },
    featureFlagIdentity: { organizationName: null },
  },
};

const ALL_OFF_EFFECTIVE = {
  productAnalytics: false,
  sessionReplay: false,
  errorReports: false,
  activeUseSignal: false,
  featureFlagIdentity: false,
  skillSafetyCheck: false,
} as const;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

export function registerUsageDataPolicyRouteSuite(): void {
  describe('daemon usage-data policy route (CAN-9905)', () => {
    const spies: jest.SpyInstance[] = [];
    let host = 'darwin';
    let latched = false;
    let advertised = true;
    let signedOutConfirmed = false;
    let mainPolicySnapshot: UsageDataPolicySnapshot = ALL_ALLOWED_SNAPSHOT;
    let sessionSignal: AbortController;
    let dataDir = '';
    let filesContext: jest.Mock<
      Promise<{ authorityId: string; canonicalDataRoot: string }>,
      []
    >;
    let connect: jest.Mock<
      Promise<{
        close: () => Promise<void>;
        client: {
          signal: AbortSignal;
          identity: { runtimeId: string; daemonEpoch: string };
          manifest: { has: (section: string, name: string) => boolean };
          onLeaseEvicted: (
            listener: (event: {
              leaseId: string;
              reason: 'expired';
              releasedRegistrationCount: number;
            }) => void,
          ) => () => void;
          query: jest.Mock<
            Promise<UsageDataPolicySnapshot>,
            [string, unknown, unknown?]
          >;
        };
      }>,
      [unknown, unknown, unknown?]
    >;
    let leaseEvictedListeners: Set<
      (event: {
        leaseId: string;
        reason: 'expired';
        releasedRegistrationCount: number;
      }) => void
    >;
    let adoptOwner: jest.Mock<Promise<unknown>, [unknown?]>;
    let query: jest.Mock<
      Promise<UsageDataPolicySnapshot>,
      [string, unknown, unknown?]
    >;
    let signedOutCheck: jest.Mock<boolean, [unknown?]>;
    let noteFallback: jest.Mock<void, [string, string]>;
    let setConsumerEnabled: jest.Mock<void, [string, boolean]>;
    let mainPolicyListeners: Set<(snapshot: UsageDataPolicySnapshot) => void>;
    let healthStatusListeners: Set<(status: BackgroundServiceStatus) => void>;
    let connectionsDisposedListeners: Set<() => void>;
    let leaseActiveListeners: Set<() => void>;
    let workspaceContextListeners: Set<() => void>;
    let accountReconciledListeners: Set<() => void>;
    let daemonInvalidatedListeners: Set<() => void>;

    beforeEach(() => {
      resetDaemonUsageDataPolicyRouteForTests();
      host = 'darwin';
      latched = false;
      advertised = true;
      signedOutConfirmed = false;
      mainPolicySnapshot = ALL_ALLOWED_SNAPSHOT;
      sessionSignal = new AbortController();
      dataDir = paths.getDataDir();
      noteFallback = jest.fn<void, [string, string]>();
      setConsumerEnabled = jest.fn<void, [string, boolean]>();
      signedOutCheck = jest
        .fn<boolean, [unknown?]>()
        .mockImplementation(() => signedOutConfirmed);
      mainPolicyListeners = new Set();
      healthStatusListeners = new Set();
      connectionsDisposedListeners = new Set();
      leaseActiveListeners = new Set();
      leaseEvictedListeners = new Set();
      workspaceContextListeners = new Set();
      accountReconciledListeners = new Set();
      daemonInvalidatedListeners = new Set();
      filesContext = jest
        .fn<Promise<{ authorityId: string; canonicalDataRoot: string }>, []>()
        .mockResolvedValue({
          authorityId: 'daemon-auth',
          canonicalDataRoot: dataDir,
        });
      query = jest
        .fn<Promise<UsageDataPolicySnapshot>, [string, unknown, unknown?]>()
        .mockResolvedValue(DAEMON_SNAPSHOT);
      adoptOwner = jest
        .fn<Promise<unknown>, [unknown?]>()
        .mockResolvedValue({ adopted: true });
      connect = jest
        .fn<
          Promise<{
            close: () => Promise<void>;
            client: {
              signal: AbortSignal;
              identity: { runtimeId: string; daemonEpoch: string };
              manifest: { has: (section: string, name: string) => boolean };
              onLeaseEvicted: (
                listener: (event: {
                  leaseId: string;
                  reason: 'expired';
                  releasedRegistrationCount: number;
                }) => void,
              ) => () => void;
              query: jest.Mock<
                Promise<UsageDataPolicySnapshot>,
                [string, unknown, unknown?]
              >;
            };
          }>,
          [unknown, unknown, unknown?]
        >()
        .mockImplementation(() =>
          Promise.resolve({
            close: (): Promise<void> => Promise.resolve(),
            client: {
              signal: sessionSignal.signal,
              identity: { runtimeId: 'rt-1', daemonEpoch: 'ep-1' },
              manifest: {
                has: (section: string, name: string): boolean =>
                  section === 'operations' &&
                  name === 'core.config.usageDataPolicy.get' &&
                  advertised,
              },
              onLeaseEvicted: (listener): (() => void) => {
                leaseEvictedListeners.add(listener);
                return (): void => {
                  leaseEvictedListeners.delete(listener);
                };
              },
              query,
            },
          }),
        );

      spies.push(
        jest
          .spyOn(platform, 'hostPlatformOperatingSystem')
          .mockImplementation(
            () =>
              host as ReturnType<
                (typeof platform)['hostPlatformOperatingSystem']
              >,
          ),
        jest
          .spyOn(cloudProvisioning, 'isDaemonCloudAccountSignedOutConfirmed')
          .mockImplementation((client) => signedOutCheck(client)),
        jest
          .spyOn(cloudProvisioning, 'subscribeDaemonCloudAccountReconciled')
          .mockImplementation((listener) => {
            accountReconciledListeners.add(listener);
            return (): void => {
              accountReconciledListeners.delete(listener);
            };
          }),
        jest
          .spyOn(
            daemonPreferencesRoute,
            'subscribeDaemonUsageDataPolicyInvalidated',
          )
          .mockImplementation((listener) => {
            daemonInvalidatedListeners.add(listener);
            return (): void => {
              daemonInvalidatedListeners.delete(listener);
            };
          }),
        jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue({
          isLatched: () => latched,
          noteFallback,
          setConsumerEnabled,
          onStatusChanged: (
            listener: (status: BackgroundServiceStatus) => void,
          ): (() => void) => {
            healthStatusListeners.add(listener);
            return (): void => {
              healthStatusListeners.delete(listener);
            };
          },
        } as unknown as ReturnType<
          (typeof daemonHealth)['getElectronDaemonHealth']
        >),
        jest
          .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
          .mockImplementation(() => filesContext()),
        jest
          .spyOn(daemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue({
            get: (who: unknown, signal: unknown, options?: unknown) =>
              connect(who, signal, options),
          } as unknown as ReturnType<
            (typeof daemonAccess)['getElectronDaemonConnections']
          >),
        jest
          .spyOn(daemonAccess, 'onElectronDaemonLeaseActive')
          .mockImplementation((listener) => {
            leaseActiveListeners.add(listener);
            return (): void => {
              leaseActiveListeners.delete(listener);
            };
          }),
        jest
          .spyOn(daemonAccess, 'onElectronDaemonConnectionsDisposed')
          .mockImplementation((listener) => {
            connectionsDisposedListeners.add(listener);
            return (): void => {
              connectionsDisposedListeners.delete(listener);
            };
          }),
        jest
          .spyOn(daemonAccess, 'isAdmittedAnotherBuildDaemon')
          .mockReturnValue(false),
        jest
          .spyOn(daemonOwner, 'getDaemonOwnerSession')
          .mockImplementation(
            (options?: unknown) =>
              adoptOwner(options) as ReturnType<
                (typeof daemonOwner)['getDaemonOwnerSession']
              >,
          ),
        jest
          .spyOn(workspaceContextService, 'getWorkspaceContextService')
          .mockReturnValue({
            subscribe: (listener: () => void): (() => void) => {
              workspaceContextListeners.add(listener);
              return (): void => {
                workspaceContextListeners.delete(listener);
              };
            },
          } as unknown as ReturnType<
            (typeof workspaceContextService)['getWorkspaceContextService']
          >),
        jest.spyOn(usageDataPolicy, 'getUsageDataPolicy').mockReturnValue({
          getUsageDataPolicySnapshot: () => mainPolicySnapshot,
          subscribe: (
            listener: (snapshot: UsageDataPolicySnapshot) => void,
          ): (() => void) => {
            mainPolicyListeners.add(listener);
            return (): void => {
              mainPolicyListeners.delete(listener);
            };
          },
        } as unknown as ReturnType<
          (typeof usageDataPolicy)['getUsageDataPolicy']
        >),
      );
    });

    afterEach(() => {
      resetDaemonUsageDataPolicyRouteForTests();
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it('keeps core.config.usageDataPolicy.get out of DESKTOP_QUERY_DEFINITIONS and selects darwin, linux, and win32', () => {
      expect(
        Object.prototype.hasOwnProperty.call(
          DESKTOP_QUERY_DEFINITIONS,
          'core.config.usageDataPolicy.get',
        ),
      ).toBe(false);
      expect(DAEMON_USAGE_DATA_POLICY_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it.each(['darwin', 'linux', 'win32'])(
      'routes observability:get-usage-data-policy to core-daemon on %s with proven peer grant',
      async (os) => {
        host = os;
        const snapshot = await readUsageDataPolicySnapshotOnDaemon();
        expect(snapshot).toEqual(DAEMON_SNAPSHOT);
        expect(connect).toHaveBeenCalledWith(
          expect.objectContaining({
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:config-reads',
            interfaceKind: 'desktop',
            grants: [CORE_CONFIG_USAGE_DATA_POLICY_GRANTS.read],
          }),
          expect.any(AbortSignal),
          undefined,
        );
        expect(query).toHaveBeenCalledTimes(1);
        expect(query.mock.calls[0]?.[0]).toBe(
          'core.config.usageDataPolicy.get',
        );
        expect(query.mock.calls[0]?.[1]).toEqual({});
        const callOptions = query.mock.calls[0]?.[2] as
          | { metadata?: { deadlineAt?: unknown }; signal?: unknown }
          | undefined;
        expect(typeof callOptions?.metadata?.deadlineAt).toBe('string');
        expect(callOptions?.signal).toBeInstanceOf(AbortSignal);
      },
    );

    it('binds custodySignedOutConfirmed check to the queried daemon client and seeds initial main restrictions before first read', async () => {
      signedOutConfirmed = true;
      // Main already knows startup keychain/account prohibitions are unreadable before any subscribe push fires.
      mainPolicySnapshot = DAEMON_UNREADABLE_CUSTODY_SNAPSHOT;
      query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);

      const snapshot = await readUsageDataPolicySnapshotOnDaemon();
      expect(signedOutCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          identity: { runtimeId: 'rt-1', daemonEpoch: 'ep-1' },
        }),
      );
      expect(query).toHaveBeenCalledWith(
        'core.config.usageDataPolicy.get',
        { custodySignedOutConfirmed: true },
        expect.any(Object),
      );
      // Initial main restriction ceiling narrows the very first read.
      expect(snapshot.effective.productAnalytics).toBe(false);
      expect(snapshot.effective.sessionReplay).toBe(false);
      expect(snapshot.effective.errorReports).toBe(false);
      expect(snapshot.effective.activeUseSignal).toBe(false);
      expect(snapshot.effective.featureFlagIdentity).toBe(false);
      expect(snapshot.effective.skillSafetyCheck).toBe(true);
    });

    it('confirms signed-out only for the reconciled daemon instance and stays unconfirmed on unreadable stores or restarted daemons', async () => {
      let custodyState: 'inactive' | 'unavailable' = 'inactive';
      const route = createDaemonCloudAccountRoute({
        selected: true,
        credentialRejected: () => false,
        endpointAuthority: () => 'https://cloud.example|canopy|canopy',
        current: () => Promise.resolve(null),
        warn: () => undefined,
      });
      const reconciledNotifications: number[] = [];
      const unsubscribeReconciled = route.subscribeReconciled(() => {
        reconciledNotifications.push(1);
      });
      const sessionController = new AbortController();
      const fakeClient: DaemonCloudAccountClient = {
        signal: sessionController.signal,
        identity: { runtimeId: 'rt-1', daemonEpoch: 'ep-1' },
        query: () =>
          Promise.resolve(
            custodyState === 'inactive'
              ? {
                  state: 'inactive',
                  endpointAuthority: 'https://cloud.example|canopy|canopy',
                  credentialDigest: null,
                  credentialGeneration: 0,
                  sessionExpired: false,
                  entry: null,
                }
              : {
                  state: 'unavailable',
                  endpointAuthority: 'https://cloud.example|canopy|canopy',
                  credentialDigest: null,
                  credentialGeneration: 0,
                  sessionExpired: false,
                  entry: null,
                },
          ),
        instruction: () =>
          Promise.reject(new Error('unexpected provision on signed-out start')),
      };
      const sameDaemonPeerClient: DaemonCloudAccountClient = {
        signal: sessionController.signal,
        identity: { runtimeId: 'rt-1', daemonEpoch: 'ep-1' },
        query: (name, params, opts) => fakeClient.query(name, params, opts),
        instruction: (name, params, opts) =>
          fakeClient.instruction(name, params, opts),
      };
      const restartedDaemonClient: DaemonCloudAccountClient = {
        signal: sessionController.signal,
        identity: { runtimeId: 'rt-1', daemonEpoch: 'ep-2' },
        query: (name, params, opts) => fakeClient.query(name, params, opts),
        instruction: (name, params, opts) =>
          fakeClient.instruction(name, params, opts),
      };
      const fakeSession: DaemonCloudAccountSession = {
        signal: sessionController.signal,
        client: fakeClient,
        lease: { state: 'active', lease: { leaseId: 'lease-1' } },
      };

      expect(route.signedOutConfirmed(fakeClient)).toBe(false);
      route.observe(fakeSession);
      await route.idle();
      expect(reconciledNotifications.length).toBeGreaterThanOrEqual(1);
      expect(route.signedOutConfirmed(fakeClient)).toBe(true);
      expect(route.signedOutConfirmed(sameDaemonPeerClient)).toBe(true);
      expect(route.signedOutConfirmed(restartedDaemonClient)).toBe(false);
      expect(route.provisioned(fakeClient)).toBe(false);
      unsubscribeReconciled();

      // Unreadable local account store or unavailable daemon custody never confirms signed-out.
      const unreadableRoute = createDaemonCloudAccountRoute({
        selected: true,
        credentialRejected: () => false,
        endpointAuthority: () => 'https://cloud.example|canopy|canopy',
        current: () => Promise.reject(new Error('store unreadable')),
        warn: () => undefined,
      });
      unreadableRoute.observe(fakeSession);
      await unreadableRoute.idle();
      expect(unreadableRoute.signedOutConfirmed(fakeClient)).toBe(false);

      custodyState = 'unavailable';
      const unavailableDaemonRoute = createDaemonCloudAccountRoute({
        selected: true,
        credentialRejected: () => false,
        endpointAuthority: () => 'https://cloud.example|canopy|canopy',
        current: () => Promise.resolve(null),
        warn: () => undefined,
      });
      unavailableDaemonRoute.observe(fakeSession);
      await unavailableDaemonRoute.idle();
      expect(unavailableDaemonRoute.signedOutConfirmed(fakeClient)).toBe(false);

      sessionController.abort();
    });

    it('reprobes after verified owner handover when the pre-handover shared session omits core.config.usageDataPolicy.get', async () => {
      let call = 0;
      const staleClose = jest.fn<Promise<void>, []>().mockResolvedValue();
      connect.mockImplementation(() => {
        call += 1;
        const offered = call >= 2;
        return Promise.resolve({
          close: staleClose,
          client: {
            signal: sessionSignal.signal,
            identity: { runtimeId: 'rt-1', daemonEpoch: 'ep-1' },
            manifest: {
              has: (section: string, name: string): boolean =>
                section === 'operations' &&
                name === 'core.config.usageDataPolicy.get' &&
                offered,
            },
            onLeaseEvicted: (listener): (() => void) => {
              leaseEvictedListeners.add(listener);
              return (): void => {
                leaseEvictedListeners.delete(listener);
              };
            },
            query,
          },
        });
      });

      const snapshot = await readUsageDataPolicySnapshotOnDaemon();
      expect(snapshot).toEqual(DAEMON_SNAPSHOT);
      expect(adoptOwner).toHaveBeenCalledWith({ reprobe: true });
      expect(staleClose).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(connect.mock.calls[1]?.[2]).toMatchObject({
        reprobe: true,
      });
    });

    it('monotonically narrows daemon snapshot with pending/acknowledged restrictions and consent withdrawal over unreadable preferences', async () => {
      const unregister = registerHostAuthoritySource(() => ({
        kind: 'unconfirmed',
        served: {
          usageData: {
            ...DAEMON_SNAPSHOT.preferences,
            errorReports: false,
          },
          legalConsentAcceptedAt: '2026-06-01T00:00:00.000Z',
          usageAnalyticsDeclinedAtOnboarding: false,
          oneWindowEnabled: false,
          suggestions: { enabled: true, dismissed: {} },
          skillSuggestionsEnabled: true,
        },
        acknowledged: [],
        pending: {
          revokedFlows: ['errorReports'],
          consentWithdrawn: false,
          declinedAtOnboarding: false,
        },
      }));
      try {
        const narrowed = await readUsageDataPolicySnapshotOnDaemon();
        expect(narrowed.preferences.errorReports).toBe(false);
        expect(narrowed.effective.errorReports).toBe(false);
        expect(narrowed.effective.sessionReplay).toBe(false);
        expect(narrowed.effective.productAnalytics).toBe(true);
      } finally {
        unregister();
      }

      // Consent withdrawal over an unreadable-preferences snapshot still turns ALL 6 flows (including skillSafetyCheck) off.
      const unreadablePreferencesSnapshot: UsageDataPolicySnapshot = {
        preferences: ALL_ALLOWED_SNAPSHOT.preferences,
        effective: {
          productAnalytics: false,
          sessionReplay: false,
          errorReports: false,
          activeUseSignal: false,
          featureFlagIdentity: false,
          skillSafetyCheck: true,
        },
        prohibitedBy: {
          productAnalytics: {
            organizationName: null,
            preferencesUnreadable: true,
          },
          sessionReplay: {
            organizationName: null,
            preferencesUnreadable: true,
          },
          errorReports: {
            organizationName: null,
            preferencesUnreadable: true,
          },
          activeUseSignal: {
            organizationName: null,
            preferencesUnreadable: true,
          },
          featureFlagIdentity: {
            organizationName: null,
            preferencesUnreadable: true,
          },
        },
      };
      const withdrawn = narrowUsageDataPolicySnapshotWithPendingRestrictions(
        unreadablePreferencesSnapshot,
        {
          kind: 'unconfirmed',
          served: {
            usageData: DAEMON_SNAPSHOT.preferences,
            legalConsentAcceptedAt: undefined,
            usageAnalyticsDeclinedAtOnboarding: false,
            oneWindowEnabled: false,
            suggestions: { enabled: true, dismissed: {} },
            skillSuggestionsEnabled: true,
          },
          acknowledged: [],
          pending: {
            revokedFlows: [],
            consentWithdrawn: true,
            declinedAtOnboarding: false,
          },
        },
      );
      expect(withdrawn.consentPending).toBe(true);
      expect(withdrawn.prohibitedBy).toEqual({});
      expect(withdrawn.effective).toEqual(ALL_OFF_EFFECTIVE);
    });

    it('fences an in-flight read when a concurrent revocation is acknowledged and cleared from the outbox mid-read', async () => {
      let currentAuthority: HostAuthority = {
        kind: 'confirmed',
        served: {
          usageData: { ...ALL_ALLOWED_SNAPSHOT.preferences },
          legalConsentAcceptedAt: '2026-06-01T00:00:00.000Z',
          usageAnalyticsDeclinedAtOnboarding: false,
          oneWindowEnabled: false,
          suggestions: { enabled: true, dismissed: {} },
          skillSuggestionsEnabled: true,
        },
        acknowledged: [
          {
            usageData: { ...ALL_ALLOWED_SNAPSHOT.preferences },
            legalConsentAcceptedAt: '2026-06-01T00:00:00.000Z',
            usageAnalyticsDeclinedAtOnboarding: false,
            oneWindowEnabled: false,
            suggestions: { enabled: true, dismissed: {} },
            skillSuggestionsEnabled: true,
          },
        ],
        pending: {
          revokedFlows: [],
          consentWithdrawn: false,
          declinedAtOnboarding: false,
        },
      };
      const unregister = registerHostAuthoritySource(() => currentAuthority);
      let calls = 0;
      query.mockImplementation(() => {
        calls += 1;
        if (calls === 1) {
          // Mid-read: user revokes productAnalytics and save drains out of pending into acknowledged.
          currentAuthority = {
            ...currentAuthority,
            served: {
              ...currentAuthority.served,
              usageData: {
                ...currentAuthority.served.usageData,
                productAnalytics: false,
              },
            },
            acknowledged: [
              {
                ...currentAuthority.served,
                usageData: {
                  ...currentAuthority.served.usageData,
                  productAnalytics: false,
                },
              },
            ],
          };
          notifyHostAuthorityChanged();
          return Promise.resolve(ALL_ALLOWED_SNAPSHOT);
        }
        return Promise.resolve(ALL_ALLOWED_SNAPSHOT);
      });
      try {
        const result = await readUsageDataPolicySnapshotOnDaemon();
        expect(calls).toBe(2);
        expect(result.effective.productAnalytics).toBe(false);
        expect(result.preferences.productAnalytics).toBe(false);
      } finally {
        unregister();
      }
    });

    it('immediately narrows mounted renderers on local opt-out / org lock without waiting for daemon, while requiring daemon confirmation to reopen', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      try {
        // Initial mounted read establishes the live daemon-backed permissive snapshot.
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        const initial = await readUsageDataPolicySnapshotOnDaemon();
        expect(initial).toEqual(ALL_ALLOWED_SNAPSHOT);

        // Next daemon query is slow/pending while user opts out of productAnalytics.
        const slowOptOutQuery = createDeferred<UsageDataPolicySnapshot>();
        query.mockReturnValueOnce(slowOptOutQuery.promise);

        const optedOutMain: UsageDataPolicySnapshot = {
          ...ALL_ALLOWED_SNAPSHOT,
          preferences: {
            ...ALL_ALLOWED_SNAPSHOT.preferences,
            productAnalytics: false,
          },
          effective: {
            ...ALL_ALLOWED_SNAPSHOT.effective,
            productAnalytics: false,
          },
        };
        for (const listener of mainPolicyListeners) {
          listener(optedOutMain);
        }

        // Synchronously broadcast BEFORE the async daemon query settles!
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.effective.productAnalytics).toBe(false);
        expect(broadcasts[0]?.preferences.productAnalytics).toBe(false);

        slowOptOutQuery.resolve(optedOutMain);
        await waitForCondition(() => broadcasts.length >= 2);
        expect(broadcasts).toHaveLength(2);
        expect(broadcasts[1]?.effective.productAnalytics).toBe(false);

        // Opting back IN must NOT widen synchronously: it waits for the daemon result.
        const slowOptInQuery = createDeferred<UsageDataPolicySnapshot>();
        query.mockReturnValueOnce(slowOptInQuery.promise);
        for (const listener of mainPolicyListeners) {
          listener(ALL_ALLOWED_SNAPSHOT);
        }
        expect(broadcasts).toHaveLength(2);

        slowOptInQuery.resolve(ALL_ALLOWED_SNAPSHOT);
        await waitForCondition(() => broadcasts.length >= 3);
        expect(broadcasts).toHaveLength(3);
        expect(broadcasts[2]?.effective.productAnalytics).toBe(true);
      } finally {
        unsubscribe();
      }
    });

    it('immediately broadcasts all-off and invalidates in-flight reads on daemon connection loss, reopening only on a fresh daemon result', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      try {
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        await readUsageDataPolicySnapshotOnDaemon();
        expect(broadcasts).toHaveLength(0);

        // Start an in-flight read that will still try to resolve after disconnect.
        const staleQueryStarted = createDeferred<void>();
        const staleQueryResult = createDeferred<UsageDataPolicySnapshot>();
        query.mockImplementationOnce(() => {
          staleQueryStarted.resolve();
          return staleQueryResult.promise;
        });
        const inFlight = readUsageDataPolicySnapshotOnDaemon();
        await staleQueryStarted.promise;

        // Connection drops on the watched daemon session.
        sessionSignal.abort();

        // Renderer IMMEDIATELY receives all-off without waiting for any query or push.
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        // Even if the stale query tries to resolve permissive, it is fenced and fails closed while latched.
        latched = true;
        staleQueryResult.resolve(ALL_ALLOWED_SNAPSHOT);
        await expect(inFlight).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });

        // Health status transition to unavailable does not duplicate all-off; recovering to ok queries fresh daemon.
        latched = false;
        sessionSignal = new AbortController();
        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        for (const listener of healthStatusListeners) {
          listener({ state: 'ok', retry: 'idle', sequence: 2 });
        }
        await waitForCondition(() => broadcasts.length >= 2);
        expect(broadcasts).toHaveLength(2);
        expect(broadcasts[1]).toEqual(DAEMON_SNAPSHOT);

        // Health transitioning to reconnecting also immediately broadcasts all-off.
        for (const listener of healthStatusListeners) {
          listener({ state: 'reconnecting', retry: 'idle', sequence: 3 });
        }
        expect(broadcasts).toHaveLength(3);
        expect(broadcasts[2]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        // Recovering via fresh read broadcasts recovery to mounted renderers;
        // then hitting a server-side lease lapse (without socket abort) immediately broadcasts all-off.
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          ALL_ALLOWED_SNAPSHOT,
        );
        expect(broadcasts).toHaveLength(4);
        expect(broadcasts[3]).toEqual(ALL_ALLOWED_SNAPSHOT);
        query.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'not_found',
            message:
              'This operation requires a live client lease on this connection.',
            retry: { kind: 'never' },
          }),
        );
        await expect(
          readUsageDataPolicySnapshotOnDaemon(),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(broadcasts).toHaveLength(5);
        expect(broadcasts[4]?.effective).toEqual(ALL_OFF_EFFECTIVE);
      } finally {
        unsubscribe();
      }
    });

    it('clears cached daemon policy, bumps generation, and broadcasts all-off on same-socket lease expiry without socket abort', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      try {
        // Keep one open socket/client across the entire eviction -> re-acquire -> second eviction lifecycle.
        const sharedClient = {
          signal: sessionSignal.signal,
          identity: { runtimeId: 'rt-1', daemonEpoch: 'ep-1' },
          manifest: {
            has: (section: string, name: string): boolean =>
              section === 'operations' &&
              name === 'core.config.usageDataPolicy.get',
          },
          onLeaseEvicted: (
            listener: (event: {
              leaseId: string;
              reason: 'expired';
              releasedRegistrationCount: number;
            }) => void,
          ): (() => void) => {
            leaseEvictedListeners.add(listener);
            return (): void => {
              leaseEvictedListeners.delete(listener);
            };
          },
          query,
        };
        connect.mockResolvedValue({
          close: (): Promise<void> => Promise.resolve(),
          client: sharedClient,
        });

        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          ALL_ALLOWED_SNAPSHOT,
        );
        expect(broadcasts).toHaveLength(0);

        // Start an in-flight read while the same socket's lease expires (no socket abort).
        const inFlightStarted = createDeferred<void>();
        const inFlightResult = createDeferred<UsageDataPolicySnapshot>();
        query.mockImplementationOnce(() => {
          inFlightStarted.resolve();
          return inFlightResult.promise;
        });
        const inFlight = readUsageDataPolicySnapshotOnDaemon();
        await inFlightStarted.promise;

        // Same-socket lease expiry arrives without aborting sessionSignal.
        for (const listener of leaseEvictedListeners) {
          listener({
            leaseId: 'lease-1',
            reason: 'expired',
            releasedRegistrationCount: 0,
          });
        }
        expect(sessionSignal.signal.aborted).toBe(false);
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        // The in-flight read is fenced by the lease-expiry generation bump and fails closed without retrying.
        inFlightResult.resolve(ALL_ALLOWED_SNAPSHOT);
        await expect(inFlight).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(query).toHaveBeenCalledTimes(2);

        // Lease re-acquires on the same socket -> refreshes from daemon and reopens capture.
        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        for (const listener of leaseActiveListeners) {
          listener();
        }
        await waitForCondition(() => broadcasts.length >= 2);
        expect(broadcasts).toHaveLength(2);
        expect(broadcasts[1]).toEqual(DAEMON_SNAPSHOT);

        // A second lease expiry on the same socket still clears cached policy and broadcasts all-off.
        for (const listener of leaseEvictedListeners) {
          listener({
            leaseId: 'lease-2',
            reason: 'expired',
            releasedRegistrationCount: 0,
          });
        }
        expect(broadcasts).toHaveLength(3);
        expect(broadcasts[2]?.effective).toEqual(ALL_OFF_EFFECTIVE);
      } finally {
        unsubscribe();
      }
    });

    it('fences in-flight recovery reads by generation so a second health loss cannot reopen capture', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      try {
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        await readUsageDataPolicySnapshotOnDaemon();
        expect(broadcasts).toHaveLength(0);

        // 1. First health loss broadcasts all-off.
        for (const listener of healthStatusListeners) {
          listener({ state: 'reconnecting', retry: 'idle', sequence: 1 });
        }
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        // 2. Health briefly returns to ok and starts an in-flight recovery read.
        const firstRecoveryStarted = createDeferred<void>();
        const firstRecoveryResult = createDeferred<UsageDataPolicySnapshot>();
        query.mockImplementationOnce(() => {
          firstRecoveryStarted.resolve();
          return firstRecoveryResult.promise;
        });
        for (const listener of healthStatusListeners) {
          listener({ state: 'ok', retry: 'idle', sequence: 2 });
        }
        await firstRecoveryStarted.promise;

        // 3. A second health loss arrives while already in outage and while the recovery read is still in flight.
        for (const listener of healthStatusListeners) {
          listener({ state: 'reconnecting', retry: 'idle', sequence: 3 });
        }
        // No duplicate all-off broadcast, yet generation is bumped to fence the in-flight recovery read.
        expect(broadcasts).toHaveLength(1);

        // 4. Stale recovery read resolves permissive -> MUST NOT reopen capture or retry.
        firstRecoveryResult.resolve(ALL_ALLOWED_SNAPSHOT);
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(broadcasts).toHaveLength(1);
        expect(query).toHaveBeenCalledTimes(2);

        // 5. Subsequent health recovery starts a new generation read that succeeds, while a superseded rejection does not clobber it.
        const secondRecoveryStarted = createDeferred<void>();
        const secondRecoveryResult = createDeferred<UsageDataPolicySnapshot>();
        query.mockImplementationOnce(() => {
          secondRecoveryStarted.resolve();
          return secondRecoveryResult.promise;
        });
        for (const listener of healthStatusListeners) {
          listener({ state: 'ok', retry: 'idle', sequence: 4 });
        }
        await secondRecoveryStarted.promise;

        // Health drops again and immediately recovers to a 3rd recovery read before the 2nd rejects.
        for (const listener of healthStatusListeners) {
          listener({ state: 'reconnecting', retry: 'idle', sequence: 5 });
        }
        const thirdRecoveryStarted = createDeferred<void>();
        const thirdRecoveryResult = createDeferred<UsageDataPolicySnapshot>();
        query.mockImplementationOnce(() => {
          thirdRecoveryStarted.resolve();
          return thirdRecoveryResult.promise;
        });
        for (const listener of healthStatusListeners) {
          listener({ state: 'ok', retry: 'idle', sequence: 6 });
        }
        await thirdRecoveryStarted.promise;

        // Superseded 2nd recovery read fails -> must NOT fence or clobber the active 3rd recovery read.
        secondRecoveryResult.reject(new Error('stale socket dropped'));
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(broadcasts).toHaveLength(1);

        thirdRecoveryResult.resolve(DAEMON_SNAPSHOT);
        await waitForCondition(() => broadcasts.length >= 2);
        expect(broadcasts).toHaveLength(2);
        expect(broadcasts[1]).toEqual(DAEMON_SNAPSHOT);
      } finally {
        unsubscribe();
      }
    });

    it('unions organization prohibitions across policy sources without overwriting or dropping them under consentPending', async () => {
      // 1. Distinct organization prohibitions from daemon (Acme Corp on sessionReplay) and main (Beta Labs on productAnalytics) union.
      mainPolicySnapshot = {
        preferences: { ...ALL_ALLOWED_SNAPSHOT.preferences },
        effective: {
          ...ALL_ALLOWED_SNAPSHOT.effective,
          productAnalytics: false,
        },
        prohibitedBy: {
          productAnalytics: { organizationName: 'Beta Labs' },
        },
      };
      query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
      const unioned = await readUsageDataPolicySnapshotOnDaemon();
      expect(unioned.prohibitedBy).toEqual({
        productAnalytics: { organizationName: 'Beta Labs' },
        sessionReplay: { organizationName: 'Acme Corp' },
      });
      expect(unioned.effective.productAnalytics).toBe(false);
      expect(unioned.effective.sessionReplay).toBe(false);
      expect(unioned.effective.errorReports).toBe(true);

      // 2. Daemon preferencesUnreadable merged with main consentPending + org prohibition preserves the org prohibition.
      resetDaemonUsageDataPolicyRouteForTests();
      const unreadablePreferencesSnapshot: UsageDataPolicySnapshot = {
        preferences: ALL_ALLOWED_SNAPSHOT.preferences,
        effective: {
          productAnalytics: false,
          sessionReplay: false,
          errorReports: false,
          activeUseSignal: false,
          featureFlagIdentity: false,
          skillSafetyCheck: true,
        },
        prohibitedBy: {
          productAnalytics: {
            organizationName: null,
            preferencesUnreadable: true,
          },
          sessionReplay: {
            organizationName: null,
            preferencesUnreadable: true,
          },
          errorReports: {
            organizationName: null,
            preferencesUnreadable: true,
          },
          activeUseSignal: {
            organizationName: null,
            preferencesUnreadable: true,
          },
          featureFlagIdentity: {
            organizationName: null,
            preferencesUnreadable: true,
          },
        },
      };
      mainPolicySnapshot = {
        preferences: { ...ALL_ALLOWED_SNAPSHOT.preferences },
        effective: { ...ALL_OFF_EFFECTIVE },
        prohibitedBy: {
          sessionReplay: { organizationName: 'Acme Corp' },
        },
        consentPending: true,
      };
      query.mockResolvedValueOnce(unreadablePreferencesSnapshot);
      const mergedWithConsentPending =
        await readUsageDataPolicySnapshotOnDaemon();
      expect(mergedWithConsentPending.consentPending).toBe(true);
      expect(mergedWithConsentPending.effective).toEqual(ALL_OFF_EFFECTIVE);
      expect(mergedWithConsentPending.prohibitedBy).toEqual({
        sessionReplay: { organizationName: 'Acme Corp' },
      });

      // 3. Unattributed daemon prohibition merged with named main organization prohibition preserves the organization name.
      resetDaemonUsageDataPolicyRouteForTests();
      mainPolicySnapshot = {
        preferences: { ...ALL_ALLOWED_SNAPSHOT.preferences },
        effective: {
          ...ALL_ALLOWED_SNAPSHOT.effective,
          sessionReplay: false,
        },
        prohibitedBy: {
          sessionReplay: { organizationName: 'Acme Corp' },
        },
      };
      query.mockResolvedValueOnce(DAEMON_UNREADABLE_CUSTODY_SNAPSHOT);
      const mergedAttribution = await readUsageDataPolicySnapshotOnDaemon();
      expect(mergedAttribution.prohibitedBy.sessionReplay).toEqual({
        organizationName: 'Acme Corp',
      });
      expect(mergedAttribution.prohibitedBy.productAnalytics).toEqual({
        organizationName: null,
      });
      expect(mergedAttribution.effective.sessionReplay).toBe(false);
      expect(mergedAttribution.effective.productAnalytics).toBe(false);
    });

    it('fails closed immediately on connection disposal and unexpected daemon route errors without retrying', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      try {
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          ALL_ALLOWED_SNAPSHOT,
        );

        // 1. Connection disposal during an in-flight read immediately broadcasts all-off and fences the read.
        const inFlightStarted = createDeferred<void>();
        const inFlightResult = createDeferred<UsageDataPolicySnapshot>();
        query.mockImplementationOnce(() => {
          inFlightStarted.resolve();
          return inFlightResult.promise;
        });
        const inFlight = readUsageDataPolicySnapshotOnDaemon();
        await inFlightStarted.promise;

        for (const listener of connectionsDisposedListeners) {
          listener();
        }
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        inFlightResult.resolve(ALL_ALLOWED_SNAPSHOT);
        await expect(inFlight).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(query).toHaveBeenCalledTimes(2);

        // 2. Recover via a fresh read (which broadcasts recovery to mounted renderers),
        //    then hit permission_denied / transport error -> fails closed as unavailable and broadcasts all-off.
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          ALL_ALLOWED_SNAPSHOT,
        );
        expect(broadcasts).toHaveLength(2);
        expect(broadcasts[1]).toEqual(ALL_ALLOWED_SNAPSHOT);

        query.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'permission_denied',
            message: 'peer grant missing',
            retry: { kind: 'never' },
          }),
        );
        await expect(
          readUsageDataPolicySnapshotOnDaemon(),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(broadcasts).toHaveLength(3);
        expect(broadcasts[2]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          ALL_ALLOWED_SNAPSHOT,
        );
        expect(broadcasts).toHaveLength(4);
        expect(broadcasts[3]).toEqual(ALL_ALLOWED_SNAPSHOT);

        query.mockRejectedValueOnce(new Error('unexpected socket error'));
        await expect(
          readUsageDataPolicySnapshotOnDaemon(),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(broadcasts).toHaveLength(5);
        expect(broadcasts[4]?.effective).toEqual(ALL_OFF_EFFECTIVE);
      } finally {
        unsubscribe();
      }
    });

    it('publishes recovery to all mounted renderers when a direct IPC read succeeds after a transient RPC timeout on the same healthy lease', async () => {
      const windowA: UsageDataPolicySnapshot[] = [];
      const windowB: UsageDataPolicySnapshot[] = [];
      const unsubscribeA = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          windowA.push(snapshot);
        },
      );
      const unsubscribeB = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          windowB.push(snapshot);
        },
      );
      try {
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          ALL_ALLOWED_SNAPSHOT,
        );

        // Transient RPC timeout on an otherwise healthy socket/lease broadcasts all-off to both windows.
        query.mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'request timed out',
            retry: { kind: 'same_request' },
          }),
        );
        await expect(
          readUsageDataPolicySnapshotOnDaemon(),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(windowA).toHaveLength(1);
        expect(windowB).toHaveLength(1);
        expect(windowA[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);
        expect(windowB[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        // No health or leaseActive notification fires; the next direct IPC read succeeds and reopens BOTH windows.
        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          DAEMON_SNAPSHOT,
        );
        expect(windowA).toHaveLength(2);
        expect(windowB).toHaveLength(2);
        expect(windowA[1]).toEqual(DAEMON_SNAPSHOT);
        expect(windowB[1]).toEqual(DAEMON_SNAPSHOT);
      } finally {
        unsubscribeA();
        unsubscribeB();
      }
    });

    it('fences overlapping background refresh success and failure behind a newer direct IPC recovery on the same healthy lease', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      try {
        // 1. Overlapping success race: background refresh starts from daemon invalidation (broadcasts all-off),
        //    then a direct IPC recovery read finishes FIRST with restrictive DAEMON_SNAPSHOT.
        //    When the background refresh later resolves with stale ALL_ALLOWED_SNAPSHOT, it MUST NOT override DAEMON_SNAPSHOT.
        const staleRefreshQuery = createDeferred<UsageDataPolicySnapshot>();
        const staleRefreshStarted = createDeferred<void>();
        query.mockImplementationOnce(() => {
          staleRefreshStarted.resolve();
          return staleRefreshQuery.promise;
        });
        for (const listener of daemonInvalidatedListeners) {
          listener();
        }
        await staleRefreshStarted.promise;
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          DAEMON_SNAPSHOT,
        );
        expect(broadcasts).toHaveLength(2);
        expect(broadcasts[1]).toEqual(DAEMON_SNAPSHOT);

        staleRefreshQuery.resolve(ALL_ALLOWED_SNAPSHOT);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(broadcasts).toHaveLength(2);
        expect(broadcasts[1]).toEqual(DAEMON_SNAPSHOT);

        // 2. Overlapping failure race: background refresh starts, direct IPC recovery read succeeds FIRST,
        //    then the background refresh rejects with a timeout. It MUST NOT declare a fresh outage.
        const failingRefreshQuery = createDeferred<UsageDataPolicySnapshot>();
        const failingRefreshStarted = createDeferred<void>();
        query.mockImplementationOnce(() => {
          failingRefreshStarted.resolve();
          return failingRefreshQuery.promise;
        });
        for (const listener of daemonInvalidatedListeners) {
          listener();
        }
        await failingRefreshStarted.promise;
        expect(broadcasts).toHaveLength(3);
        expect(broadcasts[2]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          DAEMON_SNAPSHOT,
        );
        expect(broadcasts).toHaveLength(4);
        expect(broadcasts[3]).toEqual(DAEMON_SNAPSHOT);

        failingRefreshQuery.reject(
          new CanopyClientError({
            kind: 'unavailable',
            message: 'stale refresh timed out',
            retry: { kind: 'same_request' },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(broadcasts).toHaveLength(4);
        expect(broadcasts[3]).toEqual(DAEMON_SNAPSHOT);
      } finally {
        unsubscribe();
      }
    });

    it('gates policy reads and capture during delayed invalidation-stream open and snapshot_required recovery, failing closed on stream end until reattached', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      const frameBox: {
        onFrame: ((frame: CanopyEventFrame) => void) | null;
      } = { onFrame: null };
      let streamOpenCount = 0;
      let nextOpenDeferred: Deferred<CanopyEventHandle> | null =
        createDeferred<CanopyEventHandle>();
      const initialOpenDeferred = nextOpenDeferred;
      const streamClientSignal = new AbortController();
      const reconnectListeners = new Set<() => void>();
      const makeHandle = (index: number): CanopyEventHandle => ({
        requestId: `req-${index}`,
        openResult: {
          subscriptionId: `sub-${index}`,
          acceptedCursor: null,
        },
        frames: {
          [Symbol.asyncIterator]: (): AsyncIterator<CanopyEventFrame> => ({
            next: (): Promise<IteratorResult<CanopyEventFrame>> =>
              Promise.resolve({ done: true, value: undefined }),
          }),
        },
        onFrame: jest.fn(() => (): void => undefined),
        close: jest.fn(),
      });
      const streamClient = {
        identity: {
          authorityId: 'auth-1',
          connectionId: 'conn-1',
          hostId: 'host-1',
          profile: 'core',
          buildVersion: '1.0.0',
          protocolVersion: '1',
          runtimeId: 'rt-1',
          daemonEpoch: 'ep-1',
        },
        manifest: {
          operations: new Map(),
          events: new Map(),
          streams: new Map(),
          has: (section: string, name: string): boolean =>
            section === 'operations' && name === 'core.events.ack',
        },
        signal: streamClientSignal.signal,
        query: jest.fn(),
        instruction: jest.fn(() => Promise.resolve({ acked: true })),
        openStream: (
          _name: 'core.events.subscribe',
          _params: unknown,
          streamOptions?: {
            readonly onFrame?: (frame: CanopyEventFrame) => void;
          },
        ): Promise<CanopyEventHandle> => {
          streamOpenCount += 1;
          frameBox.onFrame = streamOptions?.onFrame ?? null;
          if (nextOpenDeferred !== null) {
            const deferred = nextOpenDeferred;
            nextOpenDeferred = null;
            return deferred.promise;
          }
          return Promise.resolve(makeHandle(streamOpenCount));
        },
      } as unknown as daemonPreferencesRoute.PreferencesDocumentSessionClient;
      const preferencesRoute =
        daemonPreferencesRoute.createDaemonPreferencesRoute({
          clientInstanceId: 'electron-main:preferences',
          ownerClientInstanceId: 'electron-main:owner',
          client: () => streamClient,
          ownerClient: () => Promise.reject(new Error('unused')),
          onReconnect: (listener): (() => void) => {
            reconnectListeners.add(listener);
            return (): void => {
              reconnectListeners.delete(listener);
            };
          },
          log: { warn: jest.fn() },
        });
      const unsubscribePrefs = preferencesRoute.subscribe(() => undefined);
      try {
        // 1. Initial openStream is still pending: even with healthy policy RPCs, reads fail closed and capture stays gated.
        await waitForCondition(() => streamOpenCount === 1);
        expect(
          daemonPreferencesRoute.isDaemonUsageDataPolicyInvalidationStreamUnavailable(),
        ).toBe(true);
        await expect(
          readUsageDataPolicySnapshotOnDaemon(),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(query).not.toHaveBeenCalled();

        // Once initial openStream succeeds and stream reaches 'open', availability clears and mounted renderers refresh.
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        initialOpenDeferred.resolve(makeHandle(1));
        await waitForCondition(
          () =>
            !daemonPreferencesRoute.isDaemonUsageDataPolicyInvalidationStreamUnavailable() &&
            broadcasts[broadcasts.length - 1]?.effective.productAnalytics ===
              true,
        );
        expect(broadcasts[broadcasts.length - 1]).toEqual(ALL_ALLOWED_SNAPSHOT);

        // 2. Mid-stream snapshot_required cursor recovery with delayed reopen: gates reads/capture while rehydrating,
        //    then refreshes once the recovered stream reaches 'open'.
        const recoveryOpenDeferred = createDeferred<CanopyEventHandle>();
        nextOpenDeferred = recoveryOpenDeferred;
        const beforeRecoveryBroadcasts = broadcasts.length;
        frameBox.onFrame?.({
          kind: 'end',
          cursor: { daemonEpoch: 'ep-1', sequence: 1 },
          outcome: 'error',
          error: {
            kind: 'failed_precondition',
            code: 'core.events.snapshotRequired',
            message: 'cursor expired',
            retry: { kind: 'never' },
          },
        });
        await waitForCondition(
          () =>
            streamOpenCount === 2 &&
            broadcasts.length > beforeRecoveryBroadcasts &&
            daemonPreferencesRoute.isDaemonUsageDataPolicyInvalidationStreamUnavailable(),
        );
        expect(broadcasts[broadcasts.length - 1]?.effective).toEqual(
          ALL_OFF_EFFECTIVE,
        );
        const queryCountDuringRehydration = query.mock.calls.length;
        await expect(
          readUsageDataPolicySnapshotOnDaemon(),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(query.mock.calls.length).toBe(queryCountDuringRehydration);

        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        recoveryOpenDeferred.resolve(makeHandle(2));
        await waitForCondition(
          () =>
            !daemonPreferencesRoute.isDaemonUsageDataPolicyInvalidationStreamUnavailable() &&
            broadcasts[broadcasts.length - 1]?.effective.productAnalytics ===
              true,
        );
        expect(broadcasts[broadcasts.length - 1]).toEqual(ALL_ALLOWED_SNAPSHOT);
        const queryCountWhileOpen = query.mock.calls.length;

        // 3. Terminal error frame ends core.config stream while the policy socket stays healthy.
        const priorBroadcastCount = broadcasts.length;
        frameBox.onFrame?.({
          kind: 'end',
          cursor: { daemonEpoch: 'ep-1', sequence: 2 },
          outcome: 'error',
          error: {
            kind: 'unavailable',
            message: 'event stream terminated',
            retry: { kind: 'same_request' },
          },
        });
        await waitForCondition(() => broadcasts.length > priorBroadcastCount);
        expect(broadcasts[broadcasts.length - 1]?.effective).toEqual(
          ALL_OFF_EFFECTIVE,
        );

        // Even though policy RPCs would succeed on the healthy socket, reads fail closed while invalidations are unavailable.
        await expect(
          readUsageDataPolicySnapshotOnDaemon(),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        expect(query.mock.calls.length).toBe(queryCountWhileOpen);

        // Once the preferences route reattaches the stream on its recheck, mounted renderers automatically refresh and reopen.
        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        for (const listener of reconnectListeners) {
          listener();
        }
        await waitForCondition(
          () =>
            streamOpenCount >= 3 &&
            broadcasts[broadcasts.length - 1]?.effective.productAnalytics ===
              true,
        );
        expect(broadcasts[broadcasts.length - 1]).toEqual(DAEMON_SNAPSHOT);
      } finally {
        unsubscribePrefs();
        await preferencesRoute.close();
        unsubscribe();
      }
    });

    it('preserves daemon-only named organization attribution on outage broadcasts including under pending consent withdrawal', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      try {
        // Main has no org prohibitions; only daemon knows Acme Corp prohibits sessionReplay.
        mainPolicySnapshot = ALL_ALLOWED_SNAPSHOT;
        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          DAEMON_SNAPSHOT,
        );

        // 1. Outage broadcast keeps every effective switch off while preserving Acme Corp attribution.
        sessionSignal.abort();
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);
        expect(broadcasts[0]?.prohibitedBy.sessionReplay).toEqual({
          organizationName: 'Acme Corp',
        });
        expect(broadcasts[0]?.prohibitedBy.productAnalytics).toEqual({
          organizationName: null,
        });

        // 2. Recover on a fresh socket, then withdraw consent and lose connection:
        //    consentPending stays true, all switches stay off, and Acme Corp attribution survives.
        sessionSignal = new AbortController();
        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          DAEMON_SNAPSHOT,
        );
        const unregisterAuthority = registerHostAuthoritySource(() => ({
          kind: 'confirmed',
          served: {
            usageData: { ...ALL_ALLOWED_SNAPSHOT.preferences },
            legalConsentAcceptedAt: '2026-06-01T00:00:00.000Z',
            usageAnalyticsDeclinedAtOnboarding: false,
            oneWindowEnabled: false,
            suggestions: { enabled: true, dismissed: {} },
            skillSuggestionsEnabled: true,
          },
          acknowledged: [],
          pending: {
            revokedFlows: [],
            consentWithdrawn: true,
            declinedAtOnboarding: false,
          },
        }));
        try {
          sessionSignal.abort();
          const consentOutage = broadcasts[broadcasts.length - 1];
          expect(consentOutage?.consentPending).toBe(true);
          expect(consentOutage?.effective).toEqual(ALL_OFF_EFFECTIVE);
          expect(consentOutage?.prohibitedBy).toEqual({
            sessionReplay: { organizationName: 'Acme Corp' },
          });
        } finally {
          unregisterAuthority();
        }

        // 3. When lastPublishedSnapshot retains a named prohibition at the same generation
        //    that a newer raw daemon snapshot lacks, outage broadcast unions both and keeps the name.
        sessionSignal = new AbortController();
        query.mockResolvedValueOnce(DAEMON_SNAPSHOT);
        await expect(readUsageDataPolicySnapshotOnDaemon()).resolves.toEqual(
          DAEMON_SNAPSHOT,
        );
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        const sameGenRead = await readUsageDataPolicySnapshotOnDaemon();
        expect(sameGenRead.prohibitedBy.sessionReplay).toEqual({
          organizationName: 'Acme Corp',
        });
        sessionSignal.abort();
        const unionedOutage = broadcasts[broadcasts.length - 1];
        expect(unionedOutage?.effective).toEqual(ALL_OFF_EFFECTIVE);
        expect(unionedOutage?.prohibitedBy.sessionReplay).toEqual({
          organizationName: 'Acme Corp',
        });
      } finally {
        unsubscribe();
      }
    });

    it('refreshes mounted renderers on daemon-only custody/workspace-context invalidations and fails closed on superseded retry exhaustion', async () => {
      const broadcasts: UsageDataPolicySnapshot[] = [];
      const unsubscribe = subscribeDaemonUsageDataPolicyForRenderer(
        (snapshot) => {
          broadcasts.push(snapshot);
        },
      );
      try {
        // 1. Daemon-only policy change (mainPolicy did NOT fire) immediately broadcasts fail-closed all-off
        //    while the refresh is pending, then reopens only after the fresh daemon query settles.
        const invalidationRefresh = createDeferred<UsageDataPolicySnapshot>();
        query.mockImplementationOnce(() => invalidationRefresh.promise);
        for (const listener of daemonInvalidatedListeners) {
          listener();
        }
        expect(broadcasts).toHaveLength(1);
        expect(broadcasts[0]?.effective).toEqual(ALL_OFF_EFFECTIVE);

        invalidationRefresh.resolve(DAEMON_SNAPSHOT);
        await waitForCondition(() => broadcasts.length >= 2);
        expect(broadcasts).toHaveLength(2);
        expect(broadcasts[1]).toEqual(DAEMON_SNAPSHOT);

        // 2. Workspace-context change and account-reconciliation settlement also trigger daemon refresh.
        query.mockResolvedValueOnce(ALL_ALLOWED_SNAPSHOT);
        for (const listener of workspaceContextListeners) {
          listener();
        }
        await waitForCondition(() => broadcasts.length >= 3);
        expect(broadcasts).toHaveLength(3);
        expect(broadcasts[2]).toEqual(ALL_ALLOWED_SNAPSHOT);

        query.mockResolvedValueOnce(DAEMON_UNREADABLE_CUSTODY_SNAPSHOT);
        for (const listener of accountReconciledListeners) {
          listener();
        }
        await waitForCondition(() => broadcasts.length >= 4);
        expect(broadcasts).toHaveLength(4);
        expect(broadcasts[3]).toEqual(DAEMON_UNREADABLE_CUSTODY_SNAPSHOT);

        // 3. Restrictive daemon-backed push is PUBLISHED before a stale permissive read resolves -> stale read never unlocks the row.
        const staleQueryStarted = createDeferred<void>();
        const staleQueryResult = createDeferred<UsageDataPolicySnapshot>();
        let callIndex = 0;
        query.mockImplementation(() => {
          callIndex += 1;
          if (callIndex === 1) {
            staleQueryStarted.resolve();
            return staleQueryResult.promise;
          }
          // Even if the daemon push returns DAEMON_SNAPSHOT and a retry returns ALL_ALLOWED_SNAPSHOT
          // at the same generation, the published restrictive daemon push fences it.
          if (callIndex === 2) {
            return Promise.resolve(DAEMON_SNAPSHOT);
          }
          return Promise.resolve(ALL_ALLOWED_SNAPSHOT);
        });

        const inFlightRead = readUsageDataPolicySnapshotOnDaemon();
        await staleQueryStarted.promise;

        // Publish fail-closed all-off synchronously, then the restrictive daemon-backed snapshot BEFORE releasing the stale read.
        for (const listener of daemonInvalidatedListeners) {
          listener();
        }
        await waitForCondition(() => broadcasts.length >= 6);
        expect(broadcasts).toHaveLength(6);
        expect(broadcasts[4]?.effective).toEqual(ALL_OFF_EFFECTIVE);
        expect(broadcasts[5]).toEqual(DAEMON_SNAPSHOT);

        staleQueryResult.resolve(ALL_ALLOWED_SNAPSHOT);
        const resolvedRead = await inFlightRead;
        expect(resolvedRead.effective.sessionReplay).toBe(false);
        expect(resolvedRead.prohibitedBy.sessionReplay).toEqual({
          organizationName: 'Acme Corp',
        });
      } finally {
        unsubscribe();
      }

      // 4. Retry exhaustion when every attempt is superseded fails closed as unavailable (never returns stale snapshot).
      query.mockImplementation(() => {
        notifyHostAuthorityChanged();
        return Promise.resolve(ALL_ALLOWED_SNAPSHOT);
      });
      await expect(readUsageDataPolicySnapshotOnDaemon()).rejects.toMatchObject(
        {
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        },
      );
    });

    it.each<[string, () => void, string | null]>([
      [
        'daemon is latched',
        (): void => {
          latched = true;
        },
        null,
      ],
      [
        'host context fails',
        (): void => {
          filesContext.mockRejectedValue(new Error('no host'));
        },
        'host_unavailable',
      ],
      [
        'data root mismatches',
        (): void => {
          filesContext.mockResolvedValue({
            authorityId: 'daemon-auth',
            canonicalDataRoot: `${dataDir}-other`,
          });
        },
        null,
      ],
      [
        'daemon does not advertise core.config.usageDataPolicy.get',
        (): void => {
          advertised = false;
        },
        null,
      ],
      [
        'daemon is unreachable',
        (): void => {
          connect.mockRejectedValue(
            markUnreachable(new Error('dial failed'), 'connect_timeout'),
          );
        },
        'connect_timeout',
      ],
      [
        'session closes mid-read',
        (): void => {
          query.mockImplementation(() => {
            sessionSignal.abort();
            return Promise.reject(new Error('closed'));
          });
        },
        'connection_lost',
      ],
      [
        'lease lapsed',
        (): void => {
          query.mockRejectedValue(
            new CanopyClientError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'never' },
            }),
          );
        },
        null,
      ],
      [
        'daemon is stopping (capability_unavailable)',
        (): void => {
          query.mockRejectedValue(
            new CanopyClientError({
              kind: 'capability_unavailable',
              code: CANOPY_NOT_ADMITTED_CODE,
              message: 'stopping',
              retry: { kind: 'never' },
            }),
          );
        },
        null,
      ],
    ])(
      'fails closed as unavailable with zero in-process fallback when %s',
      async (_label, arrange, expectedFallbackReason) => {
        arrange();
        await expect(
          readUsageDataPolicySnapshotOnDaemon(),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            retry: { kind: 'same_request' },
          },
        });
        expect(noteFallback.mock.calls).toEqual(
          expectedFallbackReason === null
            ? []
            : [['preferences', expectedFallbackReason]],
        );
      },
    );

    it('wires observability:get-usage-data-policy IPC handler to core-daemon without falling back to in-process policy', async () => {
      const registered = new Map<string, (...args: unknown[]) => unknown>();
      spies.push(
        jest
          .spyOn(ipcRegister, 'registerIpcHandler')
          .mockImplementation((channel, handler) => {
            registered.set(channel, handler as (...args: unknown[]) => unknown);
          }),
        jest
          .spyOn(observabilityModule, 'getObservabilityService')
          .mockReturnValue({
            subscribe: (): (() => void) => (): void => undefined,
          } as unknown as ReturnType<
            (typeof observabilityModule)['getObservabilityService']
          >),
        jest
          .spyOn(rendererDiagnostics, 'registerRendererDiagnosticsHandler')
          .mockImplementation((): (() => void) => (): void => undefined),
      );

      registerObservabilityHandlers(
        () => null,
        { query: jest.fn() },
        jest.fn(),
      );

      const handler = registered.get(
        IPC_CHANNELS.observabilityGetUsageDataPolicy,
      );
      expect(handler).toBeDefined();
      await expect(handler?.()).resolves.toEqual(DAEMON_SNAPSHOT);
      expect(query).toHaveBeenCalledWith(
        'core.config.usageDataPolicy.get',
        {},
        expect.any(Object),
      );
    });
  });
}
