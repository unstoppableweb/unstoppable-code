const MOCK_TASK = '00000000-0000-4000-8000-0000000000c1';
/** The task's other chats, as the snapshot's chat query finds them. */
const mockOtherChats: string[] = [];
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async ({ where }: { where: { externalId: string } }) => ({
        taskChatExternalId: where.externalId === MOCK_TASK ? null : MOCK_TASK,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      }),
      findMany: async () =>
        mockOtherChats.map((externalId) => ({ externalId })),
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
/** Chats the caller may not view. */
const mockHiddenChats = new Set<string>();
jest.mock('@/lib/cloud/cloud-chat-turn-authors', () => ({
  getCloudChatTurnAuthors: async () => ({}),
}));
/** Chats shared with the viewer, and their actor, as a recipient (CAN-6863). */
const mockRecipientChats = new Map<
  string,
  { isOwner: boolean; capabilities: string[] }
>();
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  findCloudChatContainer: async (chatId: string) =>
    mockRecipientChats.has(chatId)
      ? { createdAt: new Date('2026-11-01T00:00:00.000Z') }
      : null,
  resolveCloudChatAccess: async (_user: unknown, chatId: string) =>
    mockHiddenChats.has(chatId)
      ? null
      : {
          actor: mockRecipientChats.get(chatId) ?? {
            isOwner: true,
            capabilities: ['VIEW', 'PROMPT'],
          },
          chat: {
            chatId,
            workspaceId: '00000000-0000-4000-8000-0000000000a1',
            protocolVersion: 2,
            title: 'Chat',
            modelDefinitionId: null,
          },
        },
}));
jest.mock('@/lib/web-core/chat-feed', () => ({ head: async () => 3 }));
const mockPendingInteractions: unknown[][] = [];
/** Another chat's interactions, or the failure reading them. */
const mockChatInteractions = new Map<string, unknown[] | Error>();
jest.mock('@/lib/cloud/cloud-chat-interactions', () => ({
  listCloudChatInteractions: async (chat: {
    chatId: string;
  }): Promise<unknown[]> => {
    const own = mockChatInteractions.get(chat.chatId);
    if (own instanceof Error) throw own;
    return own ?? mockPendingInteractions.shift() ?? [];
  },
}));
// Runs each keyed pin once; the real store's claim and replay are its own suite's.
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
const mockLoadHistory = jest.fn();
const mockCommandTurn = jest.fn();
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  CloudConversationCursorError: class extends Error {},
  loadOwnedConversationSnapshot: (...args: unknown[]) =>
    mockLoadSnapshot(...args),
  loadOwnedConversation: (...args: unknown[]) => mockLoadHistory(...args),
  commandOwnedConversationTurn: (...args: unknown[]) =>
    mockCommandTurn(...args),
}));

/** The chat's Core session, as Core reads it (CAN-6393). */
let mockAgentSession: { activeTurnId?: string } = {};
const mockInterrupt = jest.fn<Promise<unknown>, [unknown, unknown, string]>();
/** Core's model definitions: the shared ones and the chat account's own (CAN-6761). */
let mockModelDefinitions: unknown[] | Error = [];
let mockAccountModelDefinitions: unknown[] = [];
jest.mock('@/lib/agentic-core/core-model-definition-snapshot', () => ({
  loadCoreModelDefinitionSnapshot: async () => {
    if (mockModelDefinitions instanceof Error) throw mockModelDefinitions;
    return mockModelDefinitions;
  },
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual<object>('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => ({
    getAgentSession: async () => mockAgentSession,
    interruptAgentSessionTurn: (...args: [unknown, unknown, string]) =>
      mockInterrupt(...args),
    listAccountModelDefinitions: async () => mockAccountModelDefinitions,
  }),
}));

