// Cloud managed delegation service (CAN-6301; cloud delegation contract 04,
// sections 4 and 8.1): what the core.managedDelegation web core operations
// and the agent tools reach. Core's snapshot projects onto the shared one;
// a delegation is read under the Core session that created it; a delegate
// without a settled result reads as result null; stopAll stops only live
// direct delegates; a retired chat's delegates stop, and none of a chat that
// isn't archived; a delegate's bundle keeps only the agent-actions server
// when it is read-only and carries the delegate's guidance; a model the
// owner's picker doesn't offer, or a locked one, is refused before Core; an
// interrupt Core left uncertain isn't offered as a retry; a waiting run says
// whether it waits on the tree or for a machine slot; and a user's Stop all
// fences the chat's new runs, round after round, until none is live (CAN-6492).
// A delegate's model is named as the owner's catalog names it, never by its
// Core definition id alone, and a name that can't be read keeps the id
// (CAN-6786). A model named by its label, gateway id or a provider alias of
// it runs on its own Core definition, and a name no model or two models
// answer to keeps the refusal (CAN-6795). Every create sends the owner's
// account delegation limits, or the defaults (5 at once, 3 levels) when the
// owner never chose, and none when they can't be read (CAN-7571). Core, Prisma,
// the bundle store and the model catalog are faked at their boundaries.
const mockTx = {
  $queryRaw: jest.fn(),
  cloudChat: { update: jest.fn(), findUnique: jest.fn() },
};
const mockPrisma = {
  cloudChat: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
    count: jest.fn(),
  },
  user: { findUnique: jest.fn() },
  $transaction: jest.fn(),
};
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockPrisma;
  },
}));
const mockCore = {
  getAgentDelegation: jest.fn(),
  listAgentDelegations: jest.fn(),
  stopAgentDelegation: jest.fn(),
  readAgentDelegationResult: jest.fn(),
  messageAgentDelegation: jest.fn(),
  interruptAgentDelegation: jest.fn(),
  requestAgentDelegationSteering: jest.fn(),
  listAccountModelDefinitions: jest.fn(),
};
jest.mock('@/lib/agentic-core/core-facade', () => {
  const actual = jest.requireActual('@/lib/agentic-core/core-facade');
  return { ...actual, getCoreFacade: () => mockCore };
});
// Core's shared model definitions, as the picker's cached snapshot reads them.
const mockDefinitions = jest.fn();
jest.mock('@/lib/agentic-core/core-model-definition-snapshot', () => ({
  loadCoreModelDefinitionSnapshot: () => mockDefinitions(),
}));
const mockCreate = jest.fn();
jest.mock('../cloud-delegated-children', () => ({
  ...jest.requireActual('../cloud-delegated-children'),
  createDelegatedChild: (input: unknown) => mockCreate(input),
}));
const mockBundle = jest.fn();
jest.mock('@/lib/capabilities/capability-bundle-service', () => ({
  getCapabilityBundleByDigest: (digest: string) => mockBundle(digest),
}));
const mockOwned = jest.fn();
jest.mock('../cloud-service', () => ({
  getOwnedChat: (userId: number, chatId: string) => mockOwned(userId, chatId),
}));
jest.mock('../model-catalog', () => ({
  loadCloudModelCatalogForUser: () =>
    Promise.resolve({
      models: [
        { id: 'M1', label: 'M1', provider: null, harness: 'claude' },
        // A gateway model its first use made a Core definition.
        {
          id: 'def-gw',
          gatewayId: 'byog/acme/model',
          label: 'Gateway',
          provider: null,
          harness: 'claude',
        },
        {
          id: 'LOCKED',
          label: 'L',
          provider: null,
          harness: 'claude',
          libraryEligibility: 'locked',
        },
        // A curated model whose Core definition id isn't a name an agent
        // would write (CAN-6795).
        {
          id: 'def-haiku',
          gatewayId: 'anthropic/claude-haiku-4.5',
          label: 'Claude Haiku 4.5',
          provider: null,
          harness: 'claude',
        },
        // Two models with one label: naming it is ambiguous.
        { id: 'twin-a', label: 'Twin', provider: null, harness: 'claude' },
        { id: 'twin-b', label: 'Twin', provider: null, harness: 'claude' },
      ],
      defaultModelId: 'M1',
      defaultModelBlocked: false,
      modelHarnesses: {},
    }),
}));
// Resolves a gateway id to its Core definition; any other id passes through.
const mockResolveGateway = jest.fn<Promise<string> | undefined, [string]>();
jest.mock('../cloud-gateway-models', () => ({
  resolveCloudGatewaySelection: (_input: unknown, id: string) =>
    mockResolveGateway(id) ?? Promise.resolve(id),
}));
jest.mock('@/lib/model-policy/model-policy-service', () => ({
  resolvePolicyOwner: () => Promise.resolve(undefined),
}));
jest.mock('@/lib/feature-flags/cloud-managed-delegation', () => ({
  isCloudManagedDelegationEnabledFor: () => Promise.resolve(true),
}));
// The chats a session's user owns, for the web core operations' parent
// check (CAN-7245): chat id to its Core session.
const mockOwnedChatSessions = new Map<string, string>();
jest.mock('@/lib/web-core/chat', () => ({
  WEB_CORE_CHAT_HANDLERS: {},
  chatInScope: (
    session: { user: { id: number } },
    _scope: unknown,
    chatId: string,
  ) => {
    const sessionId = mockOwnedChatSessions.get(chatId);
    if (sessionId === undefined)
      return Promise.reject(new Error('The chat was not found.'));
    return Promise.resolve({
      chat: {
        chatId,
        accountId: 'acct',
        coreAgentSessionId: sessionId,
        catalogBrand: 'canopy',
        workspaceOwnerOrganization: null,
      },
      actor: {
        userId: session.user.id,
        isOwner: true,
        capabilities: ['VIEW', 'PROMPT'],
      },
    });
  },
}));
// Replays a stored outcome per key, as the web core's keyed store does.
const mockStoredOutcomes = new Map<string, unknown>();
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    _operation: unknown,
    key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => {
    if (mockStoredOutcomes.has(key)) return mockStoredOutcomes.get(key);
    const outcome = await run();
    mockStoredOutcomes.set(key, outcome);
    return outcome;
  },
}));

