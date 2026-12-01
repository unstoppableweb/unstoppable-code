// CAN-6096: desktops claim and complete their finished default Chats setup
// again on every listing. Such a replay answers from plain reads, with no
// SERIALIZABLE transaction, after the same access checks; any other claim or
// completion still takes the transaction. The store is in memory; the claim and
// completion services, and the serializable helper, are the production ones.
import { createHash } from 'node:crypto';

interface MockInstance {
  id: number;
  externalId: string;
  actorUserId: number;
  trackedWorkspaceId: number;
  bindingGeneration: number;
  state: 'CLAIMED' | 'READY' | 'DETACHED' | 'ACCESS_REVOKED';
  readyAt: Date | null;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
}
interface MockOperation {
  id: number;
  externalId: string;
  actorUserId: number;
  instanceId: number;
  idempotencyKey: string;
  requestDigest: string;
  canonicalOperationId: number | null;
  type: 'CLAIM_INSTANCE';
  state: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  fencingGeneration: number;
  leaseExpiresAt: Date | null;
  definitionRevision: number | null;
}

const mockStore = {
  instances: [] as MockInstance[],
  operations: [] as MockOperation[],
  workspace: {
    id: 7,
    externalId: '11111111-1111-4111-8111-111111111111',
    ownerType: 'ORGANIZATION' as 'ORGANIZATION' | 'USER',
    ownerOrganizationId: 3,
    topology: 'SINGLE_REPO',
    visibility: 'ORGANIZATION',
    purpose: 'DEFAULT_CHATS',
    source: 'ADMIN',
    revision: 4,
    state: 'ACTIVE',
  },
  accessOk: true,
  /** Runs once, right after the next event cursor read. */
  afterCursor: null as (() => void) | null,
};

function mockWithInstance(operation: MockOperation | undefined) {
  if (!operation) return null;
  const instance = mockStore.instances.find(
    (each) => each.id === operation.instanceId,
  );
  return {
    ...operation,
    instance: instance
      ? {
          externalId: instance.externalId,
          state: instance.state,
          bindingGeneration: instance.bindingGeneration,
        }
      : null,
  };
}

const mockClient = {
  workspaceOperation: {
    findUnique: async ({
      where,
    }: {
      where: {
        id?: number;
        actorUserId_idempotencyKey?: {
          actorUserId: number;
          idempotencyKey: string;
        };
      };
    }) => {
      const key = where.actorUserId_idempotencyKey;
      return mockWithInstance(
        mockStore.operations.find((each) =>
          key
            ? each.actorUserId === key.actorUserId &&
              each.idempotencyKey === key.idempotencyKey
            : each.id === where.id,
        ),
      );
    },
    findFirst: async ({
      where,
    }: {
      where: { externalId: string; instanceId: number };
    }) =>
      mockStore.operations.find(
        (each) =>
          each.externalId === where.externalId &&
          each.instanceId === where.instanceId &&
          each.canonicalOperationId === null,
      ) ?? null,
    update: async () => ({}),
  },
  workspaceInstance: {
    findFirst: async ({
      where,
    }: {
      where: { externalId: string; actorUserId: number };
    }) => {
      const instance = mockStore.instances.find(
        (each) =>
          each.externalId === where.externalId &&
          each.actorUserId === where.actorUserId,
      );
      return instance
        ? {
            ...instance,
            trackedWorkspace: {
              externalId: mockStore.workspace.externalId,
              ownerType: mockStore.workspace.ownerType,
              ownerOrganizationId: mockStore.workspace.ownerOrganizationId,
              state: mockStore.workspace.state,
              ownerOrganization: { externalId: 'org-ext' },
            },
          }
        : null;
    },
  },
};
/** Each SERIALIZABLE transaction the services open. */
const mockTransactions = { count: 0 };

