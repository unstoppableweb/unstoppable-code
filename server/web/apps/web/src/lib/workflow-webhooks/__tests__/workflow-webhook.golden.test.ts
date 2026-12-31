import { createHmac } from 'node:crypto';
import { workflowWebhookManifest } from '@canopy/pipeline-interop/workflow-webhook';
import type {
  WorkflowWebhookBindingConfig,
  WorkflowWebhookComputerStatus,
  WorkflowWebhookInputValue,
} from '@canopy/protocol/workflow-webhooks';

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/external-agents/computers', () => ({
  listHostedComputers: async () => ({ computers: [] }),
}));
jest.mock('@/lib/mcp-server/remotes/direct/admission-user', () => ({
  loadHostedAdmissionUser: async () => null,
}));
jest.mock('@/lib/mcp-server/remotes/direct/runtime', () => ({
  getHostedRemoteRuntime: () => ({}),
}));
jest.mock('@/lib/feature-flags/webhook-orchestrator-requests', () => ({
  isWebhookOrchestratorRequestsEnabledFor: async () => true,
}));
jest.mock('@/lib/feature-flags/webhook-workflows', () => ({
  isWebhookWorkflowsEnabledFor: async () => true,
}));

import { sealWebhookCallbackKey } from '@/lib/messaging-channels/webhook/tokens';
import {
  createWorkflowWebhookToken,
  disableWorkflowWebhook,
  publishWorkflowWebhook,
  readAccountWorkflowWebhooks,
  type WorkflowWebhookSettingsDeps,
} from '../bindings';
import {
  runWorkflowWebhookCallbackPass,
  type CallbackSender,
} from '../callbacks';
import type { WorkflowWebhookComputer } from '../computer';
import { ENVELOPE_CODEC } from '../crypto';
import { WorkflowWebhookDispatcher } from '../dispatcher';
import { pruneWorkflowWebhooks, removeAbandonedSetups } from '../retention';
import {
  readWorkflowWebhookRun,
  startWorkflowWebhookRun,
  type StartBodyRead,
} from '../runs';
import type {
  BindingRecord,
  BindingTx,
  EventRecord,
  NewWorkflowToken,
  RequestRecord,
  WorkflowTokenRow,
  WorkflowWebhookStore,
} from '../store';

const HOUR = 60 * 60_000;
const uuid = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const USER: WorkflowTokenRow['user'] = {
  id: 7,
  externalId: uuid(0x7777),
  email: 'person@example.test',
  name: 'Person',
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  organizationUsers: [],
  organizationTeamUsers: [],
};
const REMOTE_ID = uuid(0xaaaa);
const RELAY = 'device-1';

interface Token extends NewWorkflowToken {
  id: number;
  purpose: 'message' | 'workflow';
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}
type Admitted = Extract<WorkflowWebhookComputerStatus, { state: 'admitted' }>;
interface Execution {
  readonly bindingId: string;
  readonly execution: Admitted['execution'];
  readonly pauseReasons?: ('approval' | 'input' | 'other')[];
  readonly outputs?: Admitted['outputs'];
  readonly failureReason?: Admitted['failureReason'];
  readonly revision: number;
}
interface World {
  clock: number;
  tokens: Token[];
  bindings: BindingRecord[];
  requests: RequestRecord[];
  events: EventRecord[];
  paired: boolean;
  online: boolean;
  active: boolean;
  ready: boolean;
  flag: 'on' | 'off' | 'unknown';
  wakes: string[];
  onComputer: Map<
    string,
    {
      revision: string;
      enabled: boolean;
      fixed: Record<string, WorkflowWebhookInputValue>;
    }
  >;
  executions: Map<string, Execution>;
  starts: string[];
  sentInputs: unknown[];
  supported: boolean;
  needsReview: boolean;
  unreadable: boolean;
  loseStart: null | 'before' | 'after';
  losePublish: boolean;
  duringPublish: null | (() => Promise<void>);
  duringStatus: null | (() => Promise<void>);
}
const newWorld = (): World => ({
  clock: Date.parse('2026-12-05T12:00:00.000Z'),
  tokens: [],
  bindings: [],
  requests: [],
  events: [],
  paired: true,
  online: true,
  active: true,
  ready: true,
  flag: 'on',
  wakes: [],
  onComputer: new Map(),
  executions: new Map(),
  starts: [],
  sentInputs: [],
  supported: true,
  needsReview: false,
  unreadable: false,
  loseStart: null,
  losePublish: false,
  duringPublish: null,
  duringStatus: null,
});
let w = newWorld();
let lastId = 0;
const nextId = (): number => (lastId += 1);
const newId = (): string => uuid(nextId());
const now = (): Date => new Date(w.clock);

