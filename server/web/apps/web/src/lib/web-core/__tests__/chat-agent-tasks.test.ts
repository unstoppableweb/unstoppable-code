// A cloud chat's agent tasks, background work and wakes over the web core
// (CAN-6107): the handlers with the REST routes' real services, Agentic Core,
// chat access, the flag, the conversation snapshot and Postgres faked at
// their edges.

const CHAT = '00000000-0000-4000-8000-0000000000c1';
const CLOSED = '00000000-0000-4000-8000-0000000000c2';
const CHAT_V1 = '00000000-0000-4000-8000-0000000000c3';
const WORKTREE = '00000000-0000-4000-8000-0000000000b1';
const TASK = '00000000-0000-4000-8000-0000000000e1';

// User 1 owns CHAT and CHAT_V1; user 2 views CHAT; user 3 may prompt in it.
const mockAccess = new Map<
  string,
  { capabilities: string[]; protocolVersion: number }
>();
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async (user: { id: number }, chatId: string) => {
    const access = mockAccess.get(`${user.id}:${chatId}`);
    return access === undefined
      ? null
      : {
          actor: {
            isOwner: user.id === 1,
            capabilities: access.capabilities,
          },
          chat: {
            chatId,
            workspaceId: '00000000-0000-4000-8000-0000000000a1',
            accountId: 'core-account-1',
            coreAgentSessionId: 'session-1',
            protocolVersion: access.protocolVersion,
            title: 'Chat',
            modelDefinitionId: null,
          },
        };
  },
}));
// User 1's worktree, with an open tab, a closed tab with live work and an
// idle closed tab.
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findFirst: async (args: {
        where: { externalId?: string; workspace?: { account?: unknown } };
      }) =>
        args.where.externalId === '00000000-0000-4000-8000-0000000000c2' &&
        JSON.stringify(args.where.workspace?.account) ===
          JSON.stringify({ userId: 1 })
          ? {
              coreAgentSessionId: 'session-closed',
              taskChatExternalId: null,
              cloudWorktree: {
                externalId: '00000000-0000-4000-8000-0000000000b1',
              },
            }
          : null,
      findMany: async (args: { where: { archivedAt: unknown } }) =>
        args.where.archivedAt === null
          ? [
              {
                externalId: '00000000-0000-4000-8000-0000000000c1',
                title: 'Chat',
                coreAgentSessionId: 'session-1',
                archivedAt: null,
              },
            ]
          : [
              {
                externalId: '00000000-0000-4000-8000-0000000000c2',
                title: 'Closed',
                coreAgentSessionId: 'session-closed',
                archivedAt: new Date(1),
              },
              {
                externalId: '00000000-0000-4000-8000-0000000000c4',
                title: 'Idle',
                coreAgentSessionId: 'session-idle',
                archivedAt: new Date(2),
              },
            ],
    },
    cloudWorktree: {
      findUnique: async (args: { where: { externalId: string } }) =>
        args.where.externalId === '00000000-0000-4000-8000-0000000000b1'
          ? {
              id: 7,
              cloudWorkspaceId: 9,
              archivedAt: null,
              expiresAt: null,
              purgedAt: null,
              cloudWorkspace: {
                archivedAt: null,
                expiresAt: null,
                purgedAt: null,
                account: { coreContextAccountId: 'core-account-1', userId: 1 },
              },
            }
          : null,
    },
  },
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  cloudOwnerIdentity: (account: {
    coreContextAccountId: string;
    userId: number;
  }) => ({ accountId: account.coreContextAccountId, userId: account.userId }),
}));
jest.mock('@/lib/auth', () => ({}));
// The REST routes (CAN-9899): user 1 signed in; `cloudRoute` adds only
// observability.
jest.mock('@/lib/observability/api-route', () => ({
  cloudRoute: (_endpoint: string, handler: unknown) => handler,
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({
    ok: true,
    user: { id: 1, isAnonymous: false },
  }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
const mockFlag = { on: true };
jest.mock('@/lib/feature-flags/cloud-agent-tasks', () => ({
  isCloudAgentTasksEnabledForChat: async () => mockFlag.on,
}));
const mockSnapshot = jest.fn();
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  loadOwnedConversationSnapshot: (...args: unknown[]) => mockSnapshot(...args),
}));
// Replays a stored outcome per key and refuses a key reused with other
// params, as the real store does.
const mockStored = new Map<string, { params: string; outcome: unknown }>();
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    _operation: unknown,
    key: string,
    params: { _meta?: unknown },
    run: () => Promise<unknown>,
  ) => {
    // As the real store: `_meta` is left out of the digest.
    const digest = JSON.stringify({ ...params, _meta: undefined });
    const stored = mockStored.get(key);
    if (stored !== undefined) {
      if (stored.params !== digest) {
        const { refuse } = jest.requireActual('@/lib/web-core/operations');
        throw refuse('invalid_argument', 'The key was reused.');
      }
      return stored.outcome;
    }
    const outcome = await run();
    mockStored.set(key, { params: digest, outcome });
    return outcome;
  },
}));
const mockCore = {
  listAgentSessionTasks: jest.fn(),
  getAgentTaskTranscriptBackward: jest.fn(),
  getAgentTaskControls: jest.fn(),
  stopAgentTask: jest.fn(),
  stopAllAgentTasks: jest.fn(),
  extendBackgroundWork: jest.fn(),
  resumeAgentSessionWakes: jest.fn(),
  listAgentTaskSummaries: jest.fn(),
};
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string,
    ) {
      super(message);
    }
  },
  getCoreFacade: () => mockCore,
}));

