import type { CoreDelegationSnapshot } from '@/lib/agentic-core/core-delegations';

type Row = Record<string, unknown>;
interface Delegate extends CoreDelegationSnapshot {
  readonly account: string;
  readonly session: string;
  stuck?: boolean;
}
interface World {
  rows: Row[];
  delegates: Delegate[];
  settings: Row | Error | null;
  databaseDown: boolean;
  coreError: Error | null;
  result: Row | Error;
  definitions: { id: string; name: string }[] | Error;
  bundle: unknown;
  created: Row[];
  afterStop: () => void;
  duringStop: () => Promise<void>;
  outcomes: Map<string, unknown>;
}
const mockWorld: World = {
  rows: [],
  delegates: [],
  settings: null,
  databaseDown: false,
  coreError: null,
  result: {},
  definitions: [],
  bundle: null,
  created: [],
  afterStop: () => undefined,
  duringStop: async () => undefined,
  outcomes: new Map(),
};

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !(value instanceof Date);
const matches = (row: unknown, where: Row): boolean =>
  isRow(row) &&
  Object.entries(where).every(([key, want]) => {
    const value = row[key] ?? null;
    if (key === 'OR')
      return Array.isArray(want) && want.some((other) => matches(row, other));
    if (want instanceof Date)
      return value instanceof Date && value.getTime() === want.getTime();
    if (!isRow(want)) return value === want;
    if ('in' in want) return Array.isArray(want.in) && want.in.includes(value);
    if ('not' in want) return value !== want.not;
    if ('gt' in want)
      return (
        value instanceof Date && want.gt instanceof Date && value > want.gt
      );
    return matches(value, want);
  });
const table = (where: Row): Row[] => {
  if (mockWorld.databaseDown) throw new Error('db down');
  return mockWorld.rows.filter((row) => matches(row, where));
};
const first = async ({ where }: { where: Row }) => table(where)[0] ?? null;
const change = async ({ where, data }: { where: Row; data: Row }) =>
  table(where).forEach((row) => Object.assign(row, data));
const mockPrisma = {
  cloudChat: {
    findFirst: first,
    findUnique: first,
    findMany: async ({ where }: { where: Row }) => table(where),
    count: async ({ where }: { where: Row }) => table(where).length,
    update: change,
    updateMany: change,
  },
  user: {
    findUnique: async () => {
      if (mockWorld.settings instanceof Error) throw mockWorld.settings;
      return mockWorld.settings;
    },
  },
  $queryRaw: async () => [],
  $transaction: async (run: (tx: unknown) => unknown) => run(mockPrisma),
};
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockPrisma;
  },
}));

const under = (caller: string, session: string | undefined): boolean =>
  session !== undefined &&
  (session === caller ||
    under(
      caller,
      mockWorld.delegates.find((one) => one.agentSessionId === session)
        ?.session,
    ));
