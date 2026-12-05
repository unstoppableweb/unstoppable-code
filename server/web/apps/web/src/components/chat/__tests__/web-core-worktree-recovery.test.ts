import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import type { CloudChatSummary } from '@/lib/cloud/cloud-service';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import {
  cloudWorktreeSummary,
  webCoreTestSession,
} from '@/lib/web-core/__tests__/outcome';
import { getWebCoreWorktree } from '@/lib/web-core/workspaces';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { CloudRequestError } from '../cloud-request-error';
import { requestCloudRepositoryRetry } from '../cloud-repository-requests';
import { continueArchive } from '../cloud-worktree-lifecycle-requests';
import {
  requestArchivedWorktreeDelete,
  requestWorktreeLifecycle,
  requestWorktreeRead,
  requestWorktreeRecover,
  requestWorktreeRetry,
  WORKTREE_RETRY_ATTEMPT_MS,
} from '../web-core-requests';

// The browser's cloud worktree recovery, retries and archive lifecycle
// (CAN-6110): with a web core connection (canopy-web-core-client on) each
// goes over core.worktree.recover, .retry, .archive's lifecycle params,
// .delete, core.workspace.repository.retry and core.worktree.get on the real
// browser connection (its default fetch) against a test web core, answering
// what its route answers, and only a waking call's request carries the wake
// proof; without one, over its /api/cloud route, byte for byte as before.

const WORKTREE = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const CHAT = '33333333-3333-4333-8333-333333333333';
const KEY = '44444444-4444-4444-8444-444444444444';

const REPOSITORY = {
  provider: 'github',
  host: 'github.com',
  ownerLogin: 'acme',
  repoName: 'app',
  fullName: 'acme/app',
  providerRepoId: '1001',
  htmlUrl: 'https://github.com/acme/app',
  cloneUrl: 'https://github.com/acme/app.git',
  visibility: 'private',
  defaultBranch: 'main',
  verifiedAt: '2026-11-01T00:00:00.000Z',
  installationId: '42',
  subdirectoryName: 'app',
  provisioning: { state: 'PENDING', retryable: false, errorCode: null },
  manifest: { commitSha: 'a'.repeat(40), present: false, hash: null },
  coreSandboxTemplateId: null,
  templateRevision: 0,
  warnings: [],
};
const COMMAND_RESULT = {
  worktreeId: WORKTREE,
  workspaceId: PROJECT,
  name: 'feature',
  state: 'ready',
  revision: 8,
  baseBranch: 'main',
  branch: 'feature',
  createdAt: '2026-11-01T00:00:00.000Z',
};

let worktree: CloudWorktreeSummaryDto;
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