import { agentActionInstructions } from '@canopy/agent-actions';
import {
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  DELEGATE_OF_CHAT_A,
  DELEGATION_STOP_REFUSAL,
  FORGED_DELEGATION_STOP,
  MISSING_DELEGATION_STOP,
} from '@canopy/protocol/canopy-core/core/managedDelegation/testing';
import { WEB_CORE_MANAGED_DELEGATION_OPERATIONS } from '@/lib/web-core/managed-delegation-operations';
import type { CapabilityBundleV1 } from '@canopy/protocol/capability-bundle';
import {
  parseCoreDelegationSnapshot,
  type CoreDelegationSnapshot,
} from '@/lib/agentic-core/core-delegations';
import { ownedChat } from '@/lib/agent-actions/__tests__/fixtures';
import { outcome, webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { bundleOffersManagedDelegation } from '@/lib/agent-actions/bundle-server';
import { delegationErrorOfOperation } from '@/lib/agent-actions/web-managed-delegation-port';
import {
  messageManagedDelegation,
  projectDelegationSnapshot,
  readManagedDelegationOutput,
  spawnManagedDelegation,
  stopAllManagedDelegations,
  stopAllManagedDelegationsUnderFence,
  stopDelegatesOfRetiredChat,
  getManagedDelegation,
  listManagedDelegations,
} from '../cloud-managed-delegation';

const D1 = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const snap = (
  over: Partial<CoreDelegationSnapshot> = {},
): CoreDelegationSnapshot => ({
  delegationId: D1,
  clientKey: 'ck',
  agentSessionId: 'child-sess',
  parentDelegationId: null,
  depth: 1,
  state: 'active',
  phase: 'running',
  waitingFor: null,
  runGeneration: 2,
  resultIndex: 1,
  status: 'running',
  approvalPending: false,
  route: {
    modelDefinitionId: 'M1',
    harness: 'CLAUDE',
    thinkingEffort: null,
    fastMode: false,
  },
  writeGrant: 'read_only',
  nestedAllowed: false,
  name: 'Review',
  description: 'Review it',
  usage: { costUsd: '0.42' },
  stopReason: null,
  createdAt: 'x',
  activatedAt: 'y',
  closedAt: null,
  ...over,
});
const chat = ownedChat({
  chatId: 'parent-chat',
  accountId: 'acct',
  coreAgentSessionId: 'parent-sess',
  catalogBrand: 'canopy',
  workspaceOwnerOrganization: null,
});
const { user } = webCoreTestSession(7);

beforeEach(() => {
  jest.clearAllMocks();
  process.env.CAPABILITY_MCP_PROXY_ORIGINS = 'https://x.example';
  mockDefinitions.mockResolvedValue([]);
  mockCore.listAccountModelDefinitions.mockResolvedValue([]);
  mockPrisma.user.findUnique.mockResolvedValue({
    cloudDelegationMaxDepth: null,
    cloudDelegationMaxConcurrent: null,
  });
});

test('projects a Core snapshot', () => {
  expect(
    projectDelegationSnapshot(
      snap({ stopReason: 'user', status: 'cancelled' }),
    ),
  ).toEqual({
    delegationId: D1,
    status: 'cancelled',
    phase: 'running',
    depth: 1,
    runGeneration: 2,
    resultIndex: 1,
    requestedModelId: 'M1',
    nestedDelegation: 'not_enabled',
    approvalPending: false,
    outputTruncated: false,
    usage: { costUsd: 0.42 },
    stopReason: 'user_cancelled',
    cancelledByUser: true,
    stoppedBy: { kind: 'user' },
  });
});

test("reports the child's harness from Core's route, as the desktop's harness ids (CAN-6787)", () => {
  const harnessOf = (harness: string | null) =>
    projectDelegationSnapshot(snap({ route: { ...snap().route, harness } }))
      .reportedRoute;
  expect(harnessOf('CLAUDE_CODE')).toEqual({ harnessId: 'claude' });
  expect(harnessOf('CODEX')).toEqual({ harnessId: 'codex' });
  // A harness Core doesn't name, or none, reports nothing: the card says
  // Not reported rather than guessing.
  expect(harnessOf('SOMETHING_NEW')).toBeUndefined();
  expect(harnessOf(null)).toBeUndefined();
});

// Core's snapshot as agentic-core #589 sends it: the route's runtime model
// and the usage's token counts. Staging's shape is still to be confirmed.
const reporting = (
  runtimeModel: CoreDelegationSnapshot['route']['runtimeModel'],
  usage: Partial<CoreDelegationSnapshot['usage']> = {},
): CoreDelegationSnapshot =>
  snap({
    status: 'completed',
    route: { ...snap().route, harness: 'CLAUDE_CODE', runtimeModel },
    usage: {
      costUsd: '0.42',
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      ...usage,
    },
  });

test("reports the child's runtime model and tokens from Core's snapshot (CAN-6787)", () => {
  const named = projectDelegationSnapshot(
    reporting({
      modelDefinitionId: 'M1',
      gatewayId: 'claude-sonnet-4-5',
      name: 'Sonnet 4.5',
    }),
  );
  expect(named.reportedRoute).toEqual({
    harnessId: 'claude',
    runtimeModelId: 'M1',
    runtimeModelLabel: 'Sonnet 4.5',
  });
  expect(named.usage).toEqual({
    inputTokens: 1200,
    outputTokens: 300,
    costUsd: 0.42,
  });

  // Without a name, the gateway id names the model.
  expect(
    projectDelegationSnapshot(
      reporting({
        modelDefinitionId: 'M1',
        gatewayId: 'openai/gpt-5',
        name: null,
      }),
    ).reportedRoute,
  ).toEqual({
    harnessId: 'claude',
    runtimeModelId: 'M1',
    runtimeModelLabel: 'openai/gpt-5',
  });
  // A gateway id that isn't a plain model name names nothing: an opaque
  // AI gateway id, a URL, or one with spaces. The card says Not reported.
  for (const gatewayId of [
    'byog/9f2c4e',
    'https://gateway.example/v1/models/x',
    'my model',
    '',
  ])
    expect(
      projectDelegationSnapshot(
        reporting({ modelDefinitionId: 'M1', gatewayId, name: null }),
      ).reportedRoute,
    ).toEqual({ harnessId: 'claude' });

  // A total above input plus output keeps the parts as Core reported them,
  // with no cache split guessed from the difference.
  expect(
    projectDelegationSnapshot(reporting(null, { totalTokens: 2100 })).usage,
  ).toEqual({ inputTokens: 1200, outputTokens: 300, costUsd: 0.42 });

  // Before a message reports tokens, usage keeps the cost alone; with
  // neither, there is no usage.
  const noTokens = { inputTokens: null, outputTokens: null, totalTokens: null };
  expect(projectDelegationSnapshot(reporting(null, noTokens)).usage).toEqual({
    costUsd: 0.42,
  });
  expect(
    projectDelegationSnapshot(reporting(null, { ...noTokens, costUsd: null }))
      .usage,
  ).toBeUndefined();
  // An older Core's snapshot, with neither field, still parses and projects.
  const older = parseCoreDelegationSnapshot(snap());
  expect(older.ok).toBe(true);
  if (older.ok)
    expect(projectDelegationSnapshot(older.value).usage).toEqual({
      costUsd: 0.42,
    });
});

test('reads under the child row parent session', async () => {
  mockPrisma.cloudChat.findFirst.mockResolvedValue({
    delegationParentCoreSessionId: 'old-sess',
  });
  mockCore.getAgentDelegation.mockResolvedValue(snap());
  const r = await getManagedDelegation({ user, chat }, D1);
  expect(r.ok).toBe(true);
  expect(mockCore.getAgentDelegation).toHaveBeenCalledWith(
    'acct',
    'old-sess',
    D1,
  );
  const bad = await getManagedDelegation({ user, chat }, 'not-a-uuid');
  expect(bad).toMatchObject({
    ok: false,
    error: { code: 'parent_unavailable' },
  });
  mockCore.getAgentDelegation.mockRejectedValue(
    new CoreApiError(404, 'x', 'DELEGATION_NOT_FOUND'),
  );
  expect(await getManagedDelegation({ user, chat }, D1)).toMatchObject({
    ok: false,
    error: { code: 'parent_unavailable' },
  });
  mockCore.getAgentDelegation.mockRejectedValue(new CoreApiError(503, 'x'));
  expect(await getManagedDelegation({ user, chat }, D1)).toMatchObject({
    ok: false,
    error: { code: 'runtime_error', retryable: true },
  });
});

test('latest output with no settled result answers null', async () => {
  mockPrisma.cloudChat.findFirst.mockResolvedValue(null);
  mockCore.getAgentDelegation.mockResolvedValue(
    snap({ resultIndex: null, runGeneration: 1 }),
  );
  mockCore.readAgentDelegationResult.mockRejectedValue(
    new CoreApiError(404, 'x', 'DELEGATION_RESULT_NOT_FOUND', {
      code: 'DELEGATION_RESULT_NOT_FOUND',
      metadata: { current: { runGeneration: 1, phase: 'running' } },
    }),
  );
  const r = await readManagedDelegationOutput(
    { user, chat },
    { delegationId: D1 },
  );
  expect(r).toEqual({
    ok: true,
    value: {
      delegationId: D1,
      currentRunGeneration: 1,
      currentStatus: 'running',
      latestResultIndex: null,
      result: null,
      currentPhase: 'running',
    },
  });
  const pinned = await readManagedDelegationOutput(
    { user, chat },
    { delegationId: D1, resultIndex: 3 },
  );
  expect(pinned).toMatchObject({
    ok: false,
    error: { code: 'invalid_request' },
  });
});

test('paged output', async () => {
  mockPrisma.cloudChat.findFirst.mockResolvedValue(null);
  mockCore.getAgentDelegation.mockResolvedValue(snap());
  mockCore.readAgentDelegationResult.mockResolvedValue({
    resultIndex: 1,
    runGeneration: 1,
    status: 'completed',
    errorCode: null,
    exitReason: null,
    settledAt: 's',
    text: 'abcd',
    offset: 0,
    nextOffset: 4,
    totalBytes: 8,
    truncated: false,
    current: null,
  });
  const r = await readManagedDelegationOutput(
    { user, chat },
    { delegationId: D1, resultIndex: 1, limit: 4 },
  );
  expect(r).toMatchObject({
    ok: true,
    value: {
      result: { answer: { text: 'abcd', nextOffset: 4, byteLength: 8 } },
    },
  });
  mockCore.readAgentDelegationResult.mockResolvedValue({
    resultIndex: 1,
    runGeneration: 1,
    status: 'completed',
    errorCode: null,
    exitReason: null,
    settledAt: 's',
    text: 'all',
    offset: 0,
    nextOffset: null,
    totalBytes: 3,
    truncated: false,
    current: null,
  });
  const whole = await readManagedDelegationOutput(
    { user, chat },
    { delegationId: D1 },
  );
  expect(whole).toMatchObject({
    ok: true,
    value: { result: { finalText: 'all' } },
  });
});

test("names a delegate's model as the catalog does, keeping its id (CAN-6786)", async () => {
  const D2 = '8b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e';
  const D3 = '9c3d4e5f-6a7b-4c8d-8e9f-1a2b3c4d5e6f';
  const on = (modelDefinitionId: string) => ({
    modelDefinitionId,
    harness: 'CLAUDE',
    thinkingEffort: null,
    fastMode: false,
  });
  mockDefinitions.mockResolvedValue([
    { id: 'M1', name: 'Claude Haiku 4.5' },
    { id: 'unused', name: 'Unused' },
  ]);
  // An AI gateway model's definition is the account's own.
  mockCore.listAccountModelDefinitions.mockResolvedValue([
    { id: 'def-gw', name: 'Acme Sonnet' },
  ]);
  mockCore.listAgentDelegations.mockResolvedValue({
    items: [
      snap(),
      snap({ delegationId: D2, route: on('def-gw') }),
      snap({ delegationId: D3, route: on('retired-def') }),
    ],
    nextCursor: null,
  });
  const listed = await listManagedDelegations({ user, chat }, {});
  expect(listed.ok).toBe(true);
  if (!listed.ok) return;
  expect(
    listed.value.delegations.map((delegation) => [
      delegation.requestedModelId,
      delegation.requestedModelLabel,
    ]),
  ).toEqual([
    ['M1', 'Claude Haiku 4.5'],
    ['def-gw', 'Acme Sonnet'],
    // A definition no catalog names keeps its id alone.
    ['retired-def', undefined],
  ]);
  expect(mockCore.listAccountModelDefinitions).toHaveBeenCalledWith('acct');

  // Core's shared definitions name it: the account's aren't read.
  mockCore.listAccountModelDefinitions.mockClear();
  mockPrisma.cloudChat.findFirst.mockResolvedValue(null);
  mockCore.getAgentDelegation.mockResolvedValue(snap());
  expect(await getManagedDelegation({ user, chat }, D1)).toMatchObject({
    ok: true,
    value: { requestedModelId: 'M1', requestedModelLabel: 'Claude Haiku 4.5' },
  });
  expect(mockCore.listAccountModelDefinitions).not.toHaveBeenCalled();

  // A name that can't be read leaves the read answering, on the id.
  mockDefinitions.mockRejectedValue(new Error('Core down'));
  const read = await getManagedDelegation({ user, chat }, D1);
  expect(read).toMatchObject({ ok: true, value: { requestedModelId: 'M1' } });
  expect(read.ok && read.value.requestedModelLabel).toBeUndefined();
});

test('a waiting run names what it waits for', () => {
  expect(
    projectDelegationSnapshot(
      snap({ status: 'pending', waitingFor: 'vm_slot' }),
    ).queue,
  ).toEqual({ id: 'default', name: 'Delegates', waitingFor: 'slot' });
  expect(
    projectDelegationSnapshot(
      snap({ status: 'pending', waitingFor: 'tree_limit' }),
    ).queue,
  ).toEqual({ id: 'default', name: 'Delegates', waitingFor: 'queue' });
  expect(projectDelegationSnapshot(snap()).queue).toBeUndefined();
});

test("a user's Stop all fences new runs and stops one started behind it", async () => {
  mockPrisma.$transaction.mockImplementation(
    (run: (tx: typeof mockTx) => Promise<unknown>) => run(mockTx),
  );
  mockPrisma.cloudChat.findUnique.mockResolvedValueOnce({
    id: 11,
    workspaceId: 5,
  });
  mockPrisma.cloudChat.count.mockResolvedValue(0);
  mockCore.listAgentDelegations
    // Round one: the pass stops D1, but d5 started just before the fence.
    .mockResolvedValueOnce({ items: [snap()], nextCursor: null })
    .mockResolvedValueOnce({
      items: [snap({ delegationId: 'd5' })],
      nextCursor: null,
    })
    // Round two stops d5; nothing is live after it.
    .mockResolvedValueOnce({
      items: [snap({ delegationId: 'd5' })],
      nextCursor: null,
    })
    .mockResolvedValueOnce({ items: [], nextCursor: null });
  mockCore.stopAgentDelegation.mockResolvedValue({ accepted: true });
  const r = await stopAllManagedDelegationsUnderFence({ user, chat });
  expect(r).toEqual({ ok: true, value: { stopped: 2 } });
  expect(mockCore.stopAgentDelegation.mock.calls.map((c) => c[2])).toEqual([
    D1,
    'd5',
  ]);
  // The fence went up under the workspace lock a claim takes, and came down.
  expect(mockTx.$queryRaw).toHaveBeenCalled();
  const until: unknown =
    mockTx.cloudChat.update.mock.calls[0]?.[0]?.data?.delegationStopAllUntil;
  expect(until).toBeInstanceOf(Date);
  expect(mockPrisma.cloudChat.updateMany).toHaveBeenCalledWith({
    where: { externalId: 'parent-chat', delegationStopAllUntil: until },
    data: { delegationStopAllUntil: null },
  });

  // A round that stops nothing ends only once nothing is live.
  mockPrisma.cloudChat.findUnique.mockResolvedValueOnce({
    id: 11,
    workspaceId: 5,
  });
  mockCore.stopAgentDelegation.mockClear();
  mockCore.listAgentDelegations
    .mockResolvedValueOnce({ items: [], nextCursor: null })
    .mockResolvedValueOnce({
      items: [snap({ delegationId: 'd6' })],
      nextCursor: null,
    })
    .mockResolvedValueOnce({
      items: [snap({ delegationId: 'd6' })],
      nextCursor: null,
    })
    .mockResolvedValueOnce({ items: [], nextCursor: null });
  expect(await stopAllManagedDelegationsUnderFence({ user, chat })).toEqual({
    ok: true,
    value: { stopped: 1 },
  });
  expect(mockCore.stopAgentDelegation.mock.calls.map((c) => c[2])).toEqual([
    'd6',
  ]);

  // Rounds that never leave the chat quiet don't report success.
  mockPrisma.cloudChat.findUnique.mockResolvedValueOnce({
    id: 11,
    workspaceId: 5,
  });
  mockCore.listAgentDelegations.mockResolvedValue({
    items: [snap({ delegationId: 'd7' })],
    nextCursor: null,
  });
  expect(
    await stopAllManagedDelegationsUnderFence({ user, chat }),
  ).toMatchObject({ ok: false, error: { retryable: true } });
  mockCore.listAgentDelegations.mockReset();

  // Only a failed spawn's claim is pending: nothing runs, so the stop
  // succeeds and the fence stays up for its lease, refusing that claim.
  mockPrisma.cloudChat.findUnique.mockResolvedValueOnce({
    id: 11,
    workspaceId: 5,
  });
  mockPrisma.cloudChat.count.mockResolvedValue(1);
  mockPrisma.cloudChat.updateMany.mockClear();
  mockCore.listAgentDelegations.mockResolvedValue({
    items: [],
    nextCursor: null,
  });
  expect(await stopAllManagedDelegationsUnderFence({ user, chat })).toEqual({
    ok: true,
    value: { stopped: 0 },
  });
  expect(mockPrisma.cloudChat.updateMany).not.toHaveBeenCalled();
  mockPrisma.cloudChat.count.mockResolvedValue(0);

  mockCore.listAgentDelegations.mockReset();

  // A Stop all that finds another's fence up joins it: it waits for that
  // pass, runs none of its own and leaves the fence to its owner. It
  // succeeds only once nothing is live, so a pass that failed or gave up
  // isn't reported as done.
  const joinRunningStopAll = (): void => {
    mockPrisma.cloudChat.findUnique
      .mockResolvedValueOnce({ id: 11, workspaceId: 5 })
      // The running pass released its fence.
      .mockResolvedValueOnce({ delegationStopAllUntil: null });
    mockTx.cloudChat.findUnique.mockResolvedValueOnce({
      delegationStopAllUntil: new Date(Date.now() + 60_000),
    });
  };
  mockTx.cloudChat.update.mockClear();
  mockCore.stopAgentDelegation.mockClear();
  joinRunningStopAll();
  mockCore.listAgentDelegations.mockResolvedValueOnce({
    items: [snap({ delegationId: 'd7', state: 'closed' })],
    nextCursor: null,
  });
  expect(await stopAllManagedDelegationsUnderFence({ user, chat })).toEqual({
    ok: true,
    value: { stopped: 0 },
  });
  joinRunningStopAll();
  mockCore.listAgentDelegations.mockResolvedValueOnce({
    items: [snap({ delegationId: 'd7' })],
    nextCursor: null,
  });
  expect(
    await stopAllManagedDelegationsUnderFence({ user, chat }),
  ).toMatchObject({ ok: false, error: { retryable: true } });
  expect(mockTx.cloudChat.update).not.toHaveBeenCalled();
  expect(mockPrisma.cloudChat.updateMany).not.toHaveBeenCalled();
  expect(mockCore.stopAgentDelegation).not.toHaveBeenCalled();
  mockCore.listAgentDelegations.mockReset();

  // While a Stop all holds the fence, a follow-up starts no run.
  mockPrisma.cloudChat.findFirst.mockResolvedValue(null);
  mockPrisma.cloudChat.findUnique.mockResolvedValueOnce({
    delegationStopAllUntil: new Date(Date.now() + 60_000),
  });
  const refused = await messageManagedDelegation(
    { user, chat },
    { delegationId: D1, operation: 'follow_up', message: 'more' },
    'op-1',
    'user',
  );
  expect(refused).toMatchObject({
    ok: false,
    error: { code: 'policy_blocked', retryable: true },
  });
  expect(mockCore.messageAgentDelegation).not.toHaveBeenCalled();
});

test('stopAll stops direct live delegates only', async () => {
  mockCore.listAgentDelegations
    .mockResolvedValueOnce({
      items: [
        snap(),
        snap({ delegationId: 'd2', parentDelegationId: D1 }),
        snap({ delegationId: 'd3', state: 'closed' }),
      ],
      nextCursor: 'c2',
    })
    .mockResolvedValueOnce({
      items: [snap({ delegationId: 'd4' })],
      nextCursor: null,
    });
  mockCore.stopAgentDelegation
    .mockResolvedValueOnce({ accepted: true })
    .mockRejectedValueOnce(new CoreApiError(404, 'x', 'DELEGATION_NOT_FOUND'));
  const r = await stopAllManagedDelegations({ chat });
  expect(r).toEqual({ ok: true, value: { stopped: 1 } });
  expect(mockCore.stopAgentDelegation.mock.calls.map((c) => c[2])).toEqual([
    D1,
    'd4',
  ]);
  expect(mockCore.listAgentDelegations.mock.calls[1][2]).toEqual({
    cursor: 'c2',
  });
});

test('retire stops delegates and archives activated rows', async () => {
  mockPrisma.cloudChat.findMany
    .mockResolvedValueOnce([
      {
        externalId: 'parent-chat',
        coreAgentSessionId: 'parent-sess',
        workspace: { account: { coreContextAccountId: 'acct' } },
      },
      {
        externalId: 'tab-2',
        coreAgentSessionId: 's2',
        workspace: { account: { coreContextAccountId: 'acct' } },
      },
    ])
    .mockResolvedValueOnce([
      { id: 11, spawnedByChatExternalId: 'parent-chat' },
    ]);
  mockOwned.mockResolvedValue(chat);
  mockCore.listAgentDelegations.mockResolvedValue({
    items: [snap()],
    nextCursor: null,
  });
  mockCore.stopAgentDelegation.mockResolvedValue({ accepted: true });
  await stopDelegatesOfRetiredChat(
    7,
    '0b6c5a1e-2d3f-4a8b-9c1d-2e3f4a5b6c7d',
    'task',
  );
  expect(mockCore.stopAgentDelegation).toHaveBeenCalledWith(
    'acct',
    'parent-sess',
    D1,
    'user',
  );
  expect(mockPrisma.cloudChat.updateMany).toHaveBeenCalledWith({
    where: {
      id: { in: [11] },
      archivedAt: null,
      delegationActivatedAt: { not: null },
    },
    data: { archivedAt: expect.any(Date) },
  });
});

test('retire with no delegates makes no Core call', async () => {
  mockPrisma.cloudChat.findMany
    .mockResolvedValueOnce([
      {
        externalId: 'parent-chat',
        coreAgentSessionId: 'parent-sess',
        workspace: { account: { coreContextAccountId: 'acct' } },
      },
    ])
    .mockResolvedValueOnce([]);
  await stopDelegatesOfRetiredChat(
    7,
    '0b6c5a1e-2d3f-4a8b-9c1d-2e3f4a5b6c7d',
    'task',
  );
  expect(mockCore.listAgentDelegations).not.toHaveBeenCalled();
});

test('retire tolerates Core failure', async () => {
  mockPrisma.cloudChat.findMany
    .mockResolvedValueOnce([
      {
        externalId: 'parent-chat',
        coreAgentSessionId: 'parent-sess',
        workspace: { account: { coreContextAccountId: 'acct' } },
      },
    ])
    .mockResolvedValueOnce([{ id: 1, spawnedByChatExternalId: 'parent-chat' }]);
  mockOwned.mockResolvedValue(chat);
  mockCore.listAgentDelegations.mockRejectedValue(new Error('down'));
  await expect(
    stopDelegatesOfRetiredChat(
      7,
      '0b6c5a1e-2d3f-4a8b-9c1d-2e3f4a5b6c7d',
      'task',
    ),
  ).resolves.toBeUndefined();
  expect(mockPrisma.cloudChat.updateMany).not.toHaveBeenCalled();
});

const brand = { displayName: 'Canopy', toolNamespace: 'canopy' };
const parentBundle: CapabilityBundleV1 = {
  version: 1,
  instructions: [
    'workspace says hi',
    agentActionInstructions(brand, { managedDelegation: true }),
  ],
  skills: [],
  mcpServers: [
    { name: 'canopy', url: 'https://x.example/api/v1/agent-actions/mcp' },
    { name: 'github', url: 'https://gh.example/mcp' },
  ],
  provenance: {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
    resolved: [],
  },
  warnings: [],
};

test('spawn builds a narrowed child bundle and the Core create body', async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: 'cb:v1:abc',
  });
  mockBundle.mockResolvedValue({ bundle: parentBundle });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap(),
  });
  const r = await spawnManagedDelegation(
    { user, chat },
    {
      request: {
        modelId: 'M1',
        description: 'Review',
        prompt: 'Do it',
        executionMode: 'background',
        contextPolicy: 'task_only',
        isolation: 'shared_worktree',
        thinkingLevel: 'high',
      },
      parentTurnId: 'turn',
      callKey: 'key',
    },
  );
  expect(r.ok).toBe(true);
  const body = mockCreate.mock.calls[0][0];
  expect(body.request).toMatchObject({
    parentTurnId: 'turn',
    callKey: 'key',
    modelDefinitionId: 'M1',
    thinkingEffort: 'high',
    writeGrant: 'read_only',
    limits: { maxConcurrent: 5, maxDepth: 3 },
    noticeBrand: brand,
  });
  expect(
    body.request.capabilityBundle.payload.mcpServers.map(
      (s: { name: string }) => s.name,
    ),
  ).toEqual(['canopy']);
  expect(body.request.capabilityBundle.payload.instructions[0]).toBe(
    'workspace says hi',
  );
  expect(body.request.capabilityBundle.payload.instructions[1]).toMatch(
    /You are a delegate/,
  );
  expect(body.request.capabilityBundle.payload.instructions).toHaveLength(2);
});

