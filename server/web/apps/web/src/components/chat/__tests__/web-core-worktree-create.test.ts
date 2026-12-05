import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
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
import {
  cloudWorktreeActionFailureCopy,
  isConversationV2Unavailable,
  isDefiniteWorktreeCreateRefusal,
} from '../cloud-worktree-presentation';
import {
  createWorktreeOverWebCore,
  worktreeCreateFitsWebCore,
} from '../web-core-worktree-create';

// A repository project's New task worktree create over the web core
// (CAN-6093): with a connection (canopy-web-core-client on), the body the
// page sends to POST /api/cloud/workspaces/<id>/worktrees goes as
// core.worktree.create on the real browser connection against a test web
// core, with the same claims, first-chat defaults and first message, and is
// answered as the route answers: the worktree read back (the route's
// { worktree, creation }), the route's Retry-After while it works, and each
// refusal under the route's status and code. No route is called.

const PROJECT = '22222222-2222-4222-8222-222222222222';
const WORKTREE = '11111111-1111-4111-8111-111111111111';
const CHAT = '33333333-3333-4333-8333-333333333333';
const REQUEST = '55555555-5555-4555-8555-555555555555';

const routes: string[] = [];
let core: { fetch: (path: string, init?: RequestInit) => Promise<Response> };
jest.mock('@/lib/backend-api/base', () => ({
  backendApiUrl: (path: string) => `https://example.com/api${path}`,
  fetchBackendUrl: (path: string, init: RequestInit = {}) => {
    if (path.startsWith('/cloud/core/connections'))
      return core.fetch(`/api${path}`, init);
    routes.push(path);
    return Promise.resolve(Response.json({}, { status: 500 }));
  },
}));

const calls: { method: string; params: Record<string, unknown> }[] = [];
const refusals = new Map<string, CanopyErrorPayload>();
const owners: WebCoreConnection[] = [];
let worktree: CloudWorktreeSummaryDto;
let status: 'running' | 'completed' | 'failed' = 'completed';
const CHAT_SUMMARY: CloudChatSummary = {
  externalId: CHAT,
  title: 'First task',
  taskChatExternalId: null,
  modelDefinitionId: null,
  thinkingLevel: null,
  coreAgentSessionId: 'session-1',
  createdAtMs: 1,
};

const RESULTS: Record<string, (params: Record<string, unknown>) => unknown> = {
  'core.worktree.create': () => ({
    operationId: 'op-1',
    kind: 'core.worktree.create',
    status,
    workspaceId: PROJECT,
    worktreeId: WORKTREE,
    setupPhase: 'git-pending',
  }),
  // The web core's own projection, so the browser maps it back exactly.
  'core.worktree.get': (params) =>
    getWebCoreWorktree(
      webCoreTestSession(1),
      { worktreeId: String(params.worktreeId) },
      {
        readListing: jest.fn(),
        readWorkspace: jest.fn(),
        listWorkspaces: jest.fn(),
        getWorktree: async () => ({
          ...worktree,
          creation: {
            pending: status === 'running',
            chat: status === 'running' ? null : CHAT_SUMMARY,
          },
        }),
      },
    ),
};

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
  // The default fetch and definitions: what the browser connection sends.
  const owner = createWebCoreConnection();
  owners.push(owner);
  return owner;
}

async function online(): Promise<WebCoreConnection> {
  const owner = open();
  await new Promise<void>((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    });
  });
  return owner;
}

// The page's body for a New task with a first message (use-cloud-workspaces).
const BODY = {
  externalId: WORKTREE,
  checkout: { kind: 'new-branch' },
  chatId: CHAT,
  sidebarItemGroupId: 'grp-team',
  modelDefinitionId: 'model-1',
  thinkingLevel: 'high',
  pluginSelections: { pluginRefs: [] },
  fastMode: true,
  firstMessage: { text: 'Fix the bug', clientRequestId: REQUEST },
};

