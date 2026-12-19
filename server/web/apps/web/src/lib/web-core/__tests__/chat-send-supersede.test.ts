/**
 * @jest-environment node
 */
// CAN-6856: core.chat.send.supersede on the web core, the receipt of a
// superseded command, and a send the fence refused.

jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudWorkspace: {
      findUnique: async () => ({
        account: { coreContextAccountId: 'core-account-1' },
      }),
    },
    cloudChat: {
      findUnique: async () => ({
        taskChatExternalId: null,
        createdAt: new Date(0),
      }),
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
const mockChat = {
  chatId: '00000000-0000-4000-8000-0000000000c1',
  workspaceId: '00000000-0000-4000-8000-0000000000a1',
  accountId: 'core-account-1',
  coreAgentSessionId: 'session-2',
  protocolVersion: 2,
  title: 'Chat',
  modelDefinitionId: null,
};
const mockAccess = jest.fn();
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: (...args: unknown[]) => mockAccess(...args),
}));
jest.mock('@/lib/web-core/chat-feed', () => ({ head: async () => 3 }));
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: (
    _session: unknown,
    _operation: unknown,
    _key: unknown,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => run(),
}));
jest.mock('@/lib/agentic-core/core-facade', () => {
  class CoreApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string,
    ) {
      super(message);
    }
  }
  return { CoreApiError, getCoreFacade: () => ({}) };
});
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  chatLineageSessionIds: async () => ['session-1', 'session-2'],
}));
const mockAccepted = jest.fn();
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-conversation-service'),
  acceptedClientRequest: (...args: unknown[]) => mockAccepted(...args),
}));
const mockSendTurn = jest.fn();
jest.mock('@/lib/cloud/cloud-conversation-turn-for-actor', () => ({
  sendCloudConversationTurnForActor: (...args: unknown[]) =>
    mockSendTurn(...args),
}));
const mockSupersede = jest.fn();
const mockFenceState = jest.fn();
jest.mock('@/lib/cloud/cloud-chat-command-fence', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-chat-command-fence'),
  supersedeChatCommand: (...args: unknown[]) => mockSupersede(...args),
  prismaChatCommandFenceStore: {
    fenceState: (...args: unknown[]) => mockFenceState(...args),
  },
}));

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  ChatSendSupersededError,
  ChatSendSupersedePendingError,
} from '@/lib/cloud/cloud-chat-command-fence';
import { conversationRouteError } from '@/lib/cloud/conversation-route-error';
import {
  CORE_INSTRUCTION_DEFINITIONS,
  CoreChatSendReceiptResultSchema,
} from '@canopy/protocol/canopy-core';
import { classifyCloudSendError } from '@/lib/cloud-client/transport/send-error';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

const SCOPE = {
  workspaceId: '00000000-0000-4000-8000-0000000000a1',
  worktreeId: '00000000-0000-4000-8000-0000000000c1',
};
const COMMAND = '00000000-0000-4000-8000-0000000000D1';

function handler(name: string) {
  const operation = WEB_CORE_CHAT_HANDLERS[name];
  if (!operation) throw new Error(`${name} is not registered`);
  return (params: Record<string, unknown>) =>
    outcome(operation.handle({ session: webCoreTestSession(1), params }));
}

const supersede = handler('core.chat.send.supersede');
const receipt = handler('core.chat.send.receipt');
const send = handler('core.chat.message.send');

beforeEach(() => {
  mockAccess.mockReset();
  mockAccess.mockResolvedValue({
    actor: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] },
    chat: mockChat,
  });
  mockSupersede.mockReset();
  mockFenceState.mockReset();
  mockFenceState.mockResolvedValue('none');
  mockAccepted.mockReset();
  mockAccepted.mockResolvedValue(null);
  mockSendTurn.mockReset();
});

