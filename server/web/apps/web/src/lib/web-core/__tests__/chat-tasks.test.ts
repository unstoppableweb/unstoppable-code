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
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async () => ({
    actor: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] },
    chat: {
      chatId: '00000000-0000-4000-8000-0000000000c1',
      workspaceId: '00000000-0000-4000-8000-0000000000a1',
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
      protocolVersion: 2,
      title: 'Chat',
      modelDefinitionId: null,
    },
  }),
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
const mockListAttachments = jest.fn();
const mockGetAgentSession = jest.fn();
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => ({
    listSessionAttachments: (...args: unknown[]) =>
      mockListAttachments(...args),
    getAgentSession: (...args: unknown[]) => mockGetAgentSession(...args),
  }),
}));
const mockLineage = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  chatLineageSessionIds: (...args: unknown[]) => mockLineage(...args),
}));
const mockSendTurn = jest.fn();
jest.mock('@/lib/cloud/cloud-conversation-turn-for-actor', () => ({
  sendCloudConversationTurnForActor: (...args: unknown[]) =>
    mockSendTurn(...args),
}));

import { CloudChatAttachmentError } from '@/lib/cloud/cloud-chat-attachments';
import { assertCloudExecutionTarget } from '@/lib/cloud/cloud-execution-guard';
import { ModelRoutingInProgressError } from '@/lib/model-routing/model-routing-service';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import { WEB_CORE_CHAT_HANDLERS, runtimeOf } from '../chat';
import {
  coreRunningChats,
  listWebCoreChatTasks,
  type WebCoreChatTaskReads,
} from '../chat-tasks';
import { outcome, webCoreTestSession } from './outcome';

const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const TASK_A = '00000000-0000-4000-8000-0000000000b1';
const TASK_B = '00000000-0000-4000-8000-0000000000b2';
const TAB_A = '00000000-0000-4000-8000-0000000000b3';

function chat(
  externalId: string,
  taskChatExternalId: string | null,
  createdAtMs: number,
): CloudWorkspaceSummary['chats'][number] {
  return {
    externalId,
    title: `Chat ${externalId.slice(-2)}`,
    taskChatExternalId,
    modelDefinitionId: null,
    thinkingLevel: null,
    coreAgentSessionId: `session-${externalId.slice(-2)}`,
    createdAtMs,
  };
}

function project(
  overrides: Partial<CloudWorkspaceSummary> = {},
): CloudWorkspaceSummary {
  return {
    retainedChatCount: 0,
    deletionRetentionDays: 30,
    externalId: PROJECT,
    name: 'Notes',
    description: null,
    color: null,
    coreSandboxId: null,
    createdAtMs: 0,
    ownerOrganizationId: null,
    executionKind: 'COWORK',
    chats: [
      chat(TASK_A, null, 1_000),
      chat(TAB_A, TASK_A, 5_000),
      chat(TASK_B, null, 2_000),
    ],
    ...overrides,
  };
}

/** Reads over `projects` by owner, with task B's chat running in Core. */
function reads(
  projects: Readonly<Record<number, readonly CloudWorkspaceSummary[]>>,
): WebCoreChatTaskReads {
  return {
    listWorkspaces: async (userId) => projects[userId] ?? [],
    heads: async () =>
      new Map([[TASK_B, { revision: 4, changedAt: new Date(9_000) }]]),
    running: async (_workspaceId, chats) =>
      new Set(
        chats
          .filter((each) => each.chatId === TASK_B)
          .map((each) => each.chatId),
      ),
  };
}

describe('core.chat.task.list (CAN-4185)', () => {
  it("lists only task roots of the caller's cowork project", async () => {
    const answer = await listWebCoreChatTasks(
      webCoreTestSession(1),
      { scope: { workspaceId: PROJECT } },
      reads({ 1: [project()] }),
    );
    expect(answer).toEqual({
      items: [
        {
          workspaceId: PROJECT,
          worktreeId: TASK_B,
          title: 'Chat b2',
          state: 'running',
          updatedAt: new Date(9_000).toISOString(),
          revision: 4,
        },
        {
          workspaceId: PROJECT,
          worktreeId: TASK_A,
          title: 'Chat b1',
          state: 'idle',
          // Its newest chat, a tab, is its latest change.
          updatedAt: new Date(5_000).toISOString(),
          revision: 0,
        },
      ],
      nextCursor: null,
    });
  });

  it("another user's project lists nothing", async () => {
    const answer = await listWebCoreChatTasks(
      webCoreTestSession(2),
      { scope: { workspaceId: PROJECT } },
      reads({ 1: [project()] }),
    );
    expect(answer).toEqual({ items: [], nextCursor: null });
  });

  it("lists a git project's worktree root chats as its tasks (CAN-6106)", async () => {
    const cowork = await listWebCoreChatTasks(
      webCoreTestSession(1),
      { scope: { workspaceId: PROJECT } },
      reads({ 1: [project()] }),
    );
    const git = await listWebCoreChatTasks(
      webCoreTestSession(1),
      { scope: { workspaceId: PROJECT } },
      reads({ 1: [project({ executionKind: 'REPOSITORY' })] }),
    );
    // A worktree's root chat is its task, keyed by the root chat id; its
    // tabs fold in as a cowork task's do.
    expect(git).toEqual(cowork);
  });
});