function patch<Row extends { readonly id: number | bigint }>(
  rows: Row[],
  id: NoInfer<Row['id']>,
  change: NoInfer<Partial<Row>>,
): Row {
  const index = rows.findIndex((row) => row.id === id);
  const row = rows[index];
  if (row === undefined) throw new Error('No such row.');
  return (rows[index] = { ...row, ...change });
}
const tokenRow = (token: Token | undefined): WorkflowTokenRow | null =>
  token === undefined
    ? null
    : {
        ...token,
        workflowBindingId:
          token.purpose === 'workflow' ? token.bindingId : null,
        callbackKeyEnc: token.callbackKey.enc,
        callbackKeyVersion: token.callbackKey.keyVersion,
        user: { ...USER, status: w.active ? 'ACTIVE' : 'INACTIVE' },
        agentRemoteIdentity: {
          externalId: REMOTE_ID,
          userId: USER.id,
          relayDeviceId: RELAY,
          hostedPairedAt: w.paired ? new Date(0) : null,
          hostedRemovalRequestedAt: null,
          hostedDeviceName: 'MacBook Pro',
          hostedHostPublicKey: 'key',
        },
      };
const requestsOf = (bindingId: number): RequestRecord[] =>
  w.requests.filter((r) => r.bindingId === bindingId);
const locks = new Map<number, Promise<unknown>>();

const transaction = (bindingId: number): BindingTx => {
  const queued = (): RequestRecord[] =>
    requestsOf(bindingId).filter((r) => r.state === 'queued');
  return {
    binding: async () => patch(w.bindings, bindingId, {}),
    updateBinding: async (change) =>
      patch(w.bindings, bindingId, { ...change, updatedAt: now() }),
    findRequestByKey: (tokenId, key) =>
      store.loadRequestByKey(tokenId, bindingId, key),
    countTokenRequestsSince: async (tokenId, since) =>
      w.requests.filter((r) => r.tokenId === tokenId && r.createdAt > since)
        .length,
    countQueued: async () => queued().length,
    revokeTokens: async (revokedAt) => {
      for (const token of w.tokens) token.revokedAt ??= revokedAt;
      return w.tokens.length;
    },
    queued: async (limit) => queued().slice(0, limit),
    request: async (id) => w.requests.find((r) => r.id === id) ?? null,
    insertRequest: async (data) => {
      const row = { ...data, id: BigInt(nextId()) };
      w.requests.push(row);
      return row;
    },
    updateRequest: async (id, change) => {
      const next = patch(w.requests, id, change);
      const holding = requestsOf(bindingId).filter(
        (r) => r.finishedAt === null && r.state !== 'queued',
      );
      if (holding.length > 1) throw new Error('Two runs of one binding.');
      return next;
    },
    insertEvent: async (data) => {
      const row: EventRecord = {
        ...data,
        id: BigInt(nextId()),
        callbackAttempts: 0,
        callbackClaimedTill: null,
        callbackLastError: null,
      };
      w.events.push(row);
      return row;
    },
  };
};

const store: WorkflowWebhookStore = {
  loadTokenByHash: async (hash) =>
    tokenRow(w.tokens.find((t) => t.tokenHash === hash)),
  loadTokenById: async (id) => tokenRow(w.tokens.find((t) => t.id === id)),
  markTokenUsed: async () => undefined,
  loadBindingByExternalId: async (id) =>
    w.bindings.find((b) => b.externalId === id) ?? null,
  loadBindingById: async (id) => w.bindings.find((b) => b.id === id) ?? null,
  loadBindingComputer: async () => ({
    remoteId: REMOTE_ID,
    relayDeviceId: RELAY,
    paired: w.paired,
    name: 'MacBook Pro',
  }),
  listBindingsForUser: async () => [...w.bindings],
  findBindingByCreationKey: async (_userId, key) =>
    w.bindings.find((b) => b.creationKey === key) ?? null,
  createBinding: async (data) => {
    const row: BindingRecord = {
      ...data,
      id: nextId(),
      state: 'pending',
      workflowName: '',
      destinationLabel: '',
      revision: null,
      definitionRevision: null,
      currentDefinitionRevision: null,
      manifest: null,
      publicationError: null,
      activeRequestId: null,
      createdAt: now(),
      updatedAt: now(),
    };
    w.bindings.push(row);
    return row;
  },
  updateBinding: async (id, change) => patch(w.bindings, id, change),
  listActiveTokensForBinding: async () => w.tokens,
  createWorkflowToken: async (data) => {
    const token: Token = {
      ...data,
      id: nextId(),
      purpose: 'workflow',
      revokedAt: null,
      lastUsedAt: null,
      createdAt: now(),
    };
    w.tokens.push(token);
    return token;
  },
  listRecentRequests: async (bindingId) => requestsOf(bindingId),
  loadRequestByExternalId: async (id) =>
    w.requests.find((r) => r.externalId === id) ?? null,
  loadRequestByKey: async (tokenId, bindingId, keyHash) =>
    requestsOf(bindingId).find(
      (r) => r.tokenId === tokenId && r.keyHash === keyHash,
    ) ?? null,
  listEventsForRequest: async (id) =>
    w.events.filter((event) => event.requestId === id),
  withBinding: async (id, work) => {
    const turn = (locks.get(id) ?? Promise.resolve()).then(() =>
      work(transaction(id)),
    );
    locks.set(
      id,
      turn.catch(() => undefined),
    );
    return turn;
  },
  bindingsWithWork: async (at) => [
    ...new Set(
      w.requests
        .filter(
          (r) =>
            r.finishedAt === null &&
            (r.nextPollAt === null || r.nextPollAt <= at),
        )
        .map((r) => r.bindingId),
    ),
  ],
  claimDueEvents: async (at, lease) =>
    w.events
      .filter(
        (e) =>
          e.callbackStatus === 'pending' &&
          e.callbackNextAt !== null &&
          e.callbackNextAt <= at,
      )
      .map(({ id, callbackAttempts }) => {
        const attempts = callbackAttempts + 1;
        patch(w.events, id, { callbackAttempts: attempts });
        return { id, attempts, lease };
      }),
  loadEventForDelivery: async (id) => {
    const event = w.events.find((e) => e.id === id);
    const request = w.requests.find((r) => r.id === event?.requestId);
    if (event === undefined || request === undefined) return null;
    const token = tokenRow(w.tokens.find((t) => t.id === request.tokenId));
    return { event, request, token };
  },
  settleEvent: async ({ id }, change) => {
    patch(w.events, id, change);
    return true;
  },
  failAbandonedEvents: async () => 0,
  expireResults: async (cutoff, resultsExpiredAt) => {
    const due = w.requests.filter(
      (r) =>
        r.finishedAt !== null &&
        r.finishedAt < cutoff &&
        r.resultsExpiredAt === null,
    );
    for (const { id } of due) patch(w.requests, id, { resultsExpiredAt });
    return due.length;
  },
  listAbandonedSetups: async (cutoff) =>
    w.bindings.filter((b) => b.revision === null && b.updatedAt < cutoff),
  deleteAbandonedSetups: async (ids) => {
    w.bindings = w.bindings.filter((b) => !ids.includes(b.id));
    return ids.length;
  },
  deleteTombstones: async (acceptedBefore) => {
    const before = w.requests.length;
    w.requests = w.requests.filter((r) => r.createdAt >= acceptedBefore);
    return before - w.requests.length;
  },
};

