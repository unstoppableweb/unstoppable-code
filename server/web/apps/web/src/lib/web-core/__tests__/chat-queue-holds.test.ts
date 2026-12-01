const MOCK_TASK = '00000000-0000-4000-8000-0000000000c1';
const mockProtocolVersion = { current: 2 };
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async () => ({
        taskChatExternalId: null,
        createdAt: new Date(0),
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
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async () => ({
    actor: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] },
    chat: {
      chatId: MOCK_TASK,
      workspaceId: '00000000-0000-4000-8000-0000000000a1',
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-2',
      protocolVersion: mockProtocolVersion.current,
      title: 'Chat',
      modelDefinitionId: null,
    },
  }),
}));
jest.mock('@/lib/web-core/chat-feed', () => ({ head: async () => 3 }));
jest.mock('@/lib/cloud/cloud-chat-interactions', () => ({
  listCloudChatInteractions: async () => [],
}));
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: (
    _session: unknown,
    _operation: unknown,
    _key: unknown,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => run(),
}));
const mockLoadSnapshot = jest.fn();
const mockCommandTurn = jest.fn();
const mockHold = jest.fn();
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  loadOwnedConversationSnapshot: (...args: unknown[]) =>
    mockLoadSnapshot(...args),
  commandOwnedConversationTurn: (...args: unknown[]) =>
    mockCommandTurn(...args),
  holdOwnedConversationTurn: (...args: unknown[]) => mockHold(...args),
}));

