import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import type { CloudChatInteractionList } from '@/lib/cloud/agent-interaction-wire';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { createCloudInteractionStore } from '../cloud-interaction-store';
import { webCoreCommandScope } from '@/components/chat/web-core-cloud-chat-thread';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';

// A cloud chat's questions and tool approvals with canopy-web-core-client on
// (CAN-6092): the real browser connection against a test web core reads and
// answers them as GET and POST /cloud/chats/<id>/interactions do, so the
// store keeps every answer and refusal rule it has over the routes.

const CHAT = '66666666-6666-4666-8666-666666666666';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const TASK = '77777777-7777-4777-8777-777777777777';
const TARGET = { workspaceId: PROJECT, worktreeId: TASK, chatId: CHAT };

const QUESTION = {
  id: 'q-1',
  question: 'Which database?',
  options: ['Postgres', 'SQLite'],
};
const DETAILS = { kind: 'command', command: 'rm -rf build' } as const;

/** What GET /cloud/chats/<id>/interactions answers for the same chat. */
const ROUTE_LIST: CloudChatInteractionList = {
  interactions: [
    {
      kind: 'approval',
      id: 'approval-1',
      toolCallId: 'call-1',
      toolName: 'Bash',
      title: 'Agent wants to use Bash',
      details: DETAILS,
      explainable: true,
    },
    {
      kind: 'question',
      id: 'question-1',
      toolCallId: 'call-2',
      questions: [QUESTION],
    },
  ],
  canAnswerQuestions: true,
  canApprove: true,
};

const REQUEST = {
  requestId: `${CHAT}/approval-1`,
  sessionId: CHAT,
  chatId: CHAT,
  turnId: null,
  target: { kind: 'tool', toolName: 'Bash', providerId: null },
  explanation: '{ "command": "rm -rf build" }',
  policyRevision: 0,
  state: 'pending',
  requestedAt: '2026-11-12T05:00:00.000Z',
  expiresAt: '2026-11-12T05:10:00.000Z',
  subagentId: null,
  suggestedRule: null,
  presentation: { toolCallId: 'call-1', details: DETAILS, explainable: true },
};

let advertise = true;
let refusal: CanopyErrorPayload | null = null;
const calls: { method: string; params: Record<string, unknown> }[] = [];
const routes: string[] = [];
const owners: WebCoreConnection[] = [];

function open(): WebCoreConnection {
  const core = new FakeLeaseCore();
  const handler =
    (method: string, result: () => unknown) =>
    (params: Record<string, unknown>): unknown => {
      calls.push({ method, params });
      if (refusal && method.endsWith('.respond'))
        throw new CanonicalCoreError(refusal);
      return result();
    };
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        'core.approval.request.list': handler(
          'core.approval.request.list',
          () => ({
            requests: [REQUEST],
            nextCursor: null,
            viewer: { canAnswerQuestions: true, canApprove: true },
          }),
        ),
        'core.chat.snapshot.get': handler('core.chat.snapshot.get', () => ({
          workspaceId: PROJECT,
          worktreeId: TASK,
          revision: 3,
          tabs: { activeTabId: CHAT, items: [] },
          archives: [],
          runtimeByChatId: {},
          queue: [],
          pendingQuestions: [
            {
              requestId: 'question-1',
              chatId: CHAT,
              questions: [QUESTION],
              toolUseId: 'call-2',
            },
          ],
        })),
        'core.approval.request.respond': handler(
          'core.approval.request.respond',
          () => ({ ...REQUEST, presentation: undefined, state: 'denied' }),
        ),
        'core.chat.secretRequest.submit': handler(
          'core.chat.secretRequest.submit',
          () => ({
            chatId: CHAT,
            interactionId: 'secret-1',
            status: 'submitted',
            secrets: [{ name: 'API_KEY', state: 'provided' }],
          }),
        ),
        'core.chat.question.respond': handler(
          'core.chat.question.respond',
          () => ({
            chatId: CHAT,
            workspaceId: PROJECT,
            worktreeId: TASK,
            title: 'Chat',
            state: 'running',
            revision: 0,
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z',
          }),
        ),
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.approval.request.list',
            'core.chat.snapshot.get',
            'core.approval.request.respond',
            'core.chat.question.respond',
            'core.chat.secretRequest.submit',
          ],
          events: [],
          streams: [],
          ...(advertise
            ? { schemaRevisions: { 'core.approval.request.list': 2 } }
            : {}),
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
  const owner = createWebCoreConnection({
    fetch: (path, init) => http.fetch(`/api${path}`, init),
  });
  owners.push(owner);
  return owner;
}

