/**
 * The organization Settings Project defaults page on desktop (CAN-6237): its
 * settings table entries, organization.settings.projectDefaults and .update,
 * reach core.catalog.organizationDefaults.get and
 * core.catalog.organizationDefaults.update on the web core, with the read
 * revision, the whole list and the idempotency key passed through. Organization
 * recommended connector management (organization.settings.recommendedConnectors
 * and .projects) reaches core.catalog.recommendedConnectors.organization.list
 * and core.catalog.recommendedConnectors.projects.update through the same
 * seam. A web core refusal becomes the settings error the web route answers, so
 * the shared page reloads on a stale revision or an item the organization no
 * longer shares, and a save whose outcome is unknown is uncertain, never
 * replayed. A confirmed save starts a refresh of that organization's shared
 * items on this device without holding up the answer.
 */
import { CanopyClientError } from '@canopy/core-client';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import { SettingsOperationError } from '@canopy/protocol/settings';
import {
  createSettingsOrchestratedOperations,
  createSettingsWriteFollowUps,
} from '../account-organization-settings-orchestration';
import {
  createAccountOrganizationSettingsService,
  type SettingsSessionPort,
} from '../account-organization-settings';
import type { OrganizationDefaultsSettingsCalls } from '../../organization-capabilities/web-core-calls';
import { createWebCoreOrganizationDefaultsSettingsCalls } from '../../organization-capabilities/web-core-calls';

const mockInstruction = jest.fn<Promise<unknown>, [string, unknown]>();
const mockClientClose = jest.fn(() => Promise.resolve());
const mockQuery = jest.fn<Promise<unknown>, [string, unknown]>();
const mockHasOperation = jest.fn(() => true);

jest.mock('@canopy/core-client', () => ({
  ...jest.requireActual<object>('@canopy/core-client'),
  createCanopyClient: (): Promise<unknown> =>
    Promise.resolve({
      manifest: { has: mockHasOperation },
      instruction: mockInstruction,
      query: mockQuery,
      close: mockClientClose,
    }),
}));
jest.mock('../../canopy-cloud/web-core-connection', () => ({
  connectWebCore: (): Promise<object> => Promise.resolve({}),
}));
jest.mock('../../ipc/cloud-chats', () => ({
  desktopWebCoreBindingOptions: (): object => ({}),
}));
jest.mock('electron', () => ({
  app: { getVersion: (): string => 'test-version' },
}));

const ORG = '11111111-1111-4111-8111-111111111111';
const SKILL = '22222222-2222-4222-8222-222222222222';
const PROJECT = '33333333-3333-4333-8333-333333333333';

const UPDATE_INPUT = {
  organizationId: ORG,
  expectedRevision: 2,
  items: [{ kind: 'skill' as const, id: SKILL }],
  idempotencyKey: 'key-1',
};

const RECOMMENDED_PROJECTS_INPUT = {
  organizationId: ORG,
  serverKey: 'linear',
  everyProject: false,
  expectedEveryProject: false,
  changes: [{ projectId: PROJECT, recommend: true, recommending: false }],
  idempotencyKey: 'rec-key-1',
};

function webCore(overrides: Partial<OrganizationDefaultsSettingsCalls> = {}): {
  fake: OrganizationDefaultsSettingsCalls;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  const fake: OrganizationDefaultsSettingsCalls = {
    candidates: () => Promise.resolve({ items: [], nextCursor: null }),
    read: (organizationId) => {
      calls.push(['core.catalog.organizationDefaults.get', organizationId]);
      return Promise.resolve({
        organizationId,
        revision: 2,
        items: [],
        candidates: [],
        canEdit: true,
      });
    },
    update: (input) => {
      calls.push(['core.catalog.organizationDefaults.update', input]);
      return Promise.resolve({
        organizationId: input.organizationId,
        revision: input.expectedRevision + 1,
        items: [],
      });
    },
    recommendedConnectors: (params) => {
      calls.push([
        'core.catalog.recommendedConnectors.organization.list',
        params,
      ]);
      return Promise.resolve({
        organizationId: params.organizationId,
        items: [],
      });
    },
    updateRecommendedConnectorProjects: (input) => {
      calls.push(['core.catalog.recommendedConnectors.projects.update', input]);
      return Promise.resolve({ item: null });
    },
    ...overrides,
  };
  return { fake, calls };
}