const computer: WorkflowWebhookComputer = {
  catalog: async () => ({ workflows: [], projects: [] }),
  publish: async ({ bindingId, config, retainedFixed, ...request }) => {
    if (w.losePublish) throw new Error('The answer was lost.');
    const during = w.duringPublish;
    w.duringPublish = null;
    await during?.();
    const known = w.onComputer.get(bindingId)?.fixed ?? {};
    const fixed = { ...config.inputs.fixed };
    for (const name of retainedFixed)
      if (known[name] !== undefined) fixed[name] = known[name];
    const revision = `rev-${request.publicationKey}`;
    w.onComputer.set(bindingId, { revision, enabled: true, fixed });
    return {
      ok: true,
      revision,
      definitionRevision: request.definitionRevision,
      manifest: workflowWebhookManifest(
        {
          service: { type: 'string', required: true },
          incidentUrl: { type: 'string', required: true },
          severity: {
            type: 'choice',
            options: ['low', 'high'],
            default: 'low',
          },
          retries: { type: 'number', min: 0, max: 5 },
          context: { type: 'json' },
        },
        config.inputs,
        config.outputs,
      ),
      display: { workflowName: 'Investigate', destination: 'Project folder' },
    };
  },
  disable: async (bindingId) => {
    const binding = w.onComputer.get(bindingId);
    if (binding !== undefined) binding.enabled = false;
  },
  health: async (bindingIds) => ({
    bindings: bindingIds.map((bindingId) => ({
      bindingId,
      state: w.needsReview ? 'needs_review' : 'current',
      revision: w.onComputer.get(bindingId)?.revision ?? null,
      definitionRevision: '0123456789abcdef',
    })),
  }),
  start: async ({ runId, bindingId, inputs, revision }) => {
    w.starts.push(runId);
    w.sentInputs.push(inputs);
    const lose = w.loseStart;
    w.loseStart = null;
    if (lose === 'before') throw new Error('The session dropped.');
    const replayed = w.executions.has(runId);
    const binding = w.onComputer.get(bindingId);
    if (!replayed) {
      if (binding?.enabled !== true || binding.revision !== revision)
        return { ok: false, reason: 'binding_disabled', message: 'Off.' };
      for (const other of w.executions.values())
        if (
          other.bindingId === bindingId &&
          (other.execution === 'running' || other.execution === 'paused')
        )
          return { ok: false, reason: 'binding_busy', message: 'Busy.' };
      w.executions.set(runId, { bindingId, execution: 'running', revision: 1 });
    }
    if (lose === 'after') throw new Error('The answer was lost.');
    return {
      ok: true,
      executionId: `execution-${runId}`,
      replayed,
      projectId: 'p1',
      worktreeId: null,
    };
  },
  status: async ({ runId }) => {
    if (w.unreadable) throw new Error('It timed out.');
    const found = w.executions.get(runId);
    if (found === undefined) return { state: 'not_admitted' };
    const { execution, pauseReasons = [], outputs, revision } = found;
    const { failureReason } = found;
    const during = w.duringStatus;
    w.duringStatus = null;
    await during?.();
    return {
      state: 'admitted',
      executionId: `execution-${runId}`,
      revision: execution === 'missing' ? 0 : revision,
      execution,
      pauseReasons,
      projectId: 'p1',
      worktreeId: null,
      ...(outputs === undefined ? {} : { outputs }),
      ...(failureReason === undefined ? {} : { failureReason }),
    };
  },
};