const seenBy = (account: string, caller: string): Delegate[] => {
  if (mockWorld.coreError !== null) throw mockWorld.coreError;
  return mockWorld.delegates.filter(
    (one) => one.account === account && under(caller, one.session),
  );
};
const find = (account: string, caller: string, id: string): Delegate => {
  const found = seenBy(account, caller).find((one) => one.delegationId === id);
  if (found === undefined)
    throw new CoreApiError(404, 'Not found', 'DELEGATION_NOT_FOUND');
  return found;
};
const mockCore = {
  getAgentDelegation: async (account: string, caller: string, id: string) =>
    find(account, caller, id),
  listAgentDelegations: async (
    account: string,
    caller: string,
    { cursor }: { cursor?: string },
  ) => {
    const all = seenBy(account, caller);
    const open = all
      .slice(all.findIndex((one) => one.delegationId === cursor) + 1)
      .filter((one) => one.state === 'active');
    return {
      items: open.slice(0, 2),
      nextCursor: open.length > 2 ? open[1].delegationId : null,
    };
  },
  stopAgentDelegation: async (account: string, caller: string, id: string) => {
    const target = find(account, caller, id);
    await mockWorld.duringStop();
    if (target.stuck !== true)
      for (const one of mockWorld.delegates)
        if (one === target || under(target.agentSessionId, one.session))
          one.state = 'closed';
    mockWorld.afterStop();
    return { accepted: true };
  },
  readAgentDelegationResult: async () => {
    if (mockWorld.result instanceof Error) throw mockWorld.result;
    return mockWorld.result;
  },
  interruptAgentDelegation: async (
    account: string,
    caller: string,
    id: string,
  ) => find(account, caller, id),
  messageAgentDelegation: async (account: string, caller: string, id: string) =>
    find(account, caller, id),
  listAccountModelDefinitions: async () => [
    { id: 'def-gw', name: 'Acme Sonnet' },
  ],
};
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => mockCore,
}));
jest.mock('@/lib/agentic-core/core-model-definition-snapshot', () => ({
  loadCoreModelDefinitionSnapshot: async () => {
    if (mockWorld.definitions instanceof Error) throw mockWorld.definitions;
    return mockWorld.definitions;
  },
}));
const mockStarted = (modelDefinitionId: unknown) => ({
  ok: true,
  childChatId: 'child',
  snapshot: snap({ route: { ...ROUTE, modelDefinitionId } }),
});
jest.mock('../cloud-delegated-children', () => ({
  ...jest.requireActual('../cloud-delegated-children'),
  createDelegatedChild: async ({ request }: { request: Row }) => {
    mockWorld.created.push(request);
    return mockStarted(request.modelDefinitionId);
  },
}));
jest.mock('@/lib/capabilities/capability-bundle-service', () => ({
  getCapabilityBundleByDigest: async () => ({ bundle: mockWorld.bundle }),
}));
jest.mock('../cloud-service', () => ({}));
jest.mock('../model-catalog', () => ({
  loadCloudModelCatalogForUser: async () => ({
    models: [
      { id: 'M1', label: 'M1' },
      { id: 'def-gw', gatewayId: 'byog/acme/model', label: 'Gateway' },
      { id: 'LOCKED', label: 'L', libraryEligibility: 'locked' },
      {
        id: 'def-haiku',
        gatewayId: 'anthropic/claude-haiku-4.5',
        label: 'Claude Haiku 4.5',
      },
      { id: 'twin-a', label: 'Twin' },
      { id: 'twin-b', label: 'Twin' },
    ].map((model) => ({ provider: null, harness: 'claude', ...model })),
    defaultModelId: 'M1',
  }),
}));
jest.mock('../cloud-gateway-models', () => ({
  resolveCloudGatewaySelection: async (_owner: unknown, id: string) => {
    if (id === 'def-gw') throw new Error('not a gateway selection');
    return id === 'byog/acme/model' ? 'def-gw' : id;
  },
}));
jest.mock('@/lib/model-policy/model-policy-service', () => ({
  resolvePolicyOwner: async () => undefined,
}));
jest.mock('@/lib/feature-flags/cloud-managed-delegation', () => ({
  isCloudManagedDelegationEnabledFor: async () => true,
}));
jest.mock('@/lib/web-core/chat', () => ({
  WEB_CORE_CHAT_HANDLERS: {},
  chatInScope: async (
    session: { user: { id: number } },
    _scope: unknown,
    chatId: string,
  ) => ({
    chat: chatOf(chatId),
    actor: {
      userId: session.user.id,
      isOwner: true,
      capabilities: ['VIEW', 'PROMPT'],
    },
  }),
}));
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    _operation: unknown,
    key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => {
    const { outcomes } = mockWorld;
    if (!outcomes.has(key)) outcomes.set(key, await run());
    return outcomes.get(key);
  },
}));

import { agentActionInstructions } from '@canopy/agent-actions';
import {
  DELEGATE_OF_CHAT_A,
  DELEGATION_STOP_REFUSAL,
  FORGED_DELEGATION_STOP,
} from '@canopy/protocol/canopy-core/core/managedDelegation/testing';
import type { CapabilityBundleV1 } from '@canopy/protocol/capability-bundle';
import { bundleOffersManagedDelegation } from '@/lib/agent-actions/bundle-server';
import { ownedChat } from '@/lib/agent-actions/__tests__/fixtures';
import { delegationErrorOfOperation } from '@/lib/agent-actions/web-managed-delegation-port';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { WEB_CORE_MANAGED_DELEGATION_OPERATIONS } from '@/lib/web-core/managed-delegation-operations';
import { outcome, webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  getManagedDelegation,
  listManagedDelegations,
  messageManagedDelegation,
  projectDelegationSnapshot,
  readManagedDelegationOutput,
  spawnManagedDelegation,
  stopAllManagedDelegationsUnderFence,
  stopDelegatesOfRetiredChat,
} from '../cloud-managed-delegation';

