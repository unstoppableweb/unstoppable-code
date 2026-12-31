import { randomUUID } from 'node:crypto';
import { agentActionFingerprint } from '@canopy/agent-actions';
import { ownedChat } from '@/lib/agent-actions/__tests__/fixtures';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  createDelegatedChild,
  sweepDelegatedChildRows,
} from '../cloud-delegated-children';
import {
  stopAllManagedDelegationsUnderFence,
  stopDelegatesOfRetiredChat,
} from '../cloud-managed-delegation';

type Row = Record<string, unknown>;
type Hook = () => unknown;
interface Delegation {
  delegationId: string;
  agentSessionId: string;
  parentSessionId: string;
  state: 'held' | 'active' | 'closed';
  activatedAt: string | null;
  request: string;
}

let core: Map<string, Delegation>;
let closedKeys: Set<string>;
let calls: string[];
let before: Record<string, Hook>;
let after: Record<string, Hook>;
let rows: Row[];
let budget: jest.Mock;
let enabled = true;

const timeout = () => {
  throw new CoreApiError(504, 'timed out');
};
const refuse = (code: string): never => {
  throw new CoreApiError(409, code, code);
};

async function coreCall<T>(name: string, run: () => T): Promise<T> {
  calls.push(name);
  const [first, last] = [before[name], after[name]];
  delete before[name];
  delete after[name];
  await first?.();
  const result = run();
  await last?.();
  return result;
}

const named = (delegationId: string) =>
  [...core.values()].find((entry) => entry.delegationId === delegationId) ??
  refuse('DELEGATION_NOT_FOUND');

const mockCore = {
  createAgentDelegation: (
    _account: string,
    parentSessionId: string,
    {
      clientKey,
      ...input
    }: { clientKey: string; capabilityBundle?: unknown; limits?: unknown },
  ) =>
    coreCall('create', () => {
      if (closedKeys.has(clientKey)) refuse('DELEGATION_CLOSED');
      const request = JSON.stringify([input.capabilityBundle, input.limits]);
      const known = core.get(clientKey);
      if (known && known.request !== request) refuse('DELEGATION_KEY_CONFLICT');
      const created: Delegation = known ?? {
        delegationId: randomUUID(),
        agentSessionId: randomUUID(),
        parentSessionId,
        state: 'held',
        activatedAt: null,
        request,
      };
      core.set(clientKey, created);
      return { ...created };
    }),
  activateAgentDelegation: (_account: string, _parent: string, id: string) =>
    coreCall('activate', () => {
      const found = named(id);
      if (found.state === 'closed') refuse('DELEGATION_CLOSED');
      found.state = 'active';
      found.activatedAt ??= '2026-12-01T00:00:00.000Z';
      return { ...found };
    }),
  getAgentDelegation: (_account: string, _parent: string, id: string) =>
    coreCall('get', () => ({ ...named(id) })),
  lookupAgentDelegation: (_account: string, _parent: string, key: string) =>
    coreCall('lookup', () => {
      const found = core.get(key);
      return found ? { exists: true, ...found } : { exists: false };
    }),
  closeAgentDelegation: (_account: string, _parent: string, key: string) =>
    coreCall('close', () => {
      const found = core.get(key);
      if (found?.state === 'active') refuse('DELEGATION_ALREADY_ACTIVE');
      closedKeys.add(key);
      if (found) found.state = 'closed';
    }),
  stopAgentDelegation: (_account: string, _parent: string, id: string) =>
    coreCall('stop', () => {
      named(id).state = 'closed';
      return { accepted: true };
    }),
  listAgentDelegations: (_account: string, parentSessionId: string) =>
    coreCall('list', () => ({
      items: [...core.values()]
        .filter(
          (entry) =>
            entry.parentSessionId === parentSessionId &&
            entry.state !== 'closed',
        )
        .map((entry) => ({ ...entry, parentDelegationId: null })),
      nextCursor: null,
    })),
};

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    const value = row[key] ?? null;
    if (key === 'OR' && Array.isArray(wanted))
      return wanted.some((branch) => matches(row, branch));
    if (wanted === null || typeof wanted !== 'object') return value === wanted;
    if (wanted instanceof Date) return Number(value) === Number(wanted);
    if ('not' in wanted) return value !== wanted.not;
    if ('gt' in wanted) return Number(value) > Number(wanted.gt);
    if ('in' in wanted && Array.isArray(wanted.in))
      return wanted.in.includes(value);
    return matches(Object(value), { ...wanted });
  });
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function find({ where }: { where: Row }) {
  await tick();
  const row = rows.find((entry) => matches(entry, where));
  return row ? { ...row } : null;
}
async function updateMany({ where, data }: { where: Row; data: Row }) {
  await tick();
  const hit = rows.filter((row) => matches(row, where));
  for (const row of hit) Object.assign(row, data);
  return { count: hit.length };
}