const deps: WorkflowWebhookSettingsDeps = {
  store,
  codec: ENVELOPE_CODEC,
  gate: {
    isOnFor: async () => w.flag === 'on',
    flagState: async () => w.flag,
    isDeploymentReady: () => w.ready,
  },
  connector: {
    open: async () =>
      w.supported
        ? { ok: true, computer, release: () => undefined }
        : { ok: false, reason: 'computer_unsupported' },
  },
  isOnline: async () => w.online,
  wake: async (bindingId) => void w.wakes.push(bindingId),
  now,
  newId,
  listComputers: async () => [],
  findComputer: async (_userId, remoteId) => ({
    identityId: 1,
    remoteId,
    relayDeviceId: RELAY,
  }),
  sealCallbackKey: sealWebhookCallbackKey,
};
const dispatcher = new WorkflowWebhookDispatcher(deps);

const CONFIG: WorkflowWebhookBindingConfig = {
  name: 'Investigate incidents',
  workflow: { source: 'user', pipelineId: 'investigate-incident' },
  destination: { kind: 'project', projectId: 'p1' },
  inputs: {
    exposed: ['incidentUrl', 'severity', 'retries', 'context'],
    fixed: { service: 'checkout' },
  },
  outputs: {
    summary: {
      jobId: 'investigate',
      output: 'summary',
      decode: 'string',
      required: true,
    },
    findings: {
      jobId: 'investigate',
      output: 'findings_json',
      decode: 'json',
      required: false,
    },
  },
  queue: { busy: 'queue', offline: 'refuse', deadlineMs: HOUR },
};
const WAITS = { ...CONFIG.queue, offline: 'wait' } as const;
const RETAINS_FIXED = {
  config: { ...CONFIG, queue: WAITS, inputs: { ...CONFIG.inputs, fixed: {} } },
  retainedFixed: ['service'],
};

type Publication = Parameters<typeof publishWorkflowWebhook>[1];
const publish = (change: Partial<Publication> = {}, user = USER) =>
  publishWorkflowWebhook(
    user,
    {
      publicationKey: newId(),
      remoteId: REMOTE_ID,
      definitionRevision: '0123456789abcdef',
      config: CONFIG,
      retainedFixed: [],
      consent: true,
      ...change,
    },
    deps,
  );
const disable = (bindingId: string, user = USER) =>
  disableWorkflowWebhook(user, bindingId, deps);

async function tokenFor(bindingId: string): Promise<string> {
  const request = { bindingId, name: 'Monitor' };
  const token = await createWorkflowWebhookToken(USER, request, deps);
  if (!token.ok) throw new Error(token.reason);
  return token.secret;
}
const URL_INPUT = { incidentUrl: 'https://monitoring.example/i/1' };
const CALLBACK = 'https://automation.example/events';

interface SendOptions {
  bearer?: string;
  to?: string;
  read?: StartBodyRead;
}
async function enable(change: Partial<WorkflowWebhookBindingConfig> = {}) {
  const result = await publish({ config: { ...CONFIG, ...change } });
  if (!result.ok) throw new Error(result.reason);
  const { bindingId } = result.binding;
  const secret = await tokenFor(bindingId);
  const send = (
    idempotencyKey: string | null,
    body: unknown = { inputs: URL_INPUT },
    { bearer = secret, to = bindingId, read }: SendOptions = {},
  ) =>
    startWorkflowWebhookRun(
      {
        bearer,
        bindingId: to,
        idempotencyKey,
        readBody: async () => read ?? { kind: 'json', body },
      },
      deps,
    );
  const start = async (...input: Parameters<typeof send>): Promise<string> => {
    const { status, body } = await send(...input);
    expect(status).toBe(202);
    return String(body.runId);
  };
  const read = (runId: string) =>
    readWorkflowWebhookRun({ bearer: secret, runId }, deps);
  return { bindingId, secret, send, start, read };
}

const run = (runId: string): RequestRecord => {
  const found = w.requests.find((r) => r.externalId === runId);
  if (found === undefined) throw new Error('No such run.');
  return found;
};
const eventsOf = (runId: string): string[] =>
  w.events.filter((e) => e.requestId === run(runId).id).map((e) => e.type);
const tick = async (ms = 0): Promise<void> => {
  w.clock += ms;
  await dispatcher.runPass();
};
const becomes = (runId: string, change: Partial<Execution>): Promise<void> => {
  const execution = w.executions.get(runId);
  if (execution === undefined) throw new Error('It never started.');
  const revision = execution.revision + 1;
  w.executions.set(runId, { ...execution, ...change, revision });
  return tick(15_000);
};
const revokeAll = (): void => {
  for (const token of w.tokens) token.revokedAt = now();
};
const VALUES = { summary: 'Done', findings: { low: 1 } };
const DONE: Partial<Execution> = {
  execution: 'success',
  outputs: { ok: true, values: VALUES },
};