jest.mock('@/lib/prisma', () => ({
  prisma: {
    get workspaceOperation() {
      return mockClient.workspaceOperation;
    },
    get workspaceInstance() {
      return mockClient.workspaceInstance;
    },
    $transaction: async (
      write: (tx: typeof mockClient) => Promise<unknown>,
    ) => {
      mockTransactions.count += 1;
      return write(mockClient);
    },
  },
}));
jest.mock('@/lib/feature-flags/billing', () => ({
  resolveOrgGateFlags: async () => ({}),
}));
const mockRefuseRedirect = jest.fn(async () => undefined);
jest.mock('../project-identity/duplicates', () => ({
  refuseOwnPersonalRedirect: (...args: unknown[]) =>
    mockRefuseRedirect(...(args as [])),
}));
const mockRequireTeams = jest.fn(async () => undefined);
jest.mock('../tracked-workspace-mutations', () => ({
  requireTeamsCapability: (...args: unknown[]) =>
    mockRequireTeams(...(args as [])),
  writeAudit: async () => undefined,
}));
jest.mock('../tracked-workspace-authorizer', () => ({
  resolveTrackedWorkspaceAccess: async () =>
    mockStore.accessOk
      ? {
          ok: true,
          workspace: mockStore.workspace,
          membership: { organizationExternalId: 'org-ext' },
          capabilities: { administer: false, manageCloud: false },
        }
      : { ok: false },
}));
jest.mock('../project-identity/lifecycle-events', () => ({
  currentProjectEventCursor: async () => {
    const commit = mockStore.afterCursor;
    mockStore.afterCursor = null;
    commit?.();
    return 'cursor-9';
  },
  recordProjectLifecycleEvent: async () => undefined,
}));
jest.mock('../tracked-workspace-service', () => ({
  loadOrgProjectSummary: async () => ({ id: 'summary' }),
}));

import {
  claimInstance,
  completeInstance,
} from '../tracked-workspace-instances';

const ACTOR = { id: 5 };
const DEVICE = '22222222-2222-4222-8222-222222222222';
const INSTANCE = '33333333-3333-4333-8333-333333333333';
const OPERATION = '44444444-4444-4444-8444-444444444444';
const request = {
  idempotencyKey: 'chats-key',
  deviceId: DEVICE,
  installationGeneration: 1,
  localWorkspaceId: 'org-default-chats',
};

/** The digest the claim service stores for a claim body. */
function digestOf(
  body: typeof request,
  extra: Record<string, number> = {},
): string {
  const input: Record<string, string | number> = {
    project: mockStore.workspace.externalId,
    deviceId: body.deviceId,
    installationGeneration: body.installationGeneration,
    localWorkspaceId: body.localWorkspaceId,
    ...extra,
  };
  return createHash('sha256')
    .update(
      JSON.stringify(
        Object.keys(input)
          .sort()
          .map((key) => [key, input[key]]),
      ),
    )
    .digest('hex');
}

function seed(
  instanceState: MockInstance['state'],
  operation: Partial<MockOperation> = {},
): void {
  mockStore.instances = [
    {
      id: 1,
      externalId: INSTANCE,
      actorUserId: ACTOR.id,
      trackedWorkspaceId: mockStore.workspace.id,
      bindingGeneration: 2,
      state: instanceState,
      readyAt:
        instanceState === 'READY' ? new Date('2026-11-01T00:00:00Z') : null,
      deviceId: DEVICE,
      installationGeneration: 1,
      localWorkspaceId: request.localWorkspaceId,
    },
  ];
  mockStore.operations = [
    {
      id: 10,
      externalId: OPERATION,
      actorUserId: ACTOR.id,
      instanceId: 1,
      idempotencyKey: request.idempotencyKey,
      requestDigest: digestOf(request),
      canonicalOperationId: null,
      type: 'CLAIM_INSTANCE',
      state: 'SUCCEEDED',
      fencingGeneration: 2,
      leaseExpiresAt: null,
      definitionRevision: null,
      ...operation,
    },
  ];
}

const claim = (body = request) =>
  claimInstance(ACTOR, mockStore.workspace.externalId, body);
const complete = () =>
  completeInstance(ACTOR, INSTANCE, {
    operationId: OPERATION,
    fencingGeneration: 2,
    outcome: 'ready',
  });

