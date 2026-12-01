// Cloud worktree recovery and provisioning retries over the web core
// (CAN-6110): `core.worktree.recover`, `core.worktree.retry` and
// `core.workspace.repository.retry` answer what
// `POST /api/cloud/worktrees/[id]/{recover,retry}` and
// `POST /api/cloud/workspaces/[id]/repository/retry` answer,
// `core.worktree.archive`'s lifecycle params what
// `POST /api/cloud/worktrees/[id]/lifecycle` answers, and
// `core.worktree.get`'s `creation` what `GET /api/cloud/worktrees/[id]`
// answers, from the same services, faked at their edges: each case runs the
// route and the operation against one fake and compares their answers and
// service calls.
// The chat rows a worktree read looks up: none.
const mockPrisma = {
  cloudChat: { findMany: async () => [], findUnique: async () => null },
};
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return mockPrisma;
  },
}));
// The manifest's other domains load these; nothing here reaches them.
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
// The cloud surface gate every `/api/cloud` route passes first: open.
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => true,
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  isCloudAgentsEnabledForBrowserUser: async () => true,
  resolveCloudSurface: async () => 'available',
}));
const mockUser = { id: 7, isAnonymous: false };
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: mockUser }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
const mockCloudGit = { on: true };
jest.mock('@/lib/cloud/cloud-git-enabled', () => ({
  isCloudGitEnabled: () => mockCloudGit.on,
}));
const mockRecover = jest.fn();
const mockLifecycle = jest.fn();
jest.mock('@/lib/cloud/cloud-worktree-lifecycle-actions', () => ({
  applyCloudWorktreeRecoverAction: (...args: unknown[]) => mockRecover(...args),
  applyCloudWorktreeLifecycleAction: (...args: unknown[]) =>
    mockLifecycle(...args),
}));
const mockRetry = jest.fn();
const mockArchive = jest.fn();
const mockCreation = jest.fn();
jest.mock('@/lib/cloud/cloud-worktrees', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-worktrees'),
  retryCloudWorktreeProvisioning: (...args: unknown[]) => mockRetry(...args),
  archiveCloudWorktree: (...args: unknown[]) => mockArchive(...args),
  getCloudWorktreeCreation: (...args: unknown[]) => mockCreation(...args),
}));
// The worktree row the archive reads before and after its change.
const mockReadRow = jest.fn();
const mockRow: { summary: unknown } = { summary: null };
jest.mock('@/lib/cloud/cloud-worktree-store', () => ({
  readOwnedWorktreeRow: (...args: unknown[]) => mockReadRow(...args),
}));
jest.mock('@/lib/cloud/cloud-worktree-projection', () => ({
  toCloudWorktreeSummaryDto: () => mockRow.summary,
  toCloudWorktreeDto: (_row: unknown, _workspace: unknown, chatIds: unknown) =>
    Object.assign({}, mockRow.summary, { chatIds }),
}));
const mockRepositoryRetry = jest.fn();
jest.mock('@/lib/cloud/cloud-repositories', () => ({
  CLOUD_REPOSITORY_RETRY_AFTER_SECONDS: 2,
  retryWorkspaceRepositoryProvisioning: (...args: unknown[]) =>
    mockRepositoryRetry(...args),
}));
// Replays a stored outcome per key and refuses a key reused with other
// params, as the real store does; a failed call stores nothing.
const mockStored = new Map<string, { params: string; outcome: unknown }>();
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    operation: { name: string },
    key: string,
    params: { _meta?: unknown },
    run: () => Promise<unknown>,
  ) => {
    const digest = JSON.stringify({ ...params, _meta: undefined });
    const slot = `${operation.name}:${key}`;
    const stored = mockStored.get(slot);
    if (stored !== undefined) {
      if (stored.params !== digest) {
        const { refuse } = jest.requireActual('@/lib/web-core/operations');
        throw refuse('invalid_argument', 'The key was reused.');
      }
      return stored.outcome;
    }
    const outcome = await run();
    mockStored.set(slot, { params: digest, outcome });
    return outcome;
  },
}));