import {
  CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES,
  CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
  CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION,
  CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { WEB_CORE_SCHEMA_REVISIONS } from '../manifest';
import { agentSentFromCoreSender } from '@/lib/cloud/cloud-agent-sender';
import { WEB_CORE_CHAT_HANDLERS, runtimeOf } from '../chat';
import { WEB_CORE_CONVERSATION_PAGE_OPERATIONS } from '../conversation-page';
import {
  chatFeedChanges,
  type ChatFeedBatch,
  type ChatFeedCore,
} from '../chat-events';
import { outcome, webCoreTestSession } from './outcome';

const session = webCoreTestSession(1);
const CHAT = '00000000-0000-4000-8000-0000000000c1';
const ENTRY = '00000000-0000-4000-8000-000000000001';
const scope = {
  workspaceId: '00000000-0000-4000-8000-0000000000a1',
  worktreeId: CHAT,
};
const base = {
  scope,
  commandId: 'command-1',
  _meta: { idempotencyKey: 'command-1' },
  chatId: CHAT,
  entryId: ENTRY,
};

function queuedTurn(fields: { status?: string; revision?: number } = {}) {
  return {
    turnId: ENTRY,
    queueOrder: '1',
    clientRequestId: 'request-1',
    userMessageId: 'message-1',
    inferenceRunId: null,
    assistantMessageId: null,
    status: fields.status ?? 'QUEUED',
    ...(fields.revision === undefined ? {} : { revision: fields.revision }),
  };
}

function snapshotWith(turn: ReturnType<typeof queuedTurn>) {
  return {
    snapshot: {
      sessionStatus: 'RUNNING',
      stateVersion: '7',
      turns: [turn],
      messages: [],
    },
    toolActivity: [],
  };
}

const commands = [
  ['core.chat.queue.entry.cancel', base, 'cancel'],
  ['core.chat.queue.entry.force', base, 'promote'],
  [
    'core.chat.queue.entry.update',
    { ...base, mutation: { kind: 'edit', text: 'Updated' } },
    'edit',
  ],
] as const;

function handler(name: string) {
  const operation = WEB_CORE_CHAT_HANDLERS[name];
  if (!operation) throw new Error(`${name} is not registered`);
  return operation;
}

beforeEach(() => {
  mockLoadSnapshot.mockReset();
  mockLoadHistory.mockReset();
  mockCommandTurn.mockReset();
  mockCommandTurn.mockResolvedValue({
    kind: 'cancelled',
    stateVersion: '8',
    replayed: false,
  });
});

describe('cloud queue entry revisions (CAN-5841)', () => {
  it.each(commands)(
    '%s applies at the matching entry revision, under the state version it read',
    async (name, params, operation) => {
      mockLoadSnapshot.mockResolvedValue(
        snapshotWith(queuedTurn({ revision: 2 })),
      );
      const answer = await outcome(
        handler(name).handle({
          session,
          params: { ...params, entryRevision: 2 },
        }),
      );
      expect(answer).toMatchObject({
        ok: true,
        result: { outcome: 'applied', entityId: ENTRY },
      });
      expect(mockCommandTurn).toHaveBeenCalledTimes(1);
      expect(mockCommandTurn.mock.calls[0]?.[1]).toBe(ENTRY);
      expect(mockCommandTurn.mock.calls[0]?.[2]).toBe(operation);
      expect(mockCommandTurn.mock.calls[0]?.[3]).toMatchObject({
        expectedStateVersion: '7',
      });
    },
  );

  it.each(commands)(
    '%s answers a stale entry revision with conflict and never reaches Core',
    async (name, params) => {
      mockLoadSnapshot.mockResolvedValue(
        snapshotWith(queuedTurn({ revision: 3 })),
      );
      const answer = await outcome(
        handler(name).handle({
          session,
          params: { ...params, entryRevision: 2 },
        }),
      );
      expect(answer).toEqual({
        ok: true,
        result: {
          commandId: 'command-1',
          revision: 7,
          outcome: 'conflict',
          reason:
            'The queued message has changed. Read the queue again and retry.',
          entityId: ENTRY,
        },
      });
      expect(mockCommandTurn).not.toHaveBeenCalled();
    },
  );

  it.each(commands)(
    '%s refuses an entry revision a Core without turn revisions cannot check',
    async (name, params) => {
      mockLoadSnapshot.mockResolvedValue(snapshotWith(queuedTurn()));
      const answer = await outcome(
        handler(name).handle({
          session,
          params: { ...params, entryRevision: 1 },
        }),
      );
      expect(answer).toMatchObject({
        ok: false,
        error: {
          kind: 'capability_unavailable',
          details: { unsupported: ['entryRevision'] },
        },
      });
      expect(mockCommandTurn).not.toHaveBeenCalled();
    },
  );

  it.each(commands)(
    "%s answers Core's key conflict past the pinned replay as a revision conflict that reads the queue again (CAN-7196)",
    async (name, params) => {
      mockLoadSnapshot.mockResolvedValue(snapshotWith(queuedTurn()));
      const { CoreApiError } = jest.requireActual<
        typeof import('@/lib/agentic-core/core-facade')
      >('@/lib/agentic-core/core-facade');
      mockCommandTurn.mockRejectedValueOnce(
        new CoreApiError(
          409,
          'Idempotency key reused with a different request',
          'IDEMPOTENCY_KEY_CONFLICT',
          { code: 'IDEMPOTENCY_KEY_CONFLICT' },
        ),
      );
      const answer = await outcome(handler(name).handle({ session, params }));
      expect(answer).toEqual({
        ok: false,
        error: {
          kind: 'conflict',
          message: 'The queue changed since that attempt.',
          code: 'core.chat.revisionConflict',
          retry: { kind: 'after_refresh', resource: 'core.chat.snapshot.get' },
          details: { reason: 'retry_expired' },
        },
      });
      expect(mockCommandTurn).toHaveBeenCalledTimes(1);
    },
  );

  it.each(commands)(
    "%s keeps a refused worktree's route code, so the page shows its copy (CAN-6924)",
    async (name, params) => {
      mockLoadSnapshot.mockResolvedValue(snapshotWith(queuedTurn()));
      const { CloudWorktreeError, CLOUD_WORKTREE_ERROR_COPY } =
        jest.requireActual<typeof import('@/lib/cloud/cloud-worktree-errors')>(
          '@/lib/cloud/cloud-worktree-errors',
        );
      mockCommandTurn.mockRejectedValueOnce(
        new CloudWorktreeError('cloud-worktree-changed'),
      );
      const answer = await outcome(handler(name).handle({ session, params }));
      expect(answer).toMatchObject({
        ok: false,
        error: {
          message: CLOUD_WORKTREE_ERROR_COPY['cloud-worktree-changed'],
          details: { cloudCode: 'cloud-worktree-changed' },
        },
      });
    },
  );

  // CAN-7196 (SWAN 07:08, 07:46 GMT 19 Nov): Core checks an edit's replay
  // before its hold, and releases the hold in the edit's own commit, so an
  // ended hold on a replay proves the first attempt never landed and never
  // can. Only Core's exact code TURN_EDIT_HOLD_EXPIRED keeps today's answer
  // (failed_precondition, no retry) and adds that reason; any other code,
  // and any words, never carry it. A code the route passes through rides as
  // cloudCode, in the shared route-refusal shape every chat write answers
  // (CAN-6924), so the page shows its copy.
  it.each([
    [
      'TURN_EDIT_HOLD_EXPIRED',
      'Queued turn edit protection is unavailable.',
      'turn_edit_hold_expired',
      'TURN_EDIT_HOLD_EXPIRED',
    ],
    [
      'TURN_EDIT_HOLD_MISMATCH',
      'Queued turn edit protection is unavailable.',
      undefined,
      'TURN_EDIT_HOLD_MISMATCH',
    ],
    [
      'TURN_EDIT_HELD',
      'Queued turn edit protection is unavailable.',
      undefined,
      'TURN_EDIT_HELD',
    ],
    [
      'AGENT_TURN_NOT_EDITABLE',
      'The turn cannot be edited.',
      undefined,
      undefined,
    ],
    [
      'CONVERSATION_COMMAND_FENCED',
      'The command was fenced.',
      undefined,
      // The route's answer for a fenced command (CAN-6856).
      'message_supersede_pending',
    ],
    ['SOME_FUTURE_CODE', 'Something new.', undefined, undefined],
    [
      'TURN_EDIT_HOLD_MISMATCH',
      'TURN_EDIT_HOLD_EXPIRED: the hold expired',
      undefined,
      'TURN_EDIT_HOLD_MISMATCH',
    ],
  ] as const)(
    "answers Core's 409 %s (%s) on a held edit with the ended-hold reason only for its exact code (CAN-7196)",
    async (code, message, reason, cloudCode) => {
      mockLoadSnapshot.mockResolvedValue(snapshotWith(queuedTurn()));
      const { CoreApiError } = jest.requireActual<
        typeof import('@/lib/agentic-core/core-facade')
      >('@/lib/agentic-core/core-facade');
      mockCommandTurn.mockRejectedValueOnce(
        new CoreApiError(409, message, code, {
          code,
          message,
          metadata: {
            protocolVersion: 2,
            sessionId: 'session-1',
            turnId: ENTRY,
            stateVersion: '7',
          },
        }),
      );
      const answer = await outcome(
        handler('core.chat.queue.entry.update').handle({
          session,
          params: {
            ...base,
            mutation: {
              kind: 'edit',
              text: 'Updated',
              acquisitionId: '00000000-0000-4000-8000-0000000000d1',
            },
          },
        }),
      );
      expect(answer).toMatchObject({ ok: false });
      const { error } = answer as {
        error: { details?: unknown; kind: string; retry: unknown };
      };
      const detail = (key: string) =>
        typeof error.details === 'object' && error.details !== null
          ? Reflect.get(error.details, key)
          : undefined;
      if (reason !== undefined)
        expect(error).toMatchObject({
          kind: 'failed_precondition',
          retry: { kind: 'never' },
          details: { reason },
        });
      else expect(detail('reason')).not.toBe('turn_edit_hold_expired');
      expect(detail('cloudCode')).toBe(cloudCode);
      expect(mockCommandTurn).toHaveBeenCalledTimes(1);
    },
  );

  // CAN-7196 (SWAN 07:08 GMT 19 Nov): a queued edit sets the message's whole
  // text, as Core stores it (agentic-core 8166c08eba2,
  // libs/prisma/src/database/agent-conversations-db.provider.ts:1255; the
  // same text is a no-op at :1233). So when an edit landed but its answer was
  // lost, a re-Save with a fresh key leaves the text as one application; at
  // the revision it was built on, it never reaches Core at all.
  it('leaves a landed edit applied once when it is saved again under a new key (CAN-7196)', async () => {
    let revision = 2;
    let stored = 'Draft';
    mockLoadSnapshot.mockImplementation(async () =>
      snapshotWith(queuedTurn({ revision })),
    );
    // Core's edit: the message becomes the command's content, whole.
    mockCommandTurn.mockImplementation(
      async (
        _chat: unknown,
        _turnId: unknown,
        _op: unknown,
        input: { content?: unknown },
      ) => {
        if (input.content !== stored) {
          stored = String(input.content);
          revision += 1;
        }
        return { kind: 'cancelled', stateVersion: '8', replayed: false };
      },
    );
    const save = (key: string, entryRevision: number) =>
      outcome(
        handler('core.chat.queue.entry.update').handle({
          session,
          params: {
            ...base,
            commandId: key,
            _meta: { idempotencyKey: key },
            entryRevision,
            mutation: { kind: 'edit', text: 'Updated' },
          },
        }),
      );
    // The first edit lands; the client never hears.
    await save('command-1', 2);
    expect(stored).toBe('Updated');
    // A re-Save under a new key, built on the revision it read before.
    await expect(save('command-2', 2)).resolves.toMatchObject({
      ok: true,
      result: { outcome: 'conflict' },
    });
    expect(mockCommandTurn).toHaveBeenCalledTimes(1);
    // A re-Save under a new key after the queue was read again.
    await save('command-3', 3);
    expect(mockCommandTurn).toHaveBeenCalledTimes(2);
    // Each reaches Core as the whole text, never a change to apply.
    expect(
      mockCommandTurn.mock.calls.map(
        (call) => (call[3] as { content?: unknown }).content,
      ),
    ).toEqual(['Updated', 'Updated']);
    expect(stored).toBe('Updated');
    expect(revision).toBe(3);
  });

  it("passes revision 2's Send now options to Core's promote (CAN-6924)", async () => {
    mockLoadSnapshot.mockResolvedValue(snapshotWith(queuedTurn()));
    await outcome(
      handler('core.chat.queue.entry.force').handle({
        session,
        params: {
          ...base,
          interruptTurnId: 'turn-running',
          settings: 'kept',
          revision: 2,
        },
      }),
    );
    expect(mockCommandTurn.mock.calls[0]?.[2]).toBe('promote');
    expect(mockCommandTurn.mock.calls[0]?.[3]).toMatchObject({
      interruptTurnId: 'turn-running',
      runOnKeptSettings: true,
    });
  });

  it('refuses a guarded command for an entry that is no longer queued', async () => {
    mockLoadSnapshot.mockResolvedValue(
      snapshotWith(queuedTurn({ status: 'RUNNING', revision: 1 })),
    );
    const answer = await outcome(
      handler('core.chat.queue.entry.cancel').handle({
        session,
        params: { ...base, entryRevision: 1 },
      }),
    );
    expect(answer).toMatchObject({
      ok: false,
      error: { kind: 'failed_precondition', code: 'core.chat.entryNotQueued' },
    });
    expect(mockCommandTurn).not.toHaveBeenCalled();
  });

  it('serves each queued entry with its Core turn revision', async () => {
    mockLoadSnapshot.mockResolvedValue(
      snapshotWith(queuedTurn({ revision: 4 })),
    );
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: { scope, chatId: CHAT },
      }),
    );
    expect(answer).toMatchObject({
      ok: true,
      result: {
        queue: [{ chatId: CHAT, entries: [{ id: ENTRY, revision: 4 }] }],
      },
    });
  });

  it("serves each queued entry's prompt, ids, order and hold in queue order, with Core's state version (CAN-6509)", async () => {
    const held = '00000000-0000-4000-8000-000000000002';
    const sender = {
      kind: 'cloud_chat',
      projectId: '00000000-0000-4000-8000-0000000000a9',
      taskId: '00000000-0000-4000-8000-0000000000b9',
      chatId: '00000000-0000-4000-8000-0000000000c9',
      chatTitle: 'Planner',
      projectLabel: 'Shop',
    };
    const message = (id: string, fields: Record<string, unknown>) => ({
      id,
      seq: 1,
      role: 'USER',
      createdAt: '2026-11-12T10:00:00.000Z',
      updatedAt: '2026-11-12T10:00:00.000Z',
      turnId: null,
      ...fields,
    });
    mockLoadSnapshot.mockResolvedValue({
      snapshot: {
        sessionId: 'session-1',
        sessionStatus: 'RUNNING',
        // Past 2^53: the wire keeps Core's digits.
        stateVersion: '9007199254740993',
        capabilities: {
          backgroundWorkHold: true,
          backgroundWorkHoldPreview: true,
        },
        turns: [
          {
            ...queuedTurn({ revision: 2 }),
            queueOrder: '12',
            clientRequestId: 'request-a',
            userMessageId: 'message-a',
          },
          {
            ...queuedTurn(),
            turnId: held,
            queueOrder: '9',
            clientRequestId: 'request-b',
            userMessageId: 'message-b',
            waitingReason: 'background_work',
            // As the wire parser orders them.
            backgroundWorkHold: { changes: ['model', 'plugins'] },
          },
        ],
        messages: [
          message('message-a', {
            content: [
              { type: 'text', text: 'Sent ' },
              { type: 'text', text: 'by an agent' },
            ],
            sender,
            additionalContext: [{ kind: 'file', path: 'notes.md' }],
          }),
          message('message-b', { content: 'Held prompt' }),
        ],
      },
      toolActivity: [],
    });
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: { scope, chatId: CHAT },
      }),
    );
    if (!answer.ok) throw new Error('the snapshot failed');
    const enqueuedAtMs = Date.parse('2026-11-12T10:00:00.000Z');
    expect(
      CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result.parse(
        answer.result,
      ).queue,
    ).toEqual([
      {
        chatId: CHAT,
        sessionId: 'session-1',
        stateVersion: '9007199254740993',
        entries: [
          {
            id: held,
            origin: 'portal',
            enqueuedAtMs,
            text: 'Held prompt',
            clientRequestId: 'request-b',
            messageId: 'message-b',
            queueOrder: '9',
            promptSource: 'human',
            hasAttachments: false,
            waitingReason: 'background_work',
            restartHeldChanges: ['model', 'plugins'],
          },
          {
            id: ENTRY,
            origin: 'portal',
            enqueuedAtMs,
            revision: 2,
            text: 'Sent by an agent',
            clientRequestId: 'request-a',
            messageId: 'message-a',
            queueOrder: '12',
            promptSource: 'automated',
            agentSent: agentSentFromCoreSender(sender),
            hasAttachments: true,
          },
        ],
      },
    ]);
  });
});