beforeEach(() => {
  mockTransactions.count = 0;
  mockRefuseRedirect.mockClear();
  mockRequireTeams.mockClear();
  mockStore.accessOk = true;
  mockStore.afterCursor = null;
  mockStore.workspace.topology = 'SINGLE_REPO';
});

describe('a finished setup claimed and completed again (CAN-6096)', () => {
  it('answers the repeat claim and completion from plain reads, after the same checks, with the original instance, operation and fence', async () => {
    seed('READY');
    await expect(claim()).resolves.toEqual({
      instanceId: INSTANCE,
      operationId: OPERATION,
      fencingGeneration: 2,
      state: 'READY',
      eventsCursor: 'cursor-9',
    });
    await expect(complete()).resolves.toEqual({
      instanceId: INSTANCE,
      state: 'READY',
      readyAt: '2026-11-01T00:00:00.000Z',
    });
    expect(mockTransactions.count).toBe(0);
    expect(mockRefuseRedirect).toHaveBeenCalledTimes(1);
    // Subscription tiers are retired; replay still checks workspace access.
    expect(mockRequireTeams).not.toHaveBeenCalled();
  });

  it('answers an alias receipt from the canonical claim it joined', async () => {
    seed('READY');
    mockStore.operations.push({
      ...mockStore.operations[0],
      id: 11,
      externalId: '55555555-5555-4555-8555-555555555555',
      idempotencyKey: 'alias-key',
      canonicalOperationId: 10,
    });
    await expect(
      claim({ ...request, idempotencyKey: 'alias-key' }),
    ).resolves.toMatchObject({ operationId: OPERATION, fencingGeneration: 2 });
    expect(mockTransactions.count).toBe(0);
  });

  it('takes the transaction for a different body under the key, a pending claim, a detached or revoked instance, and a shared multi-repository project', async () => {
    seed('READY');
    await expect(
      claim({ ...request, localWorkspaceId: 'another-checkout' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(mockTransactions.count).toBe(1);

    seed('CLAIMED', {
      state: 'PENDING',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await expect(claim()).resolves.toMatchObject({ state: 'CLAIMED' });
    expect(mockTransactions.count).toBe(2);

    for (const state of ['DETACHED', 'ACCESS_REVOKED'] as const) {
      seed(state);
      await expect(claim()).rejects.toMatchObject({ status: 409 });
    }
    expect(mockTransactions.count).toBe(4);

    // A matching receipt, so only the shared multi-repository rule keeps it
    // off the fast path; the transaction answers it with the definition.
    const multi = {
      materializationVersion: 1 as const,
      expectedDefinitionRevision: 4,
    };
    seed('READY', { requestDigest: digestOf(request, multi) });
    mockStore.workspace.topology = 'MULTI_REPO';
    await expect(
      claimInstance(ACTOR, mockStore.workspace.externalId, {
        ...request,
        ...multi,
      }),
    ).resolves.toMatchObject({
      operationId: OPERATION,
      definitionRevision: 4,
      project: { id: 'summary' },
    });
    expect(mockTransactions.count).toBe(5);
  });

  it('takes the transaction to complete a claim still pending', async () => {
    seed('CLAIMED', {
      state: 'PENDING',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await complete().catch(() => undefined);
    expect(mockTransactions.count).toBe(1);
  });

  it('reads the event cursor before the state it answers with, so a detach committed between them is not answered as ready', async () => {
    seed('READY');
    mockStore.afterCursor = () => {
      mockStore.instances[0].state = 'DETACHED';
    };
    await expect(claim()).rejects.toMatchObject({ status: 409 });
    expect(mockTransactions.count).toBe(1);
  });

  it('refuses a caller without access before any transaction, as before', async () => {
    seed('READY');
    mockStore.accessOk = false;
    await expect(claim()).rejects.toMatchObject({ status: 404 });
    await expect(complete()).rejects.toMatchObject({ status: 403 });
    expect(mockTransactions.count).toBe(0);
  });
});