describe('core.chat.message.send attachments (CAN-4185)', () => {
  /** Each session of the chat holds only its own upload. */
  const uploads: Readonly<Record<string, readonly unknown[]>> = {
    'session-0': [
      { attachmentId: 'earlier-upload', source: 'core://session-0/earlier' },
    ],
    'session-1': [
      { attachmentId: 'own-upload', source: 'core://session-1/own-upload' },
    ],
  };

  beforeEach(() => {
    mockListAttachments.mockReset();
    mockSendTurn.mockReset();
    mockListAttachments.mockImplementation(
      async (_account: string, sessionId: string) => uploads[sessionId] ?? [],
    );
    mockLineage.mockResolvedValue(['session-0', 'session-1']);
    mockSendTurn.mockResolvedValue({
      acceptedStateVersion: '4',
      replayed: false,
      turn: { turnId: 'turn-1' },
      message: { id: 'message-1' },
    });
  });

  function sendWith(attachmentId: string) {
    const send = WEB_CORE_CHAT_HANDLERS['core.chat.message.send'];
    if (!send) throw new Error('core.chat.message.send is not registered');
    return outcome(
      send.handle({
        session: webCoreTestSession(1),
        params: {
          scope: {
            workspaceId: PROJECT,
            worktreeId: '00000000-0000-4000-8000-0000000000c1',
          },
          commandId: '00000000-0000-4000-8000-0000000000d1',
          _meta: { idempotencyKey: '00000000-0000-4000-8000-0000000000d1' },
          chatId: '00000000-0000-4000-8000-0000000000c1',
          messageId: 'message-1',
          text: 'See the file',
          attachments: [{ attachmentId }],
        },
      }),
    );
  }

  it('an attachment from another chat is not_found and sends nothing', async () => {
    const answer = await sendWith('other-chat-upload');
    expect(answer).toMatchObject({
      ok: false,
      error: { kind: 'not_found', details: { field: 'attachments' } },
    });
    expect(mockListAttachments).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
    );
    expect(mockSendTurn).not.toHaveBeenCalled();
  });

  it('a transient attachment transfer failure stays retryable', async () => {
    mockSendTurn.mockRejectedValue(
      new CloudChatAttachmentError(
        429,
        'too many attachment uploads are in progress',
        undefined,
        1,
      ),
    );
    const answer = await sendWith('earlier-upload');
    expect(answer).toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        retry: { kind: 'same_idempotency_key', delayMs: 1000 },
      },
    });
  });

  it("an upload on an earlier session of the chat is sent from that session's ref", async () => {
    const answer = await sendWith('earlier-upload');
    expect(answer).toMatchObject({ ok: true, result: { outcome: 'applied' } });
    // The send service transfers it onto the current session, as for REST.
    expect(mockSendTurn.mock.calls[0]?.[1]).toMatchObject({
      cloudAttachments: [
        { attachmentId: 'earlier-upload', source: 'core://session-0/earlier' },
      ],
    });
  });
});

