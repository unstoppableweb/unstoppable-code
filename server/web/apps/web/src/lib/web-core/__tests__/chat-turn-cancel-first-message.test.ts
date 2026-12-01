const MOCK_CHAT = '00000000-0000-4000-8000-0000000000c1';
const MOCK_WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async () => ({
        taskChatExternalId: null,
        title: 'First chat',
        modelDefinitionId: null,
        createdAt: new Date(Date.UTC(2026, 10, 1)),
        updatedAt: new Date(Date.UTC(2026, 10, 2)),
      }),
      findMany: async () => [],
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
jest.mock('@/lib/feature-flags/cloud-durable-terminals', () => ({
  isCloudDurableTerminalsEnabledFor: () => false,
}));
const mockAccess = jest.fn();
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: (...args: unknown[]) => mockAccess(...args),
}));
jest.mock('@/lib/web-core/chat-feed', () => ({ head: async () => 3 }));
const mockOwnedChat = jest.fn();
const mockCancelSession = jest.fn();
const mockInterrupt = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  getOwnedChat: (...args: unknown[]) => mockOwnedChat(...args),
  cancelChatTurn: (...args: unknown[]) => mockCancelSession(...args),
  // Stop interrupts the session's running turn by its run key (CAN-6393).
  interruptChatConversationTurn: (...args: unknown[]) => mockInterrupt(...args),
}));
const mockWithdraw = jest.fn();
jest.mock('@/lib/cloud/cloud-worktrees', () => ({
  withdrawCloudWorktreeFirstMessageForChat: (...args: unknown[]) =>
    mockWithdraw(...args),
}));

