/**
 * Agent secret requests in cloud chats (agent-secret-requests, unit U5):
 * the web core's core.chat.secretRequest.submit, core.chat.secret.list and
 * core.chat.secret.revoke, the submit route the browser uses before it moves
 * onto the web core, the pending request's projection, and the send
 * capability. Values reach Agentic Core only in the submit body, answered by
 * the session's own person; nothing else carries or logs one.
 */
const MOCK_CHAT = '00000000-0000-4000-8000-0000000000c1';
const CANARY = 'canary-7d0b3c1e-secret-value';
const SHORT_CANARY = 'cn5ab';

const mockCapabilities: { current: ('VIEW' | 'PROMPT')[] } = {
  current: ['VIEW', 'PROMPT'],
};
const mockFlag = { on: true };
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async () => ({
    actor: { isOwner: true, capabilities: mockCapabilities.current },
    chat: {
      chatId: MOCK_CHAT,
      workspaceId: '00000000-0000-4000-8000-0000000000a1',
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
    },
  }),
}));
jest.mock('@/lib/feature-flags/agent-secret-requests', () => ({
  isAgentSecretRequestsEnabledFor: async (user: { isAnonymous: boolean }) =>
    !user.isAnonymous && mockFlag.on,
}));

const mockSubmit = jest.fn();
const mockList = jest.fn();
const mockRevoke = jest.fn();
const mockInteractions = jest.fn();
const mockRespond = jest.fn();
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class CoreApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string,
      readonly body?: unknown,
    ) {
      super(message);
    }
  },
  getCoreFacade: () => ({
    submitAgentSessionSecrets: (...args: unknown[]) => mockSubmit(...args),
    listAgentSessionSecrets: (...args: unknown[]) => mockList(...args),
    revokeAgentSessionSecret: (...args: unknown[]) => mockRevoke(...args),
    listAgentSessionInteractions: (...args: unknown[]) =>
      mockInteractions(...args),
    respondToAgentSessionInteraction: (...args: unknown[]) =>
      mockRespond(...args),
  }),
}));
const mockLogged: unknown[] = [];
jest.mock('@/lib/logger', () => {
  const record =
    (level: string) =>
    (...args: unknown[]): void => {
      mockLogged.push([level, ...args]);
    };
  const logger = {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
  return { loggerFor: () => logger, logger };
});
const mockSessionUser: { current: unknown } = { current: null };
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({
    ok: true,
    user: mockSessionUser.current,
  }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
// chat-feed and the attention schema load modules that open Prisma; these
// tests read neither database.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/observability/api-route', () => ({
  cloudRoute:
    (_name: string, handler: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      handler(...args),
}));

import { CoreApiError as MockCoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SECRET_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  parseCoreAgentSessionInteractions,
  secretRequestAsQuestions,
  secretRequestOfQuestions,
  CLOUD_SECRET_REQUEST_UPDATE_TEXT,
} from '@/lib/cloud/agent-interaction-wire';
import {
  AGENT_CONVERSATION_CAPABILITIES_HEADER,
  announcesSecretRequests,
} from '@/lib/cloud/agent-secret-wire';
import { BACKEND_API_CORS_ALLOW_HEADERS } from '@/lib/backend-api/cors';
import {
  WEB_CORE_CLIENT_DEFINITIONS,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  listCloudChatInteractions,
  respondToCloudChatInteraction,
  SECRET_REQUEST_ANSWER_REFUSAL,
} from '@/lib/cloud/cloud-chat-interactions';
import { senderAnswersSecretRequests } from '@/lib/cloud/cloud-chat-secrets';
import { POST as submitRoute } from '@/app/api/cloud/chats/[chatId]/interactions/[interactionId]/secrets/route';
import { WEB_CORE_CHAT_SECRET_OPERATIONS } from '../chat-secrets';
import { questionOf } from '../chat-feed';
import { interactionEventSchema } from '@/lib/cloud/cloud-chat-attention';
import {
  listCloudChatSecrets,
  revokeCloudChatSecret,
} from '@/lib/cloud-client/cloud-chat-secrets-client';
import { outcome, webCoreTestSession } from './outcome';