describe('wake turns on the snapshot queue (CAN-6509)', () => {
  it("marks a queued wake turn, Core's turn with an origin, and leaves a user's prompt unmarked", async () => {
    const wake = '00000000-0000-4000-8000-000000000003';
    mockLoadSnapshot.mockResolvedValue({
      snapshot: {
        sessionStatus: 'RUNNING',
        stateVersion: '7',
        turns: [
          { ...queuedTurn(), turnId: wake, origin: 'task_notification' },
          {
            ...queuedTurn(),
            queueOrder: '2',
            clientRequestId: 'request-2',
            userMessageId: 'message-2',
          },
        ],
        messages: [],
      },
      toolActivity: [],
    });
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: { scope, chatId: CHAT },
      }),
    );
    if (!answer.ok) throw new Error('the snapshot failed');
    const [first, second] =
      CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result.parse(
        answer.result,
      ).queue[0]?.entries ?? [];
    expect(first).toMatchObject({ id: wake, wake: true });
    expect(second).not.toHaveProperty('wake');
  });
});

describe("the opened chat's Core session on the snapshot (CAN-6509)", () => {
  const read = async (revision?: number) => {
    mockLoadSnapshot.mockResolvedValue({
      snapshot: {
        sessionId: 'session-1',
        sessionStatus: 'RUNNING',
        stateVersion: '7',
        turns: [queuedTurn()],
        messages: [],
      },
      toolActivity: [],
    });
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: {
          scope,
          chatId: CHAT,
          ...(revision === undefined ? {} : { revision }),
        },
      }),
    );
    if (!answer.ok) throw new Error('the snapshot failed');
    return answer.result;
  };

  it('names the session at revision 2 and leaves revision 1 as it was', async () => {
    // Revision 3 adds the conversation when asked for (CAN-6863); revision 2
    // below reads exactly as it did.
    expect(WEB_CORE_SCHEMA_REVISIONS['core.chat.snapshot.get']).toBe(
      CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
    );
    const SNAPSHOT = CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'];
    expect(
      SNAPSHOT.params.safeParse({
        scope,
        chatId: CHAT,
        revision: CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION,
      }).success,
    ).toBe(true);
    const latest = await read(CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION);
    expect(SNAPSHOT.result.parse(latest).sessionId).toBe('session-1');
    const earlier = await read();
    expect(earlier).not.toHaveProperty('sessionId');
    // Byte for byte what revision 2 serves, less the new field.
    const rest: Record<string, unknown> = JSON.parse(JSON.stringify(latest));
    Reflect.deleteProperty(rest, 'sessionId');
    expect(JSON.stringify(earlier)).toBe(JSON.stringify(rest));
  });
});