import {
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

const session = webCoreTestSession(1);
const CHAT = MOCK_TASK;
const ENTRY = '00000000-0000-4000-8000-000000000001';
const HOLD = '00000000-0000-4000-8000-0000000000d1';
const scope = {
  workspaceId: '00000000-0000-4000-8000-0000000000a1',
  worktreeId: CHAT,
};
const EXPIRES = '2026-11-11T12:01:00.000Z';

function handler(name: string) {
  const operation = WEB_CORE_CHAT_HANDLERS[name];
  if (!operation) throw new Error(`${name} is not registered`);
  return operation;
}

function lock(key: string, locked: boolean, acquisitionId?: string) {
  return handler('core.chat.queue.entry.update').handle({
    session,
    params: {
      scope,
      chatId: CHAT,
      commandId: key,
      entryId: ENTRY,
      mutation: {
        kind: 'lock',
        locked,
        ...(acquisitionId === undefined ? {} : { acquisitionId }),
      },
      _meta: { idempotencyKey: key },
    },
  });
}

/** Core's 409 for a hold refusal, as the facade raises it. */
function holdConflict(code: string): CoreApiError {
  return new CoreApiError(
    409,
    'Queued turn edit protection is unavailable.',
    code,
    {
      code,
      message: 'Queued turn edit protection is unavailable.',
      metadata: {
        protocolVersion: 2,
        sessionId: 'session-2',
        turnId: ENTRY,
        stateVersion: '7',
      },
    },
  );
}

const holdReceipt = {
  protocolVersion: 2,
  sessionId: 'session-2',
  turnId: ENTRY,
  holdId: HOLD,
  expiresAt: EXPIRES,
  serverTime: '2026-11-11T12:00:00.000Z',
};

beforeEach(() => {
  mockProtocolVersion.current = 2;
  mockHold.mockReset();
  mockCommandTurn.mockReset();
  mockLoadSnapshot.mockReset();
});

describe('queued-edit holds on core.chat.queue.entry.update (CAN-6106)', () => {
  it("holds, renews and releases an entry through Core's hold calls", async () => {
    mockHold.mockResolvedValue(holdReceipt);
    const acquired = await lock('lock-1', true);
    // The call's key is Core's acquisition key, so a keyed retry replays it.
    expect(mockHold).toHaveBeenLastCalledWith(
      expect.objectContaining({ coreAgentSessionId: 'session-2' }),
      ENTRY,
      { operation: 'acquire', clientKey: 'lock-1' },
    );
    expect(acquired).toEqual({
      commandId: 'lock-1',
      revision: 3,
      outcome: 'applied',
      entityId: ENTRY,
      acquisitionId: HOLD,
      expiresAt: EXPIRES,
      // Core's clock, so the client times the lease without its own.
      serverTime: '2026-11-11T12:00:00.000Z',
    });
    expect(
      CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.update'].result.parse(
        acquired,
      ),
    ).toEqual(acquired);
    await expect(lock('lock-1', true)).resolves.toEqual(acquired);
    expect(mockHold).toHaveBeenLastCalledWith(expect.anything(), ENTRY, {
      operation: 'acquire',
      clientKey: 'lock-1',
    });

    await expect(lock('renew-1', true, HOLD)).resolves.toMatchObject({
      outcome: 'applied',
      acquisitionId: HOLD,
      expiresAt: EXPIRES,
      serverTime: '2026-11-11T12:00:00.000Z',
    });
    expect(mockHold).toHaveBeenLastCalledWith(expect.anything(), ENTRY, {
      operation: 'renew',
      holdId: HOLD,
    });

    mockHold.mockResolvedValue({
      protocolVersion: 2,
      sessionId: 'session-2',
      turnId: ENTRY,
      released: false,
    });
    await expect(lock('unlock-1', false, HOLD)).resolves.toEqual({
      commandId: 'unlock-1',
      revision: 3,
      outcome: 'applied',
      entityId: ENTRY,
    });
    expect(mockHold).toHaveBeenLastCalledWith(expect.anything(), ENTRY, {
      operation: 'release',
      holdId: HOLD,
    });
  });

  it("rejects a hold on another session's turn, as REST's rebound refuses it, and grants none", async () => {
    // Core finds turns only in the chat's current session.
    mockHold.mockRejectedValue(
      new CoreApiError(404, 'Conversation turn was not found.', 'NOT_FOUND', {
        code: 'NOT_FOUND',
        message: 'Conversation turn was not found.',
      }),
    );
    const answer = await lock('lock-old', true);
    expect(answer).toMatchObject({
      outcome: 'rejected',
      reason: expect.stringContaining('read the snapshot again'),
    });
    expect(answer).not.toHaveProperty('acquisitionId');
    // An unlock of an entry Core no longer has is done, as the page says.
    await expect(lock('unlock-old', false, HOLD)).resolves.toMatchObject({
      outcome: 'applied',
    });
  });

  it.each([
    ['TURN_EDIT_HELD', 'Another acquisition holds the entry.'],
    ['TURN_NOT_QUEUED', 'The entry is no longer queued.'],
    ['TURN_EDIT_HOLD_EXPIRED', 'The hold expired; lock the entry again.'],
    ['TURN_EDIT_HOLD_MISMATCH', 'The acquisition does not hold the entry.'],
  ])('rejects %s with its reason', async (code, reason) => {
    mockHold.mockRejectedValue(holdConflict(code));
    await expect(lock('lock-2', true)).resolves.toMatchObject({
      outcome: 'rejected',
      reason,
    });
  });

  it('answers conflict, with no hold, for a lock at a revision the entry has moved past, as desktop does', async () => {
    const queued = (revision: number) => ({
      snapshot: {
        sessionStatus: 'RUNNING',
        stateVersion: '7',
        turns: [{ turnId: ENTRY, status: 'QUEUED', revision }],
        messages: [],
      },
      toolActivity: [],
    });
    const atRevision = (key: string, entryRevision: number) =>
      handler('core.chat.queue.entry.update').handle({
        session,
        params: {
          scope,
          chatId: CHAT,
          commandId: key,
          entryId: ENTRY,
          entryRevision,
          mutation: { kind: 'lock', locked: true },
          _meta: { idempotencyKey: key },
        },
      });
    mockLoadSnapshot.mockResolvedValue(queued(2));
    await expect(atRevision('stale', 1)).resolves.toMatchObject({
      outcome: 'conflict',
      entityId: ENTRY,
    });
    expect(mockHold).not.toHaveBeenCalled();
    mockHold.mockResolvedValue(holdReceipt);
    await expect(atRevision('current', 2)).resolves.toMatchObject({
      outcome: 'applied',
      acquisitionId: HOLD,
    });
  });

  it('releases a hold it just acquired and answers conflict when the entry moves on before Core grants it', async () => {
    const queued = (revision: number) => ({
      snapshot: {
        sessionStatus: 'RUNNING',
        stateVersion: '7',
        turns: [{ turnId: ENTRY, status: 'QUEUED', revision }],
        messages: [],
      },
      toolActivity: [],
    });
    // An edit lands between the revision read and Core's acquisition.
    mockLoadSnapshot
      .mockResolvedValueOnce(queued(1))
      .mockResolvedValueOnce(queued(2));
    mockHold.mockResolvedValueOnce(holdReceipt).mockResolvedValueOnce({
      protocolVersion: 2,
      sessionId: 'session-2',
      turnId: ENTRY,
      released: true,
    });
    const answer = await handler('core.chat.queue.entry.update').handle({
      session,
      params: {
        scope,
        chatId: CHAT,
        commandId: 'raced',
        entryId: ENTRY,
        entryRevision: 1,
        mutation: { kind: 'lock', locked: true },
        _meta: { idempotencyKey: 'raced' },
      },
    });
    expect(answer).toMatchObject({ outcome: 'conflict', entityId: ENTRY });
    expect(answer).not.toHaveProperty('acquisitionId');
    expect(mockHold).toHaveBeenLastCalledWith(expect.anything(), ENTRY, {
      operation: 'release',
      holdId: HOLD,
    });
  });

  // Core retires a released key, so only an unreleased hold keeps the same-key retry.
  it.each([
    ['released', true, 'after_refresh'],
    ['not released', false, 'same_idempotency_key'],
  ])(
    'when the recheck fails, releases the new hold first; a hold %s keeps the retry it can honor',
    async (_label, releases, retryKind) => {
      mockLoadSnapshot
        .mockResolvedValueOnce({
          snapshot: {
            sessionStatus: 'RUNNING',
            stateVersion: '7',
            turns: [{ turnId: ENTRY, status: 'QUEUED', revision: 1 }],
            messages: [],
          },
          toolActivity: [],
        })
        .mockRejectedValueOnce(new CoreApiError(503, 'Core is unavailable.'));
      mockHold.mockResolvedValueOnce(holdReceipt);
      if (releases)
        mockHold.mockResolvedValueOnce({
          protocolVersion: 2,
          sessionId: 'session-2',
          turnId: ENTRY,
          released: true,
        });
      else
        mockHold.mockRejectedValueOnce(
          new CoreApiError(503, 'Core is unavailable.'),
        );
      const answer = await outcome(
        handler('core.chat.queue.entry.update').handle({
          session,
          params: {
            scope,
            chatId: CHAT,
            commandId: 'recheck-fails',
            entryId: ENTRY,
            entryRevision: 1,
            mutation: { kind: 'lock', locked: true },
            _meta: { idempotencyKey: 'recheck-fails' },
          },
        }),
      );
      expect(answer).toMatchObject({
        ok: false,
        error: { kind: 'unavailable', retry: { kind: retryKind } },
      });
      expect(mockHold).toHaveBeenLastCalledWith(expect.anything(), ENTRY, {
        operation: 'release',
        holdId: HOLD,
      });
    },
  );

  it('answers capability_unavailable when Core does not support holds', async () => {
    mockHold.mockRejectedValue(holdConflict('QUEUED_EDIT_HOLDS_UNSUPPORTED'));
    await expect(outcome(lock('lock-3', true))).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { reason: 'queued_edit_holds_unsupported' },
      },
    });
  });

  it('refuses an unlock that names no acquisition, before Core is called', async () => {
    await expect(outcome(lock('unlock-2', false))).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        details: { field: 'mutation.acquisitionId' },
      },
    });
    expect(mockHold).not.toHaveBeenCalled();
  });

  it("refuses a lock on a conversation v1 chat, which Core can't hold", async () => {
    mockProtocolVersion.current = 1;
    await expect(outcome(lock('lock-v1', true))).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        details: { reason: 'conversation_v1' },
      },
    });
    expect(mockHold).not.toHaveBeenCalled();
  });

  it('commits a protected edit and releases its hold in one Core call', async () => {
    mockLoadSnapshot.mockResolvedValue({
      snapshot: {
        sessionStatus: 'RUNNING',
        stateVersion: '7',
        turns: [],
        messages: [],
      },
      toolActivity: [],
    });
    mockCommandTurn.mockResolvedValue({
      kind: 'edited',
      stateVersion: '8',
      replayed: false,
      message: { id: 'message-2' },
    });
    const answer = await handler('core.chat.queue.entry.update').handle({
      session,
      params: {
        scope,
        chatId: CHAT,
        commandId: 'edit-1',
        entryId: ENTRY,
        mutation: { kind: 'edit', text: 'Edited', acquisitionId: HOLD },
        _meta: { idempotencyKey: 'edit-1' },
      },
    });
    expect(mockCommandTurn).toHaveBeenCalledTimes(1);
    expect(mockCommandTurn).toHaveBeenCalledWith(
      expect.anything(),
      ENTRY,
      'edit',
      expect.objectContaining({ commandId: 'edit-1', holdId: HOLD }),
    );
    expect(mockHold).not.toHaveBeenCalled();
    expect(answer).toMatchObject({
      outcome: 'applied',
      messageId: 'message-2',
    });
  });
});

describe("Core's hold support on core.chat.snapshot.get (CAN-6106)", () => {
  async function snapshotHold(capabilities: unknown): Promise<unknown> {
    mockLoadSnapshot.mockResolvedValue({
      snapshot: {
        sessionStatus: 'OPEN',
        stateVersion: '7',
        turns: [],
        messages: [],
        ...(capabilities === undefined ? {} : { capabilities }),
      },
      toolActivity: [],
    });
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: { scope, chatId: CHAT },
      }),
    );
    if (!answer.ok) throw new Error(answer.error.message);
    return CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result.parse(
      answer.result,
    ).runtimeByChatId[CHAT];
  }

  it.each([
    [{ queuedEditHold: true }, true],
    [{ queuedEditHold: false }, false],
  ])(
    'carries Core capabilities %o as queuedEditHold %s',
    async (core, flag) => {
      await expect(snapshotHold(core)).resolves.toMatchObject({
        queuedEditHold: flag,
      });
    },
  );

  it("omits it when Core's live snapshot does not say", async () => {
    await expect(snapshotHold(undefined)).resolves.not.toHaveProperty(
      'queuedEditHold',
    );
  });
});