describe('core.chat.message.send settings (CAN-6092)', () => {
  beforeEach(() => {
    mockSendTurn.mockReset();
    mockSendTurn.mockResolvedValue({
      acceptedStateVersion: '4',
      replayed: false,
      turn: { turnId: 'turn-1' },
      message: { id: 'message-1' },
    });
  });

  function sendWith(settings: Record<string, unknown>) {
    const send = WEB_CORE_CHAT_HANDLERS['core.chat.message.send'];
    if (!send) throw new Error('core.chat.message.send is not registered');
    return outcome(
      send.handle({
        session: webCoreTestSession(1),
        params: {
          scope: {
            workspaceId: PROJECT,
            worktreeId: '00000000-0000-4000-8000-0000000000c1',
          },
          commandId: '00000000-0000-4000-8000-0000000000d2',
          _meta: { idempotencyKey: '00000000-0000-4000-8000-0000000000d2' },
          chatId: '00000000-0000-4000-8000-0000000000c1',
          messageId: 'message-1',
          text: 'Use these settings',
          ...settings,
        },
      }),
    );
  }

  it("passes the message's model, thinking, speed and workspace files to the send service", async () => {
    const fileReferences = [
      {
        kind: 'workspace-file',
        workspaceFileId: '00000000-0000-4000-8000-0000000000e1',
      },
    ];
    const answer = await sendWith({
      model: 'model-definition-1',
      modelConfig: { thinkingLevel: 'high', fastMode: true },
      fileReferences,
    });
    expect(answer).toMatchObject({ ok: true, result: { outcome: 'applied' } });
    expect(mockSendTurn.mock.calls[0]?.[1]).toMatchObject({
      modelDefinitionId: 'model-definition-1',
      thinkingEffort: 'high',
      fastMode: true,
      fileReferences,
    });
  });

  it('answers revision 2 with what the send accepted the turn with, as the REST send does', async () => {
    const capabilityState = {
      capabilityBundles: { activeBundle: { version: 2, digest: 'digest-2' } },
      capabilityBundleStateVersion: 7,
      capabilitySelections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
      },
      capabilityPruned: [{ kind: 'plugin', id: 'gone' }],
      warnings: ['A plugin was removed.'],
    };
    mockSendTurn.mockResolvedValue({
      sessionId: 'session-2',
      acceptedStateVersion: '4',
      replayed: true,
      turn: { turnId: 'turn-1' },
      message: { id: 'message-1' },
      modelDefinitionId: 'model-definition-2',
      modelSelectionMode: 'auto',
      autoRouting: {
        autoRoutedModel: 'model-definition-2',
        autoRoutedModelLabel: 'Fast',
      },
      modelRoutingNotice: 'Auto picked a faster model.',
      ...capabilityState,
    });
    expect(await sendWith({ revision: 2 })).toEqual({
      ok: true,
      result: {
        commandId: '00000000-0000-4000-8000-0000000000d2',
        revision: 4,
        outcome: 'already_applied',
        entityId: 'turn-1',
        messageId: 'message-1',
        sessionId: 'session-2',
        modelDefinitionId: 'model-definition-2',
        modelSelectionMode: 'auto',
        autoRouting: {
          autoRoutedModel: 'model-definition-2',
          autoRoutedModelLabel: 'Fast',
        },
        modelRoutingNotice: 'Auto picked a faster model.',
        capabilities: capabilityState,
      },
    });
    // A caller that did not ask gets revision 1's receipt.
    expect(await sendWith({})).toEqual({
      ok: true,
      result: {
        commandId: '00000000-0000-4000-8000-0000000000d2',
        revision: 4,
        outcome: 'already_applied',
        entityId: 'turn-1',
        messageId: 'message-1',
      },
    });
  });

  it("keeps the REST route's code and retry delay on a refused revision 2 send", async () => {
    mockSendTurn.mockRejectedValue(new ModelRoutingInProgressError());
    expect(await sendWith({ revision: 2 })).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        retry: { kind: 'same_idempotency_key', delayMs: 1000 },
        details: { cloudCode: 'model_routing_in_progress' },
      },
    });
  });

  it('asks a send refused while its worktree rebuilds to retry under its key, not to rebuild (REG-3119)', async () => {
    // The chat's worktree as the send reads it: lost, with its rebuild running.
    const rebuilding = (recoveryBlocked: boolean) =>
      mockSendTurn.mockImplementation(async () =>
        assertCloudExecutionTarget({
          workspace: { executionKind: 'REPOSITORY' },
          worktree: {
            externalId: 'worktree-1',
            state: 'READY',
            coreSandboxId: 'sbx-old',
            archivedAt: null,
            purgedAt: null,
            sandboxRecoveryNeededAt: new Date(0),
            recoveryInProgress: true,
            recoveryBlocked,
            combining: false,
          },
        }),
      );
    rebuilding(false);
    expect(await sendWith({ revision: 2 })).toMatchObject({
      ok: false,
      error: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key', delayMs: 2000 },
        details: { cloudCode: 'cloud-worktree-recovery-in-progress' },
      },
    });
    // A revision 1 send (one bound to no account) carries the code too: the
    // client resends only on it.
    expect(await sendWith({})).toMatchObject({
      ok: false,
      error: {
        retry: { kind: 'same_idempotency_key' },
        details: { cloudCode: 'cloud-worktree-recovery-in-progress' },
      },
    });
    // A rebuild waiting on the user's Retry or Cancel would hold the send
    // forever: the send is told to rebuild instead, with no retry.
    rebuilding(true);
    const blocked = await sendWith({ revision: 2 });
    expect(blocked).toMatchObject({
      ok: false,
      error: { details: { cloudCode: 'cloud-worktree-recovery-needed' } },
    });
    expect(blocked).not.toMatchObject({
      error: { retry: { kind: 'same_idempotency_key' } },
    });
  });

  it('refuses Codex-only settings and an unknown thinking level, sending nothing', async () => {
    expect(
      await sendWith({
        modelConfig: { speed: 'fast', contextWindow: 'maximum' },
      }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        details: {
          unsupported: ['modelConfig.contextWindow', 'modelConfig.speed'],
        },
      },
    });
    expect(
      await sendWith({ modelConfig: { thinkingLevel: 'ultra' } }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(mockSendTurn).not.toHaveBeenCalled();
  });
});

