// Delegated child chat rows (CAN-6298; cloud delegation contract 04, section
// 6). The saga claims a hidden row before Core creates the child, records
// Core's ids, settles and activates it, and a retry of the same call resumes
// at the step the row shows, so a lost create or activate, request or
// response, never makes a second child or leaves a running child without a
// READY row. The sweep never creates or activates: it adopts a child Core
// activated and closes and archives the rest. Core is an in-memory fake that
// keys children by clientKey, as Core's create is idempotent on it; Prisma is
// an in-memory table holding the few calls the saga makes, with the unique
// call key that makes a concurrent second claim lose. CAN-6301 adds a
// parent's retirement: its delegates stop, and a held child never starts.
// CAN-6788 adds a Delegate Task call made while a user's Stop all runs: it
// is refused under the Stop all's own fence, and a call after it starts.
// CAN-7571 adds the owner's limits: a retry sent after they changed is the
// same call, never a new delegate.
import { randomUUID } from 'node:crypto';
import { agentActionFingerprint } from '@canopy/agent-actions';

type State = 'held' | 'active' | 'closed';
interface FakeDelegation {
  delegationId: string;
  clientKey: string;
  agentSessionId: string;
  parentSessionId: string;
  state: State;
  activatedAt: string | null;
  fingerprint: string;
  bundleDigest: string | null;
  limits: string;
}

const fake = {
  delegations: new Map<string, FakeDelegation>(),
  tombstones: new Set<string>(),
  calls: [] as string[],
  // Fault injection: each is consumed once.
  loseCreateResponse: false,
  loseCreateRequest: false,
  loseActivateRequest: false,
  loseActivateResponse: false,
  lookupFails: false,
  activateBetweenLookupAndClose: false,
  createDelay: 0,
  /** Runs once, after Core holds the next child (CAN-6301's fence). */
  afterCreate: null as (() => void) | null,
  /** Runs once, after the next delegation list. */
  afterList: null as (() => void) | null,
  /** Runs once and is awaited, before the next stop lands. */
  beforeStop: null as (() => Promise<void>) | null,
};

function reset(): void {
  fake.delegations.clear();
  fake.tombstones.clear();
  fake.calls = [];
  fake.loseCreateResponse = false;
  fake.loseCreateRequest = false;
  fake.loseActivateRequest = false;
  fake.loseActivateResponse = false;
  fake.lookupFails = false;
  fake.activateBetweenLookupAndClose = false;
  fake.createDelay = 0;
  fake.afterCreate = null;
  fake.afterList = null;
  fake.beforeStop = null;
}

jest.mock('@/lib/feature-flags/cloud-managed-delegation', () => ({
  isCloudManagedDelegationEnabledFor: () => Promise.resolve(true),
}));