import {
  CANOPY_INSTRUCTION_DEFINITIONS,
  CANOPY_QUERY_DEFINITIONS,
  CORE_CHAT_AGENT_TASK_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_AGENT_TASK_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  decodeAgentTaskTranscriptBefore,
  encodeAgentTaskTranscriptBefore,
  readAgentTaskListPage,
  readAgentTaskTranscriptPage,
} from '@/lib/cloud/agent-task-reads-wire';
import { parseCoreAgentTask, parseCoreMessage } from '@/lib/cloud/core-wire';
import {
  isJsonRecord,
  maskConversationChangedPayload,
} from '@/lib/cloud/core-row-masking';
import { parseConversationSnapshot } from '@/lib/cloud/conversation-v2-wire';
import { WEB_CORE_CURSOR_EPOCH } from '@/lib/web-core/identity';
import { WEB_CORE_EVENT_HANDLERS } from '../events';
import { transcriptPageFromWire } from '@/lib/cloud-client/agent-tasks/cloud-subagent-reads';
import { GET as listTasksRoute } from '@/app/api/cloud/chats/[chatId]/agent-tasks/route';
import { GET as transcriptRoute } from '@/app/api/cloud/chats/[chatId]/agent-tasks/[taskId]/transcript/route';
import {
  WEB_CORE_HANDLERS,
  webCoreGrants,
  webCoreManifestOperations,
} from '@/lib/web-core/manifest';
import { WEB_CORE_CHAT_AGENT_TASK_OPERATIONS } from '../chat-agent-tasks';
import { outcome, webCoreTestSession } from './outcome';

const DEFS = {
  ...CORE_CHAT_AGENT_TASK_QUERY_DEFINITIONS,
  ...CORE_CHAT_AGENT_TASK_INSTRUCTION_DEFINITIONS,
};
type Method = keyof typeof DEFS;

/** Calls `method` as user `userId`; an answer must match its schema. */
async function call(
  method: Method,
  params: Record<string, unknown>,
  userId = 1,
) {
  const answer = await outcome(
    WEB_CORE_CHAT_AGENT_TASK_OPERATIONS[method].handle({
      session: webCoreTestSession(userId),
      params,
    }),
  );
  if (answer.ok) DEFS[method].result.parse(answer.result);
  else DEFS[method].error.parse(answer.error);
  return answer;
}

const CORE_TASK = {
  taskId: TASK,
  stateVersion: '3',
  kind: 'subagent',
  status: 'running',
  title: 'Survey the repo',
  createdAt: '2026-11-10T00:00:00.000Z',
};
/** The row the snapshot carries for CORE_TASK. */
function row(): unknown {
  const parsed = parseCoreAgentTask(CORE_TASK);
  if (!parsed.ok) throw new Error('CORE_TASK does not parse');
  return JSON.parse(JSON.stringify(parsed.value));
}
const BACKGROUND_WORK = {
  liveTaskCount: 2,
  capExpiresAt: '2026-11-11T02:00:00.000Z',
  warnAt: '2026-11-11T01:50:00.000Z',
  extendable: true,
};
const WAKE_PARKED = { reason: 'daily_limit', since: '2026-11-11T00:00:00Z' };
const unavailable = (reason: string) => ({
  ok: false,
  error: { kind: 'capability_unavailable', details: { reason } },
});