const id = (n: number) => `7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c${10 + n}`;
const ROUTE = {
  modelDefinitionId: 'M1',
  harness: null,
  thinkingEffort: null,
  fastMode: false,
};
const snap = (over: Row = {}): CoreDelegationSnapshot => ({
  delegationId: id(1),
  clientKey: 'ck',
  agentSessionId: 'child',
  parentDelegationId: null,
  depth: 1,
  state: 'active',
  phase: 'running',
  waitingFor: null,
  runGeneration: 2,
  resultIndex: 1,
  status: 'running',
  approvalPending: false,
  route: ROUTE,
  writeGrant: 'read_only',
  nestedAllowed: false,
  name: 'Review',
  description: 'Review it',
  usage: { costUsd: null },
  stopReason: null,
  createdAt: 'x',
  activatedAt: 'y',
  closedAt: null,
  ...over,
});
const delegate = (
  delegationId: string,
  session: string,
  over: Row & { stuck?: boolean } = {},
): Delegate => ({
  ...snap({ delegationId, agentSessionId: `in-${delegationId}`, ...over }),
  account: 'acct',
  session,
  stuck: over.stuck,
});
const chatOf = (chatId: string) =>
  ownedChat({
    chatId,
    accountId: 'acct',
    coreAgentSessionId: `sess-${chatId}`,
  });
const account = { userId: 7, coreContextAccountId: 'acct' };
const chatRow = (externalId: string, over: Row = {}): Row => ({
  id: externalId,
  externalId,
  coreAgentSessionId: `sess-${externalId}`,
  workspaceId: 5,
  workspace: { account },
  ...over,
});
const { user } = webCoreTestSession(7);
const parent = { user, chat: chatOf('chat-A') };
const OF_CHAT_B = id(20);
const NESTED = id(21);
const OF_ANOTHER_ACCOUNT = id(22);
const active = () =>
  mockWorld.delegates
    .filter((one) => one.state === 'active')
    .map((one) => one.delegationId);
const row = (externalId = 'chat-A') =>
  mockWorld.rows.find((one) => one.externalId === externalId) ?? {};

beforeEach(() => {
  process.env.CAPABILITY_MCP_PROXY_ORIGINS = 'https://x.example';
  Object.assign(mockWorld, {
    rows: [chatRow('chat-A'), chatRow('chat-B')],
    delegates: [
      delegate(DELEGATE_OF_CHAT_A, 'sess-chat-A'),
      delegate(NESTED, `in-${DELEGATE_OF_CHAT_A}`, {
        parentDelegationId: DELEGATE_OF_CHAT_A,
      }),
      delegate(OF_CHAT_B, 'sess-chat-B'),
      { ...delegate(OF_ANOTHER_ACCOUNT, 'sess-chat-A'), account: 'other' },
    ],
    settings: null,
    databaseDown: false,
    coreError: null,
    definitions: [],
    bundle: PARENT_BUNDLE,
    created: [],
    afterStop: () => undefined,
    duringStop: async () => undefined,
    outcomes: new Map(),
  });
});