beforeAll(() => {
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 9).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
});
beforeEach(() => {
  w = newWorld();
});

it('runs the workflow once and returns its results by polling and a signed callback', async () => {
  const { bindingId, secret, send, read } = await enable();
  w.wakes = [];
  const inputs = { ...URL_INPUT, severity: 'high', context: { a: [1] } };
  const accepted = await send('incident-1', { inputs, callbackUrl: CALLBACK });
  const runId = String(accepted.body.runId);
  expect(accepted).toMatchObject({
    status: 202,
    body: { status: 'queued', statusUrl: `/api/v1/webhook/runs/${runId}` },
  });
  expect(w.wakes).toEqual([bindingId]);
  const stored = Object.values(run(runId)).map((each) =>
    typeof each === 'bigint' ? '' : JSON.stringify(each),
  );
  expect(stored.join()).not.toMatch(/monitoring\.example|automation\.example/);

  await tick();
  expect(w.sentInputs).toEqual([inputs]);
  await becomes(runId, DONE);
  expect(await read(runId)).toMatchObject({
    status: 200,
    body: {
      runId,
      bindingId,
      status: 'succeeded',
      outputsState: 'exported',
      outputs: VALUES,
      execution: { status: 'success' },
      error: null,
    },
  });

  const key = createHmac('sha256', secret)
    .update('webhook-callback-v1')
    .digest();
  const bodies: unknown[] = [];
  await runWorkflowWebhookCallbackPass(deps, async ({ url, headers, body }) => {
    expect(url).toBe(CALLBACK);
    const signed = `${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`;
    expect(headers['webhook-signature']).toBe(
      `v1,${createHmac('sha256', key).update(signed).digest('base64')}`,
    );
    expect(body).not.toContain('monitoring.example');
    bodies.push(JSON.parse(body));
    return { status: 204 };
  });
  expect(bodies).toMatchObject([
    { type: 'run.queued', sequence: 1 },
    { type: 'run.started', sequence: 2 },
    {
      schemaVersion: 1,
      type: 'run.succeeded',
      sequence: 3,
      runId,
      status: 'succeeded',
      outputs: VALUES,
    },
  ]);
  expect((await read(runId)).body.callback).toMatchObject({
    state: 'delivered',
  });
});

it('starts one run for one idempotency key, even at once or after the binding is off', async () => {
  const { bindingId, send } = await enable();
  const answers = await Promise.all([send('k'), send('k'), send('k')]);
  expect(answers.map(({ status }) => status).sort()).toEqual([200, 200, 202]);
  const { runId } = answers[0].body;
  expect((await send('k', { inputs: { incidentUrl: 'u' } })).status).toBe(409);
  await disable(bindingId);
  const replayed = await send('k');
  expect([replayed.status, replayed.body.runId]).toEqual([200, runId]);
  expect(w.requests).toHaveLength(1);
});

interface Refusal {
  code: string;
  world?: Partial<World>;
  before?: (bindingId: string) => unknown;
  key?: null;
  body?: unknown;
  read?: StartBodyRead;
  issue?: { input: string; issue: string };
}
const inputRefusal = (
  input: string,
  issue: string,
  inputs: object,
): [string, Refusal] => [
  `an input that breaks its rule (${input}: ${issue})`,
  { code: 'invalid_inputs', body: { inputs }, issue: { input, issue } },
];
it.each<[string, Refusal]>([
  [
    'a token that sends messages',
    {
      code: 'invalid_token',
      before: () => {
        for (const token of w.tokens) token.purpose = 'message';
      },
    },
  ],
  ['a revoked token', { code: 'invalid_token', before: revokeAll }],
  [
    'no access to the feature',
    { code: 'not_available', world: { flag: 'off' } },
  ],
  [
    'a deployment that is not ready',
    { code: 'not_available', world: { ready: false } },
  ],
  [
    'an inactive account',
    { code: 'account_inactive', world: { active: false } },
  ],
  [
    'a computer no longer paired',
    { code: 'computer_unavailable', world: { paired: false } },
  ],
  [
    'an offline computer',
    { code: 'computer_unavailable', world: { online: false } },
  ],
  [
    'a workflow that changed',
    {
      code: 'binding_needs_review',
      world: { needsReview: true },
      before: () => readAccountWorkflowWebhooks(USER, {}, deps),
    },
  ],
  ['a binding that is off', { code: 'binding_disabled', before: disable }],
  ['no idempotency key', { code: 'idempotency_key_required', key: null }],
  [
    'a body that is too large',
    { code: 'payload_too_large', read: { kind: 'too_large' } },
  ],
  [
    'a callback to a private address',
    {
      code: 'callback_url_not_allowed',
      body: { inputs: URL_INPUT, callbackUrl: 'https://10.0.0.5/hook' },
    },
  ],
  inputRefusal('service', 'fixed', { ...URL_INPUT, service: 'other' }),
  inputRefusal('extra', 'unknown', { ...URL_INPUT, extra: 1 }),
  inputRefusal('constructor', 'unknown', { ...URL_INPUT, constructor: 'x' }),
  inputRefusal('incidentUrl', 'required', {}),
  inputRefusal('incidentUrl', 'type', { incidentUrl: 3 }),
  inputRefusal('severity', 'choice', { ...URL_INPUT, severity: 'medium' }),
  inputRefusal('retries', 'range', { ...URL_INPUT, retries: 9 }),
])('starts nothing for %s', async (_case, refusal) => {
  const { bindingId, send } = await enable();
  Object.assign(w, refusal.world);
  await refusal.before?.(bindingId);
  const key = refusal.key === null ? null : 'k';
  const { body } = await send(key, refusal.body, { read: refusal.read });
  expect(body.error).toMatchObject({
    code: refusal.code,
    ...(refusal.issue === undefined ? {} : { fields: [refusal.issue] }),
  });
  await tick();
  expect([w.requests, w.starts]).toEqual([[], []]);
});