const spawnRequest = {
  modelId: 'M1',
  description: 'Review',
  prompt: 'Do it',
  executionMode: 'background',
  contextPolicy: 'task_only',
  isolation: 'shared_worktree',
} as const;

test('spawn sends the owner account delegation limits to Core', async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: 'cb:v1:abc',
  });
  mockBundle.mockResolvedValue({ bundle: parentBundle });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap(),
  });
  mockPrisma.user.findUnique.mockResolvedValue({
    cloudDelegationMaxDepth: 6,
    cloudDelegationMaxConcurrent: 12,
  });
  const r = await spawnManagedDelegation(
    { user, chat },
    { request: spawnRequest, parentTurnId: 'turn', callKey: 'key' },
  );
  expect(r.ok).toBe(true);
  // Read from the parent chat's owner, never from the call.
  expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: user.id } }),
  );
  expect(mockCreate.mock.calls[0][0].request.limits).toEqual({
    maxConcurrent: 12,
    maxDepth: 6,
  });
});

test('spawn sends the defaults for an owner who never chose or has no user row', async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: 'cb:v1:abc',
  });
  mockBundle.mockResolvedValue({ bundle: parentBundle });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap(),
  });
  // A value outside the range (a manual edit) also reads as the default.
  mockPrisma.user.findUnique
    .mockResolvedValueOnce({
      cloudDelegationMaxDepth: 9,
      cloudDelegationMaxConcurrent: 0,
    })
    .mockResolvedValueOnce(null);
  for (const callKey of ['k1', 'k2'])
    await spawnManagedDelegation(
      { user, chat },
      { request: spawnRequest, parentTurnId: 'turn', callKey },
    );
  expect(mockCreate.mock.calls.map((call) => call[0].request.limits)).toEqual([
    { maxConcurrent: 5, maxDepth: 3 },
    { maxConcurrent: 5, maxDepth: 3 },
  ]);
});