import { CORE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { CloudNotFoundError } from '@/lib/cloud/cloud-service';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

const definition = CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.cancel'];
const session = webCoreTestSession(1);
const CHAT = MOCK_CHAT;
const TURN = '00000000-0000-4000-8000-000000000001';
const WORKTREE = {
  externalId: '00000000-0000-4000-8000-0000000000e1',
  workspaceId: MOCK_WORKSPACE,
  createdAtMs: Date.UTC(2026, 10, 3),
  lastActivityAtMs: Date.UTC(2026, 10, 4),
};
const OWNED = {
  chatId: CHAT,
  workspaceId: MOCK_WORKSPACE,
  accountId: 'core-account-1',
  coreAgentSessionId: 'session-1',
};

function cancel(params: Record<string, unknown>) {
  const operation = WEB_CORE_CHAT_HANDLERS['core.chat.turn.cancel'];
  if (!operation) throw new Error('core.chat.turn.cancel is not registered');
  return outcome(
    operation.handle({
      session,
      params: { chatId: CHAT, reason: 'user', ...params },
    }),
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAccess.mockResolvedValue({
    actor: { isOwner: false, capabilities: ['VIEW', 'PROMPT'] },
    chat: { chatId: CHAT, workspaceId: MOCK_WORKSPACE, protocolVersion: 2 },
  });
  mockOwnedChat.mockResolvedValue(OWNED);
  mockCancelSession.mockResolvedValue({ status: 'CANCELLED' });
  mockInterrupt.mockResolvedValue({ outcome: 'interrupted' });
});

describe('first-message cancel on core.chat.turn.cancel (CAN-6106)', () => {
  it('takes back a held first message before its chat exists, keeping Stop text uncapped', async () => {
    // Over the catchall's 32 KiB JSON cap: the receipt must still carry it.
    const text = 'x'.repeat(40 * 1024);
    mockWithdraw.mockResolvedValueOnce({ text, worktree: WORKTREE });
    const answer = await cancel({ firstMessage: 'stop' });
    expect(answer).toEqual({
      ok: true,
      result: {
        chatId: CHAT,
        workspaceId: MOCK_WORKSPACE,
        worktreeId: CHAT,
        title: '',
        state: 'idle',
        revision: 0,
        createdAt: '2026-11-03T00:00:00.000Z',
        updatedAt: '2026-11-04T00:00:00.000Z',
        firstMessage: { withdrawn: true, text },
      },
    });
    expect(answer.ok && definition.result.parse(answer.result)).toMatchObject({
      firstMessage: { withdrawn: true, text },
    });
    expect(mockWithdraw).toHaveBeenCalledWith(1, CHAT, 'stop');
    expect(mockOwnedChat).not.toHaveBeenCalled();
    expect(mockCancelSession).not.toHaveBeenCalled();
  });

  it("names the reserved chat's task as it is once the chat exists", async () => {
    mockWithdraw.mockResolvedValueOnce({ text: 'hello', worktree: WORKTREE });
    const before = await cancel({ firstMessage: 'stop' });
    const after = await cancel({ turnId: TURN });
    const worktreeIdOf = (answer: typeof before) =>
      answer.ok ? definition.result.parse(answer.result).worktreeId : undefined;
    expect(worktreeIdOf(before)).toBe(CHAT);
    expect(worktreeIdOf(after)).toBe(worktreeIdOf(before));
  });

  it("answers a Dismiss's withdrawal with no text", async () => {
    // The service hands back the text it cleared; Dismiss lets it go.
    mockWithdraw.mockResolvedValueOnce({ text: 'gone', worktree: WORKTREE });
    const answer = await cancel({ firstMessage: 'dismiss' });
    expect(
      answer.ok && definition.result.parse(answer.result).firstMessage,
    ).toEqual({
      withdrawn: true,
    });
    expect(mockWithdraw).toHaveBeenCalledWith(1, CHAT, 'dismiss');
  });

  it("cancels the owner's session when the message already went in, then settles it in REST's order", async () => {
    mockWithdraw
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ text: 'hello', worktree: WORKTREE })
      .mockResolvedValueOnce({ text: 'hello', worktree: WORKTREE });
    const answer = await cancel({ firstMessage: 'dismiss' });
    expect(answer).toEqual({
      ok: true,
      result: {
        chatId: CHAT,
        workspaceId: MOCK_WORKSPACE,
        worktreeId: CHAT,
        title: 'First chat',
        state: 'idle',
        revision: 0,
        modelId: null,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-02T00:00:00.000Z',
        firstMessage: { withdrawn: true },
      },
    });
    expect(mockOwnedChat).toHaveBeenCalledWith(1, CHAT);
    expect(mockCancelSession).toHaveBeenCalledWith(OWNED);
    expect(mockWithdraw.mock.calls.map((call) => call[2])).toEqual([
      'dismiss',
      'cancelled',
      'dismiss',
    ]);
    expect(mockCancelSession.mock.invocationCallOrder[0]).toBeLessThan(
      mockWithdraw.mock.invocationCallOrder[1] ?? 0,
    );
    expect(mockInterrupt).not.toHaveBeenCalled();
  });

  it('answers withdrawn false when the session stopped and nothing was held', async () => {
    mockWithdraw.mockResolvedValue(null);
    await expect(cancel({ firstMessage: 'stop' })).resolves.toMatchObject({
      ok: true,
      result: { state: 'idle', firstMessage: { withdrawn: false } },
    });
    expect(mockWithdraw.mock.calls.map((call) => call[2])).toEqual([
      'stop',
      'cancelled',
    ]);
  });

  it('is not_found for a chat the caller does not own, cancelling nothing', async () => {
    mockWithdraw.mockResolvedValue(null);
    mockOwnedChat.mockResolvedValueOnce(null);
    await expect(cancel({ firstMessage: 'stop' })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    expect(mockCancelSession).not.toHaveBeenCalled();
  });

  it("is not_found for a chat whose session has not settled, as REST's 404", async () => {
    mockWithdraw.mockResolvedValue(null);
    mockCancelSession.mockRejectedValueOnce(
      new CloudNotFoundError('cloud chat has no session'),
    );
    await expect(cancel({ firstMessage: 'stop' })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    expect(mockWithdraw).toHaveBeenCalledTimes(1);
  });

  it("surfaces Core's refusal to stop the session and settles nothing", async () => {
    mockWithdraw.mockResolvedValue(null);
    mockCancelSession.mockRejectedValueOnce(
      new CoreApiError(409, 'The session is busy.', 'AGENT_SESSION_BUSY'),
    );
    await expect(cancel({ firstMessage: 'stop' })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition' },
    });
    expect(mockWithdraw).toHaveBeenCalledTimes(1);
  });

  it("surfaces Core's refusal while settling a posted message as the same refusal", async () => {
    mockWithdraw
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(
        new CoreApiError(409, 'The session is busy.', 'AGENT_SESSION_BUSY'),
      );
    await expect(cancel({ firstMessage: 'stop' })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });
  });

  it("refuses another reason's first-message cancel before taking anything back", async () => {
    await expect(
      cancel({ firstMessage: 'stop', reason: 'policy' }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(mockWithdraw).not.toHaveBeenCalled();
  });

  it('names exactly one of turnId and firstMessage', () => {
    const base = { chatId: CHAT, reason: 'user' };
    expect(definition.params.safeParse({ ...base, turnId: TURN }).success).toBe(
      true,
    );
    expect(
      definition.params.safeParse({ ...base, firstMessage: 'stop' }).success,
    ).toBe(true);
    expect(definition.params.safeParse(base).success).toBe(false);
    expect(
      definition.params.safeParse({
        ...base,
        turnId: TURN,
        firstMessage: 'stop',
      }).success,
    ).toBe(false);
  });

  it("keeps a turn's Stop the PROMPT holder's exact-turn interrupt", async () => {
    await expect(cancel({ turnId: TURN })).resolves.toMatchObject({
      ok: true,
      result: { chatId: CHAT, state: 'running' },
    });
    expect(mockInterrupt).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: CHAT }),
      TURN,
    );
    expect(mockWithdraw).not.toHaveBeenCalled();
    expect(mockOwnedChat).not.toHaveBeenCalled();
  });
});