const SUBMIT =
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS['core.chat.secretRequest.submit'];
const REVOKE =
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS['core.chat.secret.revoke'];
const LIST = CORE_CHAT_SECRET_QUERY_DEFINITIONS['core.chat.secret.list'];

const session = webCoreTestSession(1);
const guestSession = {
  ...session,
  user: { ...session.user, isAnonymous: true },
};
const SUBMISSION_ID = '3f6b2c1a-9d4e-4f0a-8b7c-1e2d3c4b5a69';

function operation(name: string) {
  const served = WEB_CORE_CHAT_SECRET_OPERATIONS[name];
  if (!served) throw new Error(`${name} is not served`);
  return served;
}

function call(name: string, params: Record<string, unknown>, caller = session) {
  return outcome(operation(name).handle({ session: caller, params }));
}

function provide(values: Record<string, string> = { API_KEY: CANARY }) {
  return call('core.chat.secretRequest.submit', {
    chatId: MOCK_CHAT,
    interactionId: 'interaction-1',
    submissionId: SUBMISSION_ID,
    action: 'provide',
    values,
  });
}

/** Everything a test could leak a value into, as one string. */
function everythingVisible(...answers: unknown[]): string {
  return JSON.stringify([answers, mockLogged]);
}

const SECRET_REQUEST = {
  id: 'interaction-1',
  type: 'SECRET_REQUEST',
  status: 'PENDING',
  runnerInteractionKey: 'harness:secrets-1',
  toolCallId: 'call-secrets-1',
  toolName: 'RequestSecrets',
  requestPayload: {
    toolName: 'RequestSecrets',
    reason: 'Run the staging migration.',
    secrets: [
      { name: 'API_KEY', label: 'API key', kind: 'token' },
      { name: 'PIN', required: false, hint: { minLength: 4 } },
    ],
  },
  createdAt: '2026-11-16T05:00:00.000Z',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockLogged.length = 0;
  mockCapabilities.current = ['VIEW', 'PROMPT'];
  mockFlag.on = true;
  mockSessionUser.current = session.user;
  mockSubmit.mockResolvedValue({
    interactionId: 'interaction-1',
    status: 'SUBMITTED',
    secrets: [
      { name: 'API_KEY', state: 'provided' },
      { name: 'PIN', state: 'skipped' },
    ],
  });
  mockList.mockResolvedValue([
    {
      name: 'API_KEY',
      createdAt: '2026-11-16T05:00:00.000Z',
      lastUsedAt: null,
      expiresAt: '2026-11-23T05:00:00.000Z',
    },
  ]);
  mockRevoke.mockResolvedValue(undefined);
  mockInteractions.mockResolvedValue([SECRET_REQUEST]);
});