test('spawn starts no delegate when the owner settings cannot be read', async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: 'cb:v1:abc',
  });
  mockBundle.mockResolvedValue({ bundle: parentBundle });
  mockPrisma.user.findUnique.mockRejectedValue(new Error('db down'));
  const r = await spawnManagedDelegation(
    { user, chat },
    { request: spawnRequest, parentTurnId: 'turn', callKey: 'key' },
  );
  expect(r).toMatchObject({
    ok: false,
    error: { code: 'runtime_error', retryable: true },
  });
  expect(mockCreate).not.toHaveBeenCalled();
});

test('spawn with inherit false starts from an empty bundle', async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: 'cb:v1:abc',
  });
  mockBundle.mockResolvedValue({ bundle: parentBundle });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap(),
  });
  await spawnManagedDelegation(
    { user, chat },
    {
      request: {
        modelId: 'M1',
        description: 'Review',
        prompt: 'Do it',
        executionMode: 'background',
        contextPolicy: 'task_only',
        isolation: 'shared_worktree',
        inheritCapabilities: false,
        permissions: { writePaths: ['.'] },
      },
      parentTurnId: 'turn',
      callKey: 'key',
    },
  );
  const b = mockCreate.mock.calls[0][0].request;
  expect(b.writeGrant).toBe('full');
  expect(b.capabilityBundle.payload.instructions).toHaveLength(1);
  expect(
    b.capabilityBundle.payload.mcpServers.map((s: { name: string }) => s.name),
  ).toEqual(['canopy']);
});

