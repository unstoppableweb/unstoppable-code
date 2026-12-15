const mockQueryRaw = jest.fn();
jest.mock('@/lib/prisma', () => ({
  prisma: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));

import { BACKGROUND_WORK_SETTINGS_KEPT_NOTICE } from '@/lib/cloud/background-work-wire';
import {
  CLOUD_HISTORY_TOOLS_UNAVAILABLE_NOTICE,
  CLOUD_HISTORY_TRUNCATED_NOTICE,
  CLOUD_WORKTREE_SESSION_REBUILT_NOTICE,
  coreSessionEventToolActivity,
  parseCoreAgentTask,
  parseCoreMessage,
} from '@/lib/cloud/core-wire';
import { coreArtifactToAttachmentPart } from '@/lib/cloud/core-artifact-part';
import { CORE_STREAM_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  chatFeedChanges,
  WEB_CORE_CHAT_EVENT_HANDLERS,
  type ChatFeedSource,
} from '@/lib/web-core/chat-events';
import { foldChat } from '@/lib/web-core/chat-feed';
import {
  transcriptMessagesById,
  WEB_CORE_TRANSCRIPT_HANDLERS,
  type TranscriptHistory,
  type WebCoreTranscriptSource,
} from '@/lib/web-core/transcript';

const TURN = 'turn-1';
const TURN_KEY = 'source-1';
const TASK_KEY = `${TURN_KEY}:task:task-sub`;

function row(
  fields: Partial<TranscriptHistory['messages'][number]> & {
    readonly id: string;
    readonly seq: number;
  },
): TranscriptHistory['messages'][number] {
  return {
    role: 'ASSISTANT',
    content: '',
    createdAt: new Date(1_000 + fields.seq).toISOString(),
    turnId: TURN,
    sourceKey: TURN_KEY,
    ...fields,
  };
}

function history(
  messages: TranscriptHistory['messages'],
  tasks: TranscriptHistory['tasks'],
): TranscriptHistory {
  return {
    messages,
    hasMoreHistory: false,
    historyCursor: null,
    turns: [{ turnId: TURN, status: 'COMPLETED', queueOrder: '1' }],
    toolActivity: [
      {
        kind: 'call',
        sourceKey: TURN_KEY,
        call: {
          toolCallId: 'toolu_spawn',
          toolName: 'Task',
          input: '{"description":"Survey the repo"}',
        },
      },
      {
        kind: 'result',
        sourceKey: TURN_KEY,
        result: {
          toolCallId: 'toolu_spawn',
          toolName: 'Task',
          output: 'Done.',
          isError: false,
        },
      },
      // As cloud-service pushes a task's tool events: no outer sourceKey.
      {
        kind: 'call',
        call: {
          sourceKey: TASK_KEY,
          toolCallId: 'toolu_read',
          toolName: 'Read',
          input: '{"file_path":"package.json"}',
          taskId: 'task-sub',
        },
      },
      {
        kind: 'result',
        result: {
          sourceKey: TASK_KEY,
          toolCallId: 'toolu_read',
          toolName: 'Read',
          output: '{}',
          isError: false,
          taskId: 'task-sub',
        },
      },
    ],
    ...(tasks === undefined ? {} : { tasks }),
  };
}

const PARENT = row({
  id: 'm-parent',
  seq: 1,
  contentBlocks: [
    { type: 'text', text: 'Asking a subagent.' },
    { type: 'tool_call', toolCallId: 'toolu_spawn', toolName: 'Task' },
  ],
});
const CHILD = row({
  id: 'm-child',
  seq: 2,
  sourceKey: TASK_KEY,
  taskId: 'task-sub',
  contentBlocks: [
    { type: 'text', text: 'I see three config files.' },
    { type: 'tool_call', toolCallId: 'toolu_read', toolName: 'Read' },
  ],
});
const SUBAGENT = {
  taskId: 'task-sub',
  kind: 'subagent' as const,
  spawnToolCallId: 'toolu_spawn',
};

describe('web core transcript agent tasks (CAN-5976)', () => {
  it("a subagent's rows are served as children of its spawn call", () => {
    const byId = transcriptMessagesById(history([PARENT, CHILD], [SUBAGENT]));
    expect(byId.get('m-child')).toEqual([
      {
        id: 'm-child',
        role: 'assistant',
        timestamp: Date.parse(CHILD.createdAt),
        parentToolUseId: 'toolu_spawn',
        blocks: [
          { type: 'text', text: 'I see three config files.' },
          {
            type: 'tool_use',
            toolUseId: 'toolu_read',
            toolName: 'Read',
            input: '{"file_path":"package.json"}',
          },
          {
            type: 'tool_result',
            toolUseId: 'toolu_read',
            toolName: 'Read',
            output: '{}',
            isError: false,
          },
        ],
      },
    ]);
    // The spawn call stays on its parent row, with its result.
    expect(byId.get('m-parent')?.[0]?.blocks).toEqual([
      { type: 'text', text: 'Asking a subagent.' },
      {
        type: 'tool_use',
        toolUseId: 'toolu_spawn',
        toolName: 'Task',
        input: '{"description":"Survey the repo"}',
      },
      {
        type: 'tool_result',
        toolUseId: 'toolu_spawn',
        toolName: 'Task',
        output: 'Done.',
        isError: false,
      },
    ]);
  });

  it('rows of an unknown task, a task prompt and a background shell stay out', () => {
    const prompt = row({
      id: 'm-prompt',
      seq: 3,
      role: 'USER',
      content: 'List the config files.',
      sourceKey: TASK_KEY,
      taskId: 'task-sub',
    });
    const shell = row({
      id: 'm-shell',
      seq: 4,
      sourceKey: `${TURN_KEY}:task:task-shell`,
      taskId: 'task-shell',
      contentBlocks: [{ type: 'text', text: 'Watching.' }],
    });
    const known = transcriptMessagesById(
      history(
        [PARENT, CHILD, prompt, shell],
        [
          SUBAGENT,
          {
            taskId: 'task-shell',
            kind: 'background_shell',
            spawnToolCallId: 'toolu_spawn',
          },
        ],
      ),
    );
    expect(known.get('m-prompt')).toEqual([]);
    expect(known.get('m-shell')).toEqual([]);
    // Without the task list, no row knows its card: every task row stays out.
    expect(
      transcriptMessagesById(history([PARENT, CHILD], undefined)).get(
        'm-child',
      ),
    ).toEqual([]);
  });

  it("a Core batch sends the chat's tasks as agent_tasks.replaced", () => {
    const chat = {
      title: 'Chat',
      modelId: null,
      createdAt: new Date(0),
      live: true,
      task: 'task-1',
    };
    const batch = {
      revision: 5,
      chatId: 'chat-1',
      changed: ['core_events'],
      coreMessageIds: [],
      interactionIds: [],
      occurredAt: new Date(0),
    };
    const core = {
      runtime: { status: 'idle', queuedMessageIds: [] },
      messages: new Map(),
    };
    const tasks = [{ taskId: 'task-sub', status: 'completed' }];
    expect(
      chatFeedChanges('task-1', batch, chat, { ...core, tasks }),
    ).toContainEqual({
      type: 'agent_tasks.replaced',
      chatId: 'chat-1',
      tasks,
    });
    // A chat whose agent tasks are off sends no list.
    expect(
      chatFeedChanges('task-1', batch, chat, core).map((each) => each.type),
    ).not.toContain('agent_tasks.replaced');
  });

  it("a page keeps its positions for the chat's own rows and carries each subagent's rows with its spawn call", async () => {
    const children = Array.from({ length: 150 }, (_, index) =>
      row({
        id: `m-child-${index}`,
        seq: 10 + index,
        sourceKey: TASK_KEY,
        taskId: 'task-sub',
        contentBlocks: [{ type: 'text', text: `step ${index}` }],
      }),
    );
    const source: WebCoreTranscriptSource = {
      open: async () => ({
        // Core counts the chat's own rows only, never a subagent's.
        snapshot: {
          ...history([PARENT, ...children], [SUBAGENT]),
          historyCount: 1,
        },
        revision: 1,
        older: () => Promise.reject(new Error('no older page')),
      }),
    };
    const page = await WEB_CORE_TRANSCRIPT_HANDLERS.page(
      source,
      { user: { id: 1 }, brandId: 'canopy' } as never,
      {
        scope: {
          workspaceId: 'workspace-1',
          worktreeId: 'chat-1',
          chatId: 'chat-1',
        },
      },
    );
    // A newest page of subagent rows alone would show nothing at all.
    expect(page.totalMessages).toBe(1);
    expect(page.before).toBeUndefined();
    expect(page.messages[0]?.id).toBe('m-parent');
    expect(page.messages).toHaveLength(151);
    expect(page.messages.at(-1)?.parentToolUseId).toBe('toolu_spawn');
  });

  it('a task-only Core change folds into a batch, so the task reaches every stream', async () => {
    mockQueryRaw.mockReset();
    mockQueryRaw.mockResolvedValue([{ moved: true }]);
    await foldChat(
      { chatId: 'chat-1', watermark: { sessionId: 'session-1', after: '1' } },
      {
        sessionId: 'session-1',
        start: () => Promise.resolve('1'),
        questions: () => Promise.resolve([]),
        page: async () => ({
          pageSize: 1,
          lastSeq: '2',
          events: [
            {
              seq: '2',
              type: 'conversation.changed',
              payload: {
                changes: [
                  {
                    type: 'task.upsert',
                    task: { taskId: 'task-sub', status: 'completed' },
                  },
                ],
              },
            },
          ],
        }),
      },
    );
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    const [statement] = mockQueryRaw.mock.calls[0] as [{ values: unknown[] }];
    expect(statement.values).toContainEqual(['core_events']);
  });

  // A changes [] event that carries wakeParked or backgroundWork folds into
  // core_events, so open chats re-read the parked wake and Keep running.
  it.each([
    [
      'a park',
      {
        wakeParked: {
          reason: 'daily_limit',
          since: '2026-11-13T09:00:00.000Z',
        },
      },
    ],
    ['a resume', { wakeParked: null }],
    ['a background work change', { backgroundWork: { state: 'running' } }],
  ])(
    '%s with no changes folds into a batch (CAN-6509)',
    async (_name, field) => {
      mockQueryRaw.mockReset();
      mockQueryRaw.mockResolvedValue([{ moved: true }]);
      await foldChat(
        { chatId: 'chat-1', watermark: { sessionId: 'session-1', after: '1' } },
        {
          sessionId: 'session-1',
          start: () => Promise.resolve('1'),
          questions: () => Promise.resolve([]),
          page: async () => ({
            pageSize: 1,
            lastSeq: '2',
            events: [
              {
                seq: '2',
                type: 'conversation.changed',
                payload: { changes: [], ...field },
              },
            ],
          }),
        },
      );
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      const [statement] = mockQueryRaw.mock.calls[0] as [{ values: unknown[] }];
      expect(statement.values).toContainEqual(['core_events']);
    },
  );
  // Revision 5 (CAN-6746): every Core batch carries the chat's agent tasks
  // and agent work as they stand; the client compares them to what it shows.
  describe('core.chat.events revision 5', () => {
    const session = { user: { id: 1 }, brandId: 'canopy' } as never;
    const parked = { reason: 'wake_limit', since: '2026-11-18T12:00:00.000Z' };
    const running = [{ taskId: 'task-sub', status: 'running' }];
    const done = [{ taskId: 'task-sub', status: 'completed' }];
    // Each page holds one batch and reads the chat's Core state then.
    const pages = [
      { tasks: running, wakeParked: null, messages: [] },
      { tasks: running, wakeParked: null, messages: ['m-1'] },
      // The wake turn's last message and its park, in one Core update.
      { tasks: running, wakeParked: parked, messages: ['m-2'] },
      { tasks: done, wakeParked: parked, messages: [] },
    ];
    const feed = (): ChatFeedSource => {
      let read = 0;
      return {
        authorize: async () => null,
        head: async () => pages.length,
        batches: async (_task, after) =>
          after >= pages.length
            ? []
            : [
                {
                  revision: after + 1,
                  chatId: 'chat-1',
                  changed: ['core_events'],
                  coreMessageIds: pages[after].messages,
                  interactionIds: [],
                  occurredAt: new Date(0),
                },
              ],
        chats: async () =>
          new Map([
            [
              'chat-1',
              {
                title: 'Chat',
                modelId: null,
                createdAt: new Date(0),
                live: true,
                task: 'chat-1',
              },
            ],
          ]),
        fold: async () => undefined,
        core: async () => {
          const page = pages[read];
          read += 1;
          return new Map([
            [
              'chat-1',
              {
                runtime: { status: 'idle', queuedMessageIds: [] },
                messages: new Map(
                  page.messages.map((id) => [
                    id,
                    [{ id, role: 'assistant', blocks: [], timestamp: 1 }],
                  ]),
                ),
                tasks: page.tasks,
                agentWork: {
                  wakeParked: page.wakeParked,
                  backgroundWork: null,
                },
              },
            ],
          ]);
        },
        questions: async () => new Map(),
        watch: () => ({
          next: () => new Promise<never>(() => undefined),
          close: () => undefined,
        }),
      };
    };
    const served = async (
      revision: number,
    ): Promise<{ type: string; wakeParked?: unknown }[][]> => {
      const frames = WEB_CORE_CHAT_EVENT_HANDLERS.frames(feed(), {
        session,
        params: CORE_STREAM_DEFINITIONS['core.chat.events'].params.parse({
          scope: { projectId: 'workspace-1', worktreeId: 'chat-1' },
          cursor: null,
          revision,
        }),
        from: { daemonEpoch: 'web-core', sequence: 0 },
        signal: new AbortController().signal,
      });
      const changes: { type: string; wakeParked?: unknown }[][] = [];
      while (changes.length < pages.length) {
        const frame = (await frames.next()).value as {
          item: { changes: { type: string; wakeParked?: unknown }[] };
        };
        expect(
          CORE_STREAM_DEFINITIONS['core.chat.events'].item.safeParse(frame.item)
            .success,
        ).toBe(true);
        changes.push(frame.item.changes);
      }
      await frames.return(undefined);
      return changes;
    };

    const types = (changes: { type: string }[][]): string[][] =>
      changes.map((each) => each.map(({ type }) => type));

    it('sends agent tasks and agent work with every Core batch, so one a push runner skips as acknowledged takes nothing from the next', async () => {
      const changes = await served(5);
      expect(types(changes)).toEqual([
        ['runtime.patched', 'agent_tasks.replaced', 'agent_work.changed'],
        [
          'message.upserted',
          'runtime.patched',
          'agent_tasks.replaced',
          'agent_work.changed',
        ],
        [
          'message.upserted',
          'runtime.patched',
          'agent_tasks.replaced',
          'agent_work.changed',
        ],
        ['runtime.patched', 'agent_tasks.replaced', 'agent_work.changed'],
      ]);
      // The park's own batch never reached the client: the next one has it.
      expect(changes[3]).toContainEqual(
        expect.objectContaining({
          type: 'agent_work.changed',
          wakeParked: parked,
        }),
      );
    });

    it('sends an earlier revision the list with every Core batch, and no agent work', async () => {
      expect(types(await served(3))).toEqual([
        ['runtime.patched', 'agent_tasks.replaced'],
        ['message.upserted', 'runtime.patched', 'agent_tasks.replaced'],
        ['message.upserted', 'runtime.patched', 'agent_tasks.replaced'],
        ['runtime.patched', 'agent_tasks.replaced'],
      ]);
    });
  });
});

describe('web core transcript tool calls (CAN-6092)', () => {
  // As REST's projection (toolActivityBySourceKey): a tool event names its turn
  // by its own sourceKey, or, with none, through the unique call it names.
  it.each([
    ['its own sourceKey', { sourceKey: TURN_KEY }],
    ['no sourceKey at all', {}],
  ])('joins a tool call that carries %s to its turn', (_, keys) => {
    const ask = row({
      id: 'm-ask',
      seq: 1,
      contentBlocks: [
        {
          type: 'tool_call',
          toolCallId: 'toolu_ask',
          toolName: 'AskUserQuestion',
        },
      ],
    });
    const byId = transcriptMessagesById({
      messages: [ask],
      hasMoreHistory: false,
      historyCursor: null,
      turns: [{ turnId: TURN, status: 'COMPLETED', queueOrder: '1' }],
      toolActivity: [
        {
          kind: 'call',
          call: {
            ...keys,
            toolCallId: 'toolu_ask',
            toolName: 'AskUserQuestion',
            input: '{"questions":[{"question":"Color?"}]}',
          },
        },
      ],
    });
    expect(byId.get('m-ask')?.[0]?.blocks).toEqual([
      {
        type: 'tool_use',
        toolUseId: 'toolu_ask',
        toolName: 'AskUserQuestion',
        input: '{"questions":[{"question":"Color?"}]}',
      },
    ]);
  });
});

describe('web core transcript tool call credentials (CAN-9881)', () => {
  // A GitHub-shaped token and a bearer header in one Bash command line, as
  // desktop's CAN-9834 golden sends them.
  const token = `ghp_${'A1b2C3d4E5'.repeat(3)}xY9z8W`;
  const command = `curl -sf -H "Authorization: Bearer ${token}" https://api.example.test && echo ${token}`;
  const masked = 'curl -sf -H "Authorization: <redacted>';
  const prompt = `Check the API with token=${token} and report.`;
  const maskedPrompt = 'Check the API with token=<redacted> and report.';

  /** A Core session row, read as the stored transcript reads it. */
  function stored(type: string, payload: Record<string, unknown>) {
    const activity = coreSessionEventToolActivity({ seq: '1', type, payload });
    if (activity === undefined) throw new Error('Expected tool activity.');
    return activity;
  }

  it('a stored Bash call is folded into a tool block without the token', () => {
    const call = stored('tool.call', {
      sourceKey: TURN_KEY,
      toolCallId: 'toolu_bash',
      toolName: 'Bash',
      args: { command, description: 'Call the API' },
    });
    const byId = transcriptMessagesById({
      messages: [
        row({
          id: 'm-bash',
          seq: 1,
          contentBlocks: [
            { type: 'tool_call', toolCallId: 'toolu_bash', toolName: 'Bash' },
          ],
        }),
      ],
      hasMoreHistory: false,
      historyCursor: null,
      turns: [{ turnId: TURN, status: 'COMPLETED', queueOrder: '1' }],
      toolActivity: [call],
    });
    expect(byId.get('m-bash')?.[0]?.blocks).toEqual([
      {
        type: 'tool_use',
        toolUseId: 'toolu_bash',
        toolName: 'Bash',
        input: JSON.stringify({ command: masked, description: 'Call the API' }),
      },
    ]);
  });

  it("a spawn's prompt, from its call or a Codex result, is read without the token", () => {
    const spawn = stored('tool.call', {
      toolCallId: 'toolu_spawn',
      toolName: 'Task',
      args: { description: 'Check the API', prompt },
    });
    expect(spawn.kind === 'call' && spawn.call.agentSpawn?.prompt).toBe(
      maskedPrompt,
    );
    expect(JSON.stringify(spawn)).not.toContain(token);

    const codex = stored('tool.result', {
      toolCallId: 'call_spawn',
      toolName: 'spawnAgent',
      result: { prompt, receiverThreadIds: ['thread-1'] },
    });
    expect(codex.kind === 'result' && codex.result.codexCollab?.prompt).toBe(
      maskedPrompt,
    );
  });

  it("a subagent task row's prompt, title and description parse without the token", () => {
    const parsed = parseCoreAgentTask({
      taskId: 'task-sub',
      stateVersion: '1',
      title: `Call with ${token}`,
      description: `Call with ${token}`,
      prompt,
    });
    if (!parsed.ok) throw new Error(parsed.issue);
    expect(parsed.value).toMatchObject({
      title: 'Call with <redacted>',
      description: 'Call with <redacted>',
      prompt: maskedPrompt,
    });

    // Masked before the 4,000-character clamp, which would otherwise cut the
    // token to a prefix no pattern recognises.
    const long = parseCoreAgentTask({
      taskId: 'task-long',
      stateVersion: '1',
      prompt: `${'x'.repeat(3_990)} ${token}`,
    });
    if (!long.ok) throw new Error(long.issue);
    expect(long.value.prompt).not.toContain('ghp_');
  });
});

describe('web core transcript tool call ambiguity (CAN-6092)', () => {
  it('leaves a keyless result out when its call id is keyed under another turn too', () => {
    const later = row({
      id: 'm-later',
      seq: 2,
      sourceKey: 'source-2',
      contentBlocks: [
        { type: 'tool_call', toolCallId: 'toolu_x', toolName: 'Read' },
      ],
    });
    const byId = transcriptMessagesById({
      messages: [later],
      hasMoreHistory: false,
      historyCursor: null,
      turns: [{ turnId: TURN, status: 'COMPLETED', queueOrder: '1' }],
      toolActivity: [
        // An older turn's keyed call with no content blocks of its own.
        {
          kind: 'call',
          sourceKey: TURN_KEY,
          call: { toolCallId: 'toolu_x', toolName: 'Read', input: '{}' },
        },
        {
          kind: 'result',
          result: {
            toolCallId: 'toolu_x',
            toolName: 'Read',
            output: 'aborted',
            isError: true,
          },
        },
      ],
    });
    expect(byId.get('m-later')?.[0]?.blocks).toEqual([
      { type: 'tool_use', toolUseId: 'toolu_x', toolName: 'Read', input: '' },
    ]);
  });
});

describe('web core transcript user text (CAN-6092)', () => {
  it('a multipart user prompt reads as the REST transcript reads it', () => {
    const prompt = row({
      id: 'm-prompt',
      seq: 1,
      role: 'USER',
      content: [
        { type: 'text', text: 'Look at this' },
        { type: 'text', text: 'and this' },
      ],
    });
    const rest = parseCoreMessage({ ...prompt, artifacts: [] });
    if (!rest.ok) throw new Error(rest.issue);
    expect(rest.value.text).toBe('Look at this\n\nand this');
    expect(
      transcriptMessagesById({
        messages: [prompt],
        hasMoreHistory: false,
        historyCursor: null,
        turns: [{ turnId: TURN, status: 'COMPLETED', queueOrder: '1' }],
      }).get('m-prompt')?.[0]?.blocks,
    ).toEqual([{ type: 'text', text: rest.value.text }]);
  });
});

describe('web core transcript cancelled prompts (CAN-6092)', () => {
  // As REST's v2 presentation: a deleted queued message stays in Core under
  // its CANCELLED turn, and reads as cancelled only when the turn never replied.
  it('marks the prompt of a cancelled turn that never replied, and no other', () => {
    const deleted = row({
      id: 'm-deleted',
      seq: 1,
      role: 'USER',
      content: 'Go',
      turnId: 'turn-deleted',
    });
    const stopped = row({
      id: 'm-stopped',
      seq: 2,
      role: 'USER',
      content: 'Go',
      turnId: TURN,
    });
    const partial = row({
      id: 'm-partial',
      seq: 3,
      content: 'Half',
      turnId: TURN,
    });
    const byId = transcriptMessagesById({
      messages: [deleted, stopped, partial],
      hasMoreHistory: false,
      historyCursor: null,
      turns: [
        {
          turnId: 'turn-deleted',
          status: 'CANCELLED',
          queueOrder: '1',
          userMessageId: 'm-deleted',
        },
        {
          turnId: TURN,
          status: 'CANCELLED',
          queueOrder: '2',
          userMessageId: 'm-stopped',
        },
      ],
    });
    expect(byId.get('m-deleted')?.[0]).toMatchObject({
      id: 'm-deleted',
      cancelled: true,
    });
    expect(byId.get('m-stopped')?.[0]).not.toHaveProperty('cancelled');
    expect(byId.get('m-partial')?.[0]).not.toHaveProperty('cancelled');
  });
});

describe('web core transcript presentation (CAN-6116)', () => {
  const STARTED = '2026-11-10T10:00:00.000Z';
  const COMPLETED = '2026-11-10T10:00:42.000Z';
  const prompt = (id: string, seq: number, turnId = TURN) =>
    row({ id, seq, role: 'USER', content: 'Go', turnId });
  const reply = (id: string, seq: number, turnId = TURN) =>
    row({ id, seq, content: 'Done.', turnId });
  const turn = (status: string, fields: Record<string, unknown> = {}) => ({
    turnId: TURN,
    status,
    queueOrder: '1',
    userMessageId: 'm-prompt',
    startedAt: STARTED,
    completedAt: COMPLETED,
    ...fields,
  });
  const timer = (outcome: string) => ({
    id: 'm-prompt:turn-timer',
    role: 'system',
    blocks: [
      {
        type: 'turn_timer',
        turnId: TURN,
        userMessageId: 'm-prompt',
        startedAt: Date.parse(STARTED),
        pausedAt: null,
        resumedAt: null,
        accumulatedPausedDurationMs: 0,
        completedAt: Date.parse(COMPLETED),
        outcome,
      },
    ],
    timestamp: Date.parse(STARTED),
  });
  const byIdOf = (
    messages: TranscriptHistory['messages'],
    fields: Partial<TranscriptHistory> = {},
  ) =>
    transcriptMessagesById({
      messages,
      hasMoreHistory: false,
      historyCursor: null,
      turns: [turn('COMPLETED')],
      ...fields,
    });
  const ids = (byId: Map<string, { id: string }[]>) =>
    [...byId.values()].flat().map((message) => message.id);

  // As REST's timer row: after the turn's last row, with Core's timing and
  // the end the timer reads (Core's INTERRUPTED is a stop, which reads cancelled).
  it.each([
    ['COMPLETED', 'completed'],
    ['FAILED', 'failed'],
    ['INTERRUPTED', 'cancelled'],
    ['CANCELLED', 'cancelled'],
  ])('a %s turn ends with its timer, %s', (status, outcome) => {
    const byId = byIdOf([prompt('m-prompt', 1), reply('m-reply', 2)], {
      turns: [turn(status)],
    });
    expect(byId.get('m-prompt')?.map((message) => message.id)).toEqual([
      'm-prompt',
    ]);
    expect(byId.get('m-reply')?.[1]).toEqual(timer(outcome));
  });

  it('a running turn, or a terminal turn without its end time, has no timer', () => {
    for (const each of [
      turn('RUNNING', { completedAt: null }),
      turn('COMPLETED', { completedAt: null }),
      turn('COMPLETED', { startedAt: null }),
    ])
      expect(
        ids(
          byIdOf([prompt('m-prompt', 1), reply('m-reply', 2)], {
            turns: [each],
          }),
        ),
      ).toEqual(['m-prompt', 'm-reply']);
  });

  it('a page serves the timer after its turn', async () => {
    const source: WebCoreTranscriptSource = {
      open: async () => ({
        snapshot: {
          messages: [prompt('m-prompt', 1), reply('m-reply', 2)],
          hasMoreHistory: false,
          historyCursor: null,
          historyCount: 2,
          turns: [turn('FAILED')],
        },
        revision: 1,
        older: () => Promise.reject(new Error('no older page')),
      }),
    };
    const page = await WEB_CORE_TRANSCRIPT_HANDLERS.page(
      source,
      { user: { id: 1 }, brandId: 'canopy' } as never,
      {
        scope: {
          workspaceId: 'workspace-1',
          worktreeId: 'chat-1',
          chatId: 'chat-1',
        },
      },
    );
    expect(page.messages.map((message) => message.id)).toEqual([
      'm-prompt',
      'm-reply',
      'm-prompt:turn-timer',
    ]);
    expect(page.messages[2]).toEqual(timer('failed'));
  });

  const notice = (id: string, text: string, timestamp: number) => ({
    id,
    role: 'system',
    blocks: [{ type: 'text', text }],
    timestamp,
  });

  it('shows the history notices as the REST transcript does', () => {
    const oldest = row({
      id: 'm-old',
      seq: 1,
      historySegment: 0,
      historyIncomplete: true,
      historyToolActivityIncomplete: true,
    });
    const rebuilt = row({ id: 'm-new', seq: 2, historySegment: 1 });
    const byId = byIdOf([oldest, rebuilt], { turns: [] });
    expect(byId.get('m-old')).toEqual([
      notice(
        'm-old:harness-warning:history-truncated',
        CLOUD_HISTORY_TRUNCATED_NOTICE,
        Date.parse(oldest.createdAt),
      ),
      expect.objectContaining({ id: 'm-old' }),
      notice(
        'm-old:harness-warning:history-tools-unavailable',
        CLOUD_HISTORY_TOOLS_UNAVAILABLE_NOTICE,
        Date.parse(oldest.createdAt),
      ),
    ]);
    expect(byId.get('m-new')).toEqual([
      notice(
        'm-new:harness-warning:worktree-session-rebuilt',
        CLOUD_WORKTREE_SESSION_REBUILT_NOTICE,
        Date.parse(rebuilt.createdAt),
      ),
      expect.objectContaining({ id: 'm-new' }),
    ]);
  });

  it('a history cut with no row flagged shows its notice before the oldest row', () => {
    const byId = byIdOf([prompt('m-prompt', 1)], {
      turns: [],
      historyIncomplete: true,
    });
    expect(ids(byId)).toEqual([
      'm-prompt:harness-warning:history-truncated',
      'm-prompt',
    ]);
  });

  it("shows a kept-settings warning just before its execution's first reply", () => {
    const first = reply('m-reply', 2);
    const byId = byIdOf([prompt('m-prompt', 1), first, reply('m-more', 3)], {
      turns: [],
      keptSettingsWarnings: [
        { warningCode: 'BACKGROUND_WORK_SETTINGS_KEPT', sourceKey: TURN_KEY },
      ],
    });
    expect(byId.get('m-reply')).toEqual([
      notice(
        `m-reply:harness-warning:BACKGROUND_WORK_SETTINGS_KEPT:${TURN_KEY}`,
        BACKGROUND_WORK_SETTINGS_KEPT_NOTICE,
        Date.parse(first.createdAt),
      ),
      expect.objectContaining({ id: 'm-reply' }),
    ]);
    expect(ids(byId)).toHaveLength(4);
  });
});

describe('web core transcript user attachments (CAN-6116)', () => {
  const history = (prompt: TranscriptHistory['messages'][number]) =>
    transcriptMessagesById({
      messages: [prompt],
      hasMoreHistory: false,
      historyCursor: null,
      turns: [{ turnId: TURN, status: 'COMPLETED', queueOrder: '1' }],
    });

  // As REST's parseCoreMessage: the portable fields only, never a path.
  it("carries a prompt's attachments as the REST transcript reads them", () => {
    const prompt = row({
      id: 'm-prompt',
      seq: 1,
      role: 'USER',
      content: 'See the file',
      attachments: [
        {
          attachmentId: 'att-1',
          filename: 'notes.txt',
          mediaType: 'text/plain',
          size: 12,
          path: '/Users/someone/notes.txt',
        },
        { attachmentId: 'att-bad' },
      ],
    });
    const rest = parseCoreMessage({ ...prompt, artifacts: [] });
    if (!rest.ok) throw new Error(rest.issue);
    expect(history(prompt).get('m-prompt')?.[0]?.attachments).toEqual(
      rest.value.attachments,
    );
    expect(rest.value.attachments).toEqual([
      {
        attachmentId: 'att-1',
        filename: 'notes.txt',
        mediaType: 'text/plain',
        size: 12,
      },
    ]);
  });

  // Core's conversation snapshot keeps them only in the prompt's context
  // items, with their hosted source, which never reaches the browser.
  it("reads a prompt's attachments from Core's context items", () => {
    const attachment = {
      attachmentId: 'att-1',
      filename: 'notes.txt',
      mediaType: 'text/plain',
      size: 60,
      storageKind: 'blob',
      source: 'https://core.example/attachments/att-1/content',
    };
    const prompt = row({
      id: 'm-prompt',
      seq: 1,
      role: 'USER',
      content: 'Name the attached file',
      additionalContext: [
        { kind: 'user-file', attachment },
        { kind: 'workspace-file', path: 'README.md' },
        { kind: 'hidden', text: 'not an attachment' },
      ],
    });
    const expected = [
      {
        attachmentId: 'att-1',
        filename: 'notes.txt',
        mediaType: 'text/plain',
        size: 60,
      },
    ];
    expect(history(prompt).get('m-prompt')?.[0]?.attachments).toEqual(expected);
    // REST's v2 transcript reads the same rows, flag off.
    const rest = parseCoreMessage({ ...prompt, artifacts: [] });
    if (!rest.ok) throw new Error(rest.issue);
    expect(rest.value.attachments).toEqual(expected);
  });

  it('serializes a prompt without attachments exactly as before', () => {
    const prompt = row({ id: 'm-prompt', seq: 1, role: 'USER', content: 'Hi' });
    expect(history(prompt).get('m-prompt')).toEqual([
      {
        id: 'm-prompt',
        role: 'user',
        blocks: [{ type: 'text', text: 'Hi' }],
        timestamp: Date.parse(prompt.createdAt),
      },
    ]);
  });
});

describe('web core transcript reply artifacts (CAN-6116)', () => {
  // As REST's v2 transcript: a reply's artifacts become its attachment parts,
  // a deliverable's download card among them.
  it("carries a reply's artifacts as the parts REST builds from them", () => {
    const reply = row({
      id: 'm-reply',
      seq: 2,
      content: 'All done.',
      contentBlocks: [{ type: 'text', text: 'All done.' }],
      artifacts: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          toolCallId: 'tool-1',
          artifactIndex: 0,
          kind: 'deliverable',
          storageKind: 'blob',
          sizeBytes: '12',
          payload: {
            deliverableId: '66666666-6666-4666-8666-666666666666',
            filename: 'deliverable-8826.txt',
            sizeBytes: 12,
            mediaType: 'text/plain',
            contentSha256: 'a'.repeat(64),
          },
        },
      ],
    });
    const rest = parseCoreMessage(reply);
    if (!rest.ok) throw new Error(rest.issue);
    const parts = rest.value.artifacts.map(coreArtifactToAttachmentPart);
    expect(parts).toEqual([
      expect.objectContaining({
        kind: 'attachment',
        data: expect.objectContaining({
          deliverable: expect.objectContaining({
            filename: 'deliverable-8826.txt',
          }) as unknown,
        }) as unknown,
      }),
    ]);
    const served = transcriptMessagesById({
      messages: [reply],
      hasMoreHistory: false,
      historyCursor: null,
      turns: [{ turnId: TURN, status: 'COMPLETED', queueOrder: '1' }],
    }).get('m-reply');
    expect(served?.[0]?.parts).toEqual(parts);
  });
});