describe("the opened v2 chat's conversation on the snapshot (CAN-6863)", () => {
  const core = (messages: unknown[] = []) => ({
    snapshot: {
      sessionId: 'session-1',
      sessionStatus: 'RUNNING',
      stateVersion: '7',
      turns: [queuedTurn()],
      messages,
    },
    toolActivity: [],
  });
  const read = async (params: Record<string, unknown>) => {
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: { scope, chatId: CHAT, ...params },
      }),
    );
    if (!answer.ok) throw new Error('the snapshot failed');
    return answer.result;
  };

  it('carries the conversation REST serves when revision 3 asks for it', async () => {
    mockLoadSnapshot.mockResolvedValue(core());
    const result = CORE_QUERY_DEFINITIONS[
      'core.chat.snapshot.get'
    ].result.parse(
      await read({
        revision: CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
        conversation: true,
      }),
    );
    // The body the removed GET /api/cloud/chats/:chatId/conversation answered:
    // the snapshot, its tool activity, turn authors, actor and share time.
    expect(result.conversation).toEqual(
      JSON.parse(
        JSON.stringify({
          ...core().snapshot,
          toolActivity: [],
          turnAuthors: {},
          actor: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] },
          sharedSince: null,
        }),
      ),
    );
    expect(result.conversationOmitted).toBeUndefined();
  });

  it('carries a real-sized conversation, past 32 KB and under the cap, that the result schema reads', async () => {
    mockLoadSnapshot.mockResolvedValue(
      core(
        Array.from({ length: 100 }, (_, index) => ({
          id: `history-${index}`,
          role: 'ASSISTANT',
          content: [{ type: 'text', text: 'x'.repeat(2_000) }],
          createdAt: '2026-11-14T10:00:00.000Z',
        })),
      ),
    );
    const result = CORE_QUERY_DEFINITIONS[
      'core.chat.snapshot.get'
    ].result.parse(
      await read({
        revision: CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
        conversation: true,
      }),
    );
    expect(JSON.stringify(result.conversation).length).toBeGreaterThan(32_768);
    expect(result.conversationOmitted).toBeUndefined();
  });

  it('leaves out a conversation the result schema cannot read, for the client to read over REST', async () => {
    let nested: unknown = 'leaf';
    for (let depth = 0; depth < 80; depth += 1) nested = { nested };
    mockLoadSnapshot.mockResolvedValue(
      core([
        {
          id: 'history-deep',
          role: 'ASSISTANT',
          content: [{ type: 'tool_use', input: nested }],
          createdAt: '2026-11-14T10:00:00.000Z',
        },
      ]),
    );
    // The whole result stays readable: only the conversation is left out.
    const result = CORE_QUERY_DEFINITIONS[
      'core.chat.snapshot.get'
    ].result.parse(
      await read({
        revision: CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
        conversation: true,
      }),
    );
    expect(result.conversation).toBeUndefined();
    expect(result.conversationOmitted).toBe('unreadable');
  });

  it('carries none at revision 2, or when not asked for', async () => {
    mockLoadSnapshot.mockResolvedValue(core());
    const earlier = await read({
      revision: CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION,
    });
    expect(earlier).not.toHaveProperty('conversation');
    const unasked = await read({
      revision: CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
    });
    expect(unasked).not.toHaveProperty('conversation');
    expect(unasked).not.toHaveProperty('conversationOmitted');
  });

  // The access the REST route reads: the same check, then the same actor
  // and share time in the body.
  const asked = {
    revision: CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
    conversation: true,
  };
  it("carries a recipient's conversation with the recipient's actor and share time, as REST does", async () => {
    mockLoadSnapshot.mockResolvedValue(core());
    mockRecipientChats.set(CHAT, { isOwner: false, capabilities: ['VIEW'] });
    try {
      const result = await read(asked);
      expect(result).toMatchObject({
        conversation: {
          actor: { isOwner: false, capabilities: ['VIEW'] },
          sharedSince: '2026-11-01T00:00:00.000Z',
        },
      });
    } finally {
      mockRecipientChats.delete(CHAT);
    }
  });

  it('refuses a chat not shared with the viewer, or one it cannot view, with no conversation', async () => {
    mockLoadSnapshot.mockResolvedValue(core());
    mockHiddenChats.add(CHAT);
    try {
      const hidden = await outcome(
        handler('core.chat.snapshot.get').handle({
          session,
          params: { scope, chatId: CHAT, ...asked },
        }),
      );
      expect(hidden).toMatchObject({ ok: false });
    } finally {
      mockHiddenChats.delete(CHAT);
    }
    mockRecipientChats.set(CHAT, { isOwner: false, capabilities: [] });
    try {
      const unviewable = await outcome(
        handler('core.chat.snapshot.get').handle({
          session,
          params: { scope, chatId: CHAT, ...asked },
        }),
      );
      expect(unviewable).toMatchObject({ ok: false });
    } finally {
      mockRecipientChats.delete(CHAT);
    }
  });

  it('leaves out a conversation over the cap, for the client to read over REST', async () => {
    mockLoadSnapshot.mockResolvedValue(
      core([
        {
          id: 'message-1',
          role: 'ASSISTANT',
          content: [
            {
              type: 'text',
              text: 'x'.repeat(CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES),
            },
          ],
        },
      ]),
    );
    const result = await read({
      revision: CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
      conversation: true,
    });
    expect(result).not.toHaveProperty('conversation');
    expect(result).toMatchObject({ conversationOmitted: 'too_large' });
  });
});