it('refuses new requests when the binding is busy, its queue full or its token over the limit', async () => {
  const busy = await enable({ queue: { ...CONFIG.queue, busy: 'reject' } });
  await busy.start('a');
  expect((await busy.send('b')).body.error).toMatchObject({
    code: 'binding_busy',
  });
  const { start, send } = await enable();
  const waiting = run(await start('a'));
  const refusedAfter = async (tokenId: number) => {
    for (let i = 0; i < 100; i += 1)
      w.requests.push({
        ...waiting,
        tokenId,
        id: BigInt(nextId()),
        keyHash: '',
      });
    return send('z');
  };
  expect(await refusedAfter(0)).toMatchObject({
    status: 429,
    body: { error: { code: 'queue_full' } },
  });
  expect(await refusedAfter(waiting.tokenId)).toMatchObject({
    status: 429,
    body: { error: { code: 'rate_limited' } },
  });
});

it('keeps other people and other tokens away from a binding', async () => {
  const { bindingId, start } = await enable();
  const runId = await start('a');
  const { send, read } = await enable();
  expect((await read(runId)).status).toBe(404);
  expect((await send('k', undefined, { to: bindingId })).status).toBe(404);
  const other = { ...USER, id: 8 };
  expect(await disable(bindingId, other)).toBeNull();
  expect(await publish({ bindingId }, other)).toMatchObject({
    reason: 'binding_not_found',
  });
  expect(
    await createWorkflowWebhookToken(other, { bindingId, name: 'x' }, deps),
  ).toEqual({ ok: false, reason: 'binding_not_found' });
  expect(w.requests).toHaveLength(1);
  expect(w.bindings[0]?.state).toBe('enabled');
});

it('runs one request of a binding at a time, in order, beside other bindings', async () => {
  const { bindingId, start } = await enable();
  const other = await enable();
  const first = await start('a');
  const bearer = await tokenFor(bindingId);
  const second = await start('b', undefined, { bearer });
  const third = await start('c');
  const beside = await other.start('a');
  await Promise.all([
    dispatcher.runPass(),
    new WorkflowWebhookDispatcher(deps).runPass(),
  ]);
  expect(w.starts.sort()).toEqual([first, beside].sort());
  expect(run(second)).toMatchObject({ state: 'queued', queueReason: 'busy' });
  await becomes(first, DONE);
  expect([first, second, third].map((id) => run(id).state)).toEqual([
    'succeeded',
    'running',
    'queued',
  ]);
  await disable(bindingId);
  await becomes(second, DONE);
  expect(run(second).state).toBe('succeeded');
  expect(run(third)).toMatchObject({
    state: 'failed',
    errorCode: 'binding_disabled',
  });
  expect(w.starts).toHaveLength(3);
});

it('waits for an offline computer or an unread feature flag, and expires what never started', async () => {
  const { start } = await enable({ queue: WAITS });
  w.online = false;
  const waiting = await start('a');
  const expiring = await start('b');
  expect(run(waiting)).toMatchObject({ queueReason: 'offline' });
  await tick();
  w.online = true;
  w.flag = 'unknown';
  await tick(5_000);
  expect(w.starts).toEqual([]);
  w.flag = 'on';
  await tick(5_000);
  expect(run(waiting).state).toBe('running');
  await tick(HOUR);
  expect(run(expiring)).toMatchObject({
    state: 'expired',
    errorCode: 'queue_deadline',
  });
  expect(eventsOf(expiring)).toEqual(['run.queued', 'run.expired']);
  expect(w.starts).toEqual([waiting]);
});