describe('core.chat.send.supersede (CAN-6856)', () => {
  const params = { scope: SCOPE, chatId: mockChat.chatId, commandId: COMMAND };

  it('supersedes the lowercase command on the chat its Core account owns', async () => {
    mockSupersede.mockResolvedValue({ outcome: 'superseded' });

    expect(await supersede(params)).toEqual({
      ok: true,
      result: { outcome: 'superseded', commandId: COMMAND.toLowerCase() },
    });
    // As sent: supersede fences Core under it and its lowercase form.
    expect(mockSupersede).toHaveBeenCalledWith({
      chatExternalId: mockChat.chatId,
      accountId: 'core-account-1',
      commandId: COMMAND,
    });
  });

  it('answers a send Core accepted first as applied, with its turn and message', async () => {
    mockSupersede.mockResolvedValue({
      outcome: 'applied',
      sessionId: 'session-1',
      turnId: 'turn-1',
      messageId: 'message-1',
    });

    expect(await supersede(params)).toEqual({
      ok: true,
      result: {
        outcome: 'applied',
        commandId: COMMAND.toLowerCase(),
        entityId: 'turn-1',
        messageId: 'message-1',
      },
    });
  });

  it("refuses as capability_unavailable when a session's Core can't fence, so the client sends again as before", async () => {
    mockSupersede.mockResolvedValue({
      outcome: 'unavailable',
      sessionId: 'session-2',
    });

    expect(await supersede(params)).toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        code: 'core.chat.send.supersede.unavailable',
        retry: { kind: 'never' },
      },
    });
  });

  it('refuses a v1 chat, a command that is not a UUID, and a chat that is gone', async () => {
    mockAccess.mockResolvedValueOnce({
      actor: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] },
      chat: { ...mockChat, protocolVersion: 1 },
    });
    expect(await supersede(params)).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.chat.send.supersede.invalidState',
      },
    });
    expect(await supersede({ ...params, commandId: 'send-1' })).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(mockSupersede).not.toHaveBeenCalled();
    mockSupersede.mockResolvedValue(null);
    expect(await supersede(params)).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
  });
});

describe('core.chat.send.receipt of a superseded command (CAN-6856)', () => {
  const params = {
    scope: { ...SCOPE, chatId: mockChat.chatId },
    commandId: COMMAND.toLowerCase(),
  };

  it('matches a command supersede settled as rejected, in the shape a strict revision-1 client parses', async () => {
    mockFenceState.mockResolvedValue('settled');

    const answer = await receipt(params);
    expect(answer).toEqual({
      ok: true,
      result: {
        outcome: 'matched',
        receipt: {
          commandId: COMMAND.toLowerCase(),
          revision: 0,
          outcome: 'rejected',
        },
      },
    });
    // The receipt schema every shipped client parses with: one built before
    // supersede reads the refusal, never an invalid receipt.
    expect(
      answer.ok && CoreChatSendReceiptResultSchema.safeParse(answer.result),
    ).toMatchObject({ success: true });
    expect(mockFenceState).toHaveBeenCalledWith(
      mockChat.chatId,
      COMMAND.toLowerCase(),
    );
  });

  it('reads a command Core accepted as applied, before any fence', async () => {
    mockAccepted.mockResolvedValue({
      receipt: {
        acceptedStateVersion: '4',
        turn: { turnId: 'turn-2' },
        message: { id: 'message-2' },
      },
      isLatest: true,
    });

    expect(await receipt(params)).toMatchObject({
      ok: true,
      result: {
        outcome: 'matched',
        receipt: { outcome: 'applied', entityId: 'turn-2' },
      },
    });
    expect(mockFenceState).not.toHaveBeenCalled();
  });

  it('is missing while supersede has not settled the command', async () => {
    mockFenceState.mockResolvedValue('pending');

    expect(await receipt(params)).toEqual({
      ok: true,
      result: { outcome: 'missing' },
    });
  });
});