describe('pending questions on the snapshot (CAN-4185)', () => {
  it("lists the opened chat's unanswered questions as core.chat.events upserts them", async () => {
    mockLoadSnapshot.mockResolvedValue(snapshotWith(queuedTurn()));
    mockPendingInteractions.push([
      {
        kind: 'question',
        id: 'q-1',
        toolCallId: 'tool-1',
        questions: [{ id: 'which', question: 'Which?', options: ['A'] }],
      },
      { kind: 'approval', id: 'a-1', toolCallId: null, toolName: 'Bash' },
    ]);
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: { scope, chatId: CHAT },
      }),
    );
    expect(answer).toMatchObject({
      ok: true,
      result: {
        pendingQuestions: [
          {
            requestId: 'q-1',
            chatId: CHAT,
            toolUseId: 'tool-1',
            questions: [{ id: 'which', question: 'Which?', options: ['A'] }],
          },
        ],
      },
    });
  });

  it("carries every live chat's questions in a task read and names a chat it could not read (CAN-6319)", async () => {
    const second = '00000000-0000-4000-8000-0000000000c2';
    const unreadable = '00000000-0000-4000-8000-0000000000c3';
    const hidden = '00000000-0000-4000-8000-0000000000c4';
    mockOtherChats.push(second, unreadable, hidden);
    mockHiddenChats.add(hidden);
    mockChatInteractions.set(second, [
      {
        kind: 'question',
        id: 'q-2',
        toolCallId: null,
        questions: [{ id: 'name', question: 'Name it?', options: [] }],
      },
    ]);
    mockChatInteractions.set(unreadable, new Error('Core is unavailable'));
    mockChatInteractions.set(hidden, [
      { kind: 'question', id: 'q-4', toolCallId: null, questions: [] },
    ]);
    mockLoadSnapshot.mockResolvedValue(snapshotWith(queuedTurn()));
    mockPendingInteractions.push([
      {
        kind: 'question',
        id: 'q-1',
        toolCallId: 'tool-1',
        questions: [{ id: 'which', question: 'Which?', options: ['A'] }],
      },
    ]);
    try {
      const answer = await outcome(
        handler('core.chat.snapshot.get').handle({
          session,
          params: { scope },
        }),
      );
      expect(answer).toMatchObject({ ok: true });
      const result = answer.ok ? answer.result : null;
      expect(result).toMatchObject({
        pendingQuestions: [
          { requestId: 'q-1', chatId: CHAT },
          {
            requestId: 'q-2',
            chatId: second,
            questions: [{ id: 'name', question: 'Name it?', options: [] }],
          },
        ],
        // A chat whose questions could not be read is named, not emptied; a
        // chat the caller may not view is neither.
        unreadQuestionChatIds: [unreadable],
      });
      expect(JSON.stringify(result)).not.toContain(hidden);
    } finally {
      mockOtherChats.length = 0;
      mockHiddenChats.clear();
      mockChatInteractions.clear();
    }
  });
});

describe('send attachment references (CAN-4185)', () => {
  it('refuses an unsupported send revision before resolving attachments', async () => {
    const answer = await outcome(
      handler('core.chat.message.send').handle({
        session,
        params: {
          scope,
          commandId: '00000000-0000-4000-8000-0000000000d1',
          _meta: { idempotencyKey: 'send-1' },
          chatId: CHAT,
          messageId: '00000000-0000-4000-8000-0000000000e1',
          text: 'See the file.',
          expectedRevision: 1,
          attachments: [{ attachmentId: 'att-1' }],
        },
      }),
    );
    expect(answer).toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: { unsupported: ['expectedRevision'] },
      },
    });
    expect(mockLoadSnapshot).not.toHaveBeenCalled();
    expect(mockCommandTurn).not.toHaveBeenCalled();
  });
});