// The route calls, and the wake proof on each operation's connection POST.
const routes: {
  path: string;
  method: string;
  headers?: unknown;
  body?: string;
}[] = [];
const proofs: { method: unknown; proof: string | null }[] = [];
let core: { fetch: (path: string, init?: RequestInit) => Promise<Response> };
let connectionDown = false;
jest.mock('@/lib/backend-api/base', () => ({
  backendApiUrl: (path: string) => `https://example.com/api${path}`,
  fetchBackendUrl: (path: string, init: RequestInit = {}) => {
    if (path.startsWith('/cloud/core/connections')) {
      if (connectionDown) return Promise.reject(new TypeError('offline'));
      // One JSON-RPC message per POST: the binding never batches.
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
    const { method = 'GET', headers, body } = init;
    routes.push({
      path,
      method,
      ...(headers === undefined ? {} : { headers }),
      ...(typeof body === 'string' ? { body } : {}),
    });
    const answer: unknown = path.endsWith('/repository/retry')
      ? { repository: REPOSITORY }
      : path.endsWith('/retry')
        ? { pending: true, worktree: json(worktree), chat: null }
        : { worktree: json(worktree), pending: method === 'POST' };
    return Promise.resolve(
      Response.json(answer, {
        status: method === 'POST' ? 202 : 200,
        headers: method === 'POST' ? { 'Retry-After': '2' } : {},
      }),
    );
  },
}));

const calls: { method: string; params: Record<string, unknown> }[] = [];
const refusals = new Map<string, CanopyErrorPayload>();
const owners: WebCoreConnection[] = [];

const CHAT_SUMMARY: CloudChatSummary = {
  externalId: CHAT,
  title: 'First task',
  taskChatExternalId: null,
  modelDefinitionId: null,
  thinkingLevel: null,
  coreAgentSessionId: 'session-1',
  createdAtMs: 1,
};
let creation: { pending: boolean; chat: CloudChatSummary | null } = {
  pending: false,
  chat: CHAT_SUMMARY,
};

const RESULTS: Record<string, (params: Record<string, unknown>) => unknown> = {
  // The web core's own projection, so the browser maps it back exactly.
  'core.worktree.get': (params) =>
    getWebCoreWorktree(
      webCoreTestSession(1),
      { worktreeId: String(params.worktreeId) },
      {
        readListing: jest.fn(),
        readWorkspace: jest.fn(),
        listWorkspaces: jest.fn(),
        getWorktree: async () => ({ ...worktree, creation }),
      },
    ),
  'core.worktree.recover': () => ({
    worktree: json(worktree),
    pending: true,
    verification: 'deferred',
    retryAfterMs: 2000,
  }),
  'core.worktree.retry': () => ({
    pending: false,
    worktree: json(worktree),
    chat: { externalId: CHAT },
  }),
  'core.workspace.repository.retry': () => ({
    repository: REPOSITORY,
    retryAfterMs: 2000,
  }),
  'core.worktree.archive': () => ({
    ...COMMAND_RESULT,
    pending: true,
    retryAfterMs: 2000,
    archive: null,
  }),
  'core.worktree.delete': () => ({
    operationId: 'op-1',
    kind: 'core.worktree.delete',
    status: 'completed',
  }),
};

function open(): WebCoreConnection {
  const fake = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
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
  core = http;
  // The default fetch and definitions: what the browser connection sends.
  const owner = createWebCoreConnection();
  owners.push(owner);
  return owner;
}

function reach(owner: WebCoreConnection, state: string): Promise<void> {
  return new Promise((resolve) => {
    if (owner.getSnapshot().state === state) return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== state) return;
      stop();
      resolve();
    });
  });
}

async function online(): Promise<WebCoreConnection> {
  const owner = open();
  await reach(owner, 'online');
  return owner;
}

function refuse(
  method: string,
  kind: CanopyErrorPayload['kind'],
  extra: Partial<CanopyErrorPayload> = {},
): void {
  refusals.set(method, {
    kind,
    message: `refused ${kind}`,
    retry: { kind: 'never' },
    ...extra,
  });
}

const sent = () => calls.map(({ method, params }) => ({ method, params }));