jest.mock('@/lib/agentic-core/core-facade', () => {
  const actual = jest.requireActual('@/lib/agentic-core/core-facade');
  const { CoreApiError } = actual;
  function snapshot(d: FakeDelegation) {
    return {
      delegationId: d.delegationId,
      clientKey: d.clientKey,
      agentSessionId: d.agentSessionId,
      parentDelegationId: null,
      depth: 1,
      state: d.state,
      phase: 'queued',
      waitingFor: null,
      runGeneration: 1,
      resultIndex: null,
      status: 'pending',
      approvalPending: false,
      route: {
        modelDefinitionId: 'm',
        harness: 'CLAUDE_CODE',
        thinkingEffort: null,
        fastMode: false,
      },
      writeGrant: 'read_only',
      nestedAllowed: false,
      name: null,
      description: 'd',
      usage: { costUsd: null },
      stopReason: null,
      createdAt: new Date().toISOString(),
      activatedAt: d.activatedAt,
      closedAt: null,
    };
  }
  const facade = {
    async createAgentDelegation(
      _a: string,
      parent: string,
      input: {
        clientKey: string;
        prompt: string;
        capabilityBundle?: { digest: string };
        limits?: { maxConcurrent?: number; maxDepth?: number };
      },
    ) {
      fake.calls.push('create');
      if (fake.createDelay)
        await new Promise((r) => setTimeout(r, fake.createDelay));
      if (fake.loseCreateRequest) {
        fake.loseCreateRequest = false;
        throw new CoreApiError(504, 'timed out');
      }
      if (fake.tombstones.has(input.clientKey))
        throw new CoreApiError(409, 'closed', 'DELEGATION_CLOSED');
      let d = fake.delegations.get(input.clientKey);
      // Core fingerprints the whole create body, the bundle and limits
      // included.
      if (
        d !== undefined &&
        (d.bundleDigest !== (input.capabilityBundle?.digest ?? null) ||
          d.limits !== JSON.stringify(input.limits ?? null))
      )
        throw new CoreApiError(409, 'conflict', 'DELEGATION_KEY_CONFLICT');
      if (d === undefined) {
        d = {
          delegationId: randomUUID(),
          clientKey: input.clientKey,
          agentSessionId: randomUUID(),
          parentSessionId: parent,
          state: 'held',
          activatedAt: null,
          fingerprint: input.prompt,
          bundleDigest: input.capabilityBundle?.digest ?? null,
          limits: JSON.stringify(input.limits ?? null),
        };
        fake.delegations.set(input.clientKey, d);
      }
      if (fake.loseCreateResponse) {
        fake.loseCreateResponse = false;
        throw new CoreApiError(504, 'timed out');
      }
      const after = fake.afterCreate;
      fake.afterCreate = null;
      after?.();
      return snapshot(d);
    },
    async listAgentDelegations(_a: string, parent: string) {
      fake.calls.push('list');
      const items = [...fake.delegations.values()]
        .filter((d) => d.parentSessionId === parent && d.state !== 'closed')
        .map(snapshot);
      const after = fake.afterList;
      fake.afterList = null;
      after?.();
      return { items, nextCursor: null };
    },
    async stopAgentDelegation(_a: string, parent: string, id: string) {
      fake.calls.push('stop');
      const before = fake.beforeStop;
      fake.beforeStop = null;
      await before?.();
      const d = [...fake.delegations.values()].find(
        (x) => x.delegationId === id && x.parentSessionId === parent,
      );
      if (!d) throw new CoreApiError(404, 'nf', 'DELEGATION_NOT_FOUND');
      d.state = 'closed';
      return { accepted: true };
    },
    async lookupAgentDelegation(_a: string, _p: string, clientKey: string) {
      fake.calls.push('lookup');
      if (fake.lookupFails) throw new CoreApiError(503, 'down');
      const d = fake.delegations.get(clientKey);
      const result = d
        ? {
            exists: true,
            delegationId: d.delegationId,
            agentSessionId: d.agentSessionId,
            state: d.state,
            activatedAt: d.activatedAt,
          }
        : { exists: false };
      if (fake.activateBetweenLookupAndClose && d) {
        fake.activateBetweenLookupAndClose = false;
        d.state = 'active';
        d.activatedAt = new Date().toISOString();
      }
      return result;
    },
    async getAgentDelegation(_a: string, _p: string, id: string) {
      fake.calls.push('get');
      const d = [...fake.delegations.values()].find(
        (x) => x.delegationId === id,
      );
      if (!d) throw new CoreApiError(404, 'nf', 'DELEGATION_NOT_FOUND');
      return snapshot(d);
    },
    async activateAgentDelegation(
      _a: string,
      _p: string,
      id: string,
      clientKey: string,
    ) {
      fake.calls.push('activate');
      if (fake.loseActivateRequest) {
        fake.loseActivateRequest = false;
        throw new CoreApiError(504, 'timed out');
      }
      const d = fake.delegations.get(clientKey);
      if (!d || d.delegationId !== id)
        throw new CoreApiError(404, 'nf', 'DELEGATION_NOT_FOUND');
      if (d.state === 'closed')
        throw new CoreApiError(409, 'closed', 'DELEGATION_CLOSED');
      if (d.state === 'held') {
        d.state = 'active';
        d.activatedAt = new Date().toISOString();
      }
      if (fake.loseActivateResponse) {
        fake.loseActivateResponse = false;
        throw new CoreApiError(504, 'timed out');
      }
      return snapshot(d);
    },
    async closeAgentDelegation(_a: string, _p: string, clientKey: string) {
      fake.calls.push('close');
      const d = fake.delegations.get(clientKey);
      if (d?.state === 'active')
        throw new CoreApiError(409, 'active', 'DELEGATION_ALREADY_ACTIVE');
      fake.tombstones.add(clientKey);
      if (d) d.state = 'closed';
      return { delegationId: d?.delegationId ?? null, state: 'closed' };
    },
  };
  return { ...actual, getCoreFacade: () => facade };
});