describe('cloud agent tasks, background work and wakes on the web core (CAN-6107)', () => {
  beforeEach(() => {
    mockFlag.on = true;
    mockStored.clear();
    mockAccess.clear();
    mockAccess.set(`1:${CHAT}`, {
      capabilities: ['VIEW', 'PROMPT'],
      protocolVersion: 2,
    });
    mockAccess.set(`1:${CHAT_V1}`, {
      capabilities: ['VIEW', 'PROMPT'],
      protocolVersion: 1,
    });
    mockAccess.set(`2:${CHAT}`, { capabilities: ['VIEW'], protocolVersion: 2 });
    mockAccess.set(`3:${CHAT}`, {
      capabilities: ['VIEW', 'PROMPT'],
      protocolVersion: 2,
    });
    for (const fn of Object.values(mockCore)) fn.mockReset();
    mockSnapshot.mockReset();
    mockCore.listAgentSessionTasks.mockResolvedValue({
      tasks: [CORE_TASK, { taskId: 'unreadable' }],
      nextCursor: 'next-1',
      snapshotId: 'snap-1',
    });
    mockSnapshot.mockResolvedValue({
      snapshot: { backgroundWork: BACKGROUND_WORK, wakeParked: WAKE_PARKED },
      toolActivity: [],
    });
  });

  it('serves all seven to signed-in users, outside the composed registries the desktop serves', () => {
    const manifest = webCoreManifestOperations(
      webCoreGrants('user:u-1'),
      new Set(),
      false,
    );
    expect(Object.keys(DEFS)).toHaveLength(7);
    for (const name of Object.keys(DEFS)) {
      expect(WEB_CORE_HANDLERS[name]).toBe(
        WEB_CORE_CHAT_AGENT_TASK_OPERATIONS[name as Method],
      );
      expect(manifest.find((entry) => entry.name === name)).toMatchObject({
        available: true,
      });
      expect(Object.hasOwn(CANOPY_QUERY_DEFINITIONS, name)).toBe(false);
      expect(Object.hasOwn(CANOPY_INSTRUCTION_DEFINITIONS, name)).toBe(false);
    }
  });

  it("lists a chat's task rows for its owner and a shared viewer, passing the filters to Core", async () => {
    const filters = {
      kind: 'subagent',
      status: 'all',
      taskIds: [TASK],
      cursor: 'cursor-1',
      limit: 10,
    };
    const expected = {
      ok: true,
      result: { tasks: [row()], nextCursor: 'next-1', snapshotId: 'snap-1' },
    };
    expect(
      await call('core.chat.agentTask.list', { chatId: CHAT, ...filters }),
    ).toEqual(expected);
    expect(mockCore.listAgentSessionTasks).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      filters,
    );
    expect(await call('core.chat.agentTask.list', { chatId: CHAT }, 2)).toEqual(
      expected,
    );
    // The snapshot's row shape, not Core's raw task.
    expect(row()).toMatchObject({
      kind: 'subagent',
      createdAtMs: 1794268800000,
    });
  });

  it("lists the owner's closed tab, never a shared viewer's", async () => {
    expect(
      await call('core.chat.agentTask.list', { chatId: CLOSED }),
    ).toMatchObject({ ok: true, result: { snapshotId: 'snap-1' } });
    expect(mockCore.listAgentSessionTasks).toHaveBeenCalledWith(
      'core-account-1',
      'session-closed',
      {},
    );
    expect(
      await call('core.chat.agentTask.list', { chatId: CLOSED }, 2),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });

  it('refuses the reads as capability_unavailable while agent tasks are off or Core cannot serve them', async () => {
    const transcript = { chatId: CHAT, taskId: TASK };
    mockFlag.on = false;
    expect(
      await call('core.chat.agentTask.list', { chatId: CHAT }),
    ).toMatchObject(unavailable('agent_tasks_off'));
    expect(
      await call('core.chat.agentTask.transcript.page', transcript),
    ).toMatchObject(unavailable('agent_tasks_off'));
    expect(mockCore.listAgentSessionTasks).not.toHaveBeenCalled();
    mockFlag.on = true;
    mockCore.listAgentSessionTasks.mockResolvedValueOnce({
      tasks: [],
      nextCursor: null,
    });
    mockCore.getAgentTaskTranscriptBackward.mockResolvedValueOnce({});
    expect(
      await call('core.chat.agentTask.list', { chatId: CHAT }),
    ).toMatchObject(unavailable('core_unsupported'));
    expect(
      await call('core.chat.agentTask.transcript.page', transcript),
    ).toMatchObject(unavailable('core_unsupported'));
  });

  it('refuses a cursor Core does not know, too many task ids and too large a page', async () => {
    mockCore.listAgentSessionTasks.mockRejectedValueOnce(
      new CoreApiError(400, 'bad cursor', 'AGENT_TASK_CURSOR_INVALID'),
    );
    expect(
      await call('core.chat.agentTask.list', { chatId: CHAT, cursor: 'gone' }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    mockCore.listAgentSessionTasks.mockClear();
    for (const params of [
      { taskIds: Array.from({ length: 101 }, () => TASK) },
      { limit: 501 },
      { taskIds: ['not-a-task'] },
    ])
      expect(
        await call('core.chat.agentTask.list', { chatId: CHAT, ...params }),
      ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(mockCore.listAgentSessionTasks).not.toHaveBeenCalled();
  });

  it('sends large transcript rows, halving a page over the budget', async () => {
    const big = (bytes: number) => ({ seq: '1', result: 'x'.repeat(bytes) });
    mockCore.getAgentTaskTranscriptBackward.mockImplementation(
      async (
        _account: string,
        _session: string,
        _task: string,
        opts: { limit: number },
      ) => ({
        task: CORE_TASK,
        // Two 5 MiB rows overflow the 8 MiB page; one fits.
        messages: Array.from({ length: Math.min(opts.limit, 2) }, () =>
          big(5 * 1024 * 1024),
        ),
        events: [],
        nextMessageBefore: opts.limit === 1 ? '1' : null,
        nextEventBefore: null,
      }),
    );
    const page = await call('core.chat.agentTask.transcript.page', {
      chatId: CHAT,
      taskId: TASK,
      limit: 4,
    });
    expect(page).toMatchObject({ ok: true });
    expect(
      mockCore.getAgentTaskTranscriptBackward.mock.calls.map(
        (call: unknown[]) => (call[3] as { limit: number }).limit,
      ),
    ).toEqual([4, 2, 1]);
    // A row over 32 KiB alone, under the page budget, goes through at once.
    mockCore.getAgentTaskTranscriptBackward.mockReset();
    mockCore.getAgentTaskTranscriptBackward.mockResolvedValue({
      task: CORE_TASK,
      messages: [big(40 * 1024)],
      events: [],
      nextMessageBefore: null,
      nextEventBefore: null,
    });
    expect(
      await call('core.chat.agentTask.transcript.page', {
        chatId: CHAT,
        taskId: TASK,
      }),
    ).toMatchObject({ ok: true, result: { messages: [big(40 * 1024)] } });
    expect(mockCore.getAgentTaskTranscriptBackward).toHaveBeenCalledTimes(1);
    // One row over the whole budget is refused, not sent.
    mockCore.getAgentTaskTranscriptBackward.mockResolvedValue({
      task: CORE_TASK,
      messages: [big(9 * 1024 * 1024)],
      events: [],
      nextMessageBefore: null,
      nextEventBefore: null,
    });
    expect(
      await call('core.chat.agentTask.transcript.page', {
        chatId: CHAT,
        taskId: TASK,
        limit: 1,
      }),
    ).toMatchObject({ ok: false, error: { kind: 'resource_exhausted' } });
  });

  it('splits a one-row page whose message and event overflow it together', async () => {
    const big = { seq: '7', result: 'x'.repeat(5 * 1024 * 1024) };
    mockCore.getAgentTaskTranscriptBackward.mockReset();
    mockCore.getAgentTaskTranscriptBackward.mockResolvedValue({
      task: CORE_TASK,
      // Core pages the two streams side by side: one of each at limit 1.
      messages: [big],
      events: [big],
      nextMessageBefore: '7',
      nextEventBefore: null,
    });
    const first = await call('core.chat.agentTask.transcript.page', {
      chatId: CHAT,
      taskId: TASK,
      limit: 1,
    });
    expect(first).toMatchObject({
      ok: true,
      result: { messages: [big], events: [] },
    });
    // The message stream moves on; the event stream stays where it began.
    const before =
      first.ok && typeof first.result === 'object' && first.result !== null
        ? Reflect.get(first.result, 'before')
        : null;
    expect(
      typeof before === 'string'
        ? decodeAgentTaskTranscriptBefore(before)
        : null,
    ).toEqual({ messageBefore: '7', eventBefore: '999999999999999999' });
  });

  it("pages a task's transcript backward by its before cursor", async () => {
    mockCore.getAgentTaskTranscriptBackward.mockResolvedValue({
      task: CORE_TASK,
      messages: [{ seq: '5', text: 'hello' }],
      events: [],
      nextMessageBefore: '5',
      nextEventBefore: null,
    });
    const before = encodeAgentTaskTranscriptBefore('5', null);
    expect(
      await call('core.chat.agentTask.transcript.page', {
        chatId: CHAT,
        taskId: TASK,
      }),
    ).toEqual({
      ok: true,
      result: {
        task: row(),
        messages: [{ seq: '5', text: 'hello' }],
        events: [],
        before,
      },
    });
    expect(mockCore.getAgentTaskTranscriptBackward).toHaveBeenLastCalledWith(
      'core-account-1',
      'session-1',
      TASK,
      { limit: 500 },
    );
    await call(
      'core.chat.agentTask.transcript.page',
      { chatId: CHAT, taskId: TASK, before, limit: 20 },
      2,
    );
    expect(mockCore.getAgentTaskTranscriptBackward).toHaveBeenLastCalledWith(
      'core-account-1',
      'session-1',
      TASK,
      { messageBefore: '5', eventBefore: '0', limit: 20 },
    );
    mockCore.getAgentTaskTranscriptBackward.mockClear();
    expect(
      await call('core.chat.agentTask.transcript.page', {
        chatId: CHAT,
        taskId: TASK,
        before: 'not-a-cursor',
      }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(
      await call('core.chat.agentTask.transcript.page', {
        chatId: CHAT,
        taskId: 'task-1',
      }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(mockCore.getAgentTaskTranscriptBackward).not.toHaveBeenCalled();
    // A task row the list would drop is not found here either.
    mockCore.getAgentTaskTranscriptBackward.mockResolvedValueOnce({
      task: { taskId: TASK },
      messages: [],
      events: [],
      nextMessageBefore: null,
      nextEventBefore: null,
    });
    expect(
      await call('core.chat.agentTask.transcript.page', {
        chatId: CHAT,
        taskId: TASK,
      }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });

  it("reads a chat's stop controls, background work and parked wakes", async () => {
    mockCore.getAgentTaskControls.mockResolvedValue({
      stop: true,
      stopAll: true,
    });
    const state = { backgroundWork: BACKGROUND_WORK, wakeParked: WAKE_PARKED };
    expect(await call('core.chat.agentWork.get', { chatId: CHAT })).toEqual({
      ok: true,
      result: { controls: { stop: true, stopAll: true }, ...state },
    });
    expect(mockSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: CHAT }),
      { limit: 1 },
    );
    mockCore.getAgentTaskControls.mockClear();
    // A viewer who may not prompt sees the state, but no stop.
    expect(await call('core.chat.agentWork.get', { chatId: CHAT }, 2)).toEqual({
      ok: true,
      result: { controls: { stop: false, stopAll: false }, ...state },
    });
    expect(mockCore.getAgentTaskControls).not.toHaveBeenCalled();
    mockSnapshot.mockClear();
    expect(
      await call('core.chat.agentWork.get', { chatId: CHAT_V1 }),
    ).toMatchObject({
      ok: true,
      result: { backgroundWork: null, wakeParked: null },
    });
    expect(mockSnapshot).not.toHaveBeenCalled();
    expect(
      await call('core.chat.agentWork.get', { chatId: CLOSED }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });

  it('stops one task for a member who may prompt, and refuses a viewer and a task that cannot stop', async () => {
    mockCore.stopAgentTask
      .mockResolvedValueOnce({ taskId: TASK, outcome: 'stopped' })
      .mockResolvedValueOnce({ taskId: TASK, outcome: 'already_finished' });
    const stop = { chatId: CHAT, taskId: TASK };
    expect(await call('core.chat.agentTask.stop', stop, 3)).toEqual({
      ok: true,
      result: { outcome: 'stopped' },
    });
    expect(await call('core.chat.agentTask.stop', stop, 3)).toEqual({
      ok: true,
      result: { outcome: 'already-finished' },
    });
    expect(mockCore.stopAgentTask).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      TASK,
    );
    expect(await call('core.chat.agentTask.stop', stop, 2)).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    mockCore.stopAgentTask.mockRejectedValueOnce(
      new CoreApiError(409, 'no', 'AGENT_TASK_NOT_STOPPABLE'),
    );
    expect(await call('core.chat.agentTask.stop', stop)).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.chat.agentTask.notStoppable',
      },
    });
    expect(
      await call('core.chat.agentTask.stop', { chatId: CHAT, taskId: ' ' }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
  });

  it("stops all of a chat's background tasks without a task id", async () => {
    mockCore.stopAllAgentTasks.mockResolvedValue({
      stopped: ['t1'],
      alreadyFinished: ['t2'],
      sessionEnded: false,
    });
    expect(await call('core.chat.agentTask.stop', { chatId: CHAT })).toEqual({
      ok: true,
      result: { stopped: ['t1'], alreadyFinished: ['t2'], sessionEnded: false },
    });
    expect(mockCore.stopAgentTask).not.toHaveBeenCalled();
  });

  it('extends background work once per idempotency key', async () => {
    mockCore.extendBackgroundWork.mockResolvedValue(BACKGROUND_WORK);
    const extend = {
      chatId: CHAT,
      _meta: { idempotencyKey: 'key-1' },
    };
    const first = await call('core.chat.backgroundWork.extend', extend);
    expect(first).toEqual({ ok: true, result: BACKGROUND_WORK });
    expect(await call('core.chat.backgroundWork.extend', extend)).toEqual(
      first,
    );
    expect(mockCore.extendBackgroundWork).toHaveBeenCalledTimes(1);
    expect(
      await call('core.chat.backgroundWork.extend', {
        ...extend,
        chatId: CHAT_V1,
      }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(
      await call('core.chat.backgroundWork.extend', { chatId: CHAT }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    mockCore.extendBackgroundWork.mockRejectedValueOnce(
      new CoreApiError(409, 'no', 'BACKGROUND_WORK_NOT_EXTENDABLE'),
    );
    expect(
      await call('core.chat.backgroundWork.extend', {
        chatId: CHAT,
        _meta: { idempotencyKey: 'key-2' },
      }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'core.chat.backgroundWork.notExtendable',
      },
    });
    expect(
      await call(
        'core.chat.backgroundWork.extend',
        { chatId: CHAT, _meta: { idempotencyKey: 'key-3' } },
        2,
      ),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
  });

  it('resumes parked wakes, refused while agent tasks are off', async () => {
    mockCore.resumeAgentSessionWakes.mockResolvedValue(undefined);
    expect(await call('core.chat.wake.resume', { chatId: CHAT }, 3)).toEqual({
      ok: true,
      result: { wakeParked: null },
    });
    expect(mockCore.resumeAgentSessionWakes).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
    );
    expect(
      await call('core.chat.wake.resume', { chatId: CHAT }, 2),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    mockFlag.on = false;
    expect(await call('core.chat.wake.resume', { chatId: CHAT })).toMatchObject(
      unavailable('agent_tasks_off'),
    );
  });

  it("lists a worktree's subagent roots for its owner only", async () => {
    mockCore.listAgentTaskSummaries.mockResolvedValue({
      agentTaskSummariesV2: true,
      items: [
        {
          agentSessionId: 'session-1',
          lastActivityAt: '2026-11-11T00:00:00Z',
          counts: {
            subagent: { totalCount: 3, liveCount: 1 },
            background: { totalCount: 1, liveCount: 0 },
          },
        },
        {
          agentSessionId: 'session-closed',
          counts: {
            subagent: { totalCount: 1, liveCount: 0 },
            background: { totalCount: 1, liveCount: 1 },
          },
        },
        {
          agentSessionId: 'session-idle',
          counts: {
            subagent: { totalCount: 2, liveCount: 0 },
            background: { totalCount: 0, liveCount: 0 },
          },
        },
      ],
      nextCursor: null,
    });
    expect(
      await call('core.chat.agentTask.roots.list', { worktreeId: WORKTREE }),
    ).toEqual({
      ok: true,
      result: {
        roots: [
          {
            chatId: CHAT,
            title: 'Chat',
            closed: false,
            subagentTotal: 3,
            subagentLive: 1,
            backgroundLive: 0,
            lastActivityAt: '2026-11-11T00:00:00Z',
          },
          {
            chatId: CLOSED,
            title: 'Closed',
            closed: true,
            subagentTotal: 1,
            subagentLive: 0,
            backgroundLive: 1,
            lastActivityAt: null,
          },
        ],
      },
    });
    expect(
      await call('core.chat.agentTask.roots.list', { worktreeId: WORKTREE }, 2),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    mockFlag.on = false;
    expect(
      await call('core.chat.agentTask.roots.list', { worktreeId: WORKTREE }),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
  });

  it("answers Core's outage as unavailable, retried by the same request or key", async () => {
    const outage = () => new CoreApiError(503, 'core is down');
    mockCore.listAgentSessionTasks.mockRejectedValueOnce(outage());
    mockCore.getAgentTaskTranscriptBackward.mockRejectedValueOnce(outage());
    mockCore.stopAgentTask.mockRejectedValueOnce(outage());
    mockCore.extendBackgroundWork.mockRejectedValueOnce(outage());
    const sameRequest = {
      ok: false,
      error: { kind: 'unavailable', retry: { kind: 'same_request' } },
    };
    expect(
      await call('core.chat.agentTask.list', { chatId: CHAT }),
    ).toMatchObject(sameRequest);
    expect(
      await call('core.chat.agentTask.transcript.page', {
        chatId: CHAT,
        taskId: TASK,
      }),
    ).toMatchObject(sameRequest);
    expect(
      await call('core.chat.agentTask.stop', { chatId: CHAT, taskId: TASK }),
    ).toMatchObject(sameRequest);
    expect(
      await call('core.chat.backgroundWork.extend', {
        chatId: CHAT,
        _meta: { idempotencyKey: 'key-4' },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
  });
});

// CAN-9899: the three responses that pass Core's rows on mask credentials in
// them on the server, with the browser's rule (CAN-9881), so a token in a
// Bash command or a subagent's prompt, title or description never leaves it.
describe('cloud agent task reads mask credentials in Core rows (CAN-9899)', () => {
  const token = `ghp_${'A1b2C3d4E5'.repeat(3)}xY9z8W`;
  const curl = `curl -H "Authorization: Bearer ${token}" https://api.github.com/user`;
  // Core's raw rows, as it stores them: the spawn call's arguments copied
  // onto the task row, `args` as an object or as its JSON text.
  const secretTask = {
    ...CORE_TASK,
    title: `Check ${token}`,
    description: `Use token ${token}`,
    prompt: `Run: ${curl}`,
  };
  const benignTask = {
    ...CORE_TASK,
    taskId: '00000000-0000-4000-8000-0000000000e2',
    title: 'List files',
    description: 'Read the tree',
    prompt: 'Run ls -la and report',
  };
  const events = [
    {
      taskId: TASK,
      seq: '1',
      type: 'tool.call',
      payload: {
        toolCallId: 'call-1',
        toolName: 'Bash',
        args: { command: curl, description: 'Who am I' },
      },
      occurredAt: '2026-11-10T00:00:01.000Z',
    },
    {
      taskId: TASK,
      seq: '2',
      type: 'tool.call',
      payload: {
        toolCallId: 'call-2',
        toolName: 'Bash',
        args: JSON.stringify({ command: curl }),
      },
      occurredAt: '2026-11-10T00:00:02.000Z',
    },
    {
      taskId: TASK,
      seq: '3',
      type: 'tool.call',
      payload: {
        toolCallId: 'call-3',
        toolName: 'Bash',
        args: { command: 'ls -la' },
      },
      occurredAt: '2026-11-10T00:00:03.000Z',
    },
    {
      taskId: TASK,
      seq: '4',
      type: 'tool.result',
      payload: {
        toolCallId: 'call-4',
        toolName: 'spawn_agent',
        result: { prompt: `Fetch with ${token}`, receiverThreadIds: ['t-1'] },
      },
      occurredAt: '2026-11-10T00:00:04.000Z',
    },
    {
      taskId: TASK,
      seq: '5',
      type: 'tool.result',
      payload: { toolCallId: 'call-3', toolName: 'Bash', result: 'a.txt' },
      occurredAt: '2026-11-10T00:00:05.000Z',
    },
    {
      taskId: TASK,
      seq: '6',
      type: 'task.upsert',
      payload: { task: secretTask },
      occurredAt: '2026-11-10T00:00:06.000Z',
    },
  ];
  const messages = [
    { id: 'message-7', seq: 7, role: 'ASSISTANT', content: 'done' },
  ];

  function transcriptPage(): unknown {
    return {
      task: secretTask,
      messages,
      events,
      nextMessageBefore: null,
      nextEventBefore: null,
    };
  }

  function expectMasked(body: unknown): void {
    expect(JSON.stringify(body)).not.toContain('ghp_');
  }

  // The shared rule masks a credential header's value to the end of the line.
  const maskedCurl = 'curl -H "Authorization: <redacted>';
  /** The masked task row: only its three text fields change. */
  const maskedTask = {
    ...secretTask,
    title: 'Check <redacted>',
    description: 'Use token <redacted>',
    prompt: `Run: ${maskedCurl}`,
  };

  beforeEach(() => {
    mockFlag.on = true;
    mockAccess.clear();
    mockAccess.set(`1:${CHAT}`, {
      capabilities: ['VIEW', 'PROMPT'],
      protocolVersion: 2,
    });
    for (const fn of Object.values(mockCore)) fn.mockReset();
    mockCore.listAgentSessionTasks.mockResolvedValue({
      tasks: [secretTask, benignTask],
      nextCursor: null,
      snapshotId: 'snap-1',
    });
    mockCore.getAgentTaskTranscriptBackward.mockResolvedValue(transcriptPage());
  });

  it('GET agent-tasks returns task rows with title, description and prompt masked', async () => {
    const response = await listTasksRoute(
      new Request(`https://web.test/api/cloud/chats/${CHAT}/agent-tasks`),
      { params: Promise.resolve({ chatId: CHAT }) },
    );
    const body: unknown = await response.json();
    expect(response.status).toBe(200);
    expectMasked(body);
    expect(body).toEqual({
      available: true,
      tasks: [maskedTask, benignTask],
      nextCursor: null,
    });
  });

  it('GET a task transcript returns its task row and tool calls masked, benign rows unchanged', async () => {
    const response = await transcriptRoute(
      new Request(
        `https://web.test/api/cloud/chats/${CHAT}/agent-tasks/${TASK}/transcript`,
      ),
      { params: Promise.resolve({ chatId: CHAT, taskId: TASK }) },
    );
    const body: unknown = await response.json();
    expect(response.status).toBe(200);
    expectMasked(body);
    expect(body).toEqual({
      available: true,
      task: maskedTask,
      messages,
      events: [
        {
          ...events[0],
          payload: {
            ...events[0]?.payload,
            args: { command: maskedCurl, description: 'Who am I' },
          },
        },
        {
          ...events[1],
          payload: {
            ...events[1]?.payload,
            args: JSON.stringify({ command: maskedCurl }),
          },
        },
        events[2],
        {
          ...events[3],
          payload: {
            ...events[3]?.payload,
            result: {
              prompt: 'Fetch with <redacted>',
              receiverThreadIds: ['t-1'],
            },
          },
        },
        events[4],
        { ...events[5], payload: { task: maskedTask } },
      ],
      before: null,
    });
  });

  it('core.chat.agentTask.transcript.page and .list send the masked rows', async () => {
    const page = await call('core.chat.agentTask.transcript.page', {
      chatId: CHAT,
      taskId: TASK,
    });
    expect(page.ok).toBe(true);
    expectMasked(page);
    const list = await call('core.chat.agentTask.list', { chatId: CHAT });
    expect(list.ok).toBe(true);
    expectMasked(list);
  });

  it("the browser's parse of the masked rows equals its parse of Core's raw rows", async () => {
    const response = await transcriptRoute(
      new Request(
        `https://web.test/api/cloud/chats/${CHAT}/agent-tasks/${TASK}/transcript`,
      ),
      { params: Promise.resolve({ chatId: CHAT, taskId: TASK }) },
    );
    const body = (await response.json()) as {
      task: unknown;
      messages: unknown[];
      events: unknown[];
    };
    expect(parseCoreAgentTask(body.task)).toEqual(
      parseCoreAgentTask(secretTask),
    );
    const masked = transcriptPageFromWire(body);
    const raw = transcriptPageFromWire({ messages, events });
    expect(masked.toolActivity.length).toBe(raw.toolActivity.length);
    // Equal, except the masked prompt now shows in that result's output.
    for (const [index, entry] of masked.toolActivity.entries()) {
      const before = raw.toolActivity[index];
      if (entry.activity.kind === 'result' && entry.seq === '4') {
        expect(entry.activity.result.codexCollab).toEqual(
          before?.activity.kind === 'result'
            ? before.activity.result.codexCollab
            : undefined,
        );
        expect(entry.activity.result.output).not.toContain('ghp_');
      } else expect(entry).toEqual(before);
    }
    expect(masked.messages).toHaveLength(1);
    expect(masked.messages).toEqual(raw.messages);
  });

  it('keeps a row with nothing to mask as the same object, in order', () => {
    const list = readAgentTaskListPage({
      tasks: [secretTask, benignTask],
      nextCursor: null,
      snapshotId: 'snap-1',
    });
    const page = readAgentTaskTranscriptPage(transcriptPage());
    if (!list.supported || !page.supported) throw new Error('unsupported');
    expect(list.tasks[1]).toBe(benignTask);
    expect(page.messages[0]).toBe(messages[0]);
    expect(page.events).toHaveLength(events.length);
    expect(page.events[2]).toBe(events[2]);
    expect(page.events[4]).toBe(events[4]);
    expect(page.events[0]).not.toBe(events[0]);
  });
});

describe('the conversation stream, snapshot and task transcript mask task text and subagent prompts (CAN-9901)', () => {
  const token = `ghp_${'Q7w8E9r0T1'.repeat(3)}aB3cD4`;
  const curl = `curl -H "Authorization: Bearer ${token}" https://api.github.com/user`;
  const maskedCurl = 'curl -H "Authorization: <redacted>';
  // Core's raw task rows: the spawn call's arguments copied onto the row.
  const secretTask = {
    ...CORE_TASK,
    title: `Check ${token}`,
    description: `Use token ${token}`,
    prompt: `Run: ${curl}`,
  };
  const maskedTask = {
    ...secretTask,
    title: 'Check <redacted>',
    description: 'Use token <redacted>',
    prompt: `Run: ${maskedCurl}`,
  };
  const benignTask = {
    ...CORE_TASK,
    taskId: '00000000-0000-4000-8000-0000000000e2',
    title: 'List files',
    description: 'Read the tree',
    prompt: 'Run ls -la and report',
  };
  /** A Core conversation v2 message row. */
  const coreMessage = (
    id: string,
    seq: number,
    role: string,
    content: unknown,
    taskId?: string,
  ) => ({
    id,
    seq,
    role,
    content,
    createdAt: '2026-11-10T00:00:00.000Z',
    updatedAt: '2026-11-10T00:00:00.000Z',
    turnId: null,
    ...(taskId === undefined ? {} : { taskId }),
  });
  // The subagent's first USER message repeats the spawn prompt, as a string
  // or as text parts; a later one is the parent agent's follow-up.
  const spawnPrompt = coreMessage('m-1', 1, 'USER', `Run: ${curl}`, TASK);
  const followUp = coreMessage(
    'm-2',
    2,
    'USER',
    [
      { type: 'text', text: `Also try ${token}` },
      { type: 'image', source: 'blob-1' },
    ],
    TASK,
  );
  const maskedSpawnPrompt = { ...spawnPrompt, content: `Run: ${maskedCurl}` };
  const maskedFollowUp = {
    ...followUp,
    content: [
      { type: 'text', text: 'Also try <redacted>' },
      { type: 'image', source: 'blob-1' },
    ],
  };
  // Out of scope: the user's own root message and a subagent's reply.
  const rootUser = coreMessage('m-3', 3, 'USER', `my key ${token}`);
  const subagentReply = coreMessage(
    'm-4',
    4,
    'ASSISTANT',
    `saw ${token}`,
    TASK,
  );
  const benignSubagent = coreMessage('m-5', 5, 'USER', 'Run ls -la', TASK);

  const changed = {
    protocolVersion: 2,
    sessionId: 'session-1',
    previousStateVersion: '1',
    stateVersion: '2',
    changes: [
      { type: 'task.upsert', task: secretTask },
      { type: 'task.upsert', task: benignTask },
      { type: 'message.upsert', message: spawnPrompt },
      { type: 'message.upsert', message: followUp },
      { type: 'message.upsert', message: rootUser },
      { type: 'message.upsert', message: subagentReply },
      { type: 'message.upsert', message: benignSubagent },
      { type: 'session.lifecycle', sessionId: 'session-1', status: 'RUNNING' },
    ],
    capabilities: {},
  };
  const maskedChanged = {
    ...changed,
    changes: [
      { type: 'task.upsert', task: maskedTask },
      changed.changes[1],
      { type: 'message.upsert', message: maskedSpawnPrompt },
      { type: 'message.upsert', message: maskedFollowUp },
      ...changed.changes.slice(4),
    ],
  };

  /** A row in the parsed DTO shape the web sends on, with the token. */
  function dtoRow(): Record<string, unknown> {
    const parsed = parseCoreAgentTask(CORE_TASK);
    if (!parsed.ok) throw new Error('CORE_TASK does not parse');
    return {
      ...parsed.value,
      taskId: '00000000-0000-4000-8000-0000000000e3',
      title: secretTask.title,
      description: secretTask.description,
      prompt: secretTask.prompt,
    };
  }

  /** Core's SSE body: one `conversation.changed` frame per payload. */
  function coreEvents(
    payloads: readonly unknown[],
  ): ReadableStream<Uint8Array> {
    const text = payloads
      .map(
        (payload, index) =>
          `id: ${index + 1}\nevent: conversation.changed\ndata: ${JSON.stringify(payload)}\n\n`,
      )
      .join('');
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
  }

  /** Every item payload a `core.chat` subscription sends for Core's frames. */
  async function streamed(payloads: readonly unknown[]): Promise<unknown[]> {
    const session = webCoreTestSession(1);
    const frames = WEB_CORE_EVENT_HANDLERS.frames(
      {
        chat: async () => ({
          snapshot: async () => ({
            eventAfter: '0',
            stateVersion: '1',
            sessionId: 'session-1',
          }),
          events: async () => coreEvents(payloads),
          viewable: async () => true,
        }),
      },
      {
        session,
        params: {
          families: ['core.chat'],
          scope: { workspaceId: 'w', worktreeId: 't', chatId: CHAT },
        },
        from: { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence: 0 },
        signal: new AbortController().signal,
      },
    );
    const sent: unknown[] = [];
    for await (const frame of frames) {
      if (frame.kind === 'item' && isJsonRecord(frame.item))
        sent.push(frame.item.payload);
    }
    return sent;
  }

  it('core.events.subscribe sends task.upsert rows and subagent USER messages masked, every other change as Core sent it', async () => {
    const sent = await streamed([changed, maskedChanged]);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(maskedChanged);
    // The user's own message and a subagent's reply are not masked here.
    // A frame already masked passes unchanged: masking twice changes nothing.
    expect(sent[1]).toEqual(sent[0]);
  });

  it('a snapshot from Core carries its task rows and subagent USER messages masked, in both task row shapes', () => {
    const parsed = parseConversationSnapshot({
      protocolVersion: 2,
      sessionId: 'session-1',
      stateVersion: '2',
      sessionStatus: 'OPEN',
      messages: [spawnPrompt, followUp, rootUser, subagentReply],
      turns: [],
      // Core's shape and the parsed DTO shape the web itself sends on.
      tasks: [secretTask, dtoRow(), benignTask],
      pendingTurnCount: 0,
      hasMoreHistory: false,
      historyCursor: null,
      eventAfter: '0',
      streamResume: 'resume-1',
    });
    const text = JSON.stringify(parsed.tasks);
    expect(text).not.toContain('ghp_Q7');
    expect(parsed.tasks?.map((task) => task.title)).toEqual([
      'Check <redacted>',
      'Check <redacted>',
      'List files',
    ]);
    expect(parsed.tasks?.[2]?.prompt).toBe('Run ls -la and report');
    expect(parsed.messages[0]?.content).toBe(`Run: ${maskedCurl}`);
    expect(parsed.messages[1]?.content).toEqual(maskedFollowUp.content);
    expect(parsed.messages[2]?.content).toBe(rootUser.content);
    expect(parsed.messages[3]?.content).toBe(subagentReply.content);
    // The v1 reader builds a subagent USER row's text from masked content.
    const v1 = parseCoreMessage({
      ...followUp,
      contentBlocks: [{ type: 'text', text: `Also try ${token}` }],
    });
    expect(v1.ok && v1.value.text).toBe('Also try <redacted>');
    expect(v1.ok && v1.value.contentBlocks).toEqual([
      { type: 'text', text: 'Also try <redacted>' },
    ]);
  });

  it('a task transcript sends its USER messages masked, through the route and the web core page', async () => {
    mockFlag.on = true;
    mockAccess.clear();
    mockAccess.set(`1:${CHAT}`, {
      capabilities: ['VIEW', 'PROMPT'],
      protocolVersion: 2,
    });
    for (const fn of Object.values(mockCore)) fn.mockReset();
    // Transcript rows carry no taskId: every row is the task's.
    const { taskId: _spawnTask, ...spawnRow } = spawnPrompt;
    const { taskId: _replyTask, ...replyRow } = subagentReply;
    mockCore.getAgentTaskTranscriptBackward.mockResolvedValue({
      task: secretTask,
      messages: [spawnRow, replyRow],
      events: [],
      nextMessageBefore: null,
      nextEventBefore: null,
    });
    const response = await transcriptRoute(
      new Request(
        `https://web.test/api/cloud/chats/${CHAT}/agent-tasks/${TASK}/transcript`,
      ),
      { params: Promise.resolve({ chatId: CHAT, taskId: TASK }) },
    );
    const body = (await response.json()) as { messages: unknown[] };
    expect(response.status).toBe(200);
    expect(body.messages).toEqual([
      { ...spawnRow, content: `Run: ${maskedCurl}` },
      replyRow,
    ]);
    const page = await call('core.chat.agentTask.transcript.page', {
      chatId: CHAT,
      taskId: TASK,
    });
    expect(page.ok).toBe(true);
    expect(page).toMatchObject({
      result: {
        messages: [{ ...spawnRow, content: `Run: ${maskedCurl}` }, replyRow],
      },
    });
  });

  it('masking a masked or benign payload returns the same object', () => {
    const once = maskConversationChangedPayload(changed);
    expect(once).not.toBe(changed);
    expect(maskConversationChangedPayload(once)).toBe(once);
    const benign = {
      ...changed,
      changes: [changed.changes[1], changed.changes[4]],
    };
    expect(maskConversationChangedPayload(benign)).toBe(benign);
  });
});