describe('a start whose answer never came', () => {
  it.each<[string, 'before' | 'after', Execution['execution'], number]>([
    ['the computer had started it', 'after', 'running', 1],
    ['the computer never got it', 'before', 'running', 2],
    ['the computer is still starting it', 'after', 'starting', 2],
  ])('runs once when %s', async (_case, lose, execution, sent) => {
    const { start } = await enable();
    const runId = await start('a');
    const next = await start('b');
    w.loseStart = lose;
    await tick();
    expect(run(runId).state).toBe('reconciling');
    const known = w.executions.get(runId);
    if (known !== undefined) w.executions.set(runId, { ...known, execution });
    await tick(5_000);
    expect(w.starts).toEqual(Array(sent).fill(runId));
    expect([...w.executions.keys()]).toEqual([runId]);
    expect(run(next).state).toBe('queued');
  });

  it('runs once when its worker died, leaving it alone until the lease ends', async () => {
    const { start } = await enable();
    const runId = await start('a');
    await tick();
    patch(w.requests, run(runId).id, {
      state: 'starting',
      nextPollAt: new Date(w.clock + 60_000),
    });
    await dispatcher.runBinding(run(runId).bindingId);
    expect(run(runId).state).toBe('starting');
    await tick(61_000);
    expect(run(runId).state).toBe('running');
    expect(w.starts).toEqual([runId]);
  });

  it.each<[string, string, string, (bindingId: string) => unknown]>([
    [
      'the feature can’t be confirmed by its deadline',
      'expired',
      'queue_deadline',
      () => {
        w.flag = 'unknown';
      },
    ],
    [
      'its binding is turned off',
      'failed',
      'binding_disabled',
      async (bindingId) => {
        w.online = false;
        await disable(bindingId);
        w.online = true;
      },
    ],
    [
      'an earlier run held the computer until its deadline',
      'expired',
      'queue_deadline',
      (bindingId) =>
        w.executions.set('earlier', {
          bindingId,
          execution: 'paused',
          revision: 1,
        }),
    ],
  ])('starts nothing when %s', async (_case, state, errorCode, change) => {
    const { bindingId, start } = await enable();
    const runId = await start('a');
    w.loseStart = 'before';
    await tick();
    await change(bindingId);
    await tick(5_000);
    expect(w.executions.has(runId)).toBe(false);
    await tick(HOUR);
    expect(run(runId)).toMatchObject({ state, errorCode });
    expect(w.executions.has(runId)).toBe(false);
    expect(w.bindings[0]?.activeRequestId).toBeNull();
  });

  it('is given up after enough tries, not counting time offline', async () => {
    const { start } = await enable();
    const runId = await start('a');
    const next = await start('b');
    w.loseStart = 'before';
    await tick();
    w.online = false;
    for (let i = 0; i < 200; i += 1) await tick(5_000);
    w.online = true;
    w.unreadable = true;
    for (let i = 0; i < 119; i += 1) await tick(5_000);
    expect(run(runId).state).toBe('reconciling');
    await tick(5_000);
    expect(run(runId)).toMatchObject({
      state: 'failed',
      errorCode: 'computer_unavailable',
    });
    expect(w.starts).toEqual([runId, next]);
  });
});

it('says why a run failed: its computer lost it, or needs an update', async () => {
  const { start } = await enable();
  const lost = await start('a');
  await tick();
  await becomes(lost, { execution: 'missing' });
  expect(run(lost)).toMatchObject({
    state: 'failed',
    errorCode: 'execution_missing',
    executionStatus: 'running',
  });
  const old = await start('b');
  w.supported = false;
  await tick();
  expect(run(old)).toMatchObject({
    state: 'failed',
    errorCode: 'computer_unsupported',
  });
  expect(w.starts).toEqual([lost]);
});

it('shows what a paused run waits for, keeps its outcome when a result can’t be read, and tells a logged-out site apart', async () => {
  const { start, read } = await enable();
  const runId = await start('a');
  const next = await start('b');
  await tick();
  for (const [reason, state] of [
    ['approval', 'needs_approval'],
    ['input', 'waiting_for_input'],
    ['other', 'running'],
  ] as const) {
    await becomes(runId, { execution: 'paused', pauseReasons: [reason] });
    expect(run(runId)).toMatchObject({ state, pauseReasons: [reason] });
    expect(run(next).state).toBe('queued');
  }
  expect(eventsOf(runId)).toEqual([
    'run.queued',
    'run.started',
    'run.needs_approval',
    'run.waiting_for_input',
    'run.resumed',
  ]);
  const error = { code: 'output_missing', message: 'No summary.' } as const;
  await becomes(runId, { execution: 'success', outputs: { ok: false, error } });
  expect((await read(runId)).body).toMatchObject({
    status: 'failed',
    outputsState: 'failed',
    outputs: null,
    error: { code: 'output_missing' },
    execution: { status: 'success' },
  });
  await becomes(next, { execution: 'failure', failureReason: 'needs_sign_in' });
  expect((await read(next)).body).toMatchObject({
    status: 'failed',
    outputs: null,
    error: { code: 'needs_sign_in' },
    execution: { status: 'failure' },
  });
});