const mockDb = {
  cloudChat: {
    findFirst: find,
    findUnique: find,
    findMany: async ({ where }: { where: Row }) =>
      rows.filter((row) => matches(row, where)).map((row) => ({ ...row })),
    count: async ({ where }: { where: Row }) =>
      rows.filter((row) => matches(row, where)).length,
    updateMany,
    update: updateMany,
    create: async ({ data }: { data: Row }) => {
      await tick();
      if (rows.some((row) => row.delegationCallKey === data.delegationCallKey))
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      return { ...addChat(data) };
    },
  },
  $transaction: (run: (tx: unknown) => unknown) => run(mockDb),
  $queryRaw: async (_sql: unknown, cutoff: Date) =>
    rows
      .filter(
        (row) =>
          row.delegationClaimedAt instanceof Date &&
          row.delegationClaimedAt < cutoff &&
          row.delegationActivatedAt === null &&
          row.archivedAt === null,
      )
      .map((row) => ({
        ...row,
        parentCoreSessionId: row.delegationParentCoreSessionId,
      })),
};

jest.mock('@/lib/feature-flags/cloud-managed-delegation', () => ({
  isCloudManagedDelegationEnabledFor: async () => enabled,
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => mockCore,
}));
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockDb;
  },
}));
jest.mock('@/lib/llm-proxy/delegation-tree-budget', () => ({
  ensureDelegationTreeBudget: (_tx: unknown, tree: unknown) => budget(tree),
}));
jest.mock('@/lib/cloud/cloud-workspace-lock', () => ({
  lockCloudWorkspace: async () => undefined,
}));

const USER = 1;
const PARENT_SESSION = 'parent-session';

function addChat(data: Row): Row {
  const row: Row = {
    id: rows.length + 1,
    externalId: randomUUID(),
    provisioningState: 'READY',
    archivedAt: null,
    purgedAt: null,
    agentSpawnDepth: 0,
    protocolVersion: 2,
    taskChatExternalId: null,
    delegationClaimedAt: null,
    delegationId: null,
    delegationActivatedAt: null,
    workspace: {
      archivedAt: null,
      purgedAt: null,
      account: { userId: USER, coreContextAccountId: 'account' },
    },
    ...data,
  };
  rows.push(row);
  return row;
}

const parentRow = () => rows[0];
const parentId = () => String(parentRow().externalId);
const children = () => rows.slice(1);
const states = () => [...core.values()].map(({ state }) => state);

const request = (overrides: Row = {}) => ({
  parentTurnId: randomUUID(),
  callKey: `agent-action:delegate:${randomUUID()}`,
  description: 'do it',
  prompt: 'please',
  modelDefinitionId: 'model',
  writeGrant: 'read_only' as const,
  noticeBrand: { displayName: 'Canopy', toolNamespace: 'canopy' },
  limits: { maxConcurrent: 5, maxDepth: 3 },
  ...overrides,
});
const delegate = (call = request(), userId = USER, parentChatId = parentId()) =>
  createDelegatedChild({
    user: { id: userId, email: 'user@example.com' },
    parentChatId,
    request: call,
  });

beforeEach(() => {
  core = new Map();
  closedKeys = new Set();
  calls = [];
  before = {};
  after = {};
  rows = [];
  enabled = true;
  budget = jest.fn(async () => 'ready');
  addChat({ workspaceId: 7, coreAgentSessionId: PARENT_SESSION });
});