describe('core.chat.message.send bound to its account (CAN-6828)', () => {
  beforeEach(() => {
    mockSendTurn.mockReset();
    mockSendTurn.mockResolvedValue({
      acceptedStateVersion: '4',
      replayed: false,
      turn: { turnId: 'turn-1' },
      message: { id: 'message-1' },
    });
  });

  function sendAs(params: Record<string, unknown>) {
    const send = WEB_CORE_CHAT_HANDLERS['core.chat.message.send'];
    if (!send) throw new Error('core.chat.message.send is not registered');
    return outcome(
      send.handle({
        session: webCoreTestSession(1),
        params: {
          scope: {
            workspaceId: PROJECT,
            worktreeId: '00000000-0000-4000-8000-0000000000c1',
          },
          commandId: '00000000-0000-4000-8000-0000000000d3',
          _meta: { idempotencyKey: '00000000-0000-4000-8000-0000000000d3' },
          chatId: '00000000-0000-4000-8000-0000000000c1',
          messageId: 'message-1',
          text: 'Meant for this account',
          ...params,
        },
      }),
    );
  }

  it("refuses a send bound to another account, sending nothing, and sends one bound to the session's", async () => {
    // Pressed under another account, then sent after the desktop switched:
    // the earlier account's prompt never reaches this session's chat.
    expect(
      await sendAs({ revision: 3, expectedPrincipalId: 'u-2' }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.chat.message.accountChanged',
        retry: { kind: 'never' },
      },
    });
    expect(mockSendTurn).not.toHaveBeenCalled();

    expect(
      await sendAs({ revision: 3, expectedPrincipalId: 'u-1' }),
    ).toMatchObject({ ok: true, result: { outcome: 'applied' } });
    expect(mockSendTurn).toHaveBeenCalledTimes(1);
  });
});

describe('a chat runs only while a turn runs (CAN-6607)', () => {
  // Core keeps a session RUNNING for minutes after its last turn ends.
  const turn = (turnId: string, status: string) => ({
    turnId,
    userMessageId: `${turnId}-message`,
    status,
  });

  it('reads a session Core still holds RUNNING with no turn running as idle', () => {
    expect(
      runtimeOf({
        sessionStatus: 'RUNNING',
        turns: [turn('turn-1', 'COMPLETED'), turn('turn-2', 'INTERRUPTED')],
      } as never),
    ).toEqual({ status: 'idle', queuedMessageIds: [] });
    expect(
      runtimeOf({
        sessionStatus: 'RUNNING',
        turns: [turn('turn-1', 'COMPLETED'), turn('turn-2', 'QUEUED')],
      } as never),
    ).toEqual({ status: 'queued', queuedMessageIds: ['turn-2-message'] });
    expect(
      runtimeOf({
        sessionStatus: 'RUNNING',
        turns: [turn('turn-2', 'RUNNING')],
      } as never),
    ).toEqual({
      status: 'streaming',
      queuedMessageIds: [],
      activeTurnId: 'turn-2',
    });
    // A session that ended still reads as its end.
    expect(
      runtimeOf({
        sessionStatus: 'FAILED',
        turns: [turn('turn-1', 'FAILED')],
      } as never),
    ).toEqual({ status: 'failed', queuedMessageIds: [] });
  });

  it('lists a task running only while Core names an active turn', async () => {
    mockGetAgentSession.mockImplementation(
      async (_account: string, sessionId: string) =>
        sessionId === 'session-b2'
          ? {
              status: 'RUNNING',
              activeTurnId: 'conversation-turn:turn-2:generation:1',
            }
          : { status: 'RUNNING' },
    );

    const running = await coreRunningChats(PROJECT, [
      { chatId: TASK_A, coreAgentSessionId: 'session-b1' },
      { chatId: TASK_B, coreAgentSessionId: 'session-b2' },
    ]);

    expect([...running]).toEqual([TASK_B]);
    expect(mockGetAgentSession).toHaveBeenCalledWith(
      'core-account-1',
      'session-b1',
    );
  });
});
