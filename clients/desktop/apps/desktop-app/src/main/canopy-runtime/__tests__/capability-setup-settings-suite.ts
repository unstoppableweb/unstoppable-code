/**
 * CAN-9911: an organization-admin write the daemon may have sent before the
 * cloud account changed answers `unauthenticated` with an unknown outcome.
 * The settings response for it is `uncertain`, as for a lost reply, never a
 * plain sign-in error that reads as "nothing was saved". CAN-9913: window
 * settings calls arrive over `account-organization-settings:read`
 * (`IPC_CHANNELS.accountOrganizationSettingsRead`) and
 * `account-organization-settings:write`
 * (`IPC_CHANNELS.accountOrganizationSettingsWrite`), both Remote Control
 * `blocked`, and fail closed as `offline` on pre-send daemon outages.
 * Registered by daemon-route-telemetry.test.ts; modules load inside each test
 * because that file mocks protocol and client modules per block.
 */
import type { CanopyClientError } from '@canopy/core-client';
import type {
  OrganizationDefaultsSettingsCalls,
  ProjectSetupSettingsCalls,
} from '../../organization-capabilities/web-core-calls';
import type {
  AccountOrganizationSettingsDeps,
  AccountOrganizationSettingsService,
  SettingsSessionPort,
} from '../../services/account-organization-settings';

const ACCOUNT = 'account-a';
const ORG = 'org-capability-setup';

async function custodyChanged(outcome: boolean): Promise<CanopyClientError> {
  const { CanopyClientError: ClientError } =
    await import('@canopy/core-client');
  return new ClientError({
    kind: 'unauthenticated',
    message: 'The cloud account changed during the call.',
    ...(outcome ? { details: { outcome: 'unknown' } } : {}),
    retry: { kind: 'never' },
  });
}

/** The settings runner over the real Project defaults and project setup orchestration. */
async function settingsService(
  refusal?: CanopyClientError,
): Promise<AccountOrganizationSettingsService> {
  const { createAccountOrganizationSettingsService } =
    await import('../../services/account-organization-settings');
  const { projectDefaultsOrchestration } =
    await import('../../services/organization-project-defaults-settings');
  const { projectSetupOrchestration } =
    await import('../../services/organization-project-setup-settings');
  const webCoreCalls =
    refusal === undefined
      ? await import('../../organization-capabilities/web-core-calls')
      : undefined;
  const refuse = (): Promise<never> =>
    Promise.reject(refusal ?? new Error('unexpected refusal'));
  const defaults: OrganizationDefaultsSettingsCalls =
    webCoreCalls?.createWebCoreOrganizationDefaultsSettingsCalls() ?? {
      candidates: refuse,
      recommendedConnectors: refuse,
      updateRecommendedConnectorProjects: refuse,
      read: refuse,
      update: refuse,
    };
  const setup: ProjectSetupSettingsCalls =
    webCoreCalls?.createWebCoreProjectSetupSettingsCalls() ?? {
      candidates: refuse,
      read: refuse,
      update: refuse,
    };
  const session: SettingsSessionPort = {
    accountId: ACCOUNT,
    generation: 1,
    state: 'ready',
    ensureReady: () => Promise.resolve(),
    onStateChange: () => () => undefined,
  };
  const unused = (): Promise<never> =>
    Promise.reject(new Error('not used by an orchestrated write'));
  const deps: AccountOrganizationSettingsDeps<SettingsSessionPort> = {
    acquireSession: () => Promise.resolve(session),
    execute: unused,
    openFeedStream: () => {
      throw new Error('not used by an orchestrated write');
    },
    credentials: unused,
    currentAccountId: () => Promise.resolve(ACCOUNT),
    currentSession: () => session,
    signedInAccountId: () => ACCOUNT,
    subscribeAccountChanges: () => () => undefined,
    openStrictCloudPage: unused,
    paymentHandoffAvailable: () => Promise.resolve(false),
    resolveOrchestrated: (name, input) =>
      projectDefaultsOrchestration(name, input, () =>
        Promise.resolve(defaults),
      ) ?? projectSetupOrchestration(name, input, () => Promise.resolve(setup)),
  };
  return createAccountOrganizationSettingsService(deps);
}

