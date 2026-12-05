import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import type { CloudWorktreeCombineAnswer } from '@/lib/cloud/cloud-worktree-combine';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import {
  cloudWorktreeSummary,
  webCoreTestSession,
} from '@/lib/web-core/__tests__/outcome';
import {
  combineOperationRecord,
  combineResult,
  type WebCoreCombineJournal,
} from '@/lib/web-core/workspace-combine';
import { getWebCoreWorktree } from '@/lib/web-core/workspaces';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { CloudRequestError } from '../cloud-request-error';
import { webCoreCombineTransport } from '../web-core-worktree-combine';

jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/auth', () => ({}));

// Add repository's combine over the web core (CAN-6093): with a connection
// (canopy-web-core-client on), the dialog's start, read, retry and cancel go
// as core.workspace.composition.combine, core.operation.get,
// core.workspace.composition.retry and core.operation.cancel on the real
// browser connection against a test web core that answers with the web
// core's own projections (combineResult, combineOperationRecord), and each
// answer is the route's { operation, worktree }: the route's statuses, with
// a record that left the source project as committed, its destination,
// failure and revision. Only the writes carry the wake proof. No route is
// called.

const WORKTREE = '10000000-0000-4000-8000-000000000001';
const SOURCE = '20000000-0000-4000-8000-000000000002';
const ADDED = '30000000-0000-4000-8000-000000000003';
const DESTINATION = '40000000-0000-4000-8000-000000000004';
const CLIENT_ID = '50000000-0000-4000-8000-000000000005';
const OPERATION = '60000000-0000-4000-8000-000000000006';
const AT = new Date(Date.UTC(2026, 10, 12, 6));
const SESSION = webCoreTestSession(7);

const routes: string[] = [];
const proofs: { method: string; proof: string | null }[] = [];
let core: { fetch: (path: string, init?: RequestInit) => Promise<Response> };
jest.mock('@/lib/backend-api/base', () => ({
  backendApiUrl: (path: string) => `https://example.com/api${path}`,
  fetchBackendUrl: (path: string, init: RequestInit = {}) => {
    if (path.startsWith('/cloud/core/connections')) {
      const message: unknown =
        typeof init.body === 'string' ? JSON.parse(init.body) : null;
      const method =
        typeof message === 'object' && message !== null
          ? Reflect.get(message, 'method')
          : undefined;
      if (typeof method === 'string' && method in RESULTS)
        proofs.push({
          method,
          proof: new Headers(init.headers).get(CLOUD_SESSION_WAKE_HEADER),
        });
      return core.fetch(`/api${path}`, init);
    }
    routes.push(path);
    return Promise.resolve(Response.json({}, { status: 500 }));
  },
}));

let status: CloudWorktreeCombineAnswer['operation']['status'] = 'pending';
let failure: CloudWorktreeCombineAnswer['operation']['failure'] = null;
let outcome: 'cancelled' | 'requested' | 'already-terminal' = 'requested';
let worktree: CloudWorktreeSummaryDto;

/** The cloud combine's answer now, as the REST service gives it. */
function cloudAnswer(): CloudWorktreeCombineAnswer {
  return {
    operation: {
      id: OPERATION,
      status,
      phase: 'claimed',
      revision: 3,
      destination:
        status === 'committed' || status === 'completed'
          ? { projectId: DESTINATION, worktreeId: WORKTREE, created: true }
          : null,
      failure,
    },
    worktree: null,
  };
}

const JOURNAL: WebCoreCombineJournal = {
  operationId: OPERATION,
  worktreeId: WORKTREE,
  sourceWorkspaceId: SOURCE,
  expectedRevision: 2,
  status: 'pending',
  revision: 3,
  createdAt: AT,
  updatedAt: AT,
};

const record = () => combineOperationRecord(SESSION, JOURNAL, cloudAnswer());
const RESULTS: Record<string, (params: Record<string, unknown>) => unknown> = {
  'core.workspace.composition.combine': () =>
    combineResult(cloudAnswer(), JOURNAL),
  'core.workspace.composition.retry': () =>
    combineResult(cloudAnswer(), JOURNAL),
  'core.operation.get': () => ({ operation: record() }),
  'core.operation.cancel': () => ({ operation: record(), outcome }),
  'core.worktree.get': (params) =>
    getWebCoreWorktree(
      SESSION,
      { worktreeId: String(params.worktreeId) },
      {
        readListing: jest.fn(),
        readWorkspace: jest.fn(),
        listWorkspaces: jest.fn(),
        getWorktree: async () => ({
          ...worktree,
          creation: { pending: false, chat: null },
        }),
      },
    ),
};

const calls: { method: string; params: Record<string, unknown> }[] = [];
const refusals = new Map<string, CanopyErrorPayload>();
const owners: WebCoreConnection[] = [];