test('spawn refuses unsupported fields and thinking levels', async () => {
  expect(
    await spawnManagedDelegation(
      { user, chat },
      {
        request: {
          modelId: 'M1',
          description: 'R',
          prompt: 'P',
          executionMode: 'background',
          contextPolicy: 'task_only',
          isolation: 'shared_worktree',
          permissions: { writePaths: ['src'] },
        },
        parentTurnId: 't',
        callKey: 'k',
      },
    ),
  ).toMatchObject({ ok: false, error: { code: 'capability_unavailable' } });
  expect(mockCreate).not.toHaveBeenCalled();
});

test('bundleOffersManagedDelegation', () => {
  expect(bundleOffersManagedDelegation(parentBundle)).toBe(true);
  expect(
    bundleOffersManagedDelegation({
      ...parentBundle,
      instructions: [agentActionInstructions(brand)],
    }),
  ).toBe(false);
  expect(
    bundleOffersManagedDelegation({ ...parentBundle, mcpServers: [] }),
  ).toBe(false);
});

test('retire never throws', async () => {
  mockPrisma.cloudChat.findMany.mockRejectedValueOnce(new Error('db down'));
  await expect(
    stopDelegatesOfRetiredChat(
      7,
      '0b6c5a1e-2d3f-4a8b-9c1d-2e3f4a5b6c7d',
      'task',
    ),
  ).resolves.toBeUndefined();
});