function online(owner: WebCoreConnection): Promise<void> {
  return new Promise((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    });
  });
}

/** A store over a live connection; the routes answer what GET does. */
async function connected() {
  const store = createCloudInteractionStore(async (path, init) => {
    routes.push(`${init?.method ?? 'GET'} ${path}`);
    return Response.json(ROUTE_LIST);
  });
  const owner = open();
  await online(owner);
  store.connectWebCore(
    () => owner,
    (chatId) => (chatId === CHAT ? TARGET : null),
  );
  return store;
}

const sent = (method: string) =>
  calls.filter((call) => call.method === method).map((call) => call.params);

beforeEach(() => {
  advertise = true;
  refusal = null;
  calls.length = 0;
  routes.length = 0;
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('cloud chat questions and approvals over the web core (CAN-6092)', () => {
  it('reads what the interactions route reads, without the route', async () => {
    const store = await connected();
    await store.refresh(CHAT);
    expect(store.get(CHAT)).toMatchObject(ROUTE_LIST);
    expect(routes).toEqual([]);
    expect(sent('core.approval.request.list')).toEqual([
      {
        scope: { chatId: CHAT },
        states: ['pending'],
        cursor: null,
        limit: 500,
        revision: 2,
      },
    ]);
    expect(sent('core.chat.snapshot.get')).toEqual([
      { scope: { workspaceId: PROJECT, worktreeId: TASK }, chatId: CHAT },
    ]);
  });

  it('reads and answers a guest through the routes: the page opens no connection for one', async () => {
    const store = createCloudInteractionStore(async (path, init) => {
      routes.push(`${init?.method ?? 'GET'} ${path}`);
      return Response.json(ROUTE_LIST);
    });
    store.connectWebCore(
      () => null,
      () => TARGET,
    );
    await store.refresh(CHAT);
    await store.respond(CHAT, 'question-1', { kind: 'dismiss' });
    expect(routes).toEqual([
      `GET /cloud/chats/${CHAT}/interactions`,
      `POST /cloud/chats/${CHAT}/interactions/question-1/respond`,
      `GET /cloud/chats/${CHAT}/interactions`,
    ]);
    expect(calls).toEqual([]);
  });

  it('keeps a chat the page leaves on the routes there, as a v1 chat', async () => {
    const store = createCloudInteractionStore(async (path, init) => {
      routes.push(`${init?.method ?? 'GET'} ${path}`);
      return Response.json(ROUTE_LIST);
    });
    const owner = open();
    await online(owner);
    store.connectWebCore(
      () => owner,
      () => null,
    );
    await store.refresh(CHAT);
    await store.respond(CHAT, 'approval-1', {
      kind: 'approval',
      approved: true,
    });
    expect(routes).toEqual([
      `GET /cloud/chats/${CHAT}/interactions`,
      `POST /cloud/chats/${CHAT}/interactions/approval-1/respond`,
      `GET /cloud/chats/${CHAT}/interactions`,
    ]);
    expect(calls).toEqual([]);
  });

  it('reads nothing through the route while the connection is offline, and reads again once it is back', async () => {
    let state: 'connecting' | 'online' = 'connecting';
    const listeners = new Set<() => void>();
    const live = open();
    await online(live);
    // The real connection's answers, behind a connection that drops first.
    const flaky: WebCoreConnection = {
      getSnapshot: () => ({ ...live.getSnapshot(), state }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      signal: live.signal,
      close: () => Promise.resolve(),
      schemaRevision: (method) =>
        state === 'online' ? (live.schemaRevision?.(method) ?? 1) : 1,
      invoker: live.invoker,
    };
    const store = createCloudInteractionStore(async (path) => {
      routes.push(`GET ${path}`);
      return Response.json(ROUTE_LIST);
    });
    store.connectWebCore(
      () => flaky,
      () => TARGET,
    );
    await expect(store.refresh(CHAT)).rejects.toThrow();
    expect(routes).toEqual([]);
    expect(store.stale(CHAT)).toBe(true);
    state = 'online';
    for (const listener of [...listeners]) listener();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent('core.approval.request.list')).toHaveLength(1);
    expect(store.stale(CHAT)).toBe(false);
    expect(store.get(CHAT)).toMatchObject(ROUTE_LIST);
    expect(routes).toEqual([]);
  });

  it('leaves the read to the route when the connection does not advertise revision 2', async () => {
    advertise = false;
    const store = await connected();
    await store.refresh(CHAT);
    expect(routes).toEqual([`GET /cloud/chats/${CHAT}/interactions`]);
    expect(sent('core.approval.request.list')).toEqual([]);
    expect(store.get(CHAT)).toMatchObject(ROUTE_LIST);
  });

  it('decides an approval, a denial reason and stop included', async () => {
    const store = await connected();
    await store.refresh(CHAT);
    await store.respond(CHAT, 'approval-1', {
      kind: 'approval',
      approved: false,
      reason: 'Not that folder',
      interrupt: true,
    });
    expect(sent('core.approval.request.respond')).toEqual([
      {
        requestId: `${CHAT}/approval-1`,
        policyRevision: 0,
        decision: 'deny',
        stopTurn: true,
        message: 'Not that folder',
        createRule: null,
        _meta: { idempotencyKey: expect.any(String) },
      },
    ]);
    expect(routes).toEqual([]);
  });

  it('answers and dismisses a question by its ids', async () => {
    const store = await connected();
    await store.respond(CHAT, 'question-1', {
      kind: 'answer',
      answers: [
        {
          questionId: 'q-1',
          question: 'Which database?',
          selectedOptions: ['Postgres'],
          freeformText: 'with pgvector',
        },
      ],
    });
    await store.respond(CHAT, 'question-2', { kind: 'dismiss' });
    expect(sent('core.chat.question.respond')).toEqual([
      {
        chatId: CHAT,
        questionId: 'question-1',
        answers: {
          'q-1': {
            selectedOptions: ['Postgres'],
            freeformText: 'with pgvector',
          },
        },
      },
      { chatId: CHAT, questionId: 'question-2', dismissed: true },
    ]);
  });

  it('reads a settled request as the route 409, a gone one as its 404', async () => {
    const store = await connected();
    await store.refresh(CHAT);
    refusal = {
      kind: 'failed_precondition',
      message: 'The approval request is no longer pending.',
      retry: { kind: 'after_refresh', resource: 'core.approval.request.list' },
    };
    await store.respond(CHAT, 'approval-1', {
      kind: 'approval',
      approved: true,
    });
    expect(store.get(CHAT)?.alreadyAnswered).toBe(true);
    refusal = {
      kind: 'not_found',
      message: 'The question was not found.',
      code: 'core.chat.question.notFound',
      retry: { kind: 'never' },
    };
    await store.respond(CHAT, 'question-1', { kind: 'dismiss' });
    expect(store.get(CHAT)?.alreadyAnswered).toBe(false);
    expect(store.get(CHAT)?.sends).toEqual({});
  });

  it('retries a failed decision with the same key, and a refused one as a new answer', async () => {
    const store = await connected();
    await store.refresh(CHAT);
    refusal = {
      kind: 'unavailable',
      message: 'Agentic Core is unavailable.',
      retry: { kind: 'same_idempotency_key' },
    };
    const deny = { kind: 'approval', approved: false } as const;
    await store.respond(CHAT, 'approval-1', deny);
    expect(store.get(CHAT)?.sends['approval-1']?.state).toBe('failed');
    await store.respond(CHAT, 'approval-1', deny);
    const [first, second] = sent('core.approval.request.respond');
    expect(second?._meta).toEqual(first?._meta);
    refusal = {
      kind: 'invalid_argument',
      message: 'this approval takes no reason',
      retry: { kind: 'never' },
    };
    await store.respond(CHAT, 'question-1', { kind: 'dismiss' });
    expect(store.get(CHAT)?.sends['question-1']?.state).toBe('rejected');
  });

  it("retries a shared chat recipient's decision made offline under its key over the web core once it reconnects, never the route (CAN-6924)", async () => {
    let state: 'online' | 'offline' = 'online';
    const live = open();
    await online(live);
    // The real connection behind one that drops. Offline it has no client,
    // as the real one: no manifest, and every call fails unavailable unsent.
    const flaky: WebCoreConnection = {
      getSnapshot: () => ({ ...live.getSnapshot(), state }),
      subscribe: live.subscribe,
      signal: live.signal,
      close: () => Promise.resolve(),
      schemaRevision: (method) =>
        state !== 'online'
          ? 1
          : method === 'core.chat.events'
            ? 6
            : (live.schemaRevision?.(method) ?? 1),
      invoker: {
        ...live.invoker,
        request: (method, params, options) =>
          state === 'online'
            ? live.invoker.request(method, params, options)
            : Promise.resolve({
                ok: false,
                error: {
                  kind: 'unavailable',
                  message: 'The cloud core is offline.',
                  retry: { kind: 'same_idempotency_key' },
                },
              }),
      },
    };
    const shell = {
      chatSummaries: [],
      workspaces: [],
      worktrees: [],
    } as unknown as RemoteControlSessionShellState;
    const shared = { [CHAT]: { workspaceId: PROJECT, worktreeId: TASK } };
    const store = createCloudInteractionStore(async (path, init) => {
      routes.push(`${init?.method ?? 'GET'} ${path}`);
      return Response.json(ROUTE_LIST);
    });
    store.connectWebCore(
      () => flaky,
      (chatId) => {
        const scope = webCoreCommandScope(shell, shared, flaky, chatId);
        return scope === null ? null : { ...scope, chatId };
      },
    );
    // Read online, at revision 6: the recipient's chat is the web core's.
    await store.refresh(CHAT);
    state = 'offline';
    const deny = { kind: 'approval', approved: false } as const;
    await store.respond(CHAT, 'approval-1', deny);
    // Sent nowhere: not to the core, not over the route.
    expect(sent('core.approval.request.respond')).toEqual([]);
    expect(routes).toEqual([]);
    const failed = store.get(CHAT)?.sends['approval-1'];
    expect(failed?.state).toBe('failed');
    state = 'online';
    await store.respond(CHAT, 'approval-1', deny);
    expect(sent('core.approval.request.respond')).toEqual([
      expect.objectContaining({ _meta: { idempotencyKey: failed?.key } }),
    ]);
    expect(store.get(CHAT)?.sends['approval-1']).toBeUndefined();
    expect(routes).toEqual([]);
  });

  it("submits a shared chat recipient's secrets over the web core under their chat, never the route (CAN-6924)", async () => {
    const live = open();
    await online(live);
    // Online at revision 6: the web core names a recipient's chat.
    const serving: WebCoreConnection = {
      ...live,
      getSnapshot: () => live.getSnapshot(),
      subscribe: live.subscribe,
      signal: live.signal,
      invoker: live.invoker,
      schemaRevision: (method) =>
        method === 'core.chat.events'
          ? 6
          : (live.schemaRevision?.(method) ?? 1),
    };
    const shell = {
      chatSummaries: [],
      workspaces: [],
      worktrees: [],
    } as unknown as RemoteControlSessionShellState;
    const shared = { [CHAT]: { workspaceId: PROJECT, worktreeId: TASK } };
    const store = createCloudInteractionStore(async (path, init) => {
      routes.push(`${init?.method ?? 'GET'} ${path}`);
      return Response.json(ROUTE_LIST);
    });
    store.connectWebCore(
      () => serving,
      (chatId) => {
        const scope = webCoreCommandScope(shell, shared, serving, chatId);
        return scope === null ? null : { ...scope, chatId };
      },
    );
    await store.submitSecrets(CHAT, 'secret-1', {
      action: 'provide',
      values: { API_KEY: 'value' },
    });
    expect(sent('core.chat.secretRequest.submit')).toEqual([
      {
        chatId: CHAT,
        interactionId: 'secret-1',
        submissionId: expect.any(String),
        action: 'provide',
        values: { API_KEY: 'value' },
      },
    ]);
    expect(routes).toEqual([]);
    expect(store.get(CHAT)?.secretSends['secret-1']).toBeUndefined();
  });
});
