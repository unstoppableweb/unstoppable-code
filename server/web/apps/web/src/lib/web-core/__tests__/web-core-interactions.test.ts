const MOCK_CHAT = '00000000-0000-4000-8000-0000000000c1';
const mockCapabilities: { current: ('VIEW' | 'PROMPT')[] } = {
  current: ['VIEW', 'PROMPT'],
};
/** False for a shared chat's recipient (CAN-6924). */
const mockOwner = { current: true };
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async () => ({
    actor: {
      isOwner: mockOwner.current,
      capabilities: mockCapabilities.current,
    },
    chat: {
      chatId: MOCK_CHAT,
      workspaceId: '00000000-0000-4000-8000-0000000000a1',
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
    },
  }),
}));
const mockInteractions = jest.fn();
const mockRespond = jest.fn();
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class CoreApiError extends Error {
    status = 0;
  },
  getCoreFacade: () => ({
    listAgentSessionInteractions: (...args: unknown[]) =>
      mockInteractions(...args),
    respondToAgentSessionInteraction: (...args: unknown[]) =>
      mockRespond(...args),
  }),
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async () => ({
        taskChatExternalId: null,
        title: 'Chat',
        modelDefinitionId: null,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      }),
    },
  },
}));
// A decision's keyed replay is the idempotency golden's; here it just runs.
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: (
    _session: unknown,
    _operation: unknown,
    _key: unknown,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => run(),
}));
jest.mock('@/lib/realtime/route-support', () => ({
  isRealtimeStreamEnabled: () => true,
}));
const mockStatuses = jest.fn();
jest.mock('@/lib/mcp-connections/service', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@/lib/mcp-connections/service',
  ),
  listConnectionStatuses: (...args: unknown[]) => mockStatuses(...args),
}));

import { CORE_APPROVAL_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  listCloudChatInteractions,
  respondToCloudChatInteraction,
} from '@/lib/cloud/cloud-chat-interactions';
import { webCorePrincipalId } from '../identity';
import { WEB_CORE_INTERACTION_OPERATIONS } from '../interactions';
import { accountMcpServerNaming } from '@/lib/capabilities/account-mcp-server-naming';
import { outcome, webCoreTestSession } from './outcome';

const LIST = CORE_APPROVAL_QUERY_DEFINITIONS['core.approval.request.list'];
const session = webCoreTestSession(1);

/** Core's pending approvals, newest first as Core lists them. */
const INTERACTIONS = [
  {
    id: 'approval-2',
    type: 'APPROVAL_REQUEST',
    status: 'PENDING',
    runnerInteractionKey: 'tool-loop:2',
    toolCallId: null,
    toolName: 'mcp__github__create_issue',
    // Beyond the 4096 characters `explanation` keeps.
    requestPayload: { input: { title: 'x'.repeat(6000) } },
    createdAt: '2026-11-12T05:00:02.000Z',
  },
  {
    id: 'approval-1',
    type: 'APPROVAL_REQUEST',
    status: 'PENDING',
    runnerInteractionKey: 'harness:1',
    toolCallId: 'call-1',
    toolName: 'Edit',
    deferredAt: '2026-11-26T09:00:00.000Z',
    requestPayload: {
      input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
    },
    createdAt: '2026-11-12T05:00:01.000Z',
  },
];

function list(revision: 2 | 3 | null) {
  const operation =
    WEB_CORE_INTERACTION_OPERATIONS['core.approval.request.list'];
  if (!operation) throw new Error('core.approval.request.list is not served');
  return outcome(
    operation.handle({
      session,
      params: {
        scope: { chatId: MOCK_CHAT },
        states: ['pending'],
        cursor: null,
        limit: 500,
        ...(revision === null ? {} : { revision }),
      },
    }),
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCapabilities.current = ['VIEW', 'PROMPT'];
  mockOwner.current = true;
  mockInteractions.mockResolvedValue(INTERACTIONS);
  mockRespond.mockResolvedValue(undefined);
});

describe('core.approval.request.list revision 2 presents what the interactions route does (CAN-6092)', () => {
  it('gives each request the route card and the caller what the route allows', async () => {
    const answer = await list(2);
    if (!answer.ok) throw new Error(answer.error.message);
    // Declared on the result, not left unchecked.
    const result = LIST.result.parse(answer.result);
    expect(result).toEqual(answer.result);
    const cards = await listCloudChatInteractions({
      chatId: MOCK_CHAT,
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
    });
    // The route's own toolCallId, details and explainable, in its order.
    expect(
      result.requests.map((request) => ({
        id: request.requestId.split('/')[1],
        ...request.presentation,
      })),
    ).toEqual(
      cards.map((card) =>
        card.kind === 'approval'
          ? {
              id: card.id,
              toolCallId: card.toolCallId,
              details: card.details,
              explainable: card.explainable,
            }
          : card,
      ),
    );
    expect(result.viewer).toEqual({
      canAnswerQuestions: true,
      canApprove: true,
    });
  });

  it('tells a member who may only view that they may answer nothing', async () => {
    mockCapabilities.current = ['VIEW'];
    await expect(list(2)).resolves.toMatchObject({
      ok: true,
      result: { viewer: { canAnswerQuestions: false, canApprove: false } },
    });
  });

  it('adds at revision 3 when Core deferred each request, as the route card says (REG-3134)', async () => {
    const answer = await list(3);
    if (!answer.ok) throw new Error(answer.error.message);
    const result = LIST.result.parse(answer.result);
    const cards = await listCloudChatInteractions({
      chatId: MOCK_CHAT,
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
    });
    expect(
      result.requests.map((request) => request.presentation?.deferredAt),
    ).toEqual(cards.map((card) => card.deferredAt));
    expect(cards.map((card) => card.deferredAt)).toEqual([
      '2026-11-26T09:00:00.000Z',
      null,
    ]);
  });

  it('answers a caller without revision 2 the previous result exactly', async () => {
    const answer = await list(null);
    if (!answer.ok) throw new Error(answer.error.message);
    const result = LIST.result.parse(answer.result);
    expect(Object.keys(result).sort()).toEqual(['nextCursor', 'requests']);
    expect(result.requests).toHaveLength(2);
    for (const request of result.requests)
      expect(Object.keys(request)).not.toContain('presentation');
  });
});

