/**
 * CAN-9911: an organization-admin write the daemon may have sent before the
 * cloud account changed answers `unauthenticated` with an unknown outcome.
 * The settings response for it is `uncertain`, as for a lost reply, never a
 * plain sign-in error that reads as "nothing was saved". Registered by
 * daemon-route-telemetry.test.ts; modules load inside each test because that
 * file mocks protocol and client modules per block.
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
  refusal: CanopyClientError,
): Promise<AccountOrganizationSettingsService> {
  const { createAccountOrganizationSettingsService } =
    await import('../../services/account-organization-settings');
  const { projectDefaultsOrchestration } =
    await import('../../services/organization-project-defaults-settings');
  const { projectSetupOrchestration } =
    await import('../../services/organization-project-setup-settings');
  const refuse = (): Promise<never> => Promise.reject(refusal);
  const defaults: OrganizationDefaultsSettingsCalls = {
    candidates: refuse,
    recommendedConnectors: refuse,
    updateRecommendedConnectorProjects: refuse,
    read: refuse,
    update: refuse,
  };
  const setup: ProjectSetupSettingsCalls = {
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
}