describe('what a delegate shows', () => {
  const runs = (gatewayId: string, name: string | null = null) => ({
    route: {
      ...ROUTE,
      harness: 'CLAUDE_CODE',
      runtimeModel: { modelDefinitionId: 'M1', gatewayId, name },
    },
  });
  const claude = { reportedRoute: { harnessId: 'claude' } };
  it.each<[string, Row, Row]>([
    ['a read-only run', {}, {}],
    [
      'a delegate that may write',
      { writeGrant: 'full' },
      { permissions: { writePaths: ['.'] } },
    ],
    [
      'one the user stopped',
      { stopReason: 'user', status: 'cancelled' },
      {
        status: 'cancelled',
        stopReason: 'user_cancelled',
        cancelledByUser: true,
        stoppedBy: { kind: 'user' },
      },
    ],
    [
      'one its parent stopped',
      { stopReason: 'parent', status: 'cancelled' },
      {
        status: 'cancelled',
        stopReason: 'stopped_by_parent',
        stoppedBy: { kind: 'agent', depth: 0 },
      },
    ],
    [
      'one waiting for a machine',
      { status: 'waiting', waitingFor: 'vm_slot' },
      {
        status: 'pending',
        queue: { id: 'default', name: 'Delegates', waitingFor: 'slot' },
      },
    ],
    [
      'one waiting for other delegates',
      { status: 'pending', waitingFor: 'tree_limit' },
      {
        status: 'pending',
        queue: { id: 'default', name: 'Delegates', waitingFor: 'queue' },
      },
    ],
    [
      'Codex',
      { route: { ...ROUTE, harness: 'CODEX' } },
      { reportedRoute: { harnessId: 'codex' } },
    ],
    [
      'no harness it does not know',
      { route: { ...ROUTE, harness: 'SOMETHING_NEW' } },
      {},
    ],
    [
      'the running model by name',
      runs('claude-sonnet-4-5', 'Sonnet 4.5'),
      {
        reportedRoute: {
          harnessId: 'claude',
          runtimeModelId: 'M1',
          runtimeModelLabel: 'Sonnet 4.5',
        },
      },
    ],
    [
      'an unnamed running model by its public id',
      runs('openai/gpt-5'),
      {
        reportedRoute: {
          harnessId: 'claude',
          runtimeModelId: 'M1',
          runtimeModelLabel: 'openai/gpt-5',
        },
      },
    ],
    ['no private gateway id', runs('byog/9f2c4e'), claude],
    ['no gateway address', runs('https://gateway.example/v1/x'), claude],
    [
      'tokens and cost',
      { usage: { costUsd: '0.42', inputTokens: 1200, outputTokens: 300 } },
      { usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.42 } },
    ],
    [
      'only the cost an older Core reports',
      { usage: { costUsd: '0.42' } },
      { usage: { costUsd: 0.42 } },
    ],
  ])('shows %s', (_name, core, shown) => {
    expect(projectDelegationSnapshot(snap(core))).toEqual({
      delegationId: id(1),
      status: 'running',
      phase: 'running',
      depth: 1,
      runGeneration: 2,
      resultIndex: 1,
      requestedModelId: 'M1',
      nestedDelegation: 'not_enabled',
      approvalPending: false,
      outputTruncated: false,
      ...shown,
    });
  });

  it('names models as the catalog does, and still answers without names', async () => {
    mockWorld.definitions = [{ id: 'M1', name: 'Claude Haiku 4.5' }];
    mockWorld.delegates = ['M1', 'def-gw', 'retired'].map((model, n) =>
      delegate(id(n), 'sess-chat-A', {
        route: { ...ROUTE, modelDefinitionId: model },
      }),
    );
    const pages = [
      await listManagedDelegations(parent, {}),
      await listManagedDelegations(parent, { cursor: id(1) }),
    ];
    expect(
      pages.flatMap((page) =>
        page.ok
          ? page.value.delegations.map((one) => one.requestedModelLabel)
          : [],
      ),
    ).toEqual(['Claude Haiku 4.5', 'Acme Sonnet', undefined]);
    expect(pages[0]).toMatchObject({ value: { nextCursor: id(1) } });
    mockWorld.definitions = new Error('Core down');
    expect(await getManagedDelegation(parent, id(0))).toMatchObject({
      ok: true,
      value: { requestedModelId: 'M1' },
    });
  });

  it('finds a delegate started before the chat’s session was replaced', async () => {
    mockWorld.delegates = [delegate(id(1), 'old-session')];
    expect(await getManagedDelegation(parent, id(1))).toMatchObject({
      ok: false,
      error: { code: 'parent_unavailable' },
    });
    mockWorld.rows.push({
      delegationId: id(1),
      spawnedByChatExternalId: 'chat-A',
      delegationParentCoreSessionId: 'old-session',
    });
    expect(await getManagedDelegation(parent, id(1))).toMatchObject({
      ok: true,
      value: { delegationId: id(1) },
    });
  });
});