const CHAT_SESSION = {
  chatId: MOCK_CHAT,
  accountId: 'core-account-1',
  coreAgentSessionId: 'session-1',
};

/** A harness question (keyed by ids) and a tool-loop one (keyed by text). */
const QUESTIONS = [
  {
    id: 'harness-q',
    type: 'USER_INPUT',
    status: 'PENDING',
    runnerInteractionKey: 'harness:q',
    toolCallId: 'call-h',
    toolName: 'AskUserQuestion',
    requestPayload: {
      questions: [
        {
          id: 'db',
          question: 'Which database?',
          options: [{ id: 'pg', label: 'Postgres' }],
          allowFreeForm: true,
        },
      ],
    },
    createdAt: '2026-11-12T05:00:01.000Z',
  },
  {
    id: 'loop-q',
    type: 'USER_INPUT',
    status: 'PENDING',
    runnerInteractionKey: 'tool-loop:q',
    toolCallId: null,
    toolName: 'ask_user_question',
    requestPayload: {
      args: {
        questions: [{ question: 'Which region?', options: [{ label: 'EU' }] }],
      },
    },
    createdAt: '2026-11-12T05:00:02.000Z',
  },
];

function answer(questionId: string, answers: Record<string, unknown>) {
  const operation =
    WEB_CORE_INTERACTION_OPERATIONS['core.chat.question.respond'];
  if (!operation) throw new Error('core.chat.question.respond is not served');
  return outcome(
    operation.handle({
      session,
      params: { chatId: MOCK_CHAT, questionId, answers },
    }),
  );
}

describe('questions over the web core need no question text, and guests stay on the routes (CAN-6092)', () => {
  it("sends Core the route's payload from the stored questions, without the client's text", async () => {
    mockInteractions.mockResolvedValue(QUESTIONS);
    // The route, with the question text the browser sends it.
    await respondToCloudChatInteraction(
      CHAT_SESSION,
      'harness-q',
      {
        kind: 'answer',
        answers: [
          {
            questionId: 'db',
            question: 'Which database?',
            selectedOptions: ['Postgres'],
            freeformText: 'with pgvector',
          },
        ],
      },
      1,
    );
    await respondToCloudChatInteraction(
      CHAT_SESSION,
      'loop-q',
      {
        kind: 'answer',
        answers: [
          {
            questionId: '0',
            question: 'Which region?',
            selectedOptions: ['EU'],
          },
        ],
      },
      1,
    );
    const viaRoute = mockRespond.mock.calls.map((call) => call[3]);
    mockRespond.mockClear();
    // The web core, keyed by question id with no text.
    await expect(
      answer('harness-q', {
        db: { selectedOptions: ['Postgres'], freeformText: 'with pgvector' },
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      answer('loop-q', { '0': { selectedOptions: ['EU'] } }),
    ).resolves.toMatchObject({ ok: true });
    const viaWebCore = mockRespond.mock.calls.map((call) => call[3]);
    expect(viaWebCore).toEqual(viaRoute);
    // A tool-loop answer is keyed by the stored question's own text.
    expect(viaWebCore[1]).toEqual({ answers: { 'Which region?': 'EU' } });
  });

  it('serves no anonymous principal, so a guest has no connection to use', () => {
    expect(webCorePrincipalId({ externalId: 'guest', isAnonymous: true })).toBe(
      null,
    );
    expect(webCorePrincipalId({ externalId: 'u-1', isAnonymous: false })).toBe(
      'user:u-1',
    );
  });
});

describe("a shared chat's recipient reads and answers interactions as the routes let them (CAN-6924)", () => {
  it('lists, answers a question and decides an approval for a recipient whose share grants PROMPT, and lists only for VIEW', async () => {
    mockOwner.current = false;
    await expect(list(2)).resolves.toMatchObject({
      ok: true,
      result: { viewer: { canAnswerQuestions: true, canApprove: true } },
    });
    mockInteractions.mockResolvedValue(QUESTIONS);
    await expect(
      answer('harness-q', { db: { selectedOptions: ['Postgres'] } }),
    ).resolves.toMatchObject({ ok: true });
    mockInteractions.mockResolvedValue(INTERACTIONS);
    const decide =
      WEB_CORE_INTERACTION_OPERATIONS['core.approval.request.respond'];
    if (!decide) throw new Error('core.approval.request.respond is not served');
    const decision = (idempotencyKey: string) =>
      outcome(
        decide.handle({
          session,
          params: {
            requestId: `${MOCK_CHAT}/approval-1`,
            policyRevision: 0,
            decision: 'allow',
            stopTurn: false,
            message: null,
            createRule: null,
            _meta: { idempotencyKey },
          },
        }),
      );
    await expect(decision('decide-1')).resolves.toMatchObject({ ok: true });
    expect(mockRespond).toHaveBeenCalledTimes(2);

    // VIEW is refused as not found, with the question and the approval both
    // pending, so only the missing PROMPT refuses them.
    mockCapabilities.current = ['VIEW'];
    await expect(list(2)).resolves.toMatchObject({
      ok: true,
      result: { viewer: { canAnswerQuestions: false, canApprove: false } },
    });
    mockInteractions.mockResolvedValue(QUESTIONS);
    await expect(
      answer('harness-q', { db: { selectedOptions: ['Postgres'] } }),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'not_found' } });
    mockInteractions.mockResolvedValue(INTERACTIONS);
    await expect(decision('decide-2')).resolves.toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    expect(mockRespond).toHaveBeenCalledTimes(2);
  });
});