it('keeps an outcome when an older answer that the run was still going arrives late', async () => {
  const { start, read } = await enable();
  const runId = await start('a');
  await tick();
  let settledFirst = '';
  w.duringStatus = async () => {
    await becomes(runId, { execution: 'missing' });
    await tick(HOUR);
    settledFirst = run(runId).state;
  };
  await tick(15_000);
  expect(settledFirst).toBe('failed');
  expect((await read(runId)).body).toMatchObject({
    status: 'failed',
    error: { code: 'execution_missing' },
  });
  expect(eventsOf(runId)).toEqual(['run.queued', 'run.started', 'run.failed']);
});

it('retries a callback without touching the run, and stops once its token is revoked', async () => {
  const { start, read } = await enable();
  const runId = await start('a', { inputs: URL_INPUT, callbackUrl: CALLBACK });
  let status = 500;
  const send = jest.fn<ReturnType<CallbackSender>, []>(async () => ({
    status,
  }));
  await runWorkflowWebhookCallbackPass(deps, send);
  expect((await read(runId)).body).toMatchObject({
    status: 'queued',
    callback: { state: 'pending', attempts: 1, lastError: 'http_500' },
  });
  w.clock += 30_000;
  status = 200;
  await runWorkflowWebhookCallbackPass(deps, send);
  expect((await read(runId)).body.callback).toMatchObject({
    state: 'delivered',
  });
  await tick();
  revokeAll();
  await runWorkflowWebhookCallbackPass(deps, send);
  expect(send).toHaveBeenCalledTimes(2);
  expect(w.events.at(-1)).toMatchObject({
    type: 'run.started',
    callbackStatus: 'failed',
    callbackLastError: 'token_revoked',
  });
  expect(run(runId).state).toBe('running');
});

it('keeps results for a day and the idempotency key for a week', async () => {
  const { start, send, read } = await enable();
  const runId = await start('a');
  await tick();
  await becomes(runId, DONE);
  const later = async (hours: number): Promise<number> => {
    w.clock += hours * HOUR;
    await pruneWorkflowWebhooks(deps);
    return (await read(runId)).status;
  };
  expect(await later(23)).toBe(200);
  expect(await later(2)).toBe(410);
  expect(await send('a')).toMatchObject({ status: 200, body: { runId } });
  expect(await later(7 * 24)).toBe(404);
});

describe('setting up a binding', () => {
  it('finishes an interrupted setup once, or removes it a day later', async () => {
    const publicationKey = newId();
    w.losePublish = true;
    expect(await publish({ publicationKey })).toMatchObject({
      reason: 'computer_unreachable',
    });
    await publish();
    w.losePublish = false;
    const bindingId = w.bindings[0]?.externalId ?? '';
    const left = w.bindings[1]?.externalId ?? '';
    await publish({ ...RETAINS_FIXED, publicationKey, bindingId });
    expect(w.onComputer.get(bindingId)?.fixed).toEqual({ service: 'checkout' });
    expect(await publish({ publicationKey })).toMatchObject({
      binding: { bindingId },
    });
    expect(w.bindings.map((b) => b.state)).toEqual(['enabled', 'pending']);

    w.onComputer.set(left, { revision: 'r', enabled: true, fixed: {} });
    w.clock += 23 * HOUR;
    expect(await removeAbandonedSetups(deps)).toBe(0);
    w.clock += 2 * HOUR;
    expect(await removeAbandonedSetups(deps)).toBe(1);
    expect(w.bindings.map((b) => b.externalId)).toEqual([bindingId]);
    expect(w.onComputer.get(left)?.enabled).toBe(false);
  });

  it('fails the requests that waited for an older revision', async () => {
    const { bindingId, start } = await enable({ queue: WAITS });
    w.online = false;
    const old = await start('a');
    w.online = true;
    await publish({ ...RETAINS_FIXED, bindingId });
    expect(run(old)).toMatchObject({
      state: 'failed',
      errorCode: 'binding_revision_changed',
    });
    expect(w.onComputer.get(bindingId)?.fixed).toEqual({ service: 'checkout' });
  });

  it('saves one change at a time, and lets a dead save give way after a minute', async () => {
    const { bindingId } = await enable();
    const save = (name: string) =>
      publish({ bindingId, config: { ...CONFIG, name } });
    w.duringPublish = async () => {
      expect(await save('Second')).toMatchObject({
        reason: 'publication_in_progress',
      });
    };
    expect(await save('First')).toMatchObject({ ok: true });
    w.duringPublish = async () => {
      w.clock += 61_000;
      expect(await save('Late')).toMatchObject({ ok: true });
    };
    expect(await save('Overtaken')).toMatchObject({
      reason: 'publication_superseded',
    });
    expect(w.bindings[0]?.name).toBe('Late');
    w.duringPublish = async () => {
      await disable(bindingId);
    };
    expect(await save('Renamed')).toMatchObject({ reason: 'binding_disabled' });
    expect(w.bindings[0]?.state).toBe('disabled');
    expect(w.onComputer.get(bindingId)?.enabled).toBe(false);
  });

  it('is not offered while the feature is off', async () => {
    w.flag = 'off';
    expect(await readAccountWorkflowWebhooks(USER, {}, deps)).toEqual({
      available: false,
      bindings: [],
      computers: [],
    });
    expect(await publish()).toMatchObject({ reason: 'not_available' });
  });
});