describe('core.chat.message.send of a superseded command (CAN-6856)', () => {
  const params = {
    scope: SCOPE,
    commandId: COMMAND,
    _meta: { idempotencyKey: COMMAND },
    chatId: mockChat.chatId,
    messageId: 'message-1',
    text: 'Sent before Send again',
  };
  // The error schema a shipped client checks a send's error against; one
  // outside it reads as an internal error that never retries.
  const shippedSendError =
    CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'].error;

  it('refuses it for good, without asking again, once its supersede settled', async () => {
    mockSendTurn.mockRejectedValue(new ChatSendSupersededError(COMMAND));

    const answer = await send(params);
    expect(answer).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        message: 'This message was replaced by a later send and was not sent.',
        retry: { kind: 'never' },
        // REST's code, so the web keeps this copy (CAN-6924).
        details: { cloudCode: 'message_superseded' },
      },
    });
    expect(answer.ok || 'code' in answer.error).toBe(false);
    expect(!answer.ok && shippedSendError.safeParse(answer.error).success).toBe(
      true,
    );
    expect(mockSendTurn).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'its supersede is still running',
      () => new ChatSendSupersedePendingError(COMMAND),
    ],
    [
      'Agentic Core fenced it unresolved',
      () => new CoreApiError(409, 'fenced', 'CONVERSATION_COMMAND_FENCED'),
    ],
  ])(
    'asks for a retry with the same command, in a shape every shipped client parses, while %s',
    async (_while, refusal) => {
      mockSendTurn.mockRejectedValue(refusal());

      const answer = await send(params);
      expect(answer).toMatchObject({
        ok: false,
        error: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key', delayMs: 1000 },
        },
      });
      expect(answer.ok || 'code' in answer.error).toBe(false);
      expect(
        !answer.ok && shippedSendError.safeParse(answer.error).success,
      ).toBe(true);
      expect(mockSendTurn).toHaveBeenCalledTimes(1);
    },
  );
});

describe('the REST send routes on a superseded command (CAN-6856)', () => {
  it('answer a settled supersede as a refusal and a running one as a retry, as a shipped browser classifies them', async () => {
    const definitive = conversationRouteError(
      new ChatSendSupersededError(COMMAND),
    );
    expect(definitive?.status).toBe(409);
    const definitiveBody: unknown = await definitive?.json();
    expect(definitiveBody).toMatchObject({
      error: { code: 'message_superseded' },
    });
    expect(classifyCloudSendError(409, definitiveBody).kind).toBe('definitive');
    for (const pending of [
      new ChatSendSupersedePendingError(COMMAND),
      new CoreApiError(409, 'fenced', 'CONVERSATION_COMMAND_FENCED'),
    ]) {
      const response = conversationRouteError(pending);
      expect(response?.status).toBe(503);
      expect(response?.headers.get('Retry-After')).toBe('1');
      const body: unknown = await response?.json();
      expect(body).toMatchObject({
        error: { code: 'message_supersede_pending' },
      });
      // The browser's own classifier: a retry, never a message taken back.
      expect(classifyCloudSendError(503, body, response?.headers).kind).toBe(
        'retryable',
      );
    }
  });
});

// CAN-4186, for both cloud clients (web and desktop reach this handler): a
// send never hands Core its request's abort, and a resend from another
// connection reaches Core under the same request id. That Core then runs the
// turn exactly once is agentic-core's own dedupe, not shown here.
describe('core.chat.message.send across connections (CAN-4186)', () => {
  it('lets Core keep a send whose request ended, and resends under the same id from a new connection', async () => {
    // A stand-in for Core's dedupe: one turn per clientRequestId.
    const turns = new Map<string, string>();
    let reachedCore: () => void = () => undefined;
    const atCore = new Promise<void>((resolve) => {
      reachedCore = resolve;
    });
    let accept: () => void = () => undefined;
    const accepted = new Promise<void>((resolve) => {
      accept = resolve;
    });
    mockSendTurn.mockImplementation(
      async (_actor: unknown, input: { clientRequestId: string }) => {
        if (turns.size === 0) {
          reachedCore();
          await accepted;
        }
        const replayed = turns.has(input.clientRequestId);
        if (!replayed)
          turns.set(input.clientRequestId, `turn-${turns.size + 1}`);
        const turnId = turns.get(input.clientRequestId);
        return {
          replayed,
          acceptedStateVersion: '7',
          turn: { turnId, status: 'RUNNING' },
          message: { id: `message-of-${turnId}` },
        };
      },
    );
    const operation = WEB_CORE_CHAT_HANDLERS['core.chat.message.send'];
    if (!operation) throw new Error('core.chat.message.send is not registered');
    const params = {
      scope: SCOPE,
      chatId: mockChat.chatId,
      commandId: COMMAND,
      _meta: { idempotencyKey: COMMAND },
      messageId: 'message-1',
      text: 'Run the tests',
    };
    const sendOn = (connection: number, request: Request) =>
      outcome(
        operation.handle({
          session: { ...webCoreTestSession(1), request },
          params,
          connection: {
            id: connection,
            externalId: `00000000-0000-4000-8000-00000000000${connection}`,
            subscribe: async () => 'subscription',
          },
        }),
      );

    // Connection A's request ends while Core is accepting its send.
    const ended = new AbortController();
    const first = sendOn(
      1,
      new Request('https://canopy.example.com', { signal: ended.signal }),
    );
    await atCore;
    ended.abort();
    accept();
    expect(await first).toMatchObject({
      ok: true,
      result: { outcome: 'applied', entityId: 'turn-1' },
    });
    // The client reconnects on connection B and sends the same command again.
    expect(
      await sendOn(2, new Request('https://canopy.example.com')),
    ).toMatchObject({
      ok: true,
      result: {
        outcome: 'already_applied',
        entityId: 'turn-1',
        commandId: COMMAND.toLowerCase(),
      },
    });
    expect(turns.size).toBe(1);
    for (const [, input, options] of mockSendTurn.mock.calls as Array<
      [unknown, { clientRequestId: string }, { signal?: AbortSignal }?]
    >) {
      expect(input.clientRequestId).toBe(COMMAND.toLowerCase());
      expect(options?.signal?.aborted ?? false).toBe(false);
    }
  });
});