beforeEach(() => {
  calls.length = 0;
  routes.length = 0;
  proofs.length = 0;
  refusals.clear();
  connectionDown = false;
  creation = { pending: false, chat: CHAT_SUMMARY };
  worktree = cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: PROJECT,
    revision: 7,
    lifecycleRevision: 3,
    state: 'ARCHIVING',
    archive: { attempt: 4, step: 'CHECKPOINTING', block: null },
  });
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('cloud worktree recovery over the web core (CAN-6110)', () => {
  it('recovers each action over core.worktree.recover, answering the route body and its Retry-After', async () => {
    const webCore = await online();
    await expect(
      requestWorktreeRecover(webCore, WORKTREE, {
        source: 'pushed-branch',
        expectedRevision: 3,
        branchName: 'feature',
      }),
    ).resolves.toEqual({
      body: {
        worktree: json(worktree),
        pending: true,
        verification: 'deferred',
      },
      retryAfterSeconds: 2,
    });
    await requestWorktreeRecover(webCore, WORKTREE, {
      choice: 'cancel',
      expectedRevision: 3,
    });
    await requestWorktreeRecover(webCore, WORKTREE, {
      verify: true,
      wake: true,
    });
    expect(sent()).toEqual([
      {
        method: 'core.worktree.recover',
        params: {
          worktreeId: WORKTREE,
          source: 'pushed-branch',
          expectedRevision: 3,
          branchName: 'feature',
        },
      },
      {
        method: 'core.worktree.recover',
        params: { worktreeId: WORKTREE, choice: 'cancel', expectedRevision: 3 },
      },
      {
        method: 'core.worktree.recover',
        params: { worktreeId: WORKTREE, verify: true, wake: true },
      },
    ]);
    // Only the waking verify's request carries the same-origin proof.
    expect(proofs).toEqual([
      { method: 'core.worktree.recover', proof: null },
      { method: 'core.worktree.recover', proof: null },
      {
        method: 'core.worktree.recover',
        proof: CLOUD_SESSION_WAKE_HEADER_VALUE,
      },
    ]);
    expect(routes).toEqual([]);
  });

  it("refuses with the route's code, recovery and status", async () => {
    const webCore = await online();
    refuse('core.worktree.recover', 'failed_precondition', {
      message: 'Recovery is already running.',
      details: {
        reason: 'cloud_refused',
        cloudCode: 'cloud-worktree-recovery-needed',
        recovery: 'rebuild',
      },
    });
    const refused = requestWorktreeRecover(webCore, WORKTREE, {
      source: 'base',
      expectedRevision: 3,
    });
    await expect(refused).rejects.toBeInstanceOf(CloudRequestError);
    await expect(refused).rejects.toMatchObject({
      status: 409,
      code: 'cloud-worktree-recovery-needed',
      details: { recovery: 'rebuild' },
    });
    refuse('core.worktree.recover', 'permission_denied', {
      details: { reason: 'wake_proof_required' },
    });
    await expect(
      requestWorktreeRecover(webCore, WORKTREE, { verify: true, wake: true }),
    ).rejects.toMatchObject({ status: 403 });
    expect(routes).toEqual([]);
  });

  it('retries a worktree under the caller’s key, answering the route body', async () => {
    const webCore = await online();
    await expect(requestWorktreeRetry(webCore, WORKTREE, KEY)).resolves.toEqual(
      {
        body: {
          pending: false,
          worktree: json(worktree),
          chat: { externalId: CHAT },
        },
        retryAfterSeconds: null,
      },
    );
    // A pending answer is re-asked with the same key.
    refuse('core.worktree.retry', 'unavailable', {
      details: {
        reason: 'cloud_refused',
        cloudCode: 'cloud-worktree-provisioning-in-progress',
      },
      retry: { kind: 'same_idempotency_key', delayMs: 2000 },
    });
    await expect(
      requestWorktreeRetry(webCore, WORKTREE, KEY),
    ).rejects.toMatchObject({
      status: 503,
      code: 'cloud-worktree-provisioning-in-progress',
      retryAfterSeconds: 2,
    });
    expect(sent()).toEqual([
      {
        method: 'core.worktree.retry',
        params: { worktreeId: WORKTREE, _meta: { idempotencyKey: KEY } },
      },
      {
        method: 'core.worktree.retry',
        params: { worktreeId: WORKTREE, _meta: { idempotencyKey: KEY } },
      },
    ]);
    expect(routes).toEqual([]);
  });

  describe('a worktree retry the web core never answers', () => {
    // A followed create asks again until its own deadline, so one attempt
    // that never settles must not hold the follow forever.
    const hanging: WebCoreConnection = {
      getSnapshot: () => ({
        state: 'online',
        authorityId: 'web-core-authority',
        generation: 1,
        error: null,
      }),
      subscribe: () => () => undefined,
      signal: new AbortController().signal,
      close: () => Promise.resolve(),
      invoker: {
        request: () => new Promise(() => undefined),
        openStream: () => Promise.reject(new Error('no streams')),
      },
    };
    afterEach(() => jest.useRealTimers());

    it('settles once the caller aborts it', async () => {
      const controller = new AbortController();
      const retry = requestWorktreeRetry(
        hanging,
        WORKTREE,
        KEY,
        controller.signal,
      );
      controller.abort();
      await expect(retry).rejects.toBeDefined();
    });

    it('settles on its own at the attempt deadline, as a failure the follow asks again after', async () => {
      jest.useFakeTimers();
      const retry = requestWorktreeRetry(hanging, WORKTREE, KEY);
      const settled = retry.then(
        () => 'answered',
        (error: unknown) =>
          error instanceof CloudRequestError ? 'typed' : 'transient',
      );
      await jest.advanceTimersByTimeAsync(WORKTREE_RETRY_ATTEMPT_MS);
      await expect(settled).resolves.toBe('transient');
    });
  });

  it('retries a repository under a fresh key, reading a refusal as the route’s typed one', async () => {
    const webCore = await online();
    await expect(
      requestCloudRepositoryRetry(PROJECT, undefined, webCore),
    ).resolves.toEqual({ repository: REPOSITORY, retryAfterSeconds: 2 });
    expect(sent()).toEqual([
      {
        method: 'core.workspace.repository.retry',
        params: {
          workspaceId: PROJECT,
          _meta: { idempotencyKey: expect.any(String) },
        },
      },
    ]);
    refuse('core.workspace.repository.retry', 'failed_precondition', {
      message: 'Setup is still running.',
      details: {
        reason: 'cloud_refused',
        cloudCode: 'repository-provisioning-in-progress',
        workspaceId: PROJECT,
      },
    });
    const refused = requestCloudRepositoryRetry(PROJECT, undefined, webCore);
    await expect(refused).rejects.toBeInstanceOf(CloudRequestError);
    await expect(refused).rejects.toMatchObject({
      code: 'repository-provisioning-in-progress',
    });
    expect(routes).toEqual([]);
  });
});