describe('running turn on the runtime summary (CAN-4185)', () => {
  it('names the running turn, the id core.chat.turn.cancel takes', () => {
    const turn = (turnId: string, status: string) => ({
      ...queuedTurn(),
      turnId,
      status,
    });
    expect(
      runtimeOf({
        sessionStatus: 'RUNNING',
        turns: [turn('turn-1', 'COMPLETED'), turn('turn-2', 'RUNNING')],
      } as never),
    ).toMatchObject({ status: 'streaming', activeTurnId: 'turn-2' });
    expect(
      runtimeOf({
        sessionStatus: 'OPEN',
        turns: [turn('turn-1', 'COMPLETED')],
      } as never),
    ).not.toHaveProperty('activeTurnId');
  });

  it('reports a session Core parked between turns as idle, and one waiting on a question as live (CAN-6396)', () => {
    const turn = (turnId: string, status: string) => ({
      ...queuedTurn(),
      turnId,
      status,
    });
    expect(
      runtimeOf({
        sessionStatus: 'WAITING_FOR_USER',
        turns: [turn('turn-1', 'COMPLETED')],
      } as never),
    ).toEqual({ status: 'idle', queuedMessageIds: [] });
    expect(
      runtimeOf({
        sessionStatus: 'WAITING_FOR_USER',
        turns: [turn('turn-2', 'RUNNING')],
      } as never),
    ).toMatchObject({ status: 'awaiting_input', activeTurnId: 'turn-2' });
  });

  it('reports a chat Core has not started as idle, and a turn waiting for the runner as queued (CAN-6092)', () => {
    const turn = (turnId: string, status: string) => ({
      ...queuedTurn(),
      turnId,
      userMessageId: `${turnId}-message`,
      status,
    });
    // Created with no first message: Core defers its start, QUEUED with no turn.
    expect(runtimeOf({ sessionStatus: 'QUEUED', turns: [] } as never)).toEqual({
      status: 'idle',
      queuedMessageIds: [],
    });
    // A sent message waiting for the runner keeps Stop.
    expect(
      runtimeOf({
        sessionStatus: 'QUEUED',
        turns: [turn('turn-1', 'QUEUED')],
      } as never),
    ).toEqual({ status: 'queued', queuedMessageIds: ['turn-1-message'] });
    // A turn the runner took is live, whatever the session says.
    expect(
      runtimeOf({
        sessionStatus: 'QUEUED',
        turns: [turn('turn-2', 'RUNNING')],
      } as never),
    ).toMatchObject({ status: 'queued', activeTurnId: 'turn-2' });
  });

  it('serves a chat Core has not started as idle on the snapshot (CAN-6092)', async () => {
    mockLoadSnapshot.mockResolvedValue({
      snapshot: {
        sessionStatus: 'QUEUED',
        stateVersion: '1',
        turns: [],
        messages: [],
      },
      toolActivity: [],
    });
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: { scope, chatId: CHAT },
      }),
    );
    expect(answer).toMatchObject({
      ok: true,
      result: { runtimeByChatId: { [CHAT]: { status: 'idle' } } },
    });
  });
});

describe('Stop names the conversation turn (CAN-6393)', () => {
  beforeEach(() => {
    // No turn these stops name is queued (CAN-6554).
    mockLoadSnapshot.mockResolvedValue(
      snapshotWith(queuedTurn({ status: 'COMPLETED' })),
    );
    mockInterrupt.mockReset();
    mockInterrupt.mockImplementation(async (_account, _session, turnId) => ({
      outcome: 'interrupt_requested',
      turnId,
    }));
  });

  it("interrupts the session's run of the named turn, and answers idle for a turn that has ended", async () => {
    const stop = (turnId: string) =>
      outcome(
        handler('core.chat.turn.cancel').handle({
          session,
          params: { chatId: CHAT, turnId, reason: 'user' },
        }),
      );
    // Core runs the turn under its run source key, not the conversation
    // turn id the snapshot and the send receipt name.
    mockAgentSession = {
      activeTurnId: 'conversation-turn:turn-2:generation:1',
    };
    expect(await stop('turn-2')).toMatchObject({
      ok: true,
      result: { state: 'running' },
    });
    expect(mockInterrupt).toHaveBeenCalledTimes(1);
    expect(mockInterrupt.mock.calls[0]?.[2]).toBe(
      'conversation-turn:turn-2:generation:1',
    );

    // A turn Core no longer runs has ended: nothing to interrupt.
    expect(await stop('turn-1')).toMatchObject({
      ok: true,
      result: { state: 'idle' },
    });
    mockAgentSession = {};
    expect(await stop('turn-2')).toMatchObject({
      ok: true,
      result: { state: 'idle' },
    });
    expect(mockInterrupt).toHaveBeenCalledTimes(1);

    // A run that ends between the read and the interrupt has ended too.
    mockAgentSession = {
      activeTurnId: 'conversation-turn:turn-3:generation:1',
    };
    const { CoreApiError } = jest.requireActual<
      typeof import('@/lib/agentic-core/core-facade')
    >('@/lib/agentic-core/core-facade');
    mockInterrupt.mockRejectedValueOnce(
      new CoreApiError(
        404,
        'agentic-core request failed with 404: Agent session turn not found',
      ),
    );
    expect(await stop('turn-3')).toMatchObject({
      ok: true,
      result: { state: 'idle' },
    });
    expect(mockInterrupt).toHaveBeenCalledTimes(2);
  });
});

describe('Stop on a queued turn (CAN-6554)', () => {
  const stop = () =>
    outcome(
      handler('core.chat.turn.cancel').handle({
        session,
        params: { chatId: CHAT, turnId: ENTRY, reason: 'user' },
      }),
    );
  const coreError = (code: string, metadata: Record<string, unknown>) => {
    const { CoreApiError } = jest.requireActual<
      typeof import('@/lib/agentic-core/core-facade')
    >('@/lib/agentic-core/core-facade');
    return new CoreApiError(409, code, code, {
      code,
      message: code,
      metadata: { protocolVersion: 2, sessionId: 'session-1', ...metadata },
    });
  };

  beforeEach(() => {
    // Core runs no turn yet: the named one waits in the queue.
    mockAgentSession = {};
    mockLoadSnapshot.mockResolvedValue(snapshotWith(queuedTurn()));
    mockInterrupt.mockReset();
    mockInterrupt.mockImplementation(async (_account, _session, turnId) => ({
      outcome: 'interrupt_requested',
      turnId,
    }));
  });

  it('cancels the queued turn so it never starts', async () => {
    expect(await stop()).toMatchObject({ ok: true, result: { state: 'idle' } });
    expect(mockCommandTurn).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: CHAT }),
      ENTRY,
      'cancel',
      { commandId: `stop:${ENTRY}`, expectedStateVersion: '7' },
    );
    expect(mockInterrupt).not.toHaveBeenCalled();
  });

  it('interrupts a queued turn that started before its cancel landed', async () => {
    mockCommandTurn.mockImplementationOnce(async () => {
      mockAgentSession = {
        activeTurnId: `conversation-turn:${ENTRY}:generation:1`,
      };
      throw coreError('TURN_NOT_QUEUED', {
        '@type': 'agent_conversation_turn_not_queued',
        stateVersion: '8',
        turn: queuedTurn({ status: 'RUNNING' }),
      });
    });

    expect(await stop()).toMatchObject({
      ok: true,
      result: { state: 'running' },
    });
    expect(mockInterrupt).toHaveBeenCalledTimes(1);
    expect(mockInterrupt.mock.calls[0]?.[2]).toBe(
      `conversation-turn:${ENTRY}:generation:1`,
    );
  });

  const startsRunning = () => {
    mockAgentSession = {
      activeTurnId: `conversation-turn:${ENTRY}:generation:1`,
    };
    return snapshotWith(queuedTurn({ status: 'RUNNING' }));
  };

  it('interrupts a queued turn that started before the queue was read', async () => {
    mockLoadSnapshot.mockImplementationOnce(async () => startsRunning());

    expect(await stop()).toMatchObject({
      ok: true,
      result: { state: 'running' },
    });
    expect(mockCommandTurn).not.toHaveBeenCalled();
    expect(mockInterrupt).toHaveBeenCalledTimes(1);
  });

  it('interrupts a queued turn that started while its cancel was re-read', async () => {
    mockLoadSnapshot
      .mockResolvedValueOnce(snapshotWith(queuedTurn()))
      .mockImplementationOnce(async () => startsRunning());
    mockCommandTurn.mockRejectedValueOnce(
      coreError('CONVERSATION_VERSION_CONFLICT', {
        '@type': 'agent_conversation_version_conflict',
        expectedStateVersion: '7',
        stateVersion: '8',
      }),
    );

    expect(await stop()).toMatchObject({
      ok: true,
      result: { state: 'running' },
    });
    expect(mockCommandTurn).toHaveBeenCalledTimes(1);
    expect(mockInterrupt).toHaveBeenCalledTimes(1);
  });

  it('refuses, to be retried, when the chat keeps changing under the cancel', async () => {
    mockCommandTurn.mockRejectedValue(
      coreError('CONVERSATION_VERSION_CONFLICT', {
        '@type': 'agent_conversation_version_conflict',
        expectedStateVersion: '7',
        stateVersion: '9',
      }),
    );

    expect(await stop()).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(mockInterrupt).not.toHaveBeenCalled();
  });
});

