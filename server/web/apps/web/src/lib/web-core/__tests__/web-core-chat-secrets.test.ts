const MOCK_CHAT = '00000000-0000-4000-8000-0000000000c1';
const CANARY = 'canary-7d0b3c1e-secret-value';
const SHORT_CANARY = 'cn5ab';

let mockCapabilities: ('VIEW' | 'PROMPT')[];
const mockSubmit = jest.fn();
const mockList = jest.fn();
const mockRevoke = jest.fn();
const mockRespond = jest.fn();
const mockVisible: unknown[] = [];
let mockSessionUser: unknown;

jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async () => ({
    actor: { isOwner: true, capabilities: mockCapabilities },
    chat: {
      chatId: MOCK_CHAT,
      workspaceId: '00000000-0000-4000-8000-0000000000a1',
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
    },
  }),
}));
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
    submitAgentSessionSecrets: mockSubmit,
    listAgentSessionSecrets: mockList,
    revokeAgentSessionSecret: mockRevoke,
    listAgentSessionInteractions: async () => [mockSecretRequest],
    respondToAgentSessionInteraction: mockRespond,
  }),
}));
jest.mock('@/lib/logger', () => {
  const record = (...args: unknown[]) => mockVisible.push(args);
  const logger = { info: record, warn: record, error: record, debug: record };
  return { loggerFor: () => logger, logger };
});
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: mockSessionUser }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/observability/api-route', () => ({
  cloudRoute: (_name: string, handler: (...args: unknown[]) => unknown) =>
    handler,
}));

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SECRET_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  secretRequestAsQuestions,
  secretRequestOfQuestions,
} from '@/lib/cloud/agent-interaction-wire';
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