const WRITES = [
  {
    operation: 'organization.settings.projectDefaults.update',
    input: {
      organizationId: ORG,
      expectedRevision: 3,
      items: [],
      idempotencyKey: 'key-defaults',
    },
  },
  {
    operation: 'organization.settings.recommendedConnectors.projects',
    input: {
      organizationId: ORG,
      serverKey: 'github',
      everyProject: true,
      expectedEveryProject: false,
      changes: [],
      idempotencyKey: 'key-projects',
    },
  },
  {
    operation: 'organization.projects.setup.update',
    input: {
      projectId: 'project-1',
      expectedRevision: 3,
      added: [],
      removed: [],
      dismissedRecommendations: [],
      idempotencyKey: 'key-setup',
    },
  },
];

const READS: ReadonlyArray<readonly [string, Record<string, string>]> = [
  ['organization.settings.projectDefaults', { organizationId: ORG }],
  ['organization.projects.setup', { projectId: 'project-1' }],
  ['organization.settings.recommendedConnectors', { organizationId: ORG }],
  [
    'organization.settings.projectDefaults.recommendedConnectorCandidates',
    { organizationId: ORG },
  ],
  [
    'organization.projects.setup.recommendedConnectorCandidates',
    { projectId: 'project-1' },
  ],
];

export function registerCapabilitySetupSettingsCases(): void {
  describe('organization capability setup writes after a cloud account change (CAN-9911)', () => {
    it.each(WRITES)(
      '$operation answers uncertain when the daemon reports an unknown outcome',
      async ({ operation, input }) => {
        const service = await settingsService(await custodyChanged(true));
        await expect(
          service.write({ accountId: ACCOUNT, operation, input }),
        ).resolves.toEqual({ ok: false, error: { code: 'uncertain' } });
      },
    );

    it.each(WRITES)(
      '$operation still answers unauthenticated when refused before it was sent',
      async ({ operation, input }) => {
        const service = await settingsService(await custodyChanged(false));
        await expect(
          service.write({ accountId: ACCOUNT, operation, input }),
        ).resolves.toEqual({ ok: false, error: { code: 'unauthenticated' } });
      },
    );

    it('keeps a read refused after an account change as unauthenticated', async () => {
      const service = await settingsService(await custodyChanged(true));
      await expect(
        service.read({
          accountId: ACCOUNT,
          operation: 'organization.settings.projectDefaults',
          input: { organizationId: ORG },
        }),
      ).resolves.toEqual({ ok: false, error: { code: 'unauthenticated' } });
    });
  });

  describe('organization capability setup settings fail closed on daemon outages (CAN-9913)', () => {
    const spies: jest.SpyInstance[] = [];
    const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
    let mockFilesContext: jest.SpyInstance;
    let mockSameDataRoot: jest.SpyInstance;
    let connectWebCore: jest.SpyInstance;
    let latched = false;
    let signedIn = true;

    const WRITE_OPS = [
      'core.catalog.organizationDefaults.update',
      'core.catalog.projectSetup.update',
      'core.catalog.recommendedConnectors.projects.update',
    ] as const;

    const session = (
      signal = new AbortController().signal,
      schemaRevision = 2,
    ): {
      query: jest.Mock<Promise<unknown>, [string, unknown, unknown]>;
      instruction: jest.Mock<Promise<unknown>, [string, unknown]>;
    } => {
      const client = {
        query: jest.fn<Promise<unknown>, [string, unknown, unknown]>(),
        instruction: jest.fn<Promise<unknown>, [string, unknown]>(),
        manifest: {
          has: (): boolean => true,
          schemaRevisions: new Map(WRITE_OPS.map((op) => [op, schemaRevision])),
        },
        signal,
      };
      mockGet.mockResolvedValue({ client });
      return client;
    };

    beforeEach(async () => {
      const [access, health, platform, paths, cloudChats, webCore] =
        await Promise.all([
          import('../electron-daemon-access'),
          import('../electron-daemon-health'),
          import('@canopy/core-platform'),
          import('../../lib/paths'),
          import('../../ipc/cloud-chats'),
          import('../../canopy-cloud/web-core-connection'),
        ]);
      latched = false;
      signedIn = true;
      mockGet.mockReset();
      mockFilesContext = jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'local',
          canonicalDataRoot: '/data',
        });
      mockSameDataRoot = jest
        .spyOn(paths, 'isSameDataRoot')
        .mockImplementation((a: string, b: string) => Promise.resolve(a === b));
      connectWebCore = jest
        .spyOn(webCore, 'connectWebCore')
        .mockRejectedValue(new Error('in-process web core must not run'));
      const auth = {
        baseUrl: 'https://cloud.test',
        apiKey: 'key-a',
        accountId: ACCOUNT,
      };
      spies.push(
        mockFilesContext,
        mockSameDataRoot,
        connectWebCore,
        jest
          .spyOn(access, 'getElectronDaemonConnections')
          .mockReturnValue({ get: mockGet } as never),
        jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => latched,
          noteFallback: (): void => undefined,
        } as never),
        jest
          .spyOn(platform, 'hostPlatformOperatingSystem')
          .mockReturnValue('win32'),
        jest.spyOn(paths, 'getDataDir').mockReturnValue('/data'),
        jest.spyOn(cloudChats, 'desktopWebCoreBindingOptions').mockReturnValue({
          isEnabled: () => true,
          readCredentials: () =>
            signedIn
              ? Promise.resolve(auth)
              : Promise.reject(new Error('signed out')),
          onAccountChange: () => (): void => undefined,
        }),
      );
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    const CASES = [
      ...WRITES.map((row) => ({ ...row, kind: 'write' as const })),
      ...READS.map(([operation, input]) => ({
        operation,
        input,
        kind: 'read' as const,
      })),
    ];

    it.each(CASES)(
      '$operation ($kind) answers offline on pre-send outages and keeps post-send outcome, without running in process',
      async ({ kind, operation, input }) => {
        const [
          { CanopyClientError: ClientError },
          { DAEMON_LEASE_REQUIRED_MESSAGE },
          { electronDaemonRefusal, markUnreachable },
        ] = await Promise.all([
          import('@canopy/core-client'),
          import('@canopy/core-runtime'),
          import('../electron-daemon-connection'),
        ]);
        const service = await settingsService();
        const run = (): Promise<unknown> =>
          kind === 'write'
            ? service.write({ accountId: ACCOUNT, operation, input })
            : service.read({ accountId: ACCOUNT, operation, input });
        const offline = { ok: false, error: { code: 'offline' } };
        const rpc = (client: ReturnType<typeof session>): jest.Mock =>
          kind === 'write' ? client.instruction : client.query;
        latched = true;
        const latchedClient = session();
        await expect(run()).resolves.toEqual(offline);
        expect(rpc(latchedClient)).not.toHaveBeenCalled();
        latched = false;
        mockFilesContext.mockRejectedValueOnce(new Error('host unavailable'));
        await expect(run()).resolves.toEqual(offline);
        mockGet.mockRejectedValueOnce(
          markUnreachable(new Error('no daemon'), 'start_failed'),
        );
        await expect(run()).resolves.toEqual(offline);
        mockGet.mockRejectedValueOnce(electronDaemonRefusal());
        await expect(run()).resolves.toEqual(offline);
        rpc(session()).mockRejectedValueOnce(
          new ClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          }),
        );
        await expect(run()).resolves.toEqual(offline);
        mockSameDataRoot.mockResolvedValueOnce(false);
        await expect(run()).resolves.toEqual(offline);
        for (const midFlightError of [
          new Error('socket closed'),
          electronDaemonRefusal(),
        ]) {
          const dropped = new AbortController();
          rpc(session(dropped.signal)).mockImplementationOnce(() => {
            dropped.abort();
            return Promise.reject(midFlightError);
          });
          await expect(run()).resolves.toEqual({
            ok: false,
            error: { code: kind === 'write' ? 'uncertain' : 'offline' },
          });
        }
        if (kind === 'write') {
          // A hosted reply forging details.outcome === 'not_sent' (whether on
          // unavailable or not_found) is never minted locally by Electron's
          // pre-send outage path, so writes stay uncertain (never offline/404).
          const forgedReplies: ConstructorParameters<
            typeof CanopyClientError
          >[0][] = [
            {
              kind: 'unavailable' as const,
              message: 'Hosted unavailable claiming not sent.',
              details: { idempotencyKey: 'key-forged', outcome: 'not_sent' },
              retry: { kind: 'same_idempotency_key' as const },
            },
            {
              kind: 'not_found' as const,
              code: 'core.catalog.capabilitySetup.notFound' as const,
              message: 'Hosted not_found claiming not sent.',
              details: { outcome: 'not_sent' },
              retry: { kind: 'never' as const },
            },
          ];
          for (const forged of forgedReplies) {
            rpc(session()).mockRejectedValueOnce(new ClientError(forged));
            await expect(run()).resolves.toEqual({
              ok: false,
              error: { code: 'uncertain' },
            });
          }
          // A stale daemon without schemaRevision >= 2 cannot prove hosted
          // control-plane lease spoofs or stripped .accountMismatch codes were
          // neutralized, so writes stay uncertain (never offline, 404, or 409).
          for (const stale of [
            {
              kind: 'not_found' as const,
              message: DAEMON_LEASE_REQUIRED_MESSAGE,
              retry: { kind: 'never' as const },
            },
            {
              kind: 'not_found' as const,
              code: 'core.catalog.capabilitySetup.notFound' as const,
              message: DAEMON_LEASE_REQUIRED_MESSAGE,
              retry: { kind: 'never' as const },
            },
            {
              kind: 'failed_precondition' as const,
              message: 'Stripped accountMismatch from stale daemon.',
              retry: { kind: 'never' as const },
            },
            {
              kind: 'not_found' as const,
              message: 'Stripped pre-effect code from stale daemon.',
              retry: { kind: 'never' as const },
            },
            {
              kind: 'conflict' as const,
              message: 'Stripped pre-effect code from stale daemon.',
              retry: { kind: 'never' as const },
            },
          ]) {
            rpc(session(undefined, 1)).mockRejectedValueOnce(
              new ClientError(stale),
            );
            await expect(run()).resolves.toEqual({
              ok: false,
              error: { code: 'uncertain' },
            });
          }
          // Documented coded 404/409 errors still map accurately on a stale daemon.
          rpc(session(undefined, 1)).mockRejectedValueOnce(
            new ClientError({
              kind: 'not_found',
              code: 'core.catalog.capabilitySetup.notFound',
              message: 'Project not found.',
              retry: { kind: 'never' },
            }),
          );
          await expect(run()).resolves.toEqual({
            ok: false,
            error: { code: 'not_found', status: 404 },
          });
          rpc(session(undefined, 1)).mockRejectedValueOnce(
            new ClientError({
              kind: 'conflict',
              code: 'core.catalog.capabilitySetup.revisionConflict',
              message: 'Revision changed.',
              retry: { kind: 'never' },
            }),
          );
          await expect(run()).resolves.toEqual({
            ok: false,
            error: {
              code: 'failed',
              status: 409,
              serverCode: 'revision_conflict',
            },
          });
          // An in-flight lease eviction after dispatch also stays uncertain,
          // while an ordinary domain 404 stays 404.
          rpc(session()).mockRejectedValueOnce(
            new ClientError({
              kind: 'not_found',
              message: 'The client lease expired.',
              retry: { kind: 'never' },
            }),
          );
          await expect(run()).resolves.toEqual({
            ok: false,
            error: { code: 'uncertain' },
          });
          rpc(session()).mockRejectedValueOnce(
            new ClientError({
              kind: 'not_found',
              message: 'Project not found.',
              retry: { kind: 'never' },
            }),
          );
          await expect(run()).resolves.toEqual({
            ok: false,
            error: { code: 'not_found', status: 404 },
          });
        } else {
          // A mid-call lease fence on a read answers offline, never 404.
          rpc(session()).mockRejectedValueOnce(
            new ClientError({
              kind: 'not_found',
              message: 'The client lease expired.',
              retry: { kind: 'never' },
            }),
          );
          await expect(run()).resolves.toEqual(offline);
        }
        expect(connectWebCore).not.toHaveBeenCalled();
      },
    );

    it('keeps non-settings capability calls and signed-out calls on the in-process path during a latched daemon', async () => {
      const { createWebCoreOrganizationCapabilityCalls } =
        await import('../../organization-capabilities/web-core-calls');
      latched = true;
      const calls = createWebCoreOrganizationCapabilityCalls();
      const err = 'in-process web core must not run';
      await expect(calls.organizationDefaults(ORG)).rejects.toThrow(err);
      await expect(calls.projectSetup('project-1')).rejects.toThrow(err);
      expect(connectWebCore).toHaveBeenCalledTimes(2);
      signedIn = false;
      const service = await settingsService();
      await expect(
        service.read({
          accountId: ACCOUNT,
          operation: READS[0][0],
          input: READS[0][1],
        }),
      ).resolves.toEqual({ ok: false, error: { code: 'failed' } });
      await expect(
        service.write({ accountId: ACCOUNT, ...WRITES[0] }),
      ).resolves.toEqual({ ok: false, error: { code: 'uncertain' } });
      expect(connectWebCore).toHaveBeenCalledTimes(4);
      expect(mockGet).not.toHaveBeenCalled();
    });
  });
}