describe('a cloud approval names the account it acts as (CAN-6228)', () => {
  const slack = (id: string, configId: string, label: string) => ({
    id,
    kind: 'CURATED',
    serverKey: 'slack',
    configId,
    status: 'CONNECTED',
    enabled: true,
    isDefault: configId === 'default',
    displayName: 'Slack',
    label,
    brandExternalId: 'canopy',
  });
  const approval = (toolName: string) => ({
    id: 'approval-slack',
    type: 'APPROVAL_REQUEST',
    status: 'PENDING',
    runnerInteractionKey: 'tool-loop:9',
    toolCallId: null,
    toolName,
    requestPayload: { input: { channel: '#launch' } },
    createdAt: '2026-11-14T05:00:00.000Z',
  });
  const owned = {
    chatId: MOCK_CHAT,
    accountId: 'core-account-1',
    coreAgentSessionId: 'session-1',
    userId: 7,
  };

  it('names the account for one of several, from the owner accounts', async () => {
    const accounts = [
      slack('a', 'default', 'acme'),
      slack('b', 'acct-b', 'globex'),
    ];
    mockStatuses.mockResolvedValue(accounts);
    const server = accountMcpServerNaming(
      'slack',
      accounts[1]!,
      accounts,
    ).baseName;
    mockInteractions.mockResolvedValue([
      approval(`mcp__${server}__send_message`),
    ]);
    const [card] = await listCloudChatInteractions(owned);
    expect(card).toMatchObject({
      kind: 'approval',
      details: {
        kind: 'mcp',
        server,
        tool: 'send_message',
        connector: 'Slack',
        account: 'globex',
      },
    });
    expect(mockStatuses).toHaveBeenCalledWith(7);
  });

  it('reads as before for an only account, and reads nothing without an MCP approval', async () => {
    mockStatuses.mockResolvedValue([slack('a', 'default', 'acme')]);
    mockInteractions.mockResolvedValue([approval('mcp__slack__send_message')]);
    const [card] = await listCloudChatInteractions(owned);
    expect(card).toMatchObject({
      details: { kind: 'mcp', server: 'slack', tool: 'send_message' },
    });
    expect(card?.kind === 'approval' && card.details).not.toHaveProperty(
      'account',
    );
    mockStatuses.mockClear();
    mockInteractions.mockResolvedValue([INTERACTIONS[1]]);
    await listCloudChatInteractions(owned);
    expect(mockStatuses).not.toHaveBeenCalled();
  });
});

describe('the web core grants no offered rule, so an answer naming one is refused (CAN-9137)', () => {
  const decide =
    WEB_CORE_INTERACTION_OPERATIONS['core.approval.request.respond'];
  const answer = (grantId: string | null, idempotencyKey: string) => {
    if (!decide) throw new Error('core.approval.request.respond is not served');
    return outcome(
      decide.handle({
        session,
        params: {
          requestId: `${MOCK_CHAT}/approval-1`,
          policyRevision: 0,
          decision: 'allow',
          stopTurn: false,
          message: null,
          revision: 2,
          createRule: null,
          grantId,
          _meta: { idempotencyKey },
        },
      }),
    );
  };

  it('refuses a revision 2 answer that names a grant and leaves the approval pending', async () => {
    await expect(answer('grant-1', 'grant-1')).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition' },
    });
    expect(mockRespond).not.toHaveBeenCalled();
  });

  it('settles a revision 2 answer for this call only, as before', async () => {
    await expect(answer(null, 'once-1')).resolves.toMatchObject({ ok: true });
    expect(mockRespond).toHaveBeenCalledTimes(1);
  });
});