const mockSecretRequest = {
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

const SUBMIT = 'core.chat.secretRequest.submit';
const LIST = 'core.chat.secret.list';
const REVOKE = 'core.chat.secret.revoke';
const CAPABILITY = 'x-agent-conversation-capabilities';

const session = webCoreTestSession(1);
const guest = { ...session, user: { ...session.user, isAnonymous: true } };
const core = { accountId: 'core-account-1', coreAgentSessionId: 'session-1' };

function operation(name: string) {
  const served = WEB_CORE_CHAT_SECRET_OPERATIONS[name];
  if (!served) throw new Error(`${name} is not served`);
  return served;
}

async function call(
  name: string,
  params: Record<string, unknown> = {},
  caller = session,
) {
  const answer = await outcome(
    operation(name).handle({
      session: caller,
      params: { chatId: MOCK_CHAT, ...params },
    }),
  );
  mockVisible.push(answer);
  return answer;
}

const SUBMISSION = {
  submissionId: '3f6b2c1a-9d4e-4f0a-8b7c-1e2d3c4b5a69',
  action: 'provide',
  values: { API_KEY: CANARY, PIN: SHORT_CANARY },
};

const submit = (change: Record<string, unknown> = {}, caller = session) =>
  call(
    SUBMIT,
    { interactionId: 'interaction-1', ...SUBMISSION, ...change },
    caller,
  );

const refused = (kind: string, code?: string) => ({
  ok: false,
  error: { kind, ...(code === undefined ? {} : { code }) },
});

beforeEach(() => {
  jest.resetAllMocks();
  mockVisible.length = 0;
  mockCapabilities = ['VIEW', 'PROMPT'];
  mockSessionUser = session.user;
  mockSubmit.mockResolvedValue({
    interactionId: 'interaction-1',
    status: 'SUBMITTED',
    secrets: [
      { name: 'API_KEY', state: 'provided' },
      { name: 'PIN', state: 'skipped' },
    ],
  });
});

afterEach(() => {
  const visible = JSON.stringify(mockVisible);
  expect(visible).not.toContain(CANARY);
  expect(visible).not.toContain(SHORT_CANARY);
});

describe('giving a cloud chat the secrets it asked for', () => {
  it('sends the values to Core as the signed-in person and answers with names and states only', async () => {
    const answer = await submit();
    if (!answer.ok) throw new Error(answer.error.message);
    expect(
      CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS[SUBMIT].result.parse(
        answer.result,
      ),
    ).toEqual({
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
      { ...SUBMISSION, answeredByPerson: { userId: session.user.externalId } },
    );
  });

  it.each([
    ['naming another person', { answeredByPerson: { userId: 'someone-else' } }],
    ['declining with values', { action: 'decline' }],
  ])('refuses %s before Core sees it', async (_what, change) => {
    expect(await submit(change)).toMatchObject(refused('invalid_argument'));
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('refuses a guest, and a viewer who cannot send', async () => {
    expect(await submit({}, guest)).toMatchObject(
      refused('permission_denied', 'core.chat.secretRequest.signInRequired'),
    );
    mockCapabilities = ['VIEW'];
    expect(await submit()).toMatchObject(
      refused('not_found', 'core.chat.secretRequest.notFound'),
    );
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it.each<[string, CoreApiError, Record<string, unknown>]>([
    [
      'already answered',
      new CoreApiError(409, 'conflict', 'INTERACTION_ALREADY_RESOLVED'),
      {
        kind: 'failed_precondition',
        code: 'core.chat.secretRequest.alreadyResolved',
        retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
      },
    ],
    [
      'missing a required value',
      new CoreApiError(422, 'invalid', 'SECRET_REQUEST_INVALID', {
        code: 'SECRET_REQUEST_INVALID',
        message: 'The secret submission is invalid.',
        metadata: { field: 'values.PIN', reason: 'required_missing' },
      }),
      {
        kind: 'invalid_argument',
        code: 'core.chat.secretRequest.invalid',
        details: { field: 'values.PIN', reason: 'required_missing' },
      },
    ],
    [
      'gone',
      new CoreApiError(404, 'missing'),
      { kind: 'not_found', code: 'core.chat.secretRequest.notFound' },
    ],
    [
      'sent during an outage',
      new CoreApiError(503, 'down'),
      { kind: 'unavailable', retry: { kind: 'same_request' } },
    ],
  ])('says so when the request is %s', async (_what, failure, error) => {
    mockSubmit.mockRejectedValue(failure);
    const answer = await submit();
    expect(answer).toMatchObject({ ok: false, error });
    if (answer.ok) return;
    CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS[SUBMIT].error.parse(answer.error);
  });

  it.each([
    [200, 'a submission', {}, session],
    [400, 'a bad name', { values: { 'not a name': CANARY } }, session],
    [403, 'a guest', {}, guest],
  ])(
    'answers %s over HTTP to %s, uncached',
    async (status, _what, change, caller) => {
      mockSessionUser = caller.user;
      const response = await submitRoute(
        new Request('https://canopy.test/secrets', {
          method: 'POST',
          body: JSON.stringify({ ...SUBMISSION, ...change }),
        }),
        {
          params: Promise.resolve({
            chatId: MOCK_CHAT,
            interactionId: 'interaction-1',
          }),
        },
      );
      mockVisible.push(await response.text());
      expect(response.status).toBe(status);
      if (status !== 200) {
        expect(mockSubmit).not.toHaveBeenCalled();
        return;
      }
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mockSubmit.mock.calls[0]?.[3]).toMatchObject({
        answeredByPerson: { userId: session.user.externalId },
      });
    },
  );
});

describe('the secrets a chat holds', () => {
  const held = {
    name: 'API_KEY',
    createdAt: '2026-11-16T05:00:00.000Z',
    lastUsedAt: null,
    expiresAt: '2026-11-23T05:00:00.000Z',
  };

  it('are listed by name and date, and revoked by name', async () => {
    mockList.mockResolvedValue([held]);
    const listed = await call(LIST);
    if (!listed.ok) throw new Error(listed.error.message);
    expect(
      CORE_CHAT_SECRET_QUERY_DEFINITIONS[LIST].result.parse(listed.result),
    ).toEqual({ chatId: MOCK_CHAT, secrets: [held] });
    expect(await call(REVOKE, { name: 'API_KEY' })).toMatchObject({
      result: { chatId: MOCK_CHAT, name: 'API_KEY', revoked: true },
    });
    expect(mockRevoke).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      'API_KEY',
    );
  });

  it.each([
    [LIST, {}, mockList, undefined],
    [REVOKE, { name: 'NEVER_HELD' }, mockRevoke, 'SECRET_NOT_FOUND'],
  ])(
    'are not found by %s when Core has none, and are closed to guests',
    async (name, params, coreCall, code) => {
      coreCall.mockRejectedValue(new CoreApiError(404, 'missing', code));
      expect(await call(name, params)).toMatchObject(
        refused('not_found', 'core.chat.secret.notFound'),
      );
      coreCall.mockClear();
      expect(await call(name, params, guest)).toMatchObject(
        refused('permission_denied', 'core.chat.secret.signInRequired'),
      );
      expect(coreCall).not.toHaveBeenCalled();
    },
  );

  it.each([SUBMIT, LIST, REVOKE])(
    'offer %s in the browser only to a signed-in person',
    async (name) => {
      const { available } = operation(name);
      expect(await available?.(session)).toBe(true);
      expect(await available?.(guest)).toBe(false);
      expect(
        Object.keys({
          ...WEB_CORE_CLIENT_DEFINITIONS.instructions,
          ...WEB_CORE_CLIENT_DEFINITIONS.queries,
        }),
      ).toContain(name);
    },
  );
});

describe('a secret request in the chat', () => {
  it('shows its reason and names, and survives the trip through the chat’s questions', async () => {
    const [shown] = await listCloudChatInteractions({
      chatId: MOCK_CHAT,
      ...core,
    });
    const { reason, secrets } = mockSecretRequest.requestPayload;
    expect(shown).toEqual({
      kind: 'secret_request',
      id: 'interaction-1',
      toolCallId: 'call-secrets-1',
      reason,
      secrets,
    });
    if (shown?.kind !== 'secret_request') throw new Error('not a request');
    const questions = secretRequestAsQuestions(shown);
    expect(questions[0]?.secretRequest).toMatchObject({
      accessMode: 'cloud',
      storage: 'encrypted',
    });
    expect(
      secretRequestOfQuestions(JSON.parse(JSON.stringify(questions))),
    ).toEqual({ reason, secrets });
  });

  it('is never answered as a question', async () => {
    expect(
      await respondToCloudChatInteraction(
        { chatId: MOCK_CHAT, ...core },
        'interaction-1',
        { kind: 'dismiss' },
        1,
      ),
    ).toEqual({ kind: 'invalid', message: SECRET_REQUEST_ANSWER_REFUSAL });
    expect(mockRespond).not.toHaveBeenCalled();
  });

  it('asks for attention when it arrives and leaves the chat once answered', () => {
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
    const resolved = (type: string) =>
      questionOf({
        type: 'interaction.resolved',
        payload: { interactionId: 'interaction-1', type },
      });
    expect(resolved('SECRET_REQUEST')).toEqual(['interaction-1']);
    expect(resolved('APPROVAL_REQUEST')).toEqual([]);
  });

  it('is asked for only when a signed-in person’s app says it can answer one', async () => {
    const answers = (capabilities: string, { user } = session) =>
      senderAnswersSecretRequests({
        kind: 'session',
        user,
        request: new Request('https://canopy.test/', {
          headers: { [CAPABILITY]: capabilities },
        }),
      });
    expect(await answers('agent_tasks, secret_requests')).toBe(true);
    expect(await answers('agent_tasks')).toBe(false);
    expect(await answers('secret_requests', guest)).toBe(false);
    expect(await senderAnswersSecretRequests({ kind: 'api' })).toBe(false);
    expect(BACKEND_API_CORS_ALLOW_HEADERS.toLowerCase().split(',')).toContain(
      CAPABILITY,
    );
  });
});

describe('the Secrets chip in the browser', () => {
  const secrets = [{ name: 'API_KEY', lastUsedAt: null }];
  const route =
    (status: number, body: unknown = {}) =>
    async () =>
      Response.json(body, { status });
  const connection = (state: string, error: Record<string, unknown>) => ({
    getSnapshot: () => ({ state, authorityId: null, generation: 0, error }),
    invoker: { request: async () => ({ ok: false, error }) },
  });
  const never = { kind: 'never' };
  const lost = connection('online', { kind: 'not_found', retry: never });
  const none = connection('online', {
    kind: 'not_found',
    code: 'core.chat.secret.notFound',
    retry: never,
  });
  const off = connection('offline', { kind: 'unavailable', retry: never });

  it.each([
    ['the secrets', route(200, { secrets }), undefined, secrets, true],
    ['none when the chat has none', route(404), undefined, [], true],
    ['what it had during an outage', route(503), undefined, null, false],
    [
      'the route’s when the web core is off',
      route(200, { secrets }),
      off,
      secrets,
      true,
    ],
    ['none when the web core has none', route(500), none, [], true],
    [
      'what it had on a lost connection',
      route(200, { secrets }),
      lost,
      null,
      false,
    ],
  ])('shows %s', async (_what, fetchRoute, web, listed, revoked) => {
    expect(
      await Reflect.apply(listCloudChatSecrets, undefined, [
        MOCK_CHAT,
        fetchRoute,
        web,
      ]),
    ).toEqual(listed);
    expect(
      await Reflect.apply(revokeCloudChatSecret, undefined, [
        MOCK_CHAT,
        'API_KEY',
        fetchRoute,
        web,
      ]),
    ).toBe(revoked);
  });
});

describe('secrets on the wire to Core', () => {
  const facade = jest
    .requireActual<typeof import('@/lib/agentic-core/core-facade')>(
      '@/lib/agentic-core/core-facade',
    )
    .createCoreFacade({
      baseUrl: 'https://core.test',
      authToken: 'token',
      cloudAgentId: 'agent',
    });
  const sent: Request[] = [];
  const realFetch = global.fetch;
  const answerWith = (response: () => Response) => {
    global.fetch = async (url, init) => {
      sent.push(new Request(url, init));
      return response();
    };
  };
  const base = 'https://core.test/context-accounts/acct/agent-sessions/sess';
  afterEach(() => {
    global.fetch = realFetch;
    sent.length = 0;
  });

  it('are posted once to their request', async () => {
    const answer = {
      interactionId: 'interaction-1',
      status: 'SUBMITTED',
      secrets: [{ name: 'API_KEY', state: 'provided' }],
    };
    answerWith(() => Response.json(answer));
    const body = {
      submissionId: SUBMISSION.submissionId,
      action: 'provide' as const,
      values: SUBMISSION.values,
      answeredByPerson: { userId: 'u-1' },
    };
    expect(
      await facade.submitAgentSessionSecrets(
        'acct',
        'sess',
        'interaction-1',
        body,
      ),
    ).toEqual(answer);
    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST ${base}/interactions/interaction-1/secrets`,
    ]);
    expect(await sent[0]?.json()).toEqual(body);
  });

  it('are revoked by name, failing with Core’s code when it has none', async () => {
    answerWith(() => new Response(null, { status: 204 }));
    await facade.revokeAgentSessionSecret('acct', 'sess', 'API_KEY');
    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `DELETE ${base}/secrets/API_KEY`,
    ]);
    answerWith(() =>
      Response.json(
        { code: 'SECRET_NOT_FOUND', message: 'Secret not found' },
        { status: 404 },
      ),
    );
    await expect(
      facade.revokeAgentSessionSecret('acct', 'sess', 'NEVER_HELD'),
    ).rejects.toMatchObject({ status: 404, code: 'SECRET_NOT_FOUND' });
  });

  it('are offered with a message only when the sender can answer', async () => {
    answerWith(() => Response.json({}, { status: 500 }));
    for (const secretRequests of [true, false])
      await facade
        .postMessage('acct', 'sess', { text: 'hi' }, { secretRequests })
        .catch(() => undefined);
    expect(sent.map(({ headers }) => headers.get(CAPABILITY))).toEqual([
      'secret_requests',
      null,
    ]);
  });
});