describe('core.chat.message.send revision 4 (CAN-6924)', () => {
  const params = {
    scope: SCOPE,
    commandId: COMMAND,
    _meta: { idempotencyKey: COMMAND },
    chatId: mockChat.chatId,
    messageId: 'message-1',
    text: 'Run the tests',
    revision: 4,
  };
  const sendSchema =
    CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'].params;
  beforeEach(() => {
    mockSendTurn.mockResolvedValue({
      replayed: true,
      acceptedStateVersion: '7',
      turn: { turnId: 'turn-1', status: 'RUNNING' },
      message: { id: 'message-of-turn-1' },
    });
  });

  it("resets thinking to the model's default, as REST's null does", async () => {
    const reset = { ...params, modelConfig: { thinkingLevel: null } };
    expect(sendSchema.safeParse(reset).success).toBe(true);
    expect(sendSchema.safeParse({ ...reset, revision: 3 }).success).toBe(false);
    expect(await send(reset)).toMatchObject({ ok: true });
    expect(mockSendTurn.mock.calls[0]?.[1]).toMatchObject({
      thinkingEffort: null,
    });
    expect(mockSendTurn.mock.calls[0]?.[1]).not.toHaveProperty(
      'retryUncertain',
    );
  });

  it('looks for the accepted turn first on a resend whose answer was lost', async () => {
    const retry = { ...params, retryUncertain: true };
    expect(sendSchema.safeParse(retry).success).toBe(true);
    expect(sendSchema.safeParse({ ...retry, revision: 2 }).success).toBe(false);
    expect(await send(retry)).toMatchObject({
      ok: true,
      result: { outcome: 'already_applied', entityId: 'turn-1' },
    });
    expect(mockSendTurn).toHaveBeenCalledTimes(1);
    expect(mockSendTurn.mock.calls[0]?.[1]).toMatchObject({
      retryUncertain: true,
    });
  });

  it('refuses agent-sender facts before any cloud send, never sending them as the person (CAN-9909 SO-1)', async () => {
    const sender = { kind: 'bot', botId: 'b', taskId: 't', chatId: 'c' };
    const agent = {
      ...params,
      agentSend: {
        version: 1,
        agentSent: { sender, chatTitle: 'Bot chat', projectLabel: '' },
        provenance: {
          version: 1,
          capturedAt: '2026-12-17T00:00:00.000Z',
          acceptedInputId: params.messageId,
          sender,
          owner: { kind: 'none' },
        },
        hiddenContext: { kind: 'agent-sender-context', text: 'ctx' },
      },
    };
    expect(sendSchema.safeParse(agent).success).toBe(true);
    expect(await send(agent)).toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { reason: 'agent_sender_unverifiable' },
      },
    });
    expect(mockSendTurn).not.toHaveBeenCalled();
  });

  it('refuses a thinking reset on a conversation v1 chat', async () => {
    mockAccess.mockResolvedValue({
      actor: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] },
      chat: { ...mockChat, protocolVersion: 1 },
    });
    expect(
      await send({ ...params, modelConfig: { thinkingLevel: null } }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { unsupported: ['modelConfig.thinkingLevel'] },
      },
    });
    expect(mockSendTurn).not.toHaveBeenCalled();
  });
});