interface Row {
  [key: string]: unknown;
  id: number;
  externalId: string;
  workspaceId: number;
}
interface FakeWorkspace {
  userId: number;
  coreContextAccountId: string;
}

const mockDb = {
  rows: [] as Row[],
  workspaces: new Map<number, FakeWorkspace>(),
  nextId: 1,
};

function matchesValue(value: unknown, condition: unknown): boolean {
  if (condition instanceof Date)
    return value instanceof Date && value.getTime() === condition.getTime();
  if (condition !== null && typeof condition === 'object') {
    if ('not' in condition) return !matchesValue(value, condition.not);
    if ('in' in condition && Array.isArray(condition.in))
      return condition.in.includes(value);
    if ('gt' in condition && condition.gt instanceof Date)
      return value instanceof Date && value > condition.gt;
    return false;
  }
  return (value ?? null) === condition;
}

/** The `account.userId` a workspace filter names, if any. */
function ownerFilter(condition: unknown): number | undefined {
  if (condition === null || typeof condition !== 'object') return undefined;
  if (!('account' in condition)) return undefined;
  const account = condition.account;
  if (account === null || typeof account !== 'object') return undefined;
  if (!('userId' in account)) return undefined;
  return typeof account.userId === 'number' ? account.userId : undefined;
}

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR')
      return (
        Array.isArray(condition) &&
        condition.some((branch: Record<string, unknown>) =>
          matches(row, branch),
        )
      );
    if (key === 'workspace') {
      const workspace = mockDb.workspaces.get(row.workspaceId);
      const userId = ownerFilter(condition);
      return (
        workspace !== undefined &&
        (userId === undefined || userId === workspace.userId)
      );
    }
    return matchesValue(row[key], condition);
  });
}

function withWorkspace(row: Row): Row {
  const workspace = mockDb.workspaces.get(row.workspaceId);
  return {
    ...row,
    workspace: {
      account: { coreContextAccountId: workspace?.coreContextAccountId },
    },
  };
}

const ROW_DEFAULTS = {
  provisioningState: 'READY',
  archivedAt: null,
  purgedAt: null,
  agentSpawnDepth: 0,
  protocolVersion: 2,
  taskChatExternalId: null,
  cloudWorktreeId: null,
  boundCoreSandboxId: null,
  catalogBrandId: null,
  spawnedByChatExternalId: null,
  delegationClaimedAt: null,
  delegationCallKey: null,
  delegationRequestFingerprint: null,
  delegationParentCoreSessionId: null,
  delegationId: null,
  delegationActivatedAt: null,
};