describe('core.chat.secretRequest.submit', () => {
  it('sends the values to Core as the session person and answers names and states only', async () => {
    const answer = await provide({ API_KEY: CANARY, PIN: SHORT_CANARY });
    if (!answer.ok) throw new Error(answer.error.message);
    expect(SUBMIT.result.parse(answer.result)).toEqual({
      chatId: MOCK_CHAT,
      interactionId: 'interaction-1',
      status: 'submitted',
      secrets: [
        { name: 'API_KEY', state: 'provided' },
        { name: 'PIN', state: 'skipped' },
      ],
    });
    expect(mockSubmit).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      'interaction-1',
      {
        submissionId: SUBMISSION_ID,
        action: 'provide',
        values: { API_KEY: CANARY, PIN: SHORT_CANARY },
        answeredByPerson: { userId: session.user.externalId },
      },
    );
    const visible = everythingVisible(answer);
    expect(visible).not.toContain(CANARY);
    expect(visible).not.toContain(SHORT_CANARY);
  });

  it('never takes the person from params', async () => {
    const answer = await call('core.chat.secretRequest.submit', {
      chatId: MOCK_CHAT,
      interactionId: 'interaction-1',
      submissionId: SUBMISSION_ID,
      action: 'decline',
      answeredByPerson: { userId: 'someone-else' },
    });
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.error.kind).toBe('invalid_argument');
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('refuses a guest, a viewer who cannot send, and a person with the feature off', async () => {
    const guest = await call(
      'core.chat.secretRequest.submit',
      {
        chatId: MOCK_CHAT,
        interactionId: 'interaction-1',
        submissionId: SUBMISSION_ID,
        action: 'provide',
        values: { API_KEY: CANARY },
      },
      guestSession,
    );
    expect(guest).toMatchObject({
      ok: false,
      error: {
        kind: 'permission_denied',
        code: 'core.chat.secretRequest.signInRequired',
      },
    });
    mockCapabilities.current = ['VIEW'];
    expect(await provide()).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.chat.secretRequest.notFound' },
    });
    mockCapabilities.current = ['VIEW', 'PROMPT'];
    mockFlag.on = false;
    expect(await provide()).toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        code: 'core.chat.secretRequest.unavailable',
      },
    });
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(everythingVisible(guest)).not.toContain(CANARY);
  });

  it('retries under the same submissionId, which Core replays', async () => {
    const first = await provide();
    const second = await provide();
    expect(first).toEqual(second);
    expect(mockSubmit.mock.calls.map((args) => args[3].submissionId)).toEqual([
      SUBMISSION_ID,
      SUBMISSION_ID,
    ]);
  });

  it("maps Core's 409, 422, 404 and outage to typed refusals without a value", async () => {
    mockSubmit.mockRejectedValueOnce(
      new MockCoreApiError(
        409,
        'agentic-core request failed with 409',
        'INTERACTION_ALREADY_RESOLVED',
      ),
    );
    const settled = await provide();
    expect(settled).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.chat.secretRequest.alreadyResolved',
        retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
      },
    });
    mockSubmit.mockRejectedValueOnce(
      new MockCoreApiError(
        422,
        'agentic-core request failed with 422',
        'SECRET_REQUEST_INVALID',
        {
          code: 'SECRET_REQUEST_INVALID',
          message: 'The secret submission is invalid.',
          metadata: { field: 'values.PIN', reason: 'required_missing' },
        },
      ),
    );
    const invalid = await provide();
    expect(invalid).toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'core.chat.secretRequest.invalid',
        details: { field: 'values.PIN', reason: 'required_missing' },
      },
    });
    if (!invalid.ok) expect(SUBMIT.error.parse(invalid.error)).toBeTruthy();
    mockSubmit.mockRejectedValueOnce(
      new MockCoreApiError(404, 'agentic-core request failed with 404'),
    );
    expect(await provide()).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.chat.secretRequest.notFound' },
    });
    mockSubmit.mockRejectedValueOnce(
      new MockCoreApiError(503, 'agentic-core request failed with 503'),
    );
    expect(await provide()).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(everythingVisible(settled, invalid)).not.toContain(CANARY);
  });

  it('refuses a decline that carries values before Core sees it', async () => {
    const answer = await call('core.chat.secretRequest.submit', {
      chatId: MOCK_CHAT,
      interactionId: 'interaction-1',
      submissionId: SUBMISSION_ID,
      action: 'decline',
      values: { API_KEY: CANARY },
    });
    expect(answer).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(everythingVisible(answer)).not.toContain(CANARY);
  });
});