function open(): WebCoreConnection {
  const fake = new FakeLeaseCore();
  core = createHttpTestServer((server) => {
    fake.serve(server, {
      handlers: Object.fromEntries(
        Object.entries(RESULTS).map(([method, result]) => [
          method,
          async (params: Record<string, unknown>): Promise<unknown> => {
            calls.push({ method, params });
            const refusal = refusals.get(method);
            if (refusal) throw new CanonicalCoreError(refusal);
            return result(params);
          },
        ]),
      ),
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            ...Object.keys(RESULTS),
          ],
          events: [],
          streams: [],
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  const owner = createWebCoreConnection();
  owners.push(owner);
  return owner;
}

async function transport(
  sourceWorkspaceId = SOURCE,
): Promise<ReturnType<typeof webCoreCombineTransport>> {
  const owner = open();
  await new Promise<void>((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    });
  });
  return webCoreCombineTransport(owner, sourceWorkspaceId);
}

const signal = () => new AbortController().signal;

beforeEach(() => {
  calls.length = 0;
  routes.length = 0;
  proofs.length = 0;
  refusals.clear();
  status = 'pending';
  failure = null;
  outcome = 'requested';
  worktree = cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: SOURCE,
    revision: 5,
    lifecycleRevision: 2,
  });
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe("Add repository's combine over the web core (CAN-6093)", () => {
  it('starts under the dialog id as the key, at the aggregate revision, and answers the route body', async () => {
    const combine = await transport();
    const read = await combine.start(
      WORKTREE,
      {
        operationId: CLIENT_ID,
        selectedWorkspaceIds: [ADDED],
        expectedRevision: 2,
        worktree,
      },
      signal(),
    );
    expect(calls.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
      {
        method: 'core.workspace.composition.combine',
        params: {
          worktreeId: WORKTREE,
          addWorkspaceIds: [ADDED],
          expectedRevision: 5,
          moveChats: true,
          _meta: { idempotencyKey: CLIENT_ID },
        },
      },
      { method: 'core.operation.get', params: { operationId: OPERATION } },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
    ]);
    expect(read).toEqual({
      answer: {
        operation: {
          id: OPERATION,
          status: 'pending',
          phase: 'running',
          revision: 3,
          destination: null,
          failure: null,
        },
        worktree: expect.objectContaining({ externalId: WORKTREE }),
      },
      // shortcut limit: the operation has no Retry-After.
      retryAfterSeconds: null,
    });
    expect(proofs).toEqual([
      { method: 'core.worktree.get', proof: null },
      {
        method: 'core.workspace.composition.combine',
        proof: CLOUD_SESSION_WAKE_HEADER_VALUE,
      },
      { method: 'core.operation.get', proof: null },
      { method: 'core.worktree.get', proof: null },
    ]);
    expect(routes).toEqual([]);
  });

  it('reads a record that left the source project as committed, with its destination, then completed', async () => {
    const combine = await transport();
    status = 'committed';
    expect(
      (await combine.read(WORKTREE, OPERATION, signal())).answer.operation,
    ).toMatchObject({
      status: 'committed',
      destination: { projectId: DESTINATION, worktreeId: WORKTREE },
    });
    status = 'completed';
    expect(
      (await combine.read(WORKTREE, OPERATION, signal())).answer.operation,
    ).toMatchObject({
      status: 'completed',
      destination: { projectId: DESTINATION, worktreeId: WORKTREE },
    });
  });

  it('reads a combine waiting for the user as blocked, with its failure', async () => {
    const combine = await transport();
    status = 'blocked';
    failure = {
      code: 'cloud-worktree-combine-materialization-failed',
      retryable: true,
    };
    expect(
      (await combine.read(WORKTREE, OPERATION, signal())).answer.operation,
    ).toMatchObject({ status: 'blocked', failure });
  });

  it('retries with the wake proof under a fresh key, then reads', async () => {
    const combine = await transport();
    await combine.retry(WORKTREE, OPERATION, signal());
    expect(calls.map(({ method }) => method)).toEqual([
      'core.workspace.composition.retry',
      'core.operation.get',
      'core.worktree.get',
    ]);
    expect(calls[0]?.params).toEqual({
      operationId: OPERATION,
      _meta: { idempotencyKey: expect.any(String) },
    });
    expect(proofs[0]?.proof).toBe(CLOUD_SESSION_WAKE_HEADER_VALUE);
  });

  it("cancels at the record's revision with the wake proof, and a requested cancel reads as cancelling", async () => {
    const combine = await transport();
    const read = await combine.cancel(WORKTREE, OPERATION, 3, signal());
    expect(calls[0]).toEqual({
      method: 'core.operation.cancel',
      params: {
        operationId: OPERATION,
        reason: 'Cancelled from Add repository.',
        expectedRevision: 4,
      },
    });
    expect(proofs[0]?.proof).toBe(CLOUD_SESSION_WAKE_HEADER_VALUE);
    expect(read.answer.operation.status).toBe('cancelling');
    status = 'cancelled';
    outcome = 'cancelled';
    expect(
      (await combine.cancel(WORKTREE, OPERATION, 3, signal())).answer.operation
        .status,
    ).toBe('cancelled');
  });

  it("fences the start at the worktree's current aggregate revision while its lifecycle revision holds, as the route fences", async () => {
    const combine = await transport();
    const known = worktree;
    // Setup or a first message moved only the aggregate revision.
    worktree = { ...worktree, revision: 9 };
    await combine.start(
      WORKTREE,
      {
        operationId: CLIENT_ID,
        selectedWorkspaceIds: [ADDED],
        expectedRevision: 2,
        worktree: known,
      },
      signal(),
    );
    expect(
      calls.find(
        ({ method }) => method === 'core.workspace.composition.combine',
      )?.params.expectedRevision,
    ).toBe(9);
    // A moved lifecycle (also the combine's own claim, before a replay of
    // its key) is sent at the revision the dialog read: the web core
    // replays a known key and refuses anything else as the route does.
    calls.length = 0;
    worktree = { ...worktree, lifecycleRevision: 3 };
    await combine.start(
      WORKTREE,
      {
        operationId: CLIENT_ID,
        selectedWorkspaceIds: [ADDED],
        expectedRevision: 2,
        worktree: known,
      },
      signal(),
    );
    expect(
      calls.find(
        ({ method }) => method === 'core.workspace.composition.combine',
      )?.params,
    ).toMatchObject({
      expectedRevision: 5,
      _meta: { idempotencyKey: CLIENT_ID },
    });
    refusals.set('core.workspace.composition.combine', {
      kind: 'conflict',
      message: 'The worktree changed.',
      details: { cloudCode: 'cloud-worktree-changed' },
      retry: { kind: 'never' },
    });
    const error = await combine
      .start(
        WORKTREE,
        {
          operationId: CLIENT_ID,
          selectedWorkspaceIds: [ADDED],
          expectedRevision: 2,
          worktree: known,
        },
        signal(),
      )
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 409,
      code: 'cloud-worktree-changed',
    });
  });

  it("answers a committed saved combine at the worktree's project, even from a record read before the commit", async () => {
    const combine = await transport();
    // The record is still the source's; the worktree read after it moved.
    worktree = {
      ...worktree,
      workspaceId: DESTINATION,
      activeCombine: { id: OPERATION, status: 'committed' },
    };
    expect(
      (await combine.read(WORKTREE, OPERATION, signal())).answer.operation,
    ).toMatchObject({
      status: 'committed',
      destination: { projectId: DESTINATION, worktreeId: WORKTREE },
    });
  });

  it("reads the worktree's saved combine status, so a dialog opened in the destination after the commit lands, and a cancelling one says so", async () => {
    const combine = await transport(DESTINATION);
    status = 'committed';
    worktree = {
      ...worktree,
      workspaceId: DESTINATION,
      activeCombine: { id: OPERATION, status: 'committed' },
    };
    expect(
      (await combine.read(WORKTREE, OPERATION, signal())).answer.operation,
    ).toMatchObject({
      status: 'committed',
      destination: { projectId: DESTINATION, worktreeId: WORKTREE },
    });
    status = 'cancelling';
    worktree = {
      ...worktree,
      workspaceId: SOURCE,
      activeCombine: { id: OPERATION, status: 'cancelling' },
    };
    expect(
      (await combine.read(WORKTREE, OPERATION, signal())).answer.operation
        .status,
    ).toBe('cancelling');
  });

  it('rereads a cancel that lost the race with the commit, and answers the committed combine', async () => {
    const combine = await transport();
    status = 'committed';
    refusals.set('core.operation.cancel', {
      kind: 'failed_precondition',
      message: 'The combine committed.',
      code: 'core.operation.invalidState',
      retry: { kind: 'never' },
    });
    const read = await combine.cancel(WORKTREE, OPERATION, 3, signal());
    expect(calls.map(({ method }) => method)).toEqual([
      'core.operation.cancel',
      'core.operation.get',
      'core.worktree.get',
    ]);
    expect(read.answer.operation).toMatchObject({
      status: 'committed',
      destination: { projectId: DESTINATION, worktreeId: WORKTREE },
    });
  });

  it.each([
    ['capability_unavailable', 'cloud-worktree-combine-disabled', 403],
    ['failed_precondition', 'cloud-worktree-combine-busy', 409],
  ] as const)(
    'refuses a start %s %s as the route answered it, %i',
    async (kind, cloudCode, httpStatus) => {
      refusals.set('core.workspace.composition.combine', {
        kind,
        message: 'Refused.',
        details: { cloudCode },
        retry: { kind: 'never' },
      });
      const combine = await transport();
      const error = await combine
        .start(
          WORKTREE,
          {
            operationId: CLIENT_ID,
            selectedWorkspaceIds: [ADDED],
            expectedRevision: 2,
            worktree,
          },
          signal(),
        )
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CloudRequestError);
      expect(error).toMatchObject({ status: httpStatus, code: cloudCode });
    },
  );
});