describe("the opened chat's captured harness on the snapshot (CAN-6761)", () => {
  /** An answered turn of the chat's transcript, stamped with its model. */
  const answered = (seq: number, model: unknown) => ({
    id: `assistant-${seq}`,
    seq,
    role: 'ASSISTANT',
    content: 'Done',
    model,
    createdAt: '2026-11-13T00:00:00.000Z',
    updatedAt: '2026-11-13T00:00:00.000Z',
    turnId: null,
  });
  const read = async (messages: unknown[]) => {
    mockLoadSnapshot.mockResolvedValue({
      snapshot: {
        sessionId: 'session-1',
        sessionStatus: 'WAITING_FOR_USER',
        stateVersion: '7',
        turns: [],
        messages,
      },
      toolActivity: [],
    });
    const answer = await outcome(
      handler('core.chat.snapshot.get').handle({
        session,
        params: { scope, chatId: CHAT },
      }),
    );
    if (!answer.ok) throw new Error('the snapshot failed');
    const parsed = CORE_QUERY_DEFINITIONS[
      'core.chat.snapshot.get'
    ].result.parse(answer.result);
    return parsed.tabs.items.find((item) => item.chatId === CHAT)?.settings
      ?.executionHarness;
  };

  beforeEach(() => {
    mockModelDefinitions = [
      { id: 'model-a', name: 'Model A', harness: 'CLAUDE_CODE' },
      { id: 'model-b', name: 'Model B', harness: 'CODEX' },
      { id: 'model-c', name: 'Model C' },
    ];
    mockAccountModelDefinitions = [];
  });

  it("serves the harness of the model that last answered, which a send's model repair holds the chat to", async () => {
    await expect(
      read([answered(1, { id: 'model-a' }), answered(2, { id: 'model-b' })]),
    ).resolves.toBe('codex');
    await expect(read([answered(1, 'model-a')])).resolves.toBe('claude');
  });

  it("finds a model among the chat account's own definitions", async () => {
    mockAccountModelDefinitions = [
      { id: 'gateway-model', name: 'Gateway', harness: 'CLAUDE_CODE' },
    ];
    await expect(read([answered(1, { id: 'gateway-model' })])).resolves.toBe(
      'claude',
    );
  });

  it('names no harness for a chat with no answer, a model with no explicit binding, or a failed read, so nothing is restricted', async () => {
    await expect(read([])).resolves.toBeNull();
    await expect(read([answered(1, { id: 'model-c' })])).resolves.toBeNull();
    mockModelDefinitions = new Error('Core is down');
    await expect(read([answered(1, { id: 'model-a' })])).resolves.toBeNull();
  });
});

describe("a chat's captured harness on its events (CAN-6777)", () => {
  const batch: ChatFeedBatch = {
    revision: 4,
    chatId: CHAT,
    changed: ['core_events'],
    coreMessageIds: ['assistant-1'],
    interactionIds: [],
    occurredAt: new Date(0),
  };
  const chat = {
    title: 'Chat',
    modelId: 'model-a',
    createdAt: new Date(0),
    live: true,
    task: CHAT,
  };
  /** The feed's read of the chat after its turn's answer committed. */
  const core = (executionHarness?: 'claude' | 'codex'): ChatFeedCore => ({
    runtime: { status: 'idle', queuedMessageIds: [] },
    messages: new Map([
      [
        'assistant-1',
        [
          {
            id: 'assistant-1',
            role: 'assistant',
            blocks: [{ type: 'text', text: 'Done' }],
            timestamp: 1,
          },
        ],
      ],
    ]),
    ...(executionHarness === undefined ? {} : { executionHarness }),
  });
  const item = (changes: Record<string, unknown>[]) => ({
    schemaVersion: 1,
    eventId: 'event-4',
    occurredAt: '2026-11-14T00:00:00.000Z',
    projectId: scope.workspaceId,
    worktreeId: CHAT,
    baseRevision: 3,
    revision: 4,
    changes,
  });

  it("names the harness of the model that answered on the chat's tab patch, as the snapshot names it, in an item the protocol accepts", () => {
    const changes = chatFeedChanges(CHAT, batch, chat, core('claude'));
    expect(changes).toContainEqual({
      type: 'tab.metadata_patched',
      tabId: CHAT,
      patch: { executionHarness: 'claude' },
    });
    expect(
      CORE_STREAM_DEFINITIONS['core.chat.events'].item.safeParse(item(changes))
        .success,
    ).toBe(true);
  });

  it('sends no harness when the answer names no binding or the read failed, so an event never lifts one', () => {
    const changes = chatFeedChanges(CHAT, batch, chat, core());
    expect(
      changes.filter((change) => change.type === 'tab.metadata_patched'),
    ).toEqual([]);
  });
});