describe('the rollout gate', () => {
  it('lists the operations only for a signed-in person with the flag on', async () => {
    for (const name of Object.keys(WEB_CORE_CHAT_SECRET_OPERATIONS)) {
      const available = operation(name).available;
      if (available === undefined) throw new Error(`${name} has no gate`);
      expect(await available(session)).toBe(true);
      expect(await available(guestSession)).toBe(false);
      mockFlag.on = false;
      expect(await available(session)).toBe(false);
      mockFlag.on = true;
    }
  });
});

describe('core.chat.secret.list and core.chat.secret.revoke', () => {
  it('lists names and dates, and revokes by name', async () => {
    const listed = await call('core.chat.secret.list', { chatId: MOCK_CHAT });
    if (!listed.ok) throw new Error(listed.error.message);
    expect(LIST.result.parse(listed.result)).toEqual({
      chatId: MOCK_CHAT,
      secrets: [
        {
          name: 'API_KEY',
          createdAt: '2026-11-16T05:00:00.000Z',
          lastUsedAt: null,
          expiresAt: '2026-11-23T05:00:00.000Z',
        },
      ],
    });
    const revoked = await call('core.chat.secret.revoke', {
      chatId: MOCK_CHAT,
      name: 'API_KEY',
    });
    if (!revoked.ok) throw new Error(revoked.error.message);
    expect(REVOKE.result.parse(revoked.result)).toEqual({
      chatId: MOCK_CHAT,
      name: 'API_KEY',
      revoked: true,
    });
    expect(mockRevoke).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      'API_KEY',
    );
  });

  it('answers not found for a name never held, and refuses guests', async () => {
    mockRevoke.mockRejectedValueOnce(
      new MockCoreApiError(404, 'not found', 'SECRET_NOT_FOUND'),
    );
    expect(
      await call('core.chat.secret.revoke', {
        chatId: MOCK_CHAT,
        name: 'NEVER_HELD',
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.chat.secret.notFound' },
    });
    expect(
      await call('core.chat.secret.list', { chatId: MOCK_CHAT }, guestSession),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'permission_denied',
        code: 'core.chat.secret.signInRequired',
      },
    });
  });

  it("lists a session Core no longer holds as not found, as the route's 404", async () => {
    mockList.mockRejectedValueOnce(
      new MockCoreApiError(404, 'agentic-core request failed with 404'),
    );
    expect(
      await call('core.chat.secret.list', { chatId: MOCK_CHAT }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'core.chat.secret.notFound' },
    });
  });
});