import {
  CANOPY_INSTRUCTION_DEFINITIONS,
  CORE_CLOUD_RECOVERY_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import { POST as lifecycleRoute } from '@/app/api/cloud/worktrees/[worktreeId]/lifecycle/route';
import { POST as recoverRoute } from '@/app/api/cloud/worktrees/[worktreeId]/recover/route';
import { GET as worktreeRoute } from '@/app/api/cloud/worktrees/[worktreeId]/route';
import { POST as retryRoute } from '@/app/api/cloud/worktrees/[worktreeId]/retry/route';
import { POST as repositoryRetryRoute } from '@/app/api/cloud/workspaces/[workspaceId]/repository/retry/route';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { CloudRepositoryError } from '@/lib/cloud/cloud-repository-errors';
import { CloudRepositoryWorkspaceError } from '@/lib/cloud/cloud-repository-workspace-error';
import { CloudModelLockedError } from '@/lib/cloud/model-library-error';
import type { CloudChatSummary } from '@/lib/cloud/cloud-service';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import {
  WEB_CORE_HANDLERS,
  webCoreUnavailableOperations,
} from '@/lib/web-core/manifest';
import { cloudWorktreeSummary, outcome, webCoreTestSession } from './outcome';

const WORKTREE = '00000000-0000-4000-8000-0000000000b1';
const WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
const RECOVERY_DEFS = CORE_CLOUD_RECOVERY_INSTRUCTION_DEFINITIONS;
const METHODS = Object.keys(RECOVERY_DEFS);
const DEFS = {
  ...RECOVERY_DEFS,
  'core.worktree.archive':
    CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.archive'],
  'core.worktree.get': CORE_QUERY_DEFINITIONS['core.worktree.get'],
};
type Method = keyof typeof DEFS;

const wakeHeaders = {
  [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
};

/** Calls `method` as user 7; an answer must read against its schema. */
async function call(
  method: Method,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const handler = WEB_CORE_HANDLERS[method];
  if (handler === undefined) throw new Error(`${method} is not served`);
  const session = {
    ...webCoreTestSession(7),
    request: new Request('https://canopy.test', { headers }),
  };
  const answer = await outcome(handler.handle({ session, params }));
  if (answer.ok) DEFS[method].result.parse(answer.result);
  else DEFS[method].error.parse(answer.error);
  return answer;
}

/** A REST POST's status, `Retry-After` and JSON body. */
async function rest(
  route: (request: Request, context: never) => Promise<Response>,
  params: Record<string, string>,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; retryAfter: string | null; body: unknown }> {
  const response = await route(
    new Request('https://canopy.test/api/cloud', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve(params) } as never,
  );
  return {
    status: response.status,
    retryAfter: response.headers.get('Retry-After'),
    body: await response.json(),
  };
}

type Rest = Awaited<ReturnType<typeof rest>>;
type Answer = Awaited<ReturnType<typeof call>>;

/** A 200 is the route's body; a 202 the same body with its `Retry-After`. */
function expectSameAnswer(route: Rest, answer: Answer): void {
  expect([200, 202]).toContain(route.status);
  expect(answer).toEqual({
    ok: true,
    result:
      route.status === 202
        ? {
            ...(route.body as object),
            retryAfterMs: Number(route.retryAfter) * 1000,
          }
        : route.body,
  });
}

const KINDS: Record<number, string> = {
  400: 'invalid_argument',
  402: 'resource_exhausted',
  403: 'permission_denied',
  404: 'not_found',
  409: 'failed_precondition',
  429: 'resource_exhausted',
  502: 'unavailable',
  503: 'unavailable',
};

/** The route's status as the refusal's kind, its error code in the details. */
function expectSameRefusal(route: Rest, answer: Answer, keyed: boolean): void {
  expect(answer.ok).toBe(false);
  if (answer.ok) return;
  expect(answer.error.kind).toBe(KINDS[route.status]);
  const body = route.body as Record<string, unknown>;
  const error = body.error;
  const cloudCode =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : body.code;
  if (cloudCode !== undefined)
    expect(answer.error.details).toMatchObject({ cloudCode });
  // The route's allowlisted details sit beside the code, not in a wrapper.
  const details =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'details')
      : undefined;
  if (details !== undefined)
    expect(answer.error.details).toMatchObject(details);
  expect(answer.error.details).not.toHaveProperty('cloudDetails');
  const recovery =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'recovery')
      : undefined;
  if (recovery !== undefined)
    expect(answer.error.details).toMatchObject({ recovery });
  expect(answer.error.retry).toEqual(
    route.retryAfter === null && route.status < 500
      ? { kind: 'never' }
      : {
          kind: keyed ? 'same_idempotency_key' : 'same_request',
          ...(route.retryAfter === null
            ? {}
            : { delayMs: Number(route.retryAfter) * 1000 }),
        },
  );
}

const worktreeDto = (state: string) => ({
  externalId: WORKTREE,
  state,
  lifecycleRevision: 3,
  recovery: null,
});

/** Retained setup output past a plain JSON value's 32 KiB (the cloud keeps 128,000 characters). */
const LONG_LOG = 'x'.repeat(100_000);
const withLongSetupLog = (state: string) => ({
  ...worktreeDto(state),
  setup: { status: 'failed', output: LONG_LOG },
});

beforeEach(() => {
  mockCloudGit.on = true;
  mockStored.clear();
  mockRecover.mockReset();
  mockRetry.mockReset();
  mockRepositoryRetry.mockReset();
  mockLifecycle.mockReset();
  mockArchive.mockReset();
  mockCreation.mockReset();
  mockReadRow.mockReset();
});