describe('cloud worktree archive lifecycle over the web core (CAN-6110)', () => {
  it('answers a choice, a cancel and a continue at the aggregate revision with the worktree read after', async () => {
    const webCore = await online();
    await expect(
      requestWorktreeLifecycle(webCore, worktree, {
        choice: 'wake',
        expectedArchiveAttempt: 4,
      }),
    ).resolves.toEqual({
      body: { worktree: json(worktree), pending: true },
      retryAfterSeconds: 2,
    });
    await requestWorktreeLifecycle(webCore, worktree, {
      state: 'archived',
      expectedRevision: 3,
      cancelProvisioning: true,
    });
    await requestWorktreeLifecycle(webCore, worktree, {
      state: 'archived',
      expectedRevision: 3,
      wake: true,
    });
    await expect(
      continueArchive(
        worktree,
        new AbortController().signal,
        (...args) => requestWorktreeLifecycle(webCore, ...args),
        (...args) => requestWorktreeRead(webCore, ...args),
      ),
    ).resolves.toEqual({
      kind: 'read',
      worktree: json(worktree),
      retryAfterMs: 2000,
    });
    // Each change is read back over core.worktree.get.
    expect(sent()).toEqual([
      {
        method: 'core.worktree.archive',
        params: {
          worktreeId: WORKTREE,
          expectedRevision: 7,
          archived: true,
          choice: 'wake',
          expectedArchiveAttempt: 4,
        },
      },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
      // An archive first reads the revision it is fenced by.
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
      {
        method: 'core.worktree.archive',
        params: {
          worktreeId: WORKTREE,
          expectedRevision: 7,
          archived: true,
          cancelProvisioning: true,
        },
      },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
      {
        method: 'core.worktree.archive',
        params: {
          worktreeId: WORKTREE,
          expectedRevision: 7,
          archived: true,
          wake: true,
        },
      },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
      {
        method: 'core.worktree.archive',
        params: {
          worktreeId: WORKTREE,
          expectedRevision: 7,
          archived: true,
          continueArchive: true,
          expectedArchiveAttempt: 4,
        },
      },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
    ]);
    // Only the wake choice and the waking archive carry the proof.
    const archive = (proof: string | null) => ({
      method: 'core.worktree.archive',
      proof,
    });
    expect(
      proofs.filter(({ method }) => method === 'core.worktree.archive'),
    ).toEqual([
      archive(CLOUD_SESSION_WAKE_HEADER_VALUE),
      archive(null),
      archive(CLOUD_SESSION_WAKE_HEADER_VALUE),
      archive(null),
    ]);
    // No /api/cloud call with the flag on.
    expect(routes).toEqual([]);
  });

  it("reads a stale revision as the route's cloud-worktree-changed, which a continue reads past", async () => {
    const webCore = await online();
    refuse('core.worktree.archive', 'conflict', {
      code: 'core.worktree.revisionConflict',
      retry: { kind: 'after_refresh', resource: 'core.worktree' },
    });
    await expect(
      requestWorktreeLifecycle(webCore, worktree, {
        choice: 'retry',
        expectedArchiveAttempt: 4,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'cloud-worktree-changed' });
    // A 409 on a continue is reconciled by one read, over the web core too.
    calls.length = 0;
    await expect(
      continueArchive(
        worktree,
        new AbortController().signal,
        (...args) => requestWorktreeLifecycle(webCore, ...args),
        (...args) => requestWorktreeRead(webCore, ...args),
      ),
    ).resolves.toEqual({ kind: 'read', worktree: json(worktree) });
    expect(sent().map(({ method }) => method)).toEqual([
      'core.worktree.archive',
      'core.worktree.get',
    ]);
    expect(routes).toEqual([]);
  });

  it("reads a worktree's creation over core.worktree.get as the GET route's JSON", async () => {
    const webCore = await online();
    await expect(requestWorktreeRead(webCore, WORKTREE)).resolves.toEqual({
      worktree: json(worktree),
      creation: { pending: false, chat: CHAT_SUMMARY },
    });
    creation = { pending: true, chat: null };
    worktree = cloudWorktreeSummary({
      externalId: WORKTREE,
      workspaceId: PROJECT,
      state: 'CREATING',
      label: 'Renamed',
      lastActivityAtMs: Date.UTC(2026, 10, 2, 3, 4, 5, 678),
      setup: null,
      firstMessage: null,
    });
    await expect(
      requestWorktreeRead(webCore, WORKTREE, new AbortController().signal),
    ).resolves.toEqual({
      worktree: json(worktree),
      creation: { pending: true, chat: null },
    });
    expect(sent()).toEqual([
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
    ]);
    refuse('core.worktree.get', 'not_found', {
      code: 'core.worktree.notFound',
    });
    await expect(requestWorktreeRead(webCore, WORKTREE)).rejects.toMatchObject({
      status: 404,
    });
    expect(routes).toEqual([]);
  });

  it('deletes an archived worktree over core.worktree.delete at its revision', async () => {
    const webCore = await online();
    const archived = { ...worktree, lifecycle: 'archived' as const };
    await expect(
      requestArchivedWorktreeDelete(webCore, archived),
    ).resolves.toEqual({
      body: { worktree: json(worktree) },
      retryAfterSeconds: null,
    });
    expect(sent()).toEqual([
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
      {
        method: 'core.worktree.delete',
        params: {
          worktreeId: WORKTREE,
          expectedRevision: 7,
          _meta: { idempotencyKey: expect.any(String) },
        },
      },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
    ]);
    expect(routes).toEqual([]);
  });

  it('fences an archive or delete by the current revision while the lifecycle revision holds, as the routes do', async () => {
    const webCore = await online();
    // The page's row predates a setup or first-message write, which moves
    // the aggregate revision (7 now) but not the lifecycle one.
    const row = { ...worktree, revision: 5 };
    const archive = {
      state: 'archived',
      expectedRevision: 3,
      cancelProvisioning: true,
    } as const;
    await requestWorktreeLifecycle(webCore, row, archive);
    await requestArchivedWorktreeDelete(webCore, {
      ...row,
      lifecycle: 'archived',
    });
    expect(
      sent().filter(({ method }) => method !== 'core.worktree.get'),
    ).toEqual([
      {
        method: 'core.worktree.archive',
        params: {
          worktreeId: WORKTREE,
          expectedRevision: 7,
          archived: true,
          cancelProvisioning: true,
        },
      },
      {
        method: 'core.worktree.delete',
        params: {
          worktreeId: WORKTREE,
          expectedRevision: 7,
          _meta: { idempotencyKey: expect.any(String) },
        },
      },
    ]);
    // A lifecycle change since is the route's stale revision: refused, and
    // nothing written.
    calls.length = 0;
    const moved = { ...row, lifecycleRevision: 2 };
    const changed = { status: 409, code: 'cloud-worktree-changed' };
    await expect(
      requestWorktreeLifecycle(webCore, moved, archive),
    ).rejects.toMatchObject(changed);
    await expect(
      requestArchivedWorktreeDelete(webCore, {
        ...moved,
        lifecycle: 'archived',
      }),
    ).rejects.toMatchObject(changed);
    expect(sent().map(({ method }) => method)).toEqual([
      'core.worktree.get',
      'core.worktree.get',
    ]);
    expect(routes).toEqual([]);
  });

  it('fails unavailable while offline, calling neither the core nor a route', async () => {
    connectionDown = true;
    const owner = open();
    await reach(owner, 'offline');
    await expect(
      requestWorktreeRecover(owner, WORKTREE, { verify: true }),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      requestWorktreeRetry(owner, WORKTREE, KEY),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      requestWorktreeLifecycle(owner, worktree, {
        choice: 'cancel',
        expectedArchiveAttempt: 4,
      }),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      requestCloudRepositoryRetry(PROJECT, undefined, owner),
    ).rejects.toMatchObject({ status: 503 });
    expect(calls).toEqual([]);
    expect(routes).toEqual([]);
  });

  it('keeps every call on its route, unchanged, without a connection', async () => {
    const signal = new AbortController().signal;
    await requestWorktreeRecover(null, WORKTREE, {
      source: 'checkpoint',
      expectedRevision: 3,
    });
    await requestWorktreeRecover(null, WORKTREE, { verify: true, wake: true });
    await expect(requestWorktreeRetry(null, WORKTREE, KEY)).resolves.toEqual({
      body: { pending: true, worktree: json(worktree), chat: null },
      retryAfterSeconds: 2,
    });
    await requestWorktreeRetry(null, WORKTREE, KEY, signal);
    await requestCloudRepositoryRetry(PROJECT);
    await requestWorktreeLifecycle(null, worktree, {
      choice: 'wake',
      expectedArchiveAttempt: 4,
    });
    await requestWorktreeLifecycle(null, worktree, {
      choice: 'discard',
      expectedArchiveAttempt: 4,
    });
    await continueArchive(worktree, signal);
    await requestArchivedWorktreeDelete(null, {
      ...worktree,
      lifecycle: 'archived',
    });
    await requestWorktreeRead(null, WORKTREE, signal);
    const T = `/cloud/worktrees/${WORKTREE}`;
    const JSON_HEADERS = { 'Content-Type': 'application/json' };
    const WAKE_HEADERS = {
      ...JSON_HEADERS,
      [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
    };
    expect(routes).toEqual([
      {
        path: `${T}/recover`,
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{"source":"checkpoint","expectedRevision":3}',
      },
      {
        path: `${T}/recover`,
        method: 'POST',
        headers: WAKE_HEADERS,
        body: '{"verify":true,"wake":true}',
      },
      { path: `${T}/retry`, method: 'POST' },
      { path: `${T}/retry`, method: 'POST' },
      { path: `/cloud/workspaces/${PROJECT}/repository/retry`, method: 'POST' },
      {
        path: `${T}/lifecycle`,
        method: 'POST',
        headers: WAKE_HEADERS,
        body: '{"choice":"wake","expectedArchiveAttempt":4}',
      },
      {
        path: `${T}/lifecycle`,
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{"choice":"discard","expectedArchiveAttempt":4}',
      },
      {
        path: `${T}/lifecycle`,
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{"continueArchive":true,"expectedArchiveAttempt":4,"expectedRevision":3}',
      },
      {
        path: `${T}/lifecycle`,
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{"state":"deleted","expectedRevision":3}',
      },
      { path: T, method: 'GET' },
    ]);
    expect(calls).toEqual([]);
  });
});