test('retire queries only archived chats, scoped', async () => {
  mockPrisma.cloudChat.findMany.mockResolvedValueOnce([]);
  await stopDelegatesOfRetiredChat(
    7,
    '0b6c5a1e-2d3f-4a8b-9c1d-2e3f4a5b6c7d',
    'chat',
  );
  expect(mockPrisma.cloudChat.findMany.mock.calls[0][0].where).toMatchObject({
    archivedAt: { not: null },
    externalId: '0b6c5a1e-2d3f-4a8b-9c1d-2e3f4a5b6c7d',
  });
  expect(
    mockPrisma.cloudChat.findMany.mock.calls[0][0].where.OR,
  ).toBeUndefined();
});

test("sends the child bundle in Core's session envelope", async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: 'cb:v1:abc',
  });
  mockBundle.mockResolvedValue({ bundle: parentBundle });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap(),
  });
  await spawnManagedDelegation(
    { user, chat },
    {
      request: {
        modelId: 'M1',
        description: 'Review',
        prompt: 'Do it',
        executionMode: 'background',
        contextPolicy: 'task_only',
        isolation: 'shared_worktree',
      },
      parentTurnId: 'turn',
      callKey: 'key',
    },
  );
  const envelope = mockCreate.mock.calls[0][0].request.capabilityBundle;
  expect(envelope.digest).toMatch(/^cb:v1:/);
});

test('an uncertain interrupt is not offered as a retry', async () => {
  mockPrisma.cloudChat.findFirst.mockResolvedValue(null);
  mockCore.interruptAgentDelegation.mockRejectedValueOnce(
    new CoreApiError(504, 'timed out'),
  );
  expect(
    await messageManagedDelegation(
      { user, chat },
      { delegationId: D1, operation: 'interrupt' },
      'op',
      'agent',
    ),
  ).toMatchObject({
    ok: false,
    error: { code: 'launch_uncertain', retryable: false },
  });
});

test('spawn refuses a model outside the picker or locked', async () => {
  for (const modelId of ['internal-hidden', 'LOCKED']) {
    expect(
      await spawnManagedDelegation(
        { user, chat },
        {
          request: {
            modelId,
            description: 'R',
            prompt: 'P',
            executionMode: 'background',
            contextPolicy: 'task_only',
            isolation: 'shared_worktree',
          },
          parentTurnId: 't',
          callKey: 'k',
        },
      ),
    ).toMatchObject({ ok: false, error: { code: 'route_unavailable' } });
  }
  expect(mockCreate).not.toHaveBeenCalled();
});

const spawnOn = (modelId: string) =>
  spawnManagedDelegation(
    { user, chat },
    {
      request: {
        modelId,
        description: 'R',
        prompt: 'P',
        executionMode: 'background',
        contextPolicy: 'task_only',
        isolation: 'shared_worktree',
      },
      parentTurnId: 't',
      callKey: 'k',
    },
  );

test("spawn resolves a model's label, gateway id or provider alias to its definition (CAN-6795)", async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: null,
  });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap({
      route: {
        modelDefinitionId: 'def-haiku',
        harness: 'CLAUDE',
        thinkingEffort: null,
        fastMode: false,
      },
    }),
  });
  for (const modelId of [
    'anthropic/claude-haiku-4.5',
    'claude-haiku-4.5',
    'claude-haiku-4-5',
    'CLAUDE-HAIKU-4-5',
    'Claude Haiku 4.5',
    'claude haiku 4.5',
  ]) {
    mockCreate.mockClear();
    expect(await spawnOn(modelId)).toMatchObject({
      ok: true,
      value: {
        requestedModelId: 'def-haiku',
        requestedModelLabel: 'Claude Haiku 4.5',
      },
    });
    expect(mockCreate.mock.calls[0][0].request.modelDefinitionId).toBe(
      'def-haiku',
    );
  }
});

test("a member's gateway model named any way resolves through its byog id (CAN-6795)", async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: null,
  });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap(),
  });
  for (const modelId of ['gateway', 'def-gw', 'byog/acme/model']) {
    mockCreate.mockClear();
    mockResolveGateway.mockClear();
    mockResolveGateway.mockResolvedValueOnce('def-gw');
    expect((await spawnOn(modelId)).ok).toBe(true);
    // The byog id is what finds the definition and syncs it with the
    // member's current gateway settings.
    expect(mockResolveGateway.mock.calls).toEqual([['byog/acme/model']]);
    expect(mockCreate.mock.calls[0][0].request.modelDefinitionId).toBe(
      'def-gw',
    );
  }
});

test('spawn refuses an unknown, ambiguous or locked name with the current error (CAN-6795)', async () => {
  for (const modelId of ['claude-haiku-5-5', 'Twin', 'twin', 'l']) {
    expect(await spawnOn(modelId)).toMatchObject({
      ok: false,
      error: {
        code: 'route_unavailable',
        message:
          'That model isn’t available for delegates. Pick one from ListDelegates with includeModels: true.',
      },
    });
  }
  expect(mockCreate).not.toHaveBeenCalled();
});

test('spawn accepts a gateway model by its stable id after its first use', async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: null,
  });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap(),
  });
  mockResolveGateway.mockResolvedValueOnce('def-gw');
  const result = await spawnManagedDelegation(
    { user, chat },
    {
      request: {
        modelId: 'byog/acme/model',
        description: 'R',
        prompt: 'P',
        executionMode: 'background',
        contextPolicy: 'task_only',
        isolation: 'shared_worktree',
      },
      parentTurnId: 't',
      callKey: 'k',
    },
  );
  expect(result.ok).toBe(true);
  expect(mockCreate.mock.calls[0][0].request.modelDefinitionId).toBe('def-gw');
});

test("spawn's first snapshot names the model as the picker does (CAN-6786)", async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: null,
  });
  mockCreate.mockResolvedValue({
    ok: true,
    childChatId: 'child',
    snapshot: snap({
      route: {
        modelDefinitionId: 'def-gw',
        harness: 'CLAUDE',
        thinkingEffort: null,
        fastMode: false,
      },
    }),
  });
  mockResolveGateway.mockResolvedValueOnce('def-gw');
  const result = await spawnManagedDelegation(
    { user, chat },
    {
      request: {
        modelId: 'byog/acme/model',
        description: 'R',
        prompt: 'P',
        executionMode: 'background',
        contextPolicy: 'task_only',
        isolation: 'shared_worktree',
      },
      parentTurnId: 't',
      callKey: 'k',
    },
  );
  expect(result).toMatchObject({
    ok: true,
    value: { requestedModelId: 'def-gw', requestedModelLabel: 'Gateway' },
  });
  // The catalog already named it; no definitions are read.
  expect(mockDefinitions).not.toHaveBeenCalled();
});