/** Yields so concurrent attempts interleave between queries. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

const mockCloudChat = {
  async findMany({ where }: { where: Record<string, unknown> }) {
    await tick();
    return mockDb.rows
      .filter((each) => matches(each, where))
      .map((row) => withWorkspace(row));
  },
  async findFirst({ where }: { where: Record<string, unknown> }) {
    await tick();
    const row = mockDb.rows.find((each) => matches(each, where));
    return row === undefined ? null : withWorkspace(row);
  },
  async findUnique({ where }: { where: Record<string, unknown> }) {
    await tick();
    const row = mockDb.rows.find((each) => matches(each, where));
    return row === undefined ? null : { ...row };
  },
  async create({ data }: { data: Record<string, unknown> }) {
    await tick();
    if (
      data.delegationCallKey !== undefined &&
      mockDb.rows.some(
        (row) => row.delegationCallKey === data.delegationCallKey,
      )
    )
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    const row: Row = {
      ...ROW_DEFAULTS,
      ...data,
      id: mockDb.nextId++,
      externalId:
        typeof data.externalId === 'string' ? data.externalId : randomUUID(),
      workspaceId: Number(data.workspaceId),
    };
    mockDb.rows.push(row);
    return { ...row };
  },
  async updateMany({
    where,
    data,
  }: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }) {
    await tick();
    const hit = mockDb.rows.filter((row) => matches(row, where));
    for (const row of hit) Object.assign(row, data);
    return { count: hit.length };
  },
  async update({
    where,
    data,
  }: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }) {
    await tick();
    const row = mockDb.rows.find((each) => matches(each, where));
    if (row === undefined) throw new Error('row missing');
    Object.assign(row, data);
    return { ...row };
  },
  async count({ where }: { where: Record<string, unknown> }) {
    await tick();
    return mockDb.rows.filter((row) => matches(row, where)).length;
  },
};

jest.mock('@/lib/prisma', () => ({
  prisma: {
    // Getters: the factory runs before this module's constants exist.
    get cloudChat() {
      return mockCloudChat;
    },
    $transaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({ cloudChat: mockCloudChat }),
    // The sweep's candidate query.
    $queryRaw: async (
      _sql: TemplateStringsArray,
      cutoff: Date,
      limit: number,
    ) =>
      mockDb.rows
        .filter(
          (row) =>
            row.delegationClaimedAt instanceof Date &&
            row.delegationClaimedAt < cutoff &&
            row.delegationActivatedAt === null &&
            row.archivedAt === null,
        )
        .slice(0, limit)
        .map((row) => ({
          id: row.id,
          externalId: row.externalId,
          parentCoreSessionId: row.delegationParentCoreSessionId,
          coreContextAccountId: mockDb.workspaces.get(row.workspaceId)
            ?.coreContextAccountId,
        })),
  },
}));

const mockBudgets = new Set<string>();
jest.mock('@/lib/llm-proxy/delegation-tree-budget', () => ({
  ensureDelegationTreeBudget: async (
    _tx: unknown,
    tree: { userId: number; rootCoreSessionId: string },
  ) => {
    mockBudgets.add(`${String(tree.userId)}:${tree.rootCoreSessionId}`);
    return 'ready';
  },
}));
jest.mock('@/lib/cloud/cloud-workspace-lock', () => ({
  lockCloudWorkspace: async () => undefined,
}));

import {
  createDelegatedChild,
  sweepDelegatedChildRows,
} from '../cloud-delegated-children';
import {
  stopAllManagedDelegationsUnderFence,
  stopDelegatesOfRetiredChat,
} from '../cloud-managed-delegation';
import { ownedChat } from '@/lib/agent-actions/__tests__/fixtures';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';

interface World {
  userId: number;
  user: { id: number; email: string };
  parentChatId: string;
  parentSessionId: string;
}

let nextUser = 1;
async function world(): Promise<World> {
  const userId = nextUser++;
  const workspaceId = userId;
  mockDb.workspaces.set(workspaceId, {
    userId,
    coreContextAccountId: randomUUID(),
  });
  const parentSessionId = randomUUID();
  const parent = await mockCloudChat.create({
    data: { workspaceId, coreAgentSessionId: parentSessionId },
  });
  return {
    userId,
    user: { id: userId, email: `u${String(userId)}@example.com` },
    parentChatId: parent.externalId,
    parentSessionId,
  };
}

function childRows(w: World): Row[] {
  return mockDb.rows.filter(
    (row) => row.spawnedByChatExternalId === w.parentChatId,
  );
}

function rowById(id: number): Row {
  const row = mockDb.rows.find((each) => each.id === id);
  if (row === undefined) throw new Error('row missing');
  return row;
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    parentTurnId: randomUUID(),
    callKey: `agent-action:delegate:${randomUUID()}`,
    description: 'do it',
    prompt: 'please',
    modelDefinitionId: 'model',
    writeGrant: 'read_only' as const,
    noticeBrand: { displayName: 'Canopy', toolNamespace: 'canopy' },
    ...overrides,
  };
}

beforeEach(() => {
  reset();
  mockBudgets.clear();
  mockDb.rows = [];
  mockDb.workspaces.clear();
});

describe('createDelegatedChild', () => {
  it('claims a hidden row, creates, settles, activates and confirms', async () => {
    const w = await world();
    const result = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    expect(result.ok).toBe(true);
    const [row] = childRows(w);
    expect(row).toMatchObject({
      provisioningState: 'READY',
      agentSpawnDepth: 1,
      taskChatExternalId: w.parentChatId,
      delegationParentCoreSessionId: w.parentSessionId,
    });
    expect(row?.delegationClaimedAt).toBeInstanceOf(Date);
    expect(row?.delegationActivatedAt).toBeInstanceOf(Date);
    expect(row?.coreAgentSessionId).toBe(
      fake.delegations.get(row?.externalId ?? '')?.agentSessionId,
    );
    expect(fake.calls).toEqual(['create', 'activate']);
    expect(mockBudgets).toEqual(
      new Set([`${String(w.userId)}:${w.parentSessionId}`]),
    );
  });

  it('resumes after a lost create response without a second child', async () => {
    const w = await world();
    const req = request();
    fake.loseCreateResponse = true;
    const first = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    expect(first.ok ? null : first.error.code).toBe('launch_uncertain');
    expect(childRows(w)[0]).toMatchObject({
      provisioningState: 'PENDING',
      coreAgentSessionId: '',
    });
    const second = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    expect(second.ok).toBe(true);
    expect(fake.delegations.size).toBe(1);
    expect(childRows(w)).toHaveLength(1);
    expect(childRows(w)[0]?.delegationActivatedAt).toBeInstanceOf(Date);
  });

  it("adopts Core's child when a retry's bundle changed after a lost create response", async () => {
    const w = await world();
    const bundle = (digest: string) => ({
      digest,
      payload: {
        version: 1 as const,
        instructions: [],
        skills: [],
        mcpServers: [],
        provenance: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [],
          resolved: [],
        },
        warnings: [],
      },
    });
    const call = request({ capabilityBundle: bundle('cb:v1:first') });
    fake.loseCreateResponse = true;
    const first = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: call,
    });
    expect(first.ok).toBe(false);
    // The parent's active bundle changed before the retry.
    const retry = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: { ...call, capabilityBundle: bundle('cb:v1:second') },
    });
    expect(retry.ok).toBe(true);
    expect(fake.delegations.size).toBe(1);
    expect(childRows(w)).toHaveLength(1);
    expect([...fake.delegations.values()][0]?.state).toBe('active');
  });

  it("adopts Core's child when the owner's limits changed before a retry", async () => {
    const w = await world();
    const call = request({ limits: { maxConcurrent: 5, maxDepth: 3 } });
    fake.loseCreateResponse = true;
    const first = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: call,
    });
    expect(first.ok).toBe(false);
    // The row keeps the hash builds before the owner's settings computed,
    // with their fixed limits, so either build recognizes the call.
    expect(childRows(w)[0]?.delegationRequestFingerprint).toBe(
      agentActionFingerprint({
        ...call,
        limits: { maxConcurrent: 5, maxDepth: 1 },
      }),
    );
    // The owner saved new limits before the agent's retry of the same call.
    const retry = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: { ...call, limits: { maxConcurrent: 12, maxDepth: 6 } },
    });
    expect(retry.ok).toBe(true);
    expect(fake.delegations.size).toBe(1);
    expect(childRows(w)).toHaveLength(1);
    expect([...fake.delegations.values()][0]?.state).toBe('active');
  });

  it('resumes a call claimed before the owner settings with the fixed limits', async () => {
    const w = await world();
    // Claimed and created by a build that sent the fixed limits, whose
    // create answer was lost.
    const before = request({ limits: { maxConcurrent: 5, maxDepth: 1 } });
    fake.loseCreateResponse = true;
    await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: before,
    });
    const [row] = childRows(w);
    if (row === undefined) throw new Error('no claim');
    row.delegationRequestFingerprint = agentActionFingerprint(before);
    const retry = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: { ...before, limits: { maxConcurrent: 12, maxDepth: 6 } },
    });
    expect(retry.ok).toBe(true);
    expect(fake.delegations.size).toBe(1);
    expect(childRows(w)).toHaveLength(1);
  });

  it('resumes at activate after a lost activate request', async () => {
    const w = await world();
    const req = request();
    fake.loseActivateRequest = true;
    const first = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    expect(first.ok).toBe(false);
    expect(childRows(w)[0]).toMatchObject({
      provisioningState: 'READY',
      delegationActivatedAt: null,
    });
    const second = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    expect(second.ok).toBe(true);
    expect(childRows(w)[0]?.delegationActivatedAt).toBeInstanceOf(Date);
    expect(fake.calls.filter((call) => call === 'create')).toHaveLength(1);
  });

  it("confirms a lost activate response on retry from Core's activation time", async () => {
    const w = await world();
    const req = request();
    fake.loseActivateResponse = true;
    expect(
      (
        await createDelegatedChild({
          user: w.user,
          parentChatId: w.parentChatId,
          request: req,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await createDelegatedChild({
          user: w.user,
          parentChatId: w.parentChatId,
          request: req,
        })
      ).ok,
    ).toBe(true);
    const [row] = childRows(w);
    const activatedAt = row?.delegationActivatedAt;
    expect(activatedAt instanceof Date ? activatedAt.toISOString() : null).toBe(
      fake.delegations.get(row?.externalId ?? '')?.activatedAt,
    );
  });

  it('answers a finished call from Core without activating again', async () => {
    const w = await world();
    const req = request();
    await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    fake.calls = [];
    expect(
      (
        await createDelegatedChild({
          user: w.user,
          parentChatId: w.parentChatId,
          request: req,
        })
      ).ok,
    ).toBe(true);
    expect(fake.calls).toEqual(['get']);
  });

  it('refuses a reused call key with another request', async () => {
    const w = await world();
    const req = request();
    fake.loseActivateRequest = true;
    await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    const other = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: { ...req, prompt: 'something else' },
    });
    expect(other.ok ? null : other.error.code).toBe('invalid_request');
  });

  it('converges two concurrent attempts at one call on one row and one child', async () => {
    const w = await world();
    const req = request();
    fake.createDelay = 20;
    const results = await Promise.all([
      createDelegatedChild({
        user: w.user,
        parentChatId: w.parentChatId,
        request: req,
      }),
      createDelegatedChild({
        user: w.user,
        parentChatId: w.parentChatId,
        request: req,
      }),
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
    expect(childRows(w)).toHaveLength(1);
    expect(fake.delegations.size).toBe(1);
  });

  it('archives the row when Core closed its key, and never claims the call again', async () => {
    const w = await world();
    const req = request();
    fake.loseActivateRequest = true;
    await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    const key = childRows(w)[0]?.externalId ?? '';
    fake.tombstones.add(key);
    const held = fake.delegations.get(key);
    if (held) held.state = 'closed';
    const closed = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    expect(closed.ok ? null : closed.error.code).toBe('launch_uncertain');
    expect(childRows(w)[0]?.archivedAt).toBeInstanceOf(Date);
    fake.calls = [];
    const again = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: req,
    });
    expect(again.ok ? null : again.error.code).toBe('launch_uncertain');
    expect(fake.calls).toEqual([]);
    expect(childRows(w)).toHaveLength(1);
  });

  it('refuses a delegated child as a parent before claiming anything', async () => {
    const w = await world();
    const done = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    if (!done.ok) throw new Error('expected a child');
    const rows = mockDb.rows.length;
    const nested = await createDelegatedChild({
      user: w.user,
      parentChatId: done.childChatId,
      request: request(),
    });
    expect(nested.ok ? null : nested.error.code).toBe('policy_blocked');
    expect(mockDb.rows).toHaveLength(rows);
  });

  it("refuses another owner's chat as a parent", async () => {
    const w = await world();
    const other = await world();
    const result = await createDelegatedChild({
      user: other.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    expect(result.ok ? null : result.error.code).toBe('parent_unavailable');
    expect(childRows(w)).toHaveLength(0);
  });
});

describe('sweepDelegatedChildRows', () => {
  async function stranded(
    w: World,
    fault: 'loseCreateRequest' | 'loseActivateRequest' | 'loseActivateResponse',
  ): Promise<Row> {
    fake[fault] = true;
    await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    const [row] = childRows(w);
    if (row === undefined) throw new Error('no row');
    fake.calls = [];
    return row;
  }

  it('adopts a child whose activate response was lost, never creating or activating', async () => {
    const w = await world();
    const row = await stranded(w, 'loseActivateResponse');
    const result = await sweepDelegatedChildRows({ olderThanMs: -1 });
    expect(result.adopted).toBe(1);
    expect(rowById(row.id).delegationActivatedAt).toBeInstanceOf(Date);
    expect(rowById(row.id).archivedAt).toBeNull();
    expect(fake.calls).toEqual(['lookup']);
  });

  it('closes and archives a held child whose activate request was lost', async () => {
    const w = await world();
    const row = await stranded(w, 'loseActivateRequest');
    const result = await sweepDelegatedChildRows({ olderThanMs: -1 });
    expect(result.archived).toBe(1);
    expect(rowById(row.id).archivedAt).toBeInstanceOf(Date);
    expect(fake.delegations.get(row.externalId)?.state).toBe('closed');
    expect(fake.calls).toEqual(['lookup', 'close']);
  });

  it('tombstones a key Core never saw and archives its row', async () => {
    const w = await world();
    const row = await stranded(w, 'loseCreateRequest');
    expect(row.coreAgentSessionId).toBe('');
    await sweepDelegatedChildRows({ olderThanMs: -1 });
    expect(rowById(row.id).archivedAt).toBeInstanceOf(Date);
    expect(fake.tombstones.has(row.externalId)).toBe(true);
    expect(fake.calls).toEqual(['lookup', 'close']);
  });

  it('adopts a child Core activated between the lookup and the close', async () => {
    const w = await world();
    const row = await stranded(w, 'loseActivateRequest');
    fake.activateBetweenLookupAndClose = true;
    const result = await sweepDelegatedChildRows({ olderThanMs: -1 });
    expect(result.adopted).toBe(1);
    expect(rowById(row.id).archivedAt).toBeNull();
    expect(rowById(row.id).delegationActivatedAt).toBeInstanceOf(Date);
  });

  it('leaves rows for the next pass while Core is unreachable', async () => {
    const w = await world();
    const row = await stranded(w, 'loseActivateRequest');
    fake.lookupFails = true;
    const result = await sweepDelegatedChildRows({ olderThanMs: -1 });
    expect(result.skipped).toBe(1);
    expect(rowById(row.id).archivedAt).toBeNull();
    expect(rowById(row.id).delegationActivatedAt).toBeNull();
  });

  it('leaves rows younger than the claim lease alone', async () => {
    const w = await world();
    const row = await stranded(w, 'loseActivateRequest');
    await sweepDelegatedChildRows();
    expect(rowById(row.id).archivedAt).toBeNull();
    expect(fake.calls).toEqual([]);
  });
});

// CAN-6301: a retired chat's delegates stop once its lifecycle change
// committed, and a child whose parent retired while it was held never runs.
describe('retiring a parent chat', () => {
  async function archive(id: string): Promise<void> {
    await mockCloudChat.updateMany({
      where: { OR: [{ externalId: id }, { taskChatExternalId: id }] },
      data: { archivedAt: new Date() },
    });
  }

  it("stops a retired task's delegates, whose rows its archive took along", async () => {
    const w = await world();
    const created = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    expect(created.ok).toBe(true);
    // The task's archive takes the child row along: it is a tab of the task.
    await archive(w.parentChatId);
    expect(childRows(w)[0]?.archivedAt).toBeInstanceOf(Date);
    await stopDelegatesOfRetiredChat(w.userId, w.parentChatId, 'task');
    expect(fake.calls).toContain('stop');
    expect([...fake.delegations.values()][0]?.state).toBe('closed');
  });

  it('stops nothing for a chat that is not archived, as after a restore', async () => {
    const w = await world();
    await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    fake.calls = [];
    await stopDelegatesOfRetiredChat(w.userId, w.parentChatId, 'task');
    expect(fake.calls).toEqual([]);
    expect([...fake.delegations.values()][0]?.state).toBe('active');
  });

  it('stops nothing more once a restore lands during the cleanup', async () => {
    const w = await world();
    await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    await archive(w.parentChatId);
    // The restore keeps the same Core session; it lands after the list.
    fake.afterList = () => {
      for (const row of mockDb.rows) row.archivedAt = null;
    };
    await stopDelegatesOfRetiredChat(w.userId, w.parentChatId, 'task');
    expect(fake.calls).not.toContain('stop');
    expect([...fake.delegations.values()][0]?.state).toBe('active');
    expect(childRows(w)[0]?.archivedAt).toBeNull();
  });

  it('closes a held child whose parent was archived before activation', async () => {
    const w = await world();
    fake.afterCreate = () => {
      const parent = mockDb.rows.find(
        (row) => row.externalId === w.parentChatId,
      );
      if (parent) parent.archivedAt = new Date();
    };
    const created = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    expect(created).toMatchObject({
      ok: false,
      error: { code: 'parent_unavailable' },
    });
    expect(fake.calls).not.toContain('activate');
    expect([...fake.delegations.values()][0]?.state).toBe('closed');
    expect(childRows(w)[0]?.archivedAt).toBeInstanceOf(Date);
  });

  it("closes a held child whose parent's Stop all began before activation, and refuses a claim during it", async () => {
    const w = await world();
    const fenceParent = (): void => {
      const parent = mockDb.rows.find(
        (row) => row.externalId === w.parentChatId,
      );
      if (parent)
        Object.assign(parent, {
          delegationStopAllUntil: new Date(Date.now() + 60_000),
        });
    };
    fake.afterCreate = fenceParent;
    const created = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    expect(created).toMatchObject({
      ok: false,
      error: { code: 'policy_blocked', retryable: true },
    });
    expect(fake.calls).not.toContain('activate');
    expect([...fake.delegations.values()][0]?.state).toBe('closed');
    expect(childRows(w)[0]?.archivedAt).toBeInstanceOf(Date);
    // While the fence holds, a new call claims nothing.
    fake.afterCreate = null;
    const claimed = childRows(w).length;
    const refused = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'policy_blocked' },
    });
    expect(childRows(w)).toHaveLength(claimed);
  });
});

describe("a user's Stop all delegates (CAN-6788)", () => {
  it('refuses a Delegate Task call made while it runs, and starts one after it', async () => {
    const w = await world();
    const live = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    expect(live.ok).toBe(true);
    const parent = {
      user: webCoreTestSession(w.userId).user,
      chat: ownedChat({
        chatId: w.parentChatId,
        accountId: 'account',
        coreAgentSessionId: w.parentSessionId,
      }),
    };
    // The parent's agent calls Delegate Task while the Stop all is between
    // its fence and its stops.
    let during: Awaited<ReturnType<typeof createDelegatedChild>> | undefined;
    fake.beforeStop = async () => {
      during = await createDelegatedChild({
        user: w.user,
        parentChatId: w.parentChatId,
        request: request(),
      });
    };
    const stopped = await stopAllManagedDelegationsUnderFence(parent);
    expect(stopped).toEqual({ ok: true, value: { stopped: 1 } });
    expect(during).toMatchObject({
      ok: false,
      error: { code: 'policy_blocked', retryable: true },
    });
    // The refused call claimed no row and asked Core for no child.
    expect(childRows(w)).toHaveLength(1);
    expect(fake.calls.filter((call) => call === 'create')).toHaveLength(1);
    expect([...fake.delegations.values()].map((d) => d.state)).toEqual([
      'closed',
    ]);
    // The Stop all took its fence down: the next call starts a delegate.
    const after = await createDelegatedChild({
      user: w.user,
      parentChatId: w.parentChatId,
      request: request(),
    });
    expect(after.ok).toBe(true);
    expect(
      [...fake.delegations.values()].filter((d) => d.state === 'active'),
    ).toHaveLength(1);
  });
});