describe('registration', () => {
  it('serves all three on the web core and none on the desktop core', async () => {
    expect(Object.keys(WEB_CORE_HANDLERS)).toEqual(
      expect.arrayContaining(METHODS),
    );
    for (const method of METHODS)
      expect(Object.hasOwn(CANOPY_INSTRUCTION_DEFINITIONS, method)).toBe(false);
  });

  it('hides repository retry while Cloud Git is off, as its route does', async () => {
    mockCloudGit.on = false;
    const unavailable = await webCoreUnavailableOperations(
      webCoreTestSession(7),
    );
    expect(unavailable.has('core.workspace.repository.retry')).toBe(true);
    expect(unavailable.has('core.worktree.recover')).toBe(false);
    expect(unavailable.has('core.worktree.retry')).toBe(false);
    const route = await rest(repositoryRetryRoute, { workspaceId: WORKSPACE });
    expect(route.status).toBe(404);
    expect(mockRepositoryRetry).not.toHaveBeenCalled();
  });
});

describe('core.worktree.recover', () => {
  const bodies = [
    { source: 'checkpoint', expectedRevision: 3 },
    { source: 'base', expectedRevision: 3 },
    { source: 'pushed-branch', expectedRevision: 3, branchName: 'feature/x' },
    { choice: 'retry', expectedRevision: 3 },
    { choice: 'cancel', expectedRevision: 3 },
    { verify: true },
    { verify: true, wake: false },
  ];

  it.each(bodies)('applies %j as the route does', async (body) => {
    mockRecover.mockResolvedValue({
      worktree: worktreeDto('RECOVERING'),
      pending: false,
      ...('verify' in body ? { verification: 'verified' } : {}),
    });
    const route = await rest(recoverRoute, { worktreeId: WORKTREE }, body);
    const answer = await call('core.worktree.recover', {
      worktreeId: WORKTREE,
      ...body,
    });
    expectSameAnswer(route, answer);
    expect(mockRecover).toHaveBeenCalledTimes(2);
    expect(mockRecover.mock.calls[1]).toEqual(mockRecover.mock.calls[0]);
  });

  it.each([{ source: 'base', expectedRevision: 3 }, { verify: true }])(
    'answers %j for a worktree with a long setup log as the route does',
    async (body) => {
      mockRecover.mockResolvedValue({
        worktree: withLongSetupLog('READY'),
        pending: false,
      });
      const route = await rest(recoverRoute, { worktreeId: WORKTREE }, body);
      expectSameAnswer(
        route,
        await call('core.worktree.recover', { worktreeId: WORKTREE, ...body }),
      );
    },
  );

  it("answers a pending job as the route's 202 with retryAfterMs", async () => {
    mockRecover.mockResolvedValue({
      worktree: worktreeDto('RECOVERING'),
      pending: true,
    });
    const body = { source: 'checkpoint', expectedRevision: 3 };
    const route = await rest(recoverRoute, { worktreeId: WORKTREE }, body);
    expect(route.status).toBe(202);
    const answer = await call('core.worktree.recover', {
      worktreeId: WORKTREE,
      ...body,
    });
    expectSameAnswer(route, answer);
    expect(answer).toMatchObject({ result: { retryAfterMs: 2000 } });
  });

  it('wakes only with the same-origin wake proof, as the route does', async () => {
    const body = { verify: true, wake: true };
    const route = await rest(recoverRoute, { worktreeId: WORKTREE }, body);
    expect(route.status).toBe(403);
    expect(
      await call('core.worktree.recover', { worktreeId: WORKTREE, ...body }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'permission_denied',
        details: { reason: 'wake_proof_required' },
      },
    });
    expect(mockRecover).not.toHaveBeenCalled();

    mockRecover.mockResolvedValue({
      worktree: worktreeDto('READY'),
      pending: false,
      verification: 'verified',
    });
    const woken = await rest(
      recoverRoute,
      { worktreeId: WORKTREE },
      body,
      wakeHeaders,
    );
    const answer = await call(
      'core.worktree.recover',
      { worktreeId: WORKTREE, ...body },
      wakeHeaders,
    );
    expectSameAnswer(woken, answer);
    expect(mockRecover.mock.calls).toEqual([
      [7, WORKTREE, { kind: 'verify', wake: true }],
      [7, WORKTREE, { kind: 'verify', wake: true }],
    ]);
  });

  it.each([
    ['two actions', { verify: true, choice: 'retry', expectedRevision: 3 }],
    [
      'a bad branch',
      { source: 'pushed-branch', expectedRevision: 3, branchName: 'a..b' },
    ],
    [
      'a branch on another source',
      { source: 'base', expectedRevision: 3, branchName: 'x' },
    ],
    ['no action', {}],
  ])('refuses %s as the route does', async (_label, body) => {
    const route = await rest(recoverRoute, { worktreeId: WORKTREE }, body);
    expect(route.status).toBe(400);
    const answer = await call('core.worktree.recover', {
      worktreeId: WORKTREE,
      ...body,
    });
    expect(answer).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(mockRecover).not.toHaveBeenCalled();
  });

  it.each([
    ['a stale revision', new CloudWorktreeError('cloud-worktree-changed')],
    [
      'a running job',
      new CloudWorktreeError('cloud-worktree-recovery-in-progress'),
    ],
    [
      'a failed rebuild',
      new CloudWorktreeError('cloud-worktree-recovery-failed'),
    ],
  ])('refuses %s as the route does', async (_label, error) => {
    mockRecover.mockRejectedValue(error);
    const body = { choice: 'retry', expectedRevision: 3 };
    const route = await rest(recoverRoute, { worktreeId: WORKTREE }, body);
    const answer = await call('core.worktree.recover', {
      worktreeId: WORKTREE,
      ...body,
    });
    expectSameRefusal(route, answer, false);
  });

  it('refuses a malformed worktree id as not found, as the route does', async () => {
    const body = { verify: true };
    const route = await rest(recoverRoute, { worktreeId: 'nope' }, body);
    expect(route.status).toBe(404);
    expect(
      await call('core.worktree.recover', { worktreeId: 'nope', ...body }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(mockRecover).not.toHaveBeenCalled();
  });
});

describe('core.worktree.retry', () => {
  const complete = {
    pending: false,
    worktree: worktreeDto('READY'),
    chat: { externalId: 'chat-1', title: 'Chat' },
  };
  const pending = {
    pending: true,
    worktree: worktreeDto('PROVISIONING'),
    chat: null,
  };

  it('answers a finished retry as the route does and replays it per key', async () => {
    mockRetry.mockResolvedValue(complete);
    const route = await rest(retryRoute, { worktreeId: WORKTREE });
    const params = { worktreeId: WORKTREE, _meta: { idempotencyKey: 'k1' } };
    expectSameAnswer(route, await call('core.worktree.retry', params));
    expectSameAnswer(route, await call('core.worktree.retry', params));
    // The route once, the operation once: the second call replays.
    expect(mockRetry.mock.calls).toEqual([
      [7, WORKTREE],
      [7, WORKTREE],
    ]);
  });

  it('answers a worktree with a long setup log as the route does', async () => {
    mockRetry.mockResolvedValue({
      ...complete,
      worktree: withLongSetupLog('READY'),
    });
    const route = await rest(retryRoute, { worktreeId: WORKTREE });
    expectSameAnswer(
      route,
      await call('core.worktree.retry', {
        worktreeId: WORKTREE,
        _meta: { idempotencyKey: 'long' },
      }),
    );
  });

  it("answers pending work as the route's 202 and resumes it on the same key", async () => {
    mockRetry.mockResolvedValue(pending);
    const route = await rest(retryRoute, { worktreeId: WORKTREE });
    expect(route.status).toBe(202);
    const params = { worktreeId: WORKTREE, _meta: { idempotencyKey: 'k2' } };
    expectSameAnswer(route, await call('core.worktree.retry', params));
    mockRetry.mockResolvedValue(complete);
    expect(await call('core.worktree.retry', params)).toEqual({
      ok: true,
      result: complete,
    });
    expect(mockRetry).toHaveBeenCalledTimes(3);
  });

  it('keeps a pending key bound to its worktree until it settles', async () => {
    mockRetry.mockResolvedValue(pending);
    const params = { worktreeId: WORKTREE, _meta: { idempotencyKey: 'k6' } };
    expect(await call('core.worktree.retry', params)).toMatchObject({
      ok: true,
      result: { pending: true },
    });
    mockRetry.mockResolvedValue(complete);
    expect(
      await call('core.worktree.retry', {
        worktreeId: '00000000-0000-4000-8000-0000000000b2',
        _meta: { idempotencyKey: 'k6' },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(await call('core.worktree.retry', params)).toEqual({
      ok: true,
      result: complete,
    });
    expect(mockRetry).toHaveBeenCalledTimes(2);
  });

  it('requires a key and refuses one reused for another worktree', async () => {
    mockRetry.mockResolvedValue(complete);
    expect(
      await call('core.worktree.retry', { worktreeId: WORKTREE }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    await call('core.worktree.retry', {
      worktreeId: WORKTREE,
      _meta: { idempotencyKey: 'k3' },
    });
    expect(
      await call('core.worktree.retry', {
        worktreeId: '00000000-0000-4000-8000-0000000000b2',
        _meta: { idempotencyKey: 'k3' },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
  });

  it.each([
    [
      'a blocked setup',
      new CloudWorktreeError('cloud-worktree-provisioning-failed'),
    ],
    [
      'work still running',
      new CloudWorktreeError('cloud-worktree-provisioning-in-progress'),
    ],
    [
      'a worktree that needs recovery',
      new CloudWorktreeError('cloud-worktree-recovery-needed'),
    ],
    ['a first chat on a locked model', new CloudModelLockedError()],
  ])('refuses %s as the route does', async (_label, error) => {
    mockRetry.mockRejectedValue(error);
    const route = await rest(retryRoute, { worktreeId: WORKTREE });
    const answer = await call('core.worktree.retry', {
      worktreeId: WORKTREE,
      _meta: { idempotencyKey: 'k4' },
    });
    expectSameRefusal(route, answer, true);
  });

  it('refuses a malformed worktree id as not found, as the route does', async () => {
    expect((await rest(retryRoute, { worktreeId: 'nope' })).status).toBe(404);
    expect(
      await call('core.worktree.retry', {
        worktreeId: 'nope',
        _meta: { idempotencyKey: 'k5' },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(mockRetry).not.toHaveBeenCalled();
  });
});

describe('core.workspace.repository.retry', () => {
  const repository = (state: string) => ({
    workspaceId: WORKSPACE,
    fullName: 'acme/app',
    provisioning: { state },
  });

  it.each(['READY', 'FAILED'])(
    'answers a %s repository as the route does and replays it per key',
    async (state) => {
      mockRepositoryRetry.mockResolvedValue(repository(state));
      const route = await rest(repositoryRetryRoute, {
        workspaceId: WORKSPACE,
      });
      const params = {
        workspaceId: WORKSPACE,
        _meta: { idempotencyKey: 'r1' },
      };
      expectSameAnswer(
        route,
        await call('core.workspace.repository.retry', params),
      );
      expectSameAnswer(
        route,
        await call('core.workspace.repository.retry', params),
      );
      expect(mockRepositoryRetry.mock.calls).toEqual([
        [7, WORKSPACE],
        [7, WORKSPACE],
      ]);
    },
  );

  it('answers a repository past 32 KiB as the route does', async () => {
    mockRepositoryRetry.mockResolvedValue({
      ...repository('FAILED'),
      provisioning: { state: 'FAILED', message: LONG_LOG },
    });
    const route = await rest(repositoryRetryRoute, { workspaceId: WORKSPACE });
    expectSameAnswer(
      route,
      await call('core.workspace.repository.retry', {
        workspaceId: WORKSPACE,
        _meta: { idempotencyKey: 'long' },
      }),
    );
  });

  it("answers a PENDING repository as the route's 202 and resumes it on the same key", async () => {
    mockRepositoryRetry.mockResolvedValue(repository('PENDING'));
    const route = await rest(repositoryRetryRoute, { workspaceId: WORKSPACE });
    expect(route.status).toBe(202);
    const params = { workspaceId: WORKSPACE, _meta: { idempotencyKey: 'r2' } };
    expectSameAnswer(
      route,
      await call('core.workspace.repository.retry', params),
    );
    mockRepositoryRetry.mockResolvedValue(repository('READY'));
    expect(await call('core.workspace.repository.retry', params)).toEqual({
      ok: true,
      result: { repository: repository('READY') },
    });
    expect(mockRepositoryRetry).toHaveBeenCalledTimes(3);
  });

  it('keeps a pending key bound to its project until it settles', async () => {
    mockRepositoryRetry.mockResolvedValue(repository('PENDING'));
    const params = { workspaceId: WORKSPACE, _meta: { idempotencyKey: 'r5' } };
    expect(await call('core.workspace.repository.retry', params)).toMatchObject(
      { ok: true, result: { retryAfterMs: 2000 } },
    );
    mockRepositoryRetry.mockResolvedValue(repository('READY'));
    expect(
      await call('core.workspace.repository.retry', {
        workspaceId: '00000000-0000-4000-8000-0000000000a2',
        _meta: { idempotencyKey: 'r5' },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(await call('core.workspace.repository.retry', params)).toEqual({
      ok: true,
      result: { repository: repository('READY') },
    });
    expect(mockRepositoryRetry).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'a stored conflict',
      new CloudRepositoryError('cloud-repository-owner-mismatch'),
    ],
    [
      'a repository GitHub no longer shows',
      new CloudRepositoryError('cloud-repository-not-found'),
    ],
    [
      'a failure that names its project',
      new CloudRepositoryWorkspaceError(
        new CloudRepositoryError('cloud-repository-owner-mismatch'),
        WORKSPACE,
      ),
    ],
  ])('refuses %s as the route does', async (_label, error) => {
    mockRepositoryRetry.mockRejectedValue(error);
    const route = await rest(repositoryRetryRoute, { workspaceId: WORKSPACE });
    const answer = await call('core.workspace.repository.retry', {
      workspaceId: WORKSPACE,
      _meta: { idempotencyKey: 'r3' },
    });
    expectSameRefusal(route, answer, true);
  });

  it('refuses a malformed project id as not found, as the route does', async () => {
    expect(
      (await rest(repositoryRetryRoute, { workspaceId: 'nope' })).status,
    ).toBe(404);
    expect(
      await call('core.workspace.repository.retry', {
        workspaceId: 'nope',
        _meta: { idempotencyKey: 'r4' },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(mockRepositoryRetry).not.toHaveBeenCalled();
  });
});

describe("core.worktree.archive's lifecycle params", () => {
  /** A blocked archive at attempt 2: aggregate revision 5, lifecycle 3. */
  const summary = () =>
    cloudWorktreeSummary({
      externalId: WORKTREE,
      workspaceId: WORKSPACE,
      state: 'ARCHIVING',
      lifecycleRevision: 3,
      revision: 5,
      archive: {
        attempt: 2,
        step: 'CHECKPOINT_BLOCKED',
        block: {
          code: 'cloud-worktree-checkpoint-blocked',
          repositoryId: null,
          message: 'Wake the sandbox to save it.',
          retryable: true,
          details: null,
          choices: ['wake', 'discard', 'cancel'],
        },
      },
    });
  const archive = (params: Record<string, unknown>, wake = false) =>
    call(
      'core.worktree.archive',
      { worktreeId: WORKTREE, expectedRevision: 5, archived: true, ...params },
      wake ? wakeHeaders : {},
    );
  const lifecycle = (body: unknown, wake = false) =>
    rest(
      lifecycleRoute,
      { worktreeId: WORKTREE },
      body,
      wake ? wakeHeaders : {},
    );

  beforeEach(() => {
    mockRow.summary = summary();
    mockReadRow.mockResolvedValue({
      cloudWorkspace: { externalId: WORKSPACE },
      updatedAt: new Date('2026-11-01T00:00:00.000Z'),
    });
    mockLifecycle.mockResolvedValue({ worktree: summary(), pending: false });
  });

  /** The route's answer as the operation's: its worktree read back. */
  function expectSameLifecycleAnswer(route: Rest, answer: Answer): void {
    expect([200, 202]).toContain(route.status);
    const body = route.body as { pending: boolean };
    expect(answer).toMatchObject({
      ok: true,
      result: {
        worktreeId: WORKTREE,
        revision: 5,
        pending: body.pending,
        archive: summary().archive,
      },
    });
    if (route.status === 202)
      expect(answer).toHaveProperty(
        'result.retryAfterMs',
        Number(route.retryAfter) * 1000,
      );
    else expect(answer).not.toHaveProperty('result.retryAfterMs');
    expect(mockLifecycle).toHaveBeenCalledTimes(2);
    const [fromRoute, fromOperation] = mockLifecycle.mock.calls;
    // The route never names an aggregate revision; the operation hands the
    // service its own for the locked writers, except for a choice.
    expect(fromRoute).toHaveLength(3);
    expect(fromOperation.slice(0, 3)).toEqual(fromRoute);
    expect(fromOperation[3]).toBe(
      Reflect.get(fromRoute[2], 'kind') === 'archive-choice' ? undefined : 5,
    );
  }

  it.each([
    [
      { cancelProvisioning: true },
      { state: 'archived', expectedRevision: 3, cancelProvisioning: true },
      false,
    ],
    [
      { wake: false },
      { state: 'archived', expectedRevision: 3, wake: false },
      false,
    ],
    [
      { wake: true },
      { state: 'archived', expectedRevision: 3, wake: true },
      true,
    ],
    [
      { choice: 'retry', expectedArchiveAttempt: 2 },
      { choice: 'retry', expectedArchiveAttempt: 2 },
      false,
    ],
    [
      { choice: 'discard', expectedArchiveAttempt: 2 },
      { choice: 'discard', expectedArchiveAttempt: 2 },
      false,
    ],
    [
      { choice: 'cancel', expectedArchiveAttempt: 2 },
      { choice: 'cancel', expectedArchiveAttempt: 2 },
      false,
    ],
    [
      { choice: 'wake', expectedArchiveAttempt: 2 },
      { choice: 'wake', expectedArchiveAttempt: 2 },
      true,
    ],
    [
      { continueArchive: true, expectedArchiveAttempt: 2 },
      { continueArchive: true, expectedArchiveAttempt: 2, expectedRevision: 3 },
      false,
    ],
  ])('applies %j as the route applies %j', async (params, body, wake) => {
    const route = await lifecycle(body, wake);
    expectSameLifecycleAnswer(route, await archive(params, wake));
  });

  it("answers a pending job as the route's 202 with retryAfterMs", async () => {
    mockLifecycle.mockResolvedValue({ worktree: summary(), pending: true });
    const body = {
      continueArchive: true,
      expectedArchiveAttempt: 2,
      expectedRevision: 3,
    };
    const route = await lifecycle(body);
    expect(route.status).toBe(202);
    const answer = await archive({
      continueArchive: true,
      expectedArchiveAttempt: 2,
    });
    expectSameLifecycleAnswer(route, answer);
    expect(answer).toMatchObject({
      result: { pending: true, retryAfterMs: 2000 },
    });
  });

  it.each([
    [{ wake: true }, { state: 'archived', expectedRevision: 3, wake: true }],
    [
      { choice: 'wake', expectedArchiveAttempt: 2 },
      { choice: 'wake', expectedArchiveAttempt: 2 },
    ],
  ])(
    'wakes with %j only with the same-origin wake proof, before any read',
    async (params, body) => {
      expect((await lifecycle(body)).status).toBe(403);
      expect(await archive(params)).toMatchObject({
        ok: false,
        error: {
          kind: 'permission_denied',
          details: { reason: 'wake_proof_required' },
        },
      });
      expect(mockReadRow).not.toHaveBeenCalled();
      expect(mockLifecycle).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'a wake with a cancel',
      { wake: true, cancelProvisioning: true },
      {
        state: 'archived',
        expectedRevision: 3,
        wake: true,
        cancelProvisioning: true,
      },
    ],
    [
      'two answers',
      { choice: 'retry', continueArchive: true, expectedArchiveAttempt: 2 },
      {
        choice: 'retry',
        continueArchive: true,
        expectedArchiveAttempt: 2,
        expectedRevision: 3,
      },
    ],
    ['a choice with no attempt', { choice: 'retry' }, { choice: 'retry' }],
    [
      'an attempt with no answer',
      { expectedArchiveAttempt: 2 },
      { state: 'archived', expectedRevision: 3, expectedArchiveAttempt: 2 },
    ],
    [
      'a restore that wakes',
      { archived: false, wake: true },
      { state: 'active', expectedRevision: 3, wake: true },
    ],
    [
      'a restore with a choice',
      { archived: false, choice: 'retry', expectedArchiveAttempt: 2 },
      {
        state: 'active',
        expectedRevision: 3,
        choice: 'retry',
        expectedArchiveAttempt: 2,
      },
    ],
  ])('refuses %s as the route does', async (_label, params, body) => {
    const route = await lifecycle(body, true);
    expect(route.status).toBe(400);
    const answer = await archive(params, true);
    expectSameRefusal(route, answer, false);
    expect(mockLifecycle).not.toHaveBeenCalled();
  });

  it.each([
    ['a stale attempt', new CloudWorktreeError('cloud-worktree-changed')],
    [
      'a running rebuild',
      new CloudWorktreeError('cloud-worktree-recovery-in-progress'),
    ],
    ['an archived worktree', new CloudWorktreeError('cloud-worktree-archived')],
  ])('refuses %s as the route does', async (_label, error) => {
    mockLifecycle.mockRejectedValue(error);
    const route = await lifecycle({
      choice: 'retry',
      expectedArchiveAttempt: 2,
    });
    const answer = await archive({
      choice: 'retry',
      expectedArchiveAttempt: 2,
    });
    expectSameRefusal(route, answer, false);
  });

  it('applies a choice whatever its aggregate revision, fenced by its attempt as the route is', async () => {
    const route = await lifecycle({
      choice: 'retry',
      expectedArchiveAttempt: 2,
    });
    const answer = await archive({
      choice: 'retry',
      expectedArchiveAttempt: 2,
      expectedRevision: 4,
    });
    expectSameLifecycleAnswer(route, answer);
  });

  it.each([
    [{ cancelProvisioning: true }, false],
    [{ wake: true }, true],
    [{ continueArchive: true, expectedArchiveAttempt: 2 }, false],
  ])(
    'hands %j its aggregate revision to check under the lock, refusing a stale one as a plain archive does',
    async (params, wake) => {
      // The locked writer refuses a revision that moved after the read.
      mockArchive.mockRejectedValue(
        new CloudWorktreeError('cloud-worktree-changed'),
      );
      mockLifecycle.mockImplementation(
        async (_user, _id, _action, aggregate) => {
          if (aggregate !== 5)
            throw new CloudWorktreeError('cloud-worktree-changed');
          return { worktree: summary(), pending: false };
        },
      );
      const plain = await archive({ expectedRevision: 4 });
      expect(plain).toMatchObject({
        ok: false,
        error: { kind: 'conflict', code: 'core.worktree.revisionConflict' },
      });
      const answer = await archive({ ...params, expectedRevision: 4 }, wake);
      expect(mockLifecycle).toHaveBeenCalledTimes(1);
      expect(mockLifecycle.mock.calls[0]?.[3]).toBe(4);
      expect(answer).toEqual(plain);
    },
  );

  it('leaves a plain archive on its own path, with no pending field', async () => {
    mockRow.summary = cloudWorktreeSummary({
      externalId: WORKTREE,
      workspaceId: WORKSPACE,
      state: 'ARCHIVING',
      lifecycleRevision: 3,
      revision: 5,
    });
    mockArchive.mockResolvedValue({ worktree: mockRow.summary });
    const answer = await archive({});
    expect(answer.ok).toBe(true);
    if (answer.ok) expect(answer.result).not.toHaveProperty('pending');
    expect(mockArchive).toHaveBeenCalledWith(7, WORKTREE, {
      expectedRevision: 3,
      expectedAggregateRevision: 5,
      wake: false,
    });
    expect(mockLifecycle).not.toHaveBeenCalled();
  });
});

describe("core.worktree.get's creation", () => {
  const read = (creation: { pending: boolean; chat: unknown }) => ({
    worktree: {
      ...cloudWorktreeSummary({ externalId: WORKTREE, workspaceId: WORKSPACE }),
      chatIds: [],
    },
    creation,
  });

  // The chat summary `getChatSummary` builds; its slash-command title is
  // not a host path.
  const chat: CloudChatSummary = {
    externalId: 'chat-1',
    title: '/fix the build',
    taskChatExternalId: null,
    worktreeId: WORKTREE,
    modelDefinitionId: 'model-1',
    thinkingLevel: null,
    coreAgentSessionId: 'session-1',
    createdAtMs: 1_700_000_000_000,
    capabilityWarnings: [],
  };

  it.each([
    { pending: true, chat: null },
    { pending: false, chat: null },
    { pending: false, chat },
  ])("answers the route's creation %j", async (creation) => {
    mockCreation.mockResolvedValue(read(creation));
    const response = await worktreeRoute(
      new Request('https://canopy.test/api/cloud'),
      { params: Promise.resolve({ worktreeId: WORKTREE }) } as never,
    );
    const body = await response.json();
    expect(body).toMatchObject({ creation });
    const answer = await call('core.worktree.get', { worktreeId: WORKTREE });
    // `objectContaining` compares `creation` whole, not as a subset.
    expect(answer).toMatchObject({
      ok: true,
      result: expect.objectContaining({
        worktreeId: WORKTREE,
        workspaceId: WORKSPACE,
        creation: body.creation,
      }),
    });
    expect(mockCreation.mock.calls).toEqual([
      [7, WORKTREE],
      [7, WORKTREE],
    ]);
  });

  it("answers the stored worktree and creation when the route's setup reconcile cannot reach Core", async () => {
    mockRow.summary = cloudWorktreeSummary({
      externalId: WORKTREE,
      workspaceId: WORKSPACE,
    });
    const getSandbox = jest.fn(async () => {
      throw new CoreApiError(503, 'Core is unavailable.');
    });
    const { createCloudWorktreeService } = jest.requireActual<
      typeof import('@/lib/cloud/cloud-worktrees')
    >('@/lib/cloud/cloud-worktrees');
    const service = createCloudWorktreeService({
      core: { getSandbox },
    } as never);
    mockCreation.mockImplementation((userId: number, worktreeId: string) =>
      service.getCloudWorktreeCreation(userId, worktreeId),
    );
    // A setup still running on its sandbox: the read asks Core about it.
    mockReadRow.mockResolvedValue({
      id: 11,
      externalId: WORKTREE,
      state: 'READY',
      archivedAt: null,
      purgedAt: null,
      rootChatExternalId: 'chat-root',
      coreSandboxId: 'sandbox-1',
      sandboxRevision: 1,
      provisioningProgress: {
        setupBinding: { sandboxId: 'sandbox-1', sandboxRevision: 1 },
        repositorySetups: {
          'repo-row-1': { status: 'running', exitCode: null, output: null },
        },
      },
      repositories: [{ externalId: 'repo-row-1', coreRepoId: 'mount-1' }],
      cloudWorkspace: {
        externalId: WORKSPACE,
        account: { userId: 7, coreContextAccountId: 'account-1' },
      },
    });
    const response = await worktreeRoute(
      new Request('https://canopy.test/api/cloud'),
      { params: Promise.resolve({ worktreeId: WORKTREE }) } as never,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      worktree: { externalId: WORKTREE },
      creation: { pending: true, chat: null },
    });
    const answer = await call('core.worktree.get', { worktreeId: WORKTREE });
    expect(answer).toMatchObject({
      ok: true,
      result: {
        worktreeId: WORKTREE,
        workspaceId: WORKSPACE,
        creation: { pending: true, chat: null },
      },
    });
    // Each read ran the reconcile, which logged Core's failure and went on.
    expect(getSandbox).toHaveBeenCalledTimes(2);
  });
});