describe('starting a delegate', () => {
  it('starts one child chat under the parent’s task and budget, and answers a repeat from Core', async () => {
    const call = request();
    const started = await delegate(call);
    const [child] = children();
    expect(started).toMatchObject({ ok: true, childChatId: child.externalId });
    const [inCore] = core.values();
    expect(child).toMatchObject({
      workspaceId: 7,
      provisioningState: 'READY',
      title: 'do it',
      agentSpawnDepth: 1,
      taskChatExternalId: parentId(),
      spawnedByChatExternalId: parentId(),
      delegationParentCoreSessionId: PARENT_SESSION,
      coreAgentSessionId: inCore.agentSessionId,
      delegationId: inCore.delegationId,
      delegationActivatedAt: new Date('2026-12-01T00:00:00Z'),
      delegationRequestFingerprint: agentActionFingerprint({
        ...call,
        limits: { maxConcurrent: 5, maxDepth: 1 },
      }),
    });
    expect(budget).toHaveBeenCalledWith({
      userId: USER,
      rootCoreSessionId: PARENT_SESSION,
    });
    expect(await delegate(call)).toMatchObject({ ok: true });
    expect(calls).toEqual(['create', 'activate', 'get']);
  });

  const lost: [string, () => void, Row][] = [
    ['the create request', () => (before.create = timeout), {}],
    ['the create answer', () => (after.create = timeout), {}],
    [
      'the create answer, and the capabilities changed since',
      () => (after.create = timeout),
      { capabilityBundle: { digest: 'cb:v1:second' } },
    ],
    [
      'the create answer, and the owner’s limits changed since',
      () => (after.create = timeout),
      { limits: { maxConcurrent: 12, maxDepth: 6 } },
    ],
    ['the activate request', () => (before.activate = timeout), {}],
    ['the activate answer', () => (after.activate = timeout), {}],
  ];
  it.each(lost)(
    'ends with one running child when the call is retried after losing %s',
    async (_name, lose, changed) => {
      const call = request();
      lose();
      expect(await delegate(call)).toMatchObject({
        ok: false,
        error: { code: 'launch_uncertain', retryable: true },
      });
      expect(children()).toMatchObject([{ delegationActivatedAt: null }]);
      expect(await delegate({ ...call, ...changed })).toMatchObject({
        ok: true,
      });
      expect(states()).toEqual(['active']);
      expect(children()).toMatchObject([
        { delegationActivatedAt: new Date('2026-12-01T00:00:00Z') },
      ]);
    },
  );

  it('ends with one child when the same call runs twice at once', async () => {
    const call = request();
    before.create = tick;
    const results = await Promise.all([delegate(call), delegate(call)]);
    expect(results.map(({ ok }) => ok)).toEqual([true, true]);
    expect(children()).toHaveLength(1);
    expect(states()).toEqual(['active']);
  });

  it('refuses a call key reused for another request', async () => {
    const call = request();
    await delegate(call);
    expect(await delegate({ ...call, prompt: 'else' })).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(children()).toHaveLength(1);
  });

  it('never restarts a call Core closed', async () => {
    const call = request();
    before.activate = timeout;
    await delegate(call);
    core.values().next().value!.state = 'closed';
    const refused = {
      ok: false,
      error: { code: 'launch_uncertain', retryable: false },
    };
    expect(await delegate(call)).toMatchObject(refused);
    expect(children()).toMatchObject([{ archivedAt: expect.any(Date) }]);
    calls = [];
    expect(await delegate(call)).toMatchObject(refused);
    expect(calls).toEqual([]);
    expect(children()).toHaveLength(1);
  });

  const setParent = (data: Row) => () => Object.assign(parentRow(), data);
  const soon = () => new Date(Date.now() + 60_000);
  it.each<[string, () => unknown, string]>([
    [
      'from a delegate',
      setParent({ delegationClaimedAt: new Date() }),
      'policy_blocked',
    ],
    [
      'from a session that is a delegate for its budget',
      () => budget.mockResolvedValue('root_is_child'),
      'policy_blocked',
    ],
    [
      'from a chat that used cloud memory',
      setParent({ memoryUsedAt: new Date() }),
      'policy_blocked',
    ],
    [
      'while the user’s Stop all runs',
      setParent({ delegationStopAllUntil: soon() }),
      'policy_blocked',
    ],
    [
      'from an archived chat',
      setParent({ archivedAt: new Date() }),
      'parent_unavailable',
    ],
    [
      'from another user’s chat',
      setParent({ workspace: { account: { userId: 2 } } }),
      'parent_unavailable',
    ],
    [
      'while delegation is off',
      () => (enabled = false),
      'capability_unavailable',
    ],
  ])('starts nothing %s', async (_name, arrange, code) => {
    arrange();
    expect(await delegate()).toMatchObject({ ok: false, error: { code } });
    expect(children()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it.each<[string, () => Row, object]>([
    [
      'archived',
      () => ({ archivedAt: new Date() }),
      { code: 'parent_unavailable' },
    ],
    [
      'told to stop all',
      () => ({ delegationStopAllUntil: soon() }),
      { code: 'policy_blocked', retryable: true },
    ],
  ])(
    'closes a child that has not started when its parent is %s',
    async (_name, change, error) => {
      after.create = setParent(change());
      expect(await delegate()).toMatchObject({ ok: false, error });
      expect(calls).toEqual(['create', 'close']);
      expect(states()).toEqual(['closed']);
      expect(children()).toMatchObject([{ archivedAt: expect.any(Date) }]);
    },
  );
});

describe('cleaning up calls nobody retried', () => {
  const activate = () => {
    for (const entry of core.values())
      Object.assign(entry, {
        state: 'active',
        activatedAt: '2026-12-01T00:00:00.000Z',
      });
  };
  it.each<[string, () => unknown, () => unknown, object, string[]]>([
    [
      'keeps a child that did start',
      () => (after.activate = timeout),
      () => {},
      { adopted: 1 },
      ['lookup'],
    ],
    [
      'closes a child that never started',
      () => (before.activate = timeout),
      () => {},
      { archived: 1 },
      ['lookup', 'close'],
    ],
    [
      'blocks a call Core never saw',
      () => (before.create = timeout),
      () => {},
      { archived: 1 },
      ['lookup', 'close'],
    ],
    [
      'keeps a child that starts while it is being closed',
      () => (before.activate = timeout),
      () => (after.lookup = activate),
      { adopted: 1 },
      ['lookup', 'close', 'lookup'],
    ],
    [
      'waits while Core is unreachable',
      () => (before.activate = timeout),
      () => (before.lookup = timeout),
      { skipped: 1 },
      ['lookup'],
    ],
  ])('%s', async (_name, strand, arrange, counted, expectedCalls) => {
    strand();
    await delegate();
    arrange();
    calls = [];
    const none = { adopted: 0, archived: 0, skipped: 0, hasMore: false };
    expect(await sweepDelegatedChildRows()).toEqual(none);
    expect(calls).toEqual([]);
    expect(await sweepDelegatedChildRows({ olderThanMs: -1 })).toEqual({
      ...none,
      ...counted,
    });
    expect(calls).toEqual(expectedCalls);
    const [child] = children();
    expect(child.archivedAt).toEqual(
      'archived' in counted ? expect.any(Date) : null,
    );
    expect(child.delegationActivatedAt).toEqual(
      'adopted' in counted ? new Date('2026-12-01T00:00:00Z') : null,
    );
    expect(closedKeys.has(String(child.externalId))).toBe(
      'archived' in counted,
    );
  });
});

describe('stopping delegates', () => {
  it.each<[string, boolean, () => unknown, string]>([
    ['stops them once their chat is archived', true, () => {}, 'closed'],
    ['leaves them while their chat is live', false, () => {}, 'active'],
    [
      'leaves them when the chat is restored meanwhile',
      true,
      () => (after.list = () => rows.forEach((row) => (row.archivedAt = null))),
      'active',
    ],
  ])('%s', async (_name, archived, arrange, state) => {
    await delegate();
    if (archived) for (const row of rows) row.archivedAt = new Date();
    arrange();
    await stopDelegatesOfRetiredChat(USER, parentId(), 'task');
    expect(states()).toEqual([state]);
  });

  it('refuses a new delegate while the user’s Stop all runs, and starts one after it', async () => {
    await delegate();
    let during: unknown;
    before.stop = async () => {
      during = await delegate();
    };
    expect(
      await stopAllManagedDelegationsUnderFence({
        user: webCoreTestSession(USER).user,
        chat: ownedChat({
          chatId: parentId(),
          accountId: 'account',
          coreAgentSessionId: PARENT_SESSION,
        }),
      }),
    ).toEqual({ ok: true, value: { stopped: 1 } });
    expect(during).toMatchObject({
      ok: false,
      error: { code: 'policy_blocked', retryable: true },
    });
    expect(states()).toEqual(['closed']);
    expect(await delegate()).toMatchObject({ ok: true });
    expect(states()).toEqual(['closed', 'active']);
  });
});