describe('the submit route the browser uses before the web core', () => {
  function post(body: unknown): Promise<Response> {
    return submitRoute(
      new Request(
        `https://canopy.test/api/cloud/chats/${MOCK_CHAT}/interactions/interaction-1/secrets`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
      {
        params: Promise.resolve({
          chatId: MOCK_CHAT,
          interactionId: 'interaction-1',
        }),
      },
    );
  }

  it('answers as the web core does, no-store, and never echoes a value', async () => {
    const ok = await post({
      submissionId: SUBMISSION_ID,
      action: 'provide',
      values: { API_KEY: CANARY },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const okText = await ok.text();
    expect(okText).not.toContain(CANARY);
    expect(mockSubmit.mock.calls[0]?.[3]).toMatchObject({
      answeredByPerson: { userId: session.user.externalId },
    });
    const bad = await post({
      submissionId: SUBMISSION_ID,
      action: 'provide',
      values: { 'not a name': CANARY },
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain(CANARY);
    mockSessionUser.current = guestSession.user;
    const guest = await post({
      submissionId: SUBMISSION_ID,
      action: 'provide',
      values: { API_KEY: CANARY },
    });
    expect(guest.status).toBe(403);
    expect(everythingVisible()).not.toContain(CANARY);
  });
});

describe('a pending SECRET_REQUEST as the chat shows it', () => {
  it("parses Core's list with a secret request among other interactions", () => {
    expect(
      parseCoreAgentSessionInteractions([
        SECRET_REQUEST,
        { ...SECRET_REQUEST, id: 'q-1', type: 'USER_INPUT' },
      ]),
    ).toHaveLength(2);
  });

  it('presents names, labels and the reason, and rides the snapshot as one question', async () => {
    const [shown] = await listCloudChatInteractions({
      chatId: MOCK_CHAT,
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
    });
    expect(shown).toEqual({
      kind: 'secret_request',
      id: 'interaction-1',
      toolCallId: 'call-secrets-1',
      reason: 'Run the staging migration.',
      secrets: [
        { name: 'API_KEY', label: 'API key', kind: 'token' },
        { name: 'PIN', required: false, hint: { minLength: 4 } },
      ],
    });
    if (shown?.kind !== 'secret_request') throw new Error('not a request');
    const questions = secretRequestAsQuestions(shown);
    // An older client reads the question and is told to update.
    expect(questions[0]?.question).toBe(CLOUD_SECRET_REQUEST_UPDATE_TEXT);
    expect(questions[0]?.secretRequest).toMatchObject({
      accessMode: 'cloud',
      storage: 'encrypted',
    });
    expect(
      secretRequestOfQuestions(JSON.parse(JSON.stringify(questions))),
    ).toEqual({
      reason: shown.reason,
      secrets: shown.secrets,
    });
  });

  it('is never answered as a question', async () => {
    const answered = await respondToCloudChatInteraction(
      {
        chatId: MOCK_CHAT,
        accountId: 'core-account-1',
        coreAgentSessionId: 'session-1',
      },
      'interaction-1',
      { kind: 'dismiss' },
      1,
    );
    expect(answered).toEqual({
      kind: 'invalid',
      message: SECRET_REQUEST_ANSWER_REFUSAL,
    });
    expect(mockRespond).not.toHaveBeenCalled();
  });
});

describe('the browser can carry the capability and reach the operations', () => {
  it('lets the capability header through CORS preflight', () => {
    expect(BACKEND_API_CORS_ALLOW_HEADERS.toLowerCase().split(',')).toContain(
      AGENT_CONVERSATION_CAPABILITIES_HEADER,
    );
  });

  it("registers the operations on the browser's web core connection", () => {
    expect(Object.keys(WEB_CORE_CLIENT_DEFINITIONS.instructions)).toEqual(
      expect.arrayContaining([
        'core.chat.secretRequest.submit',
        'core.chat.secret.revoke',
      ]),
    );
    expect(Object.keys(WEB_CORE_CLIENT_DEFINITIONS.queries)).toContain(
      'core.chat.secret.list',
    );
  });
});

describe("a secret request's settle reaches clients", () => {
  it('names a resolved secret request for removal, as a question', () => {
    expect(
      questionOf({
        type: 'interaction.resolved',
        payload: { interactionId: 'interaction-1', type: 'SECRET_REQUEST' },
      }),
    ).toEqual(['interaction-1']);
    expect(
      questionOf({
        type: 'interaction.resolved',
        payload: { interactionId: 'approval-1', type: 'APPROVAL_REQUEST' },
      }),
    ).toEqual([]);
  });

  it("takes Core's secret request attention events", () => {
    expect(
      interactionEventSchema.safeParse({
        version: 1,
        eventId: 'event-1',
        type: 'interaction.requested',
        occurredAt: '2026-11-16T05:00:00.000Z',
        contextAccountId: 'core-account-1',
        agentSessionId: 'session-1',
        interactionId: 'interaction-1',
        interactionType: 'SECRET_REQUEST',
        status: 'PENDING',
        toolName: 'RequestSecrets',
        expiresAt: null,
      }).success,
    ).toBe(true);
  });
});

describe("the browser's Secrets chip client", () => {
  const answer =
    (status: number, body: unknown = {}) =>
    async () =>
      new Response(JSON.stringify(body), { status });

  it('keeps what shows on an outage and shows none when the chat has none for this person', async () => {
    expect(await listCloudChatSecrets(MOCK_CHAT, answer(503))).toBeNull();
    expect(await listCloudChatSecrets(MOCK_CHAT, answer(404))).toEqual([]);
    expect(
      await listCloudChatSecrets(
        MOCK_CHAT,
        answer(200, {
          secrets: [{ name: 'API_KEY', lastUsedAt: null, createdAt: 'x' }],
        }),
      ),
    ).toEqual([{ name: 'API_KEY', lastUsedAt: null }]);
    expect(await revokeCloudChatSecret(MOCK_CHAT, 'API_KEY', answer(404))).toBe(
      true,
    );
    expect(await revokeCloudChatSecret(MOCK_CHAT, 'API_KEY', answer(503))).toBe(
      false,
    );
  });

  it('takes the routes once the web core refused the connection for good (CAN-6859)', async () => {
    const requested: string[] = [];
    // Only the snapshot and the invoker are read.
    const refused = {
      getSnapshot: () => ({
        state: 'offline',
        authorityId: null,
        generation: 0,
        error: {
          kind: 'unavailable',
          message: 'The web core is not configured.',
          retry: { kind: 'never' },
        },
      }),
      invoker: {
        request: (method: string) => {
          requested.push(method);
          return Promise.resolve({
            ok: false,
            error: { kind: 'unavailable', retry: { kind: 'never' } },
          });
        },
      },
    } as unknown as WebCoreConnection;
    const routes: string[] = [];
    const route =
      (body: unknown) =>
      async (path: string, init?: RequestInit): Promise<Response> => {
        routes.push(`${init?.method ?? 'GET'} ${path}`);
        return new Response(JSON.stringify(body), { status: 200 });
      };
    expect(
      await listCloudChatSecrets(
        MOCK_CHAT,
        route({ secrets: [{ name: 'API_KEY', lastUsedAt: null }] }),
        refused,
      ),
    ).toEqual([{ name: 'API_KEY', lastUsedAt: null }]);
    expect(
      await revokeCloudChatSecret(MOCK_CHAT, 'API_KEY', route({}), refused),
    ).toBe(true);
    expect(requested).toEqual([]);
    expect(routes).toEqual([
      `GET /cloud/chats/${MOCK_CHAT}/secrets`,
      `DELETE /cloud/chats/${MOCK_CHAT}/secrets/API_KEY`,
    ]);
  });

  it("reads only the operation's own not found as the route's 404, never a lost connection's", async () => {
    let error: Record<string, unknown> = {};
    const online = {
      getSnapshot: () => ({
        state: 'online',
        authorityId: 'web-core',
        generation: 1,
        error: null,
      }),
      invoker: {
        request: () => Promise.resolve({ ok: false, error }),
      },
    } as unknown as WebCoreConnection;
    const routes: string[] = [];
    const unused = async (path: string): Promise<Response> => {
      routes.push(path);
      return new Response('{}', { status: 200 });
    };
    // The connection route's 404 once the connection is gone (core-transport).
    error = {
      kind: 'not_found',
      message: 'The web core answered HTTP 404.',
      retry: { kind: 'never' },
    };
    expect(await listCloudChatSecrets(MOCK_CHAT, unused, online)).toBeNull();
    expect(
      await revokeCloudChatSecret(MOCK_CHAT, 'API_KEY', unused, online),
    ).toBe(false);
    error = { ...error, code: 'core.chat.secret.notFound' };
    expect(await listCloudChatSecrets(MOCK_CHAT, unused, online)).toEqual([]);
    expect(
      await revokeCloudChatSecret(MOCK_CHAT, 'API_KEY', unused, online),
    ).toBe(true);
    // Every answer came from the connection: no route was called.
    expect(routes).toEqual([]);
  });
});

describe("the Core facade's secret calls", () => {
  type Facade = typeof import('@/lib/agentic-core/core-facade');
  const actual = jest.requireActual<Facade>('@/lib/agentic-core/core-facade');
  const facade = actual.createCoreFacade({
    baseUrl: 'https://core.test',
    authToken: 'token',
    cloudAgentId: 'agent',
  });
  const seen: { url: string; init: RequestInit }[] = [];
  const realFetch = global.fetch;
  const respond = (response: () => Response) => {
    global.fetch = jest.fn(async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return response();
    });
  };
  afterEach(() => {
    global.fetch = realFetch;
    seen.length = 0;
  });

  it("takes Core's 204 revoke as done", async () => {
    respond(() => new Response(null, { status: 204 }));
    await expect(
      facade.revokeAgentSessionSecret('acct', 'sess', 'API_KEY'),
    ).resolves.toBeUndefined();
    expect(seen[0]?.url).toBe(
      'https://core.test/context-accounts/acct/agent-sessions/sess/secrets/API_KEY',
    );
    expect(seen[0]?.init.method).toBe('DELETE');
  });

  it("maps Core's revoke 404 to its error code", async () => {
    respond(() =>
      Response.json(
        { code: 'SECRET_NOT_FOUND', message: 'Secret not found' },
        { status: 404 },
      ),
    );
    await expect(
      facade.revokeAgentSessionSecret('acct', 'sess', 'NEVER_HELD'),
    ).rejects.toMatchObject({ status: 404, code: 'SECRET_NOT_FOUND' });
  });

  it('posts the submission to the interaction once and reads its answer', async () => {
    respond(() =>
      Response.json({
        interactionId: 'interaction-1',
        status: 'SUBMITTED',
        secrets: [{ name: 'API_KEY', state: 'provided' }],
      }),
    );
    const result = await facade.submitAgentSessionSecrets(
      'acct',
      'sess',
      'interaction-1',
      {
        submissionId: SUBMISSION_ID,
        action: 'provide',
        values: { API_KEY: CANARY },
        answeredByPerson: { userId: 'u-1' },
      },
    );
    expect(result.status).toBe('SUBMITTED');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(
      'https://core.test/context-accounts/acct/agent-sessions/sess/interactions/interaction-1/secrets',
    );
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  it('announces secret_requests on a message post only when asked', async () => {
    respond(() => Response.json({}, { status: 500 }));
    const post = (secretRequests: boolean) =>
      facade
        .postMessage('acct', 'sess', { text: 'hi' }, { secretRequests })
        .catch(() => undefined);
    await post(true);
    await post(false);
    const header = (index: number) =>
      new Headers(seen[index]?.init.headers).get(
        'x-agent-conversation-capabilities',
      );
    expect(header(0)).toBe('secret_requests');
    expect(header(1)).toBeNull();
  });
});

describe('the send capability', () => {
  const announcing = (value: string | null) => {
    const headers = new Headers();
    if (value !== null) headers.set('x-agent-conversation-capabilities', value);
    return new Request('https://canopy.test/', { headers });
  };

  it('is announced only for a signed-in person whose client announced it, with the feature on', async () => {
    expect(
      announcesSecretRequests(
        announcing('agent_tasks, secret_requests').headers,
      ),
    ).toBe(true);
    expect(announcesSecretRequests(announcing(null).headers)).toBe(false);
    const sender = (request: Request, user = session.user) => ({
      kind: 'session' as const,
      user,
      request,
    });
    expect(
      await senderAnswersSecretRequests(sender(announcing('secret_requests'))),
    ).toBe(true);
    expect(await senderAnswersSecretRequests(sender(announcing(null)))).toBe(
      false,
    );
    expect(
      await senderAnswersSecretRequests(
        sender(announcing('secret_requests'), guestSession.user),
      ),
    ).toBe(false);
    expect(await senderAnswersSecretRequests({ kind: 'api' })).toBe(false);
    mockFlag.on = false;
    expect(
      await senderAnswersSecretRequests(sender(announcing('secret_requests'))),
    ).toBe(false);
  });
});