describe("a cloud chat's own delegates, read and stopped through the web core (CAN-7245)", () => {
  /**
   * Core's delegation tree as agentic-core keeps it, at
   * libs/prisma/src/database/agent-delegations-db.provider.ts @ 8166c08e:
   * a caller session sees a delegation only in its own account and when it
   * is an ancestor of the delegation's parent session (findVisibleDelegationTx
   * :1831-1847, inSubtreeTx :1850-1871). A stop resolves its target that way
   * first (stopTarget :769-797), so one outside the tree is
   * DELEGATION_NOT_FOUND and nothing stops; a list returns the caller's
   * subtree only (list :585-615, subtreeParentIdsTx :1873). A change there
   * must change this fake.
   */
  interface FakeDelegation {
    readonly delegationId: string;
    readonly accountId: string;
    readonly parentSessionId: string;
    readonly parentDelegationId: string | null;
    state: 'active' | 'closed';
  }
  const SESSION_PARENTS = new Map<string, string | null>([
    ['sess-A', null],
    ['sess-B', null],
    // The session chat A's delegate runs in.
    ['sess-A-child', 'sess-A'],
  ]);
  const DELEGATE_OF_CHAT_B = '9b2e7c14-6a3f-4d58-8e91-c0d4b7a2f365';
  const DELEGATE_OF_ANOTHER_ACCOUNT = 'e4a8d2c6-1f7b-4e93-a5c0-3b9d6f8e2a17';
  const NESTED_IN_CHAT_A = '2f9c6b3e-8d14-4a7f-b6e2-91c5a0d7e348';
  let delegations: FakeDelegation[] = [];
  const coreStops: { sessionId: string; delegationId: string }[] = [];

  const isAncestor = (caller: string, sessionId: string): boolean => {
    let current: string | null = sessionId;
    while (current !== null) {
      if (current === caller) return true;
      current = SESSION_PARENTS.get(current) ?? null;
    }
    return false;
  };
  const visible = (
    accountId: string,
    caller: string,
    delegationId: string,
  ): FakeDelegation => {
    const found = delegations.find(
      (delegation) =>
        delegation.delegationId === delegationId &&
        delegation.accountId === accountId,
    );
    if (found === undefined || !isAncestor(caller, found.parentSessionId))
      throw new CoreApiError(
        404,
        'Delegation not found',
        'DELEGATION_NOT_FOUND',
      );
    return found;
  };
  const subtree = (accountId: string, caller: string): FakeDelegation[] =>
    delegations.filter(
      (delegation) =>
        delegation.accountId === accountId &&
        delegation.state === 'active' &&
        isAncestor(caller, delegation.parentSessionId),
    );

  /** The child rows the web core's own lookup reads, by its real where. */
  const rows = [
    {
      delegationId: DELEGATE_OF_CHAT_A,
      spawnedByChatExternalId: 'chat-A',
      delegationParentCoreSessionId: 'sess-A',
    },
    {
      delegationId: DELEGATE_OF_CHAT_B,
      spawnedByChatExternalId: 'chat-B',
      delegationParentCoreSessionId: 'sess-B',
    },
  ];

  beforeEach(() => {
    delegations = [
      {
        delegationId: DELEGATE_OF_CHAT_A,
        accountId: 'acct',
        parentSessionId: 'sess-A',
        parentDelegationId: null,
        state: 'active',
      },
      {
        delegationId: NESTED_IN_CHAT_A,
        accountId: 'acct',
        parentSessionId: 'sess-A-child',
        parentDelegationId: DELEGATE_OF_CHAT_A,
        state: 'active',
      },
      {
        delegationId: DELEGATE_OF_CHAT_B,
        accountId: 'acct',
        parentSessionId: 'sess-B',
        parentDelegationId: null,
        state: 'active',
      },
      {
        delegationId: DELEGATE_OF_ANOTHER_ACCOUNT,
        accountId: 'acct-other',
        parentSessionId: 'sess-X',
        parentDelegationId: null,
        state: 'active',
      },
    ];
    coreStops.length = 0;
    mockStoredOutcomes.clear();
    mockOwnedChatSessions.clear();
    mockOwnedChatSessions.set('chat-A', 'sess-A');
    mockOwnedChatSessions.set('chat-B', 'sess-B');
    mockPrisma.cloudChat.findFirst.mockImplementation(
      (query: {
        where: Record<string, unknown>;
        select: Record<string, boolean>;
      }) => {
        const row = rows.find((candidate) =>
          Object.entries(query.where).every(
            ([field, value]) => Reflect.get(candidate, field) === value,
          ),
        );
        return Promise.resolve(
          row === undefined
            ? null
            : Object.fromEntries(
                Object.keys(query.select).map((field) => [
                  field,
                  Reflect.get(row, field),
                ]),
              ),
        );
      },
    );
    mockCore.stopAgentDelegation.mockImplementation(
      (accountId: string, sessionId: string, delegationId: string) => {
        const target = visible(accountId, sessionId, delegationId);
        coreStops.push({ sessionId, delegationId });
        target.state = 'closed';
        return Promise.resolve({ accepted: true });
      },
    );
    mockCore.listAgentDelegations.mockImplementation(
      (accountId: string, sessionId: string) =>
        Promise.resolve({
          items: subtree(accountId, sessionId).map((delegation) =>
            snap({
              delegationId: delegation.delegationId,
              parentDelegationId: delegation.parentDelegationId,
            }),
          ),
          nextCursor: null,
        }),
    );
    mockCore.getAgentDelegation.mockImplementation(
      (accountId: string, sessionId: string, delegationId: string) =>
        Promise.resolve(
          snap({
            delegationId: visible(accountId, sessionId, delegationId)
              .delegationId,
          }),
        ),
    );
    // Stop all's fence, under the workspace lock a claim takes.
    mockPrisma.$transaction.mockImplementation(
      (run: (tx: typeof mockTx) => Promise<unknown>) => run(mockTx),
    );
    mockPrisma.cloudChat.findUnique.mockResolvedValue({
      id: 11,
      workspaceId: 5,
      delegationStopAllUntil: null,
    });
    mockPrisma.cloudChat.count.mockResolvedValue(0);
  });

  const session = webCoreTestSession(7);
  const SCOPE = { workspaceId: 'ws-1', worktreeId: 'wt-1' };
  /** One request through the web core operation, as the relay sends it. */
  const call = (
    method: string,
    raw: Record<string, unknown>,
  ): ReturnType<typeof outcome> => {
    const definition =
      method in CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS
        ? Reflect.get(CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS, method)
        : Reflect.get(CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS, method);
    const operation = Reflect.get(
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS,
      method,
    );
    // The web core's dispatcher parses a request with its catalog schema.
    const params: unknown = Reflect.get(Object(definition), 'params').parse(
      raw,
    );
    return outcome(
      Reflect.get(Object(operation), 'handle')({ session, params }),
    );
  };
  const stopOf = (
    chatId: string,
    delegationId: string,
    key: string,
  ): Record<string, unknown> => ({
    scope: SCOPE,
    chatId,
    delegationId,
    _meta: { idempotencyKey: key },
  });
  const active = (delegationId: string): boolean =>
    delegations.find((delegation) => delegation.delegationId === delegationId)
      ?.state === 'active';

  it('answers a foreign delegate not_found and stops nothing (a)', async () => {
    for (const [delegationId, key] of [
      ['not-a-uuid', 'k-a1'],
      [DELEGATE_OF_ANOTHER_ACCOUNT, 'k-a2'],
      ['7c1e4b9a-3d26-4f85-a0b7-e2d9c6f1a483', 'k-a3'],
    ] as const)
      await expect(
        call(
          'core.managedDelegation.stop',
          stopOf('chat-A', delegationId, key),
        ),
      ).resolves.toEqual({ ok: false, error: DELEGATION_STOP_REFUSAL });
    expect(coreStops).toEqual([]);
    expect(active(DELEGATE_OF_ANOTHER_ACCOUNT)).toBe(true);
  });

  it("refuses another of the same user's chats' delegate, as it refuses a delegate that doesn't exist (b)", async () => {
    const other = await call(
      'core.managedDelegation.stop',
      stopOf('chat-A', DELEGATE_OF_CHAT_B, 'k-b1'),
    );
    const missing = await call(
      'core.managedDelegation.stop',
      stopOf('chat-A', '7c1e4b9a-3d26-4f85-a0b7-e2d9c6f1a483', 'k-b2'),
    );
    expect(other).toEqual(missing);
    expect(other).toEqual({ ok: false, error: DELEGATION_STOP_REFUSAL });
    // The lookup found no row of chat A's for it, so Core was asked with
    // chat A's own session, never chat B's, and refused.
    expect(mockCore.stopAgentDelegation.mock.calls.map((c) => c[1])).toEqual([
      'sess-A',
      'sess-A',
    ]);
    expect(coreStops).toEqual([]);
    expect(active(DELEGATE_OF_CHAT_B)).toBe(true);
    // Its read is refused the same way.
    await expect(
      call('core.managedDelegation.get', {
        scope: SCOPE,
        chatId: 'chat-A',
        delegationId: DELEGATE_OF_CHAT_B,
      }),
    ).resolves.toEqual({ ok: false, error: DELEGATION_STOP_REFUSAL });
    // Chat A's own delegate stops, under chat A's session.
    await expect(
      call(
        'core.managedDelegation.stop',
        stopOf('chat-A', DELEGATE_OF_CHAT_A, 'k-b3'),
      ),
    ).resolves.toEqual({ ok: true, result: { accepted: true } });
    expect(coreStops).toEqual([
      { sessionId: 'sess-A', delegationId: DELEGATE_OF_CHAT_A },
    ]);
  });

  it("stops all of a chat's own delegates and none of another chat's (c)", async () => {
    await expect(
      call('core.managedDelegation.stopAll', {
        scope: SCOPE,
        chatId: 'chat-A',
        _meta: { idempotencyKey: 'k-c1' },
      }),
    ).resolves.toEqual({ ok: true, result: { stopped: 1 } });
    // Its direct delegate stops (and its own delegates with it, in Core);
    // chat B's delegate keeps running.
    expect(coreStops).toEqual([
      { sessionId: 'sess-A', delegationId: DELEGATE_OF_CHAT_A },
    ]);
    expect(active(DELEGATE_OF_CHAT_B)).toBe(true);
    expect(
      new Set(mockCore.listAgentDelegations.mock.calls.map((c) => c[1])),
    ).toEqual(new Set(['sess-A']));
    // The list it reads is chat A's tree only.
    await expect(
      call('core.managedDelegation.list', { scope: SCOPE, chatId: 'chat-B' }),
    ).resolves.toMatchObject({
      ok: true,
      result: { items: [{ delegationId: DELEGATE_OF_CHAT_B }] },
    });
  });

  it('answers the renderer-forged stop of the shared fixture exactly as it answers a missing delegate, and stops nothing (end to end, web half)', async () => {
    const forged = await call(
      FORGED_DELEGATION_STOP.method,
      FORGED_DELEGATION_STOP.params,
    );
    const missing = await call(
      MISSING_DELEGATION_STOP.method,
      MISSING_DELEGATION_STOP.params,
    );
    expect(forged).toEqual(missing);
    expect(forged).toEqual({ ok: false, error: DELEGATION_STOP_REFUSAL });
    expect(coreStops).toEqual([]);
    expect(active(DELEGATE_OF_CHAT_A)).toBe(true);
    // Chat B stopping its own delegate is allowed by design: the same user
    // owns it, and the web lets them.
    await expect(
      call(
        'core.managedDelegation.stop',
        stopOf('chat-B', DELEGATE_OF_CHAT_B, 'k-own'),
      ),
    ).resolves.toEqual({ ok: true, result: { accepted: true } });
  });

  it('answers a repeated stop or Stop all with the same idempotency key with its first outcome, and never stops twice', async () => {
    const stop = stopOf('chat-A', DELEGATE_OF_CHAT_A, 'k-repeat');
    const first = await call('core.managedDelegation.stop', stop);
    expect(first).toEqual({ ok: true, result: { accepted: true } });
    // The delegate is back as a new run under the same id: a replay must
    // not stop it.
    const again = delegations.find(
      (delegation) => delegation.delegationId === DELEGATE_OF_CHAT_A,
    );
    if (again !== undefined) again.state = 'active';
    await expect(call('core.managedDelegation.stop', stop)).resolves.toEqual(
      first,
    );
    expect(coreStops).toHaveLength(1);
    expect(active(DELEGATE_OF_CHAT_A)).toBe(true);

    const stopAll = {
      scope: SCOPE,
      chatId: 'chat-A',
      _meta: { idempotencyKey: 'k-repeat-all' },
    };
    const all = await call('core.managedDelegation.stopAll', stopAll);
    expect(all).toEqual({ ok: true, result: { stopped: 1 } });
    if (again !== undefined) again.state = 'active';
    await expect(
      call('core.managedDelegation.stopAll', stopAll),
    ).resolves.toEqual(all);
    expect(coreStops).toHaveLength(2);
    expect(active(DELEGATE_OF_CHAT_A)).toBe(true);
  });
});