const noPromotion = (): Promise<never> =>
  Promise.reject(new Error('not a promotion'));

function refusal(
  payload: Pick<CanopyErrorPayload, 'kind' | 'code'>,
): CanopyClientError {
  return new CanopyClientError({
    ...payload,
    message: 'refused',
    retry: { kind: 'never' },
  });
}

describe('Project defaults settings entries on desktop', () => {
  it('forwards the candidates settings read through the production web-core factory', async () => {
    const page = {
      items: [
        {
          ref: { kind: 'recommendedConnector', serverKey: 'linear' },
          name: 'Linear',
          logoUrl: null,
          desktopOnly: false,
          available: true,
        },
      ],
      nextCursor: '3',
    };
    mockQuery.mockResolvedValueOnce(page);
    const resolve = createSettingsOrchestratedOperations(noPromotion);
    const filter = { query: 'lin', cursor: '2', limit: 1 };
    const read = resolve(
      'organization.settings.projectDefaults.recommendedConnectorCandidates',
      { organizationId: ORG, ...filter },
    );
    await expect(read?.()).resolves.toEqual(page);
    expect(mockQuery).toHaveBeenLastCalledWith(
      'core.catalog.recommendedConnectors.candidates',
      { scope: { kind: 'organization', organizationId: ORG }, ...filter },
    );
  });

  it('reports unsupported_server when the web core does not advertise candidates', async () => {
    mockHasOperation.mockReturnValueOnce(false);
    const resolve = createSettingsOrchestratedOperations(noPromotion);
    const read = resolve(
      'organization.settings.projectDefaults.recommendedConnectorCandidates',
      { organizationId: ORG },
    );
    const queryCalls = mockQuery.mock.calls.length;
    await expect(read?.()).rejects.toMatchObject({
      code: 'unsupported_server',
    });
    expect(mockQuery).toHaveBeenCalledTimes(queryCalls);
  });

  it('forwards organization recommended connectors list and projects update through the production web-core factory', async () => {
    const listed = {
      organizationId: ORG,
      items: [],
    };
    const updated = {
      item: {
        ref: { kind: 'recommendedConnector', serverKey: 'linear' },
        serverKey: 'linear',
        name: 'Linear',
        logoUrl: null,
        desktopOnly: false,
        available: true,
        organizationDefault: false,
        projects: [{ id: PROJECT, name: 'Platform' }],
        excludedProjects: [],
      },
    };
    mockQuery.mockResolvedValueOnce(listed);
    mockInstruction.mockResolvedValueOnce(updated);
    const resolve = createSettingsOrchestratedOperations(noPromotion);

    const read = resolve('organization.settings.recommendedConnectors', {
      organizationId: ORG,
      serverKey: 'linear',
      projectsCursor: '2048',
    });
    await expect(read?.()).resolves.toEqual(listed);
    expect(mockQuery).toHaveBeenLastCalledWith(
      'core.catalog.recommendedConnectors.organization.list',
      { organizationId: ORG, serverKey: 'linear', projectsCursor: '2048' },
    );

    const save = resolve(
      'organization.settings.recommendedConnectors.projects',
      {
        ...RECOMMENDED_PROJECTS_INPUT,
        applyEveryVisibleProject: true,
        removeEverywhere: true,
        expectedAffectedProjectsFingerprint: 'fp-affected',
        expectedVisibleProjectsFingerprint: 'fp-visible',
      },
    );
    await expect(save?.()).resolves.toEqual(updated);
    expect(mockInstruction).toHaveBeenLastCalledWith(
      'core.catalog.recommendedConnectors.projects.update',
      {
        organizationId: ORG,
        serverKey: 'linear',
        everyProject: false,
        expectedEveryProject: false,
        changes: RECOMMENDED_PROJECTS_INPUT.changes,
        applyEveryVisibleProject: true,
        removeEverywhere: true,
        expectedAffectedProjectsFingerprint: 'fp-affected',
        expectedVisibleProjectsFingerprint: 'fp-visible',
        _meta: { idempotencyKey: 'rec-key-1' },
      },
    );
  });

  it('reports unsupported_server when the web core does not advertise organization recommended connectors', async () => {
    mockHasOperation.mockReturnValueOnce(false);
    const resolve = createSettingsOrchestratedOperations(noPromotion);
    const read = resolve('organization.settings.recommendedConnectors', {
      organizationId: ORG,
    });
    await expect(read?.()).rejects.toMatchObject({
      code: 'unsupported_server',
    });

    mockHasOperation.mockReturnValueOnce(false);
    const save = resolve(
      'organization.settings.recommendedConnectors.projects',
      RECOMMENDED_PROJECTS_INPUT,
    );
    await expect(save?.()).rejects.toMatchObject({
      code: 'unsupported_server',
    });
  });

  it('forwards recommended connectors on the production web-core writer', async () => {
    mockInstruction.mockReset();
    mockInstruction.mockResolvedValue({
      organizationId: ORG,
      revision: 3,
      items: [],
    });
    const calls = createWebCoreOrganizationDefaultsSettingsCalls();
    const recommendedConnectors = [
      { kind: 'recommendedConnector' as const, serverKey: 'linear' },
    ];
    await calls.update({ ...UPDATE_INPUT, recommendedConnectors });
    await calls.update({ ...UPDATE_INPUT, recommendedConnectors: [] });
    await calls.update(UPDATE_INPUT);

    expect(mockInstruction).toHaveBeenCalledTimes(3);
    const payloads = mockInstruction.mock.calls.map(([, params]) => params);
    expect(payloads[0]).toMatchObject({ recommendedConnectors });
    expect(payloads[1]).toMatchObject({ recommendedConnectors: [] });
    expect(payloads[2]).not.toHaveProperty('recommendedConnectors');
  });

  it('reads and saves through the web core operations', async () => {
    const { fake, calls } = webCore();
    const resolve = createSettingsOrchestratedOperations(noPromotion, () =>
      Promise.resolve(fake),
    );
    const read = resolve('organization.settings.projectDefaults', {
      organizationId: ORG,
    });
    await expect(read?.()).resolves.toMatchObject({ revision: 2 });
    const save = resolve(
      'organization.settings.projectDefaults.update',
      UPDATE_INPUT,
    );
    await expect(save?.()).resolves.toMatchObject({ revision: 3 });
    expect(calls).toEqual([
      ['core.catalog.organizationDefaults.get', ORG],
      ['core.catalog.organizationDefaults.update', UPDATE_INPUT],
    ]);
    // Other entries keep the bridge session.
    expect(
      resolve('organization.settings.config', { organizationId: ORG }),
    ).toBeNull();
  });

  it.each([
    [
      {
        kind: 'conflict',
        code: 'core.catalog.capabilitySetup.revisionConflict',
      },
      { code: 'failed', status: 409, serverCode: 'revision_conflict' },
    ],
    [
      {
        kind: 'invalid_argument',
        code: 'core.catalog.capabilitySetup.invalidItem',
      },
      { code: 'failed', status: 400, serverCode: 'invalid_item' },
    ],
    [
      {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.changed',
      },
      {
        code: 'failed',
        status: 409,
        serverCode: 'core.catalog.recommendedConnectors.changed',
      },
    ],
    [
      {
        kind: 'failed_precondition',
        code: 'core.catalog.recommendedConnectors.tooMany',
      },
      {
        code: 'failed',
        status: 409,
        serverCode: 'core.catalog.recommendedConnectors.tooMany',
      },
    ],
    [
      {
        kind: 'invalid_argument',
        code: 'core.catalog.recommendedConnectors.invalidServer',
      },
      {
        code: 'failed',
        status: 400,
        serverCode: 'core.catalog.recommendedConnectors.invalidServer',
      },
    ],
    [{ kind: 'permission_denied' }, { code: 'forbidden', status: 403 }],
    [{ kind: 'not_found' }, { code: 'not_found', status: 404 }],
    [{ kind: 'capability_unavailable' }, { code: 'unsupported_server' }],
    [{ kind: 'unavailable' }, { code: 'uncertain' }],
  ] as const)(
    'a refused save (%j) is the settings error %j',
    async (payload, expected) => {
      const { fake } = webCore({
        update: () => Promise.reject(refusal(payload)),
      });
      const save = createSettingsOrchestratedOperations(noPromotion, () =>
        Promise.resolve(fake),
      )('organization.settings.projectDefaults.update', UPDATE_INPUT);
      const error: unknown = await save?.().then(
        () => null,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(SettingsOperationError);
      if (error instanceof SettingsOperationError)
        expect(error.toPayload()).toEqual(expected);
    },
  );

  it('a read that fails without a typed refusal is failed, not uncertain', async () => {
    const { fake } = webCore({
      read: () => Promise.reject(new Error('connection reset')),
    });
    const read = createSettingsOrchestratedOperations(noPromotion, () =>
      Promise.resolve(fake),
    )('organization.settings.projectDefaults', { organizationId: ORG });
    const error: unknown = await read?.().then(
      () => null,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(SettingsOperationError);
    if (error instanceof SettingsOperationError)
      expect(error.code).toBe('failed');
  });

  it('a confirmed save refreshes the organization without waiting for it', async () => {
    const refreshed: string[] = [];
    let finish: () => void = () => undefined;
    const followUps = createSettingsWriteFollowUps({
      refresh: () => Promise.resolve(),
      refreshWithRetry: () => Promise.resolve(),
      clearRemovedGatewayKey: () => Promise.resolve(),
      refreshProjectCapabilities: () => Promise.resolve(),
      refreshOrganizationCapabilities: (organizationId) => {
        refreshed.push(organizationId);
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });
    const followUp = followUps(
      'organization.settings.projectDefaults.update',
      UPDATE_INPUT,
      'account-1',
    );
    await followUp?.();
    expect(refreshed).toEqual([ORG]);
    finish();
    const recommendedFollowUp = followUps(
      'organization.settings.recommendedConnectors.projects',
      RECOMMENDED_PROJECTS_INPUT,
      'account-1',
    );
    await recommendedFollowUp?.();
    expect(refreshed).toEqual([ORG, ORG]);
    finish();
    expect(
      followUps(
        'organization.settings.projectDefaults',
        { organizationId: ORG },
        'account-1',
      ),
    ).toBeNull();
    expect(
      followUps(
        'organization.settings.recommendedConnectors',
        { organizationId: ORG },
        'account-1',
      ),
    ).toBeNull();
  });

  it('the account-organization-settings:read and account-organization-settings:write service answers them without the bridge session', async () => {
    const executed: string[] = [];
    const refreshed: string[] = [];
    const { fake, calls } = webCore({
      update: () =>
        Promise.reject(
          refusal({
            kind: 'conflict',
            code: 'core.catalog.capabilitySetup.revisionConflict',
          }),
        ),
    });
    const session: SettingsSessionPort = {
      accountId: 'account-1',
      generation: 1,
      state: 'ready',
      ensureReady: () => Promise.resolve(),
      onStateChange: () => (): void => undefined,
    };
    const service = createAccountOrganizationSettingsService({
      acquireSession: () => Promise.resolve(session),
      execute: (_session, name) => {
        executed.push(name);
        return Promise.resolve(null);
      },
      openFeedStream: () => ({ close: (): void => undefined }),
      credentials: () => Promise.reject(new Error('not used')),
      currentAccountId: () => Promise.resolve('account-1'),
      currentSession: () => session,
      signedInAccountId: () => 'account-1',
      subscribeAccountChanges: () => (): void => undefined,
      openStrictCloudPage: () => Promise.reject(new Error('not used')),
      paymentHandoffAvailable: () => Promise.resolve(false),
      resolveOrchestrated: createSettingsOrchestratedOperations(
        noPromotion,
        () => Promise.resolve(fake),
      ),
      resolveWriteFollowUp: createSettingsWriteFollowUps({
        refresh: () => Promise.resolve(),
        refreshWithRetry: () => Promise.resolve(),
        clearRemovedGatewayKey: () => Promise.resolve(),
        refreshProjectCapabilities: () => Promise.resolve(),
        refreshOrganizationCapabilities: (organizationId) => {
          refreshed.push(organizationId);
          return Promise.resolve();
        },
      }),
    });
    await expect(
      service.read({
        accountId: 'account-1',
        operation: 'organization.settings.projectDefaults',
        input: { organizationId: ORG },
      }),
    ).resolves.toMatchObject({ ok: true, result: { revision: 2 } });
    await expect(
      service.write({
        accountId: 'account-1',
        operation: 'organization.settings.projectDefaults.update',
        input: UPDATE_INPUT,
      }),
    ).resolves.toEqual({
      ok: false,
      error: { code: 'failed', status: 409, serverCode: 'revision_conflict' },
    });
    expect(calls).toEqual([['core.catalog.organizationDefaults.get', ORG]]);
    expect(executed).toEqual([]);
    // A refused save is not confirmed, so nothing is refreshed.
    expect(refreshed).toEqual([]);
    service.dispose();
  });
});