describe('reading a delegate’s output', () => {
  const page = {
    resultIndex: 1,
    runGeneration: 1,
    status: 'completed',
    errorCode: null,
    exitReason: null,
    settledAt: 's',
    text: 'abcd',
    offset: 0,
    nextOffset: null,
    totalBytes: 4,
    truncated: false,
    current: null,
  };
  const read = (over: Row = {}) =>
    readManagedDelegationOutput(parent, {
      delegationId: DELEGATE_OF_CHAT_A,
      ...over,
    });

  it.each<[string, Row, Row, Row]>([
    ['a whole answer', {}, {}, { status: 'completed', finalText: 'abcd' }],
    [
      'one page of a long answer',
      { limit: 4 },
      { nextOffset: 4, totalBytes: 8 },
      {
        answer: {
          text: 'abcd',
          offset: 0,
          nextOffset: 4,
          byteLength: 8,
          notice: expect.stringContaining('resultIndex 1 and offset 4'),
        },
      },
    ],
    [
      'the last page',
      { offset: 4 },
      { offset: 4, totalBytes: 8 },
      { answer: { text: 'abcd', offset: 4, byteLength: 8 } },
    ],
    [
      'a failed run',
      {},
      { status: 'failed', errorCode: 'X', exitReason: 'out of memory' },
      {
        status: 'failed',
        error: { message: 'The delegate’s run ended: out of memory.' },
      },
    ],
  ])('returns %s', async (_name, request, over, result) => {
    mockWorld.result = { ...page, ...over };
    expect(await read(request)).toMatchObject({
      ok: true,
      value: { currentStatus: 'running', latestResultIndex: 1, result },
    });
  });

  it('has no result yet while the first run is going, and refuses one asked for by number', async () => {
    mockWorld.delegates = [
      delegate(DELEGATE_OF_CHAT_A, 'sess-chat-A', { resultIndex: null }),
    ];
    mockWorld.result = new CoreApiError(
      404,
      'x',
      'DELEGATION_RESULT_NOT_FOUND',
      {
        code: 'DELEGATION_RESULT_NOT_FOUND',
        metadata: { current: { runGeneration: 3, phase: 'running' } },
      },
    );
    expect(await read()).toEqual({
      ok: true,
      value: {
        delegationId: DELEGATE_OF_CHAT_A,
        currentRunGeneration: 3,
        currentStatus: 'running',
        latestResultIndex: null,
        result: null,
        currentPhase: 'running',
      },
    });
    expect(await read({ resultIndex: 3 })).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });
});

it('offers a retry when Core is unreachable, but never for an interrupt that may have landed', async () => {
  mockWorld.coreError = new CoreApiError(504, 'timed out');
  expect(await getManagedDelegation(parent, id(1))).toMatchObject({
    ok: false,
    error: { code: 'runtime_error', retryable: true },
  });
  expect(
    await messageManagedDelegation(
      parent,
      { delegationId: id(1), operation: 'interrupt' },
      'op',
      'agent',
    ),
  ).toMatchObject({
    ok: false,
    error: { code: 'launch_uncertain', retryable: false },
  });
});