beforeEach(() => {
  calls.length = 0;
  routes.length = 0;
  refusals.clear();
  status = 'completed';
  worktree = cloudWorktreeSummary({
    externalId: WORKTREE,
    workspaceId: PROJECT,
    state: 'READY',
  });
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('a repository worktree create over the web core (CAN-6093)', () => {
  it("sends the route body's claims, first-chat defaults and first message, and answers the worktree read back", async () => {
    const answer = await createWorktreeOverWebCore(
      await online(),
      PROJECT,
      JSON.stringify(BODY),
      null,
    );
    expect(calls).toEqual([
      {
        method: 'core.worktree.create',
        params: {
          workspaceId: PROJECT,
          worktreeId: WORKTREE,
          sidebarItemGroupId: 'grp-team',
          firstChat: {
            chatId: CHAT,
            model: 'model-1',
            thinkingLevel: 'high',
            fastMode: true,
            pluginSelections: { pluginRefs: [] },
          },
          firstMessage: { text: 'Fix the bug', clientRequestId: REQUEST },
          _meta: { idempotencyKey: expect.any(String) },
        },
      },
      { method: 'core.worktree.get', params: { worktreeId: WORKTREE } },
    ]);
    expect(answer).toMatchObject({
      body: {
        worktree: { externalId: WORKTREE, state: 'READY' },
        creation: { pending: false, chat: { externalId: CHAT } },
      },
      retryAfterSeconds: null,
    });
    expect(routes).toEqual([]);
  });

  it('routes Auto without a model, and answers a create still working with the route Retry-After', async () => {
    status = 'running';
    const body: Record<string, unknown> = {
      ...BODY,
      modelSelectionMode: 'AUTO',
    };
    delete body.modelDefinitionId;
    const answer = await createWorktreeOverWebCore(
      await online(),
      PROJECT,
      JSON.stringify(body),
      null,
    );
    expect(calls[0]?.params.firstChat).toEqual({
      chatId: CHAT,
      modelSelectionMode: 'auto',
      thinkingLevel: 'high',
      fastMode: true,
      pluginSelections: { pluginRefs: [] },
    });
    expect(answer).toMatchObject({
      body: { creation: { pending: true, chat: null } },
      retryAfterSeconds: 2,
    });
  });

  it.each([
    ['capability_unavailable', 'cloud-worktree-disabled', 403],
    ['capability_unavailable', 'cloud-worktree-checkout-unsupported', 400],
    ['conflict', 'cloud-worktree-task-exists', 409],
    ['resource_exhausted', 'cloud-worktree-capacity', 429],
    ['unavailable', 'cloud-worktree-provisioning-in-progress', 503],
    ['failed_precondition', 'cloud-worktree-template-not-ready', 409],
    ['unavailable', 'CLOUD_ACCOUNT_PROVISIONING', 503],
  ] as const)(
    'refuses %s %s as the route answered it, %i',
    async (kind, cloudCode, httpStatus) => {
      refusals.set('core.worktree.create', {
        kind,
        message: 'Refused.',
        details: { cloudCode },
        retry: { kind: 'same_idempotency_key', delayMs: 2000 },
      });
      const error = await createWorktreeOverWebCore(
        await online(),
        PROJECT,
        JSON.stringify(BODY),
        null,
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CloudRequestError);
      expect(error).toMatchObject({
        status: httpStatus,
        code: cloudCode,
        retryAfterSeconds: 2,
      });
      expect(calls.map(({ method }) => method)).toEqual([
        'core.worktree.create',
      ]);
    },
  );

  // CAN-7747: a create Core can't start as v2 is refused before its claim, so
  // New Task reopens the draft with the message; an uncoded 503 may still have
  // created the task and keeps the submission.
  it("reopens New Task's draft for a create Core can't start as v2, and keeps an uncoded 503 pending", async () => {
    const message = "Can't start a new chat right now. Try again in a moment.";
    refusals.set('core.worktree.create', {
      kind: 'unavailable',
      message,
      details: { cloudCode: 'cloud-conversation-v2-unavailable' },
      retry: { kind: 'same_idempotency_key' },
    });
    const refused = await createWorktreeOverWebCore(
      await online(),
      PROJECT,
      JSON.stringify(BODY),
      null,
    ).catch((caught: unknown) => caught);
    expect(refused).toMatchObject({
      status: 503,
      code: 'cloud-conversation-v2-unavailable',
    });
    // The chat-tab New chat says the same message when its create is refused.
    expect(isConversationV2Unavailable(refused)).toBe(true);
    expect(isDefiniteWorktreeCreateRefusal(refused)).toBe(true);
    expect(cloudWorktreeActionFailureCopy(refused)).toBe(message);
    expect(
      isDefiniteWorktreeCreateRefusal(
        new CloudRequestError(503, null, null, 'Unavailable'),
      ),
    ).toBe(false);
  });

  it('answers a create without credit as the route 402 the page holds the message on', async () => {
    refusals.set('core.worktree.create', {
      kind: 'failed_precondition',
      message: 'Add credits to keep working.',
      code: 'core.worktree.invalidState',
      details: {
        reason: 'insufficient_credits',
        cloudCode: 'INSUFFICIENT_CREDITS',
      },
      retry: { kind: 'after_refresh', resource: 'core.worktree' },
    });
    await expect(
      createWorktreeOverWebCore(
        await online(),
        PROJECT,
        JSON.stringify(BODY),
        null,
      ),
    ).rejects.toMatchObject({ status: 402, code: 'INSUFFICIENT_CREDITS' });
  });

  it('answers a create whose setup failed as the route 502, without a read', async () => {
    status = 'failed';
    await expect(
      createWorktreeOverWebCore(
        await online(),
        PROJECT,
        JSON.stringify(BODY),
        null,
      ),
    ).rejects.toMatchObject({
      status: 502,
      code: 'cloud-worktree-provisioning-failed',
    });
    expect(calls.map(({ method }) => method)).toEqual(['core.worktree.create']);
  });

  it('settles when the page gives up on it, as the route fetch does', async () => {
    const connection = await online();
    const controller = new AbortController();
    controller.abort(new DOMException('Timed out.', 'TimeoutError'));
    await expect(
      createWorktreeOverWebCore(
        connection,
        PROJECT,
        JSON.stringify(BODY),
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it("keeps a create the web core's params can't carry on the route, such as a plugin selection past 32 KiB", () => {
    expect(worktreeCreateFitsWebCore(PROJECT, JSON.stringify(BODY))).toBe(true);
    // 100 distinct refs: the route's parser takes them; the catalog's JSON
    // value is bounded at 32 KiB.
    const pluginRefs = Array.from({ length: 100 }, (_, index) => ({
      marketplaceId: `marketplace-${index}`.padEnd(160, 'x'),
      pluginName: `plugin-${index}`.padEnd(160, 'y'),
    }));
    const large = JSON.stringify({ ...BODY, pluginSelections: { pluginRefs } });
    expect(JSON.stringify({ pluginRefs }).length).toBeGreaterThan(32_768);
    expect(worktreeCreateFitsWebCore(PROJECT, large)).toBe(false);
  });
});