describe("a v2 chat's conversation, paged over the web core (CAN-6924)", () => {
  const message = (index: number, bytes: number) => ({
    id: `history-${index}`,
    role: 'ASSISTANT',
    content: [{ type: 'text', text: 'x'.repeat(bytes) }],
    createdAt: '2026-11-14T10:00:00.000Z',
  });
  /** Core's snapshot of the newest `limit` messages, each `bytes` long. */
  const core =
    (bytes: number) => (_chat: unknown, options: { limit?: number }) =>
      Promise.resolve({
        snapshot: {
          sessionId: 'session-1',
          sessionStatus: 'RUNNING',
          stateVersion: '7',
          turns: [queuedTurn()],
          messages: Array.from({ length: options.limit ?? 100 }, (_, index) =>
            message(index, bytes),
          ),
        },
        toolActivity: [],
      });
  const page = async (params: Record<string, unknown> = {}) =>
    outcome(
      WEB_CORE_CONVERSATION_PAGE_OPERATIONS[
        'core.chat.conversation.page'
      ].handle({ session, params: { scope, chatId: CHAT, ...params } }),
    );

  it("serves a chat too large for the snapshot's conversation at a smaller limit, the body REST answers for it", async () => {
    // 100 messages of 60 KB is over the 4 MiB cap; 50 of them fit.
    mockLoadSnapshot.mockImplementation(core(60_000));
    const answer = await page();
    if (!answer.ok) throw new Error('the page failed');
    const result = CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS[
      'core.chat.conversation.page'
    ].result.parse(answer.result);
    expect(result.limit).toBe(50);
    expect(JSON.stringify(result.page).length).toBeLessThanOrEqual(
      CORE_CHAT_SNAPSHOT_CONVERSATION_MAX_BYTES,
    );
    const { snapshot } = await core(60_000)(null, { limit: 50 });
    expect(result.page).toEqual(
      JSON.parse(
        JSON.stringify({
          ...snapshot,
          toolActivity: [],
          turnAuthors: {},
          actor: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] },
          sharedSince: null,
        }),
      ),
    );
    const reads = mockLoadSnapshot.mock.calls.map(([, options]) => options);
    expect(reads).toEqual([
      { limit: 100, activityReads: expect.any(Map) },
      { limit: 50, activityReads: expect.any(Map) },
    ]);
    // One store of tool reads across the retries, so each is read once.
    expect(reads[1].activityReads).toBe(reads[0].activityReads);
  });

  it("refuses a single session's tool activity over the cap as tooLarge after one read, since no smaller window drops it", async () => {
    mockLoadSnapshot.mockImplementation(async (chat, options) => ({
      ...(await core(10)(chat, options)),
      toolActivity: [{ kind: 'call', call: { output: 'x'.repeat(5 << 20) } }],
    }));
    const tooLarge = {
      ok: false,
      error: {
        kind: 'resource_exhausted',
        code: 'core.chat.conversation.page.tooLarge',
      },
    };
    await expect(page()).resolves.toMatchObject(tooLarge);
    // Every message is one session's: refused without halving.
    const reads = mockLoadSnapshot.mock.calls.map(([, options]) => options);
    expect(reads.map(({ limit }) => limit)).toEqual([100]);
    // One message's ceiling never lets tool activity past the cap.
    await expect(page({ limit: 1 })).resolves.toMatchObject(tooLarge);
  });

  it("serves a chained chat at the smaller window that drops an earlier session's tool activity", async () => {
    mockLoadSnapshot.mockImplementation(async (chat, options) => {
      const read = await core(10)(chat, options);
      const limit = options.limit ?? 100;
      // The newest 25 messages are this session's; older ones the earlier's.
      return {
        ...read,
        snapshot: {
          ...read.snapshot,
          messages: read.snapshot.messages.map((entry, index) =>
            index < limit - 25 ? { ...entry, historySegment: -1 } : entry,
          ),
        },
        // The earlier session's tools come only with a window reaching it.
        toolActivity:
          (options.limit ?? 100) > 25
            ? [{ kind: 'call', call: { output: 'x'.repeat(5 << 20) } }]
            : [],
      };
    });
    await expect(page()).resolves.toMatchObject({
      ok: true,
      result: { limit: 25 },
    });
  });

  it('serves a single message over the cap alone, up to the page ceiling', async () => {
    mockLoadSnapshot.mockImplementation(core(5 * 1024 * 1024));
    // From two messages, so the fixture stays small.
    const answer = await page({ limit: 2 });
    expect(answer).toMatchObject({ ok: true, result: { limit: 1 } });
  });

  it('refuses a single message over the page ceiling as tooLarge, for the client to read that page over REST', async () => {
    mockLoadSnapshot.mockImplementation(core(13 * 1024 * 1024));
    await expect(page({ limit: 1 })).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        code: 'core.chat.conversation.page.tooLarge',
      },
    });
  });

  it('refuses a one-message window that also carries an open row as tooLarge over the cap, not under the single-message ceiling', async () => {
    mockLoadSnapshot.mockImplementation(async (chat, options) => {
      const read = await core(5 * 1024 * 1024)(chat, options);
      // Core adds the queued turn's prompt beside the one history row.
      return {
        ...read,
        snapshot: {
          ...read.snapshot,
          messages: [
            ...read.snapshot.messages,
            { ...message(99, 10), id: 'queued-prompt', role: 'USER' },
          ],
        },
      };
    });
    await expect(page({ limit: 1 })).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        code: 'core.chat.conversation.page.tooLarge',
      },
    });
  });

  it('refuses a page that fits the cap but not the result schema as tooLarge, so the client reads it over REST', async () => {
    // Small, but nested past the protocol's JSON depth.
    let nested: unknown = 'deep';
    for (let level = 0; level < 70; level += 1) nested = { nested };
    mockLoadHistory.mockResolvedValue({
      sessionId: 'session-1',
      stateVersion: '7',
      messages: [{ ...message(0, 10), metadata: nested }],
      nextCursor: null,
    });
    await expect(page({ cursor: 'older', limit: 20 })).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        code: 'core.chat.conversation.page.tooLarge',
      },
    });
  });

  it("serves an older page for a cursor, as REST's history read", async () => {
    const history = {
      sessionId: 'session-1',
      stateVersion: '7',
      messages: [message(0, 10)],
      nextCursor: null,
    };
    mockLoadHistory.mockResolvedValue(history);
    await expect(page({ cursor: 'older', limit: 20 })).resolves.toEqual({
      ok: true,
      result: { page: history, limit: 20 },
    });
    expect(mockLoadHistory).toHaveBeenCalledWith(
      expect.anything(),
      { cursor: 'older', limit: 20 },
      expect.any(Map),
    );
  });

  it('refuses a chat the viewer cannot see, with no read', async () => {
    mockHiddenChats.add(CHAT);
    try {
      await expect(page()).resolves.toMatchObject({
        ok: false,
        error: { kind: 'not_found' },
      });
    } finally {
      mockHiddenChats.delete(CHAT);
    }
    expect(mockLoadSnapshot).not.toHaveBeenCalled();
  });
});