describe('Stop all', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const stopAll = async () => {
    const answer = stopAllManagedDelegationsUnderFence(parent);
    await jest.advanceTimersByTimeAsync(60_000);
    return answer;
  };
  const again = {
    ok: false,
    error: { code: 'runtime_error', retryable: true },
  };
  const late = () => delegate(id(5), 'sess-chat-A');

  it('stops every page of the chat’s delegates and one that starts meanwhile, refusing new runs until it ends', async () => {
    const more = Array.from({ length: 10 }, (_, n) => id(40 + n));
    mockWorld.delegates.push(
      ...more.map((one) => delegate(one, 'sess-chat-A')),
    );
    let refused: unknown;
    mockWorld.duringStop = async () => {
      refused = await messageManagedDelegation(
        parent,
        { delegationId: id(40), operation: 'follow_up', message: 'more' },
        'op-1',
        'user',
      );
    };
    mockWorld.afterStop = () => {
      if (active().length === 2 && mockWorld.delegates.length === 14)
        mockWorld.delegates.push(late());
    };
    expect(await stopAll()).toEqual({ ok: true, value: { stopped: 12 } });
    expect(active()).toEqual([OF_CHAT_B, OF_ANOTHER_ACCOUNT]);
    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'policy_blocked', retryable: true },
    });
    expect(row().delegationStopAllUntil).toBeNull();
  });

  it('asks to try again when a delegate will not stop', async () => {
    mockWorld.delegates.push({ ...late(), stuck: true });
    expect(await stopAll()).toMatchObject(again);
    expect(row().delegationStopAllUntil).toBeNull();
  });

  it('keeps refusing new runs after it ends while a delegate is still being started', async () => {
    mockWorld.rows.push({
      spawnedByChatExternalId: 'chat-A',
      delegationClaimedAt: new Date(Date.now() + 30_000),
    });
    expect(await stopAll()).toEqual({ ok: true, value: { stopped: 1 } });
    expect(row().delegationStopAllUntil).toEqual(expect.any(Date));
  });

  it.each([
    ['ended them', () => [], { ok: true, value: { stopped: 0 } }],
    ['left one running', () => [late()], again],
  ])(
    'waits for a Stop all already running, and answers whether it %s',
    async (_name, left, answer) => {
      const until = new Date(Date.now() + 5_000);
      row().delegationStopAllUntil = until;
      mockWorld.delegates = left();
      expect(await stopAll()).toMatchObject(answer);
      expect(active()).toHaveLength(left().length);
      expect(row().delegationStopAllUntil).toBe(until);
    },
  );
});

describe('retiring a chat', () => {
  const CHAT = id(30);
  const TAB = id(31);
  const archivedAt = new Date();
  const child = (parentChat: string, over: Row = {}): Row => ({
    id: `child-${parentChat}`,
    externalId: `child-${parentChat}`,
    workspace: { account },
    spawnedByChatExternalId: parentChat,
    delegationClaimedAt: archivedAt,
    delegationActivatedAt: archivedAt,
    ...over,
  });
  const archived = () =>
    mockWorld.rows
      .filter((one) => String(one.id).startsWith('child-') && one.archivedAt)
      .map((one) => one.id);
  beforeEach(() => {
    mockWorld.rows = [
      chatRow(CHAT, { archivedAt }),
      chatRow(TAB, { archivedAt, taskChatExternalId: CHAT }),
      child(CHAT),
      child(CHAT, { id: 'child-starting', delegationActivatedAt: null }),
      child(TAB),
    ];
    mockWorld.delegates = [
      delegate(id(1), `sess-${CHAT}`),
      delegate(id(2), `sess-${TAB}`),
    ];
  });

  it.each<[string, () => unknown, 'chat' | 'task', string[], string[]]>([
    [
      'stops and archives the delegates of every tab of a task',
      () => undefined,
      'task',
      [],
      [`child-${CHAT}`, `child-${TAB}`],
    ],
    [
      'leaves the delegates of a task’s other tabs when one chat goes',
      () => undefined,
      'chat',
      [id(2)],
      [`child-${CHAT}`],
    ],
    [
      'archives no delegate Core could not stop',
      () => (mockWorld.coreError = new Error('down')),
      'task',
      [id(1), id(2)],
      [],
    ],
    [
      'touches nothing for a chat of another user',
      () =>
        mockWorld.rows.forEach(
          (one) => (one.workspace = { account: { ...account, userId: 8 } }),
        ),
      'task',
      [id(1), id(2)],
      [],
    ],
  ])('%s', async (_name, arrange, scope, running, gone) => {
    arrange();
    await stopDelegatesOfRetiredChat(7, CHAT, scope);
    expect(active()).toEqual(running);
    expect(archived()).toEqual(gone);
  });

  it('never fails the retirement itself', async () => {
    mockWorld.databaseDown = true;
    await expect(
      stopDelegatesOfRetiredChat(7, CHAT, 'task'),
    ).resolves.toBeUndefined();
  });
});