test('refuses delegation after tool memory exposure even without a memory bundle', async () => {
  mockPrisma.cloudChat.findUnique.mockResolvedValue({
    activeCapabilityBundleDigest: null,
    memoryUsedAt: new Date(),
  });
  await expect(
    spawnManagedDelegation(
      { user, chat },
      {
        request: {
          modelId: 'M1',
          description: 'Review',
          prompt: 'Do it',
          executionMode: 'background',
          contextPolicy: 'task_only',
          isolation: 'shared_worktree',
        },
        parentTurnId: 'turn',
        callKey: 'exposed',
      },
    ),
  ).resolves.toMatchObject({
    ok: false,
    error: { code: 'policy_blocked', retryable: false },
  });
  mockOwnedChatSessions.set(chat.chatId, chat.coreAgentSessionId);
  const session = webCoreTestSession(7);
  const operation =
    WEB_CORE_MANAGED_DELEGATION_OPERATIONS['core.managedDelegation.spawn'];
  await expect(
    operation
      .handle({
        session: {
          ...session,
          auth: {
            kind: 'agent-chat',
            chatId: chat.chatId,
            delegationCall: { parentTurnId: 'turn', callKey: 'exposed-tool' },
          },
        },
        params: {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          chatId: chat.chatId,
          modelId: 'M1',
          description: 'Review',
          prompt: 'Do it',
          executionMode: 'background',
          contextPolicy: 'task_only',
          isolation: 'shared_worktree',
          _meta: { idempotencyKey: 'exposed-tool' },
        },
      })
      .catch(delegationErrorOfOperation),
  ).resolves.toMatchObject({ code: 'policy_blocked', retryable: false });
  expect(mockCreate).not.toHaveBeenCalled();
});