const BRAND = { displayName: 'Canopy', toolNamespace: 'canopy' };
const PARENT_BUNDLE: CapabilityBundleV1 = {
  version: 1,
  instructions: [
    'workspace says hi',
    agentActionInstructions(BRAND, { managedDelegation: true }),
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

describe('starting a delegate', () => {
  const REQUEST = {
    modelId: 'M1',
    description: 'Review',
    prompt: 'Do it',
    executionMode: 'background',
    contextPolicy: 'task_only',
    isolation: 'shared_worktree',
  } as const;
  const spawn = (over: Row = {}) =>
    spawnManagedDelegation(parent, {
      request: { ...REQUEST, ...over },
      parentTurnId: 'turn',
      callKey: 'key',
    });

  it.each<[string, Row, string, unknown[]]>([
    [
      'the chat’s guidance, read-only',
      { thinkingLevel: 'high' },
      'read_only',
      ['workspace says hi', expect.stringMatching(/You are a delegate/)],
    ],
    [
      'nothing from the chat when told not to inherit, with write access when given',
      { inheritCapabilities: false, permissions: { writePaths: ['.'] } },
      'full',
      [expect.stringMatching(/You are a delegate/)],
    ],
  ])(
    'gives a delegate %s, and never the chat’s own servers',
    async (_name, over, writeGrant, instructions) => {
      row().activeCapabilityBundleDigest = 'cb:v1:abc';
      expect(await spawn(over)).toMatchObject({ ok: true });
      expect(mockWorld.created).toEqual([
        {
          parentTurnId: 'turn',
          callKey: 'key',
          description: 'Review',
          prompt: 'Do it',
          modelDefinitionId: 'M1',
          ...('thinkingLevel' in over && { thinkingEffort: 'high' }),
          writeGrant,
          limits: { maxConcurrent: 5, maxDepth: 3 },
          noticeBrand: BRAND,
          capabilityBundle: {
            digest: expect.stringMatching(/^cb:v1:/),
            payload: expect.objectContaining({
              instructions,
              mcpServers: [expect.objectContaining({ name: 'canopy' })],
            }),
          },
        },
      ]);
    },
  );

  it.each([
    ['the owner’s limits', 6, 12, { maxDepth: 6, maxConcurrent: 12 }],
    ['defaults for invalid limits', 9, 0, { maxDepth: 3, maxConcurrent: 5 }],
  ])('sends %s', async (_name, depth, concurrent, limits) => {
    mockWorld.settings = {
      cloudDelegationMaxDepth: depth,
      cloudDelegationMaxConcurrent: concurrent,
    };
    await spawn();
    expect(mockWorld.created).toMatchObject([{ limits }]);
  });

  it.each([
    ['anthropic/claude-haiku-4.5', 'def-haiku', 'Claude Haiku 4.5'],
    ['CLAUDE-HAIKU-4-5', 'def-haiku', 'Claude Haiku 4.5'],
    ['claude haiku 4.5', 'def-haiku', 'Claude Haiku 4.5'],
    ['gateway', 'def-gw', 'Gateway'],
    ['def-gw', 'def-gw', 'Gateway'],
    ['byog/acme/model', 'def-gw', 'Gateway'],
  ])('runs %s on the model it names', async (modelId, model, label) => {
    expect(await spawn({ modelId })).toMatchObject({
      ok: true,
      value: { requestedModelId: model, requestedModelLabel: label },
    });
    expect(mockWorld.created).toMatchObject([{ modelDefinitionId: model }]);
  });

  it.each<[string, Row, string]>([
    [
      'narrower write access than it can enforce',
      { permissions: { writePaths: ['src'] } },
      'capability_unavailable',
    ],
    ['an unknown model', { modelId: 'claude-haiku-5-5' }, 'route_unavailable'],
    ['an empty model name', { modelId: '' }, 'route_unavailable'],
    ['a locked model', { modelId: 'LOCKED' }, 'route_unavailable'],
    ['a locked model by its label', { modelId: 'l' }, 'route_unavailable'],
    ['a name two models share', { modelId: 'twin' }, 'route_unavailable'],
    ['an unknown thinking level', { thinkingLevel: 'x' }, 'invalid_request'],
  ])('refuses %s', async (_name, over, code) => {
    expect(await spawn(over)).toMatchObject({ ok: false, error: { code } });
    expect(mockWorld.created).toEqual([]);
  });

  it('starts nothing when the owner’s limits cannot be read', async () => {
    mockWorld.settings = new Error('db down');
    expect(await spawn()).toMatchObject({
      ok: false,
      error: { code: 'runtime_error', retryable: true },
    });
    expect(mockWorld.created).toEqual([]);
  });

  it('refuses the agent of a chat that used cloud memory', async () => {
    row().memoryUsedAt = new Date();
    const session = webCoreTestSession(7);
    await expect(
      WEB_CORE_MANAGED_DELEGATION_OPERATIONS['core.managedDelegation.spawn']
        .handle({
          session: {
            ...session,
            auth: {
              kind: 'agent-chat',
              chatId: 'chat-A',
              delegationCall: { parentTurnId: 'turn', callKey: 'key' },
            },
          },
          params: {
            scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
            chatId: 'chat-A',
            ...REQUEST,
            _meta: { idempotencyKey: 'key' },
          },
        })
        .catch(delegationErrorOfOperation),
    ).resolves.toMatchObject({ code: 'policy_blocked', retryable: false });
    expect(mockWorld.created).toEqual([]);
  });

  it.each([
    ['a chat with the tools and their guidance', PARENT_BUNDLE, true],
    [
      'no chat without the guidance',
      { ...PARENT_BUNDLE, instructions: [agentActionInstructions(BRAND)] },
      false,
    ],
    ['no chat without the tools', { ...PARENT_BUNDLE, mcpServers: [] }, false],
  ])('is offered to %s', (_name, bundle, offered) => {
    expect(bundleOffersManagedDelegation(bundle)).toBe(offered);
  });
});

describe('a person’s access to the delegates of a chat', () => {
  const session = webCoreTestSession(7);
  const scope = { workspaceId: 'ws-1', worktreeId: 'wt-1' };
  const operations = WEB_CORE_MANAGED_DELEGATION_OPERATIONS;
  const get = (chatId: string, delegationId: string) =>
    outcome(
      operations['core.managedDelegation.get'].handle({
        session,
        params: { scope, chatId, delegationId },
      }),
    );
  const stop = (chatId: string, delegationId: string) =>
    outcome(
      operations['core.managedDelegation.stop'].handle({
        session,
        params: {
          scope,
          chatId,
          delegationId,
          _meta: { idempotencyKey: `${chatId}:${delegationId}` },
        },
      }),
    );
  const stopAll = () =>
    outcome(
      operations['core.managedDelegation.stopAll'].handle({
        session,
        params: {
          scope,
          chatId: 'chat-A',
          _meta: { idempotencyKey: 'all' },
        },
      }),
    );
  const refused = { ok: false, error: DELEGATION_STOP_REFUSAL };
  const forged = FORGED_DELEGATION_STOP.params;

  it.each([
    ['a malformed id', 'chat-A', 'not-a-uuid'],
    ['a missing delegate', 'chat-A', id(40)],
    ['another account’s delegate', 'chat-A', OF_ANOTHER_ACCOUNT],
    ['a delegate of the person’s other chat', 'chat-A', OF_CHAT_B],
    ['a delegate a forged request names', forged.chatId, forged.delegationId],
  ])(
    'refuses %s with the same answer, and stops nothing',
    async (_name, chatId, delegationId) => {
      const before = active();
      expect(await get(chatId, delegationId)).toEqual(refused);
      expect(await stop(chatId, delegationId)).toEqual(refused);
      expect(active()).toEqual(before);
    },
  );

  it.each([
    [
      'stop',
      () => stop('chat-A', DELEGATE_OF_CHAT_A),
      { ok: true, result: { accepted: true } },
    ],
    ['stopAll', stopAll, { ok: true, result: { stopped: 1 } }],
  ])(
    '%s ends only the chat’s own delegates, and a repeat stops nothing more',
    async (_name, send, answer) => {
      expect(await send()).toEqual(answer);
      expect(active()).toEqual([OF_CHAT_B, OF_ANOTHER_ACCOUNT]);
      mockWorld.delegates.forEach((one) => (one.state = 'active'));
      expect(await send()).toEqual(answer);
      expect(active()).toHaveLength(4);
    },
  );
});
