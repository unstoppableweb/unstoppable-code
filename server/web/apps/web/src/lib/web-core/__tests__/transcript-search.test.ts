jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { CORE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  WEB_CORE_TRANSCRIPT_HANDLERS,
  type TranscriptHistory,
  type WebCoreTranscriptSource,
} from '@/lib/web-core/transcript';
import { outcome } from './outcome';

// Find in a cloud chat (CAN-6175 R12): `core.chat.transcript.search` on the
// web core counts matches over the whole primary transcript, every history
// page included, as the desktop counts its own chats.

type Row = TranscriptHistory['messages'][number];

function row(
  id: string,
  seq: number,
  role: 'USER' | 'ASSISTANT',
  turnId: string,
  content: string,
): Row {
  return {
    id,
    seq,
    role,
    turnId,
    content,
    sourceKey: turnId,
    createdAt: new Date(1_000 + seq).toISOString(),
  };
}

const turn = (turnId: string, queueOrder: string, userMessageId: string) => ({
  turnId,
  status: 'COMPLETED' as const,
  queueOrder,
  userMessageId,
});

/** Two turns in the snapshot, an older one only on the history page. */
function source(): {
  readonly source: WebCoreTranscriptSource;
  readonly older: jest.Mock;
} {
  const older = jest.fn(
    async (): Promise<TranscriptHistory> => ({
      messages: [
        row('u-0', 1, 'USER', 'turn-0', 'Plan the LAUNCH party'),
        row('a-0', 2, 'ASSISTANT', 'turn-0', 'Launch on Friday, launch early.'),
      ],
      hasMoreHistory: false,
      historyCursor: null,
      turns: [turn('turn-0', '0', 'u-0')],
    }),
  );
  return {
    older,
    source: {
      open: async () => ({
        snapshot: {
          messages: [
            row('u-1', 3, 'USER', 'turn-1', 'Book the room'),
            row('a-1', 4, 'ASSISTANT', 'turn-1', 'Studio B is free.'),
            row('u-2', 5, 'USER', 'turn-2', 'And the launch demo?'),
            row('a-2', 6, 'ASSISTANT', 'turn-2', 'Demo at 3pm.'),
          ],
          hasMoreHistory: true,
          historyCursor: 'cursor-1',
          turns: [turn('turn-1', '1', 'u-1'), turn('turn-2', '2', 'u-2')],
        },
        revision: 1,
        older,
      }),
    },
  };
}

const SESSION = { user: { id: 1 }, brandId: 'canopy' } as never;
const SCOPE = {
  workspaceId: 'workspace-1',
  worktreeId: 'chat-1',
  chatId: 'chat-1',
};

describe('find in a cloud chat on the web core (CAN-6175 R12)', () => {
  it('counts every match in the whole transcript, older history pages included', async () => {
    const { source: transcript, older } = source();
    const answer = await WEB_CORE_TRANSCRIPT_HANDLERS.search(
      transcript,
      SESSION,
      { scope: SCOPE, query: 'launch' },
    );
    expect(older).toHaveBeenCalledWith('cursor-1');
    // Literal and case-insensitive; each match names its row and the user
    // turn it falls in.
    expect(answer).toEqual({
      matches: [
        { messageId: 'u-0', turnId: 'u-0', count: 1 },
        { messageId: 'a-0', turnId: 'u-0', count: 2 },
        { messageId: 'u-2', turnId: 'u-2', count: 1 },
      ],
      totalCount: 4,
    });
    expect(
      CORE_QUERY_DEFINITIONS['core.chat.transcript.search'].result.parse(
        answer,
      ),
    ).toEqual(answer);

    const none = await WEB_CORE_TRANSCRIPT_HANDLERS.search(
      source().source,
      SESSION,
      { scope: SCOPE, query: 'nowhere' },
    );
    expect(none).toEqual({ matches: [], totalCount: 0 });
  });

  it('finds only rows a page can show: a spawn call keeps its newest 200 subagent rows', async () => {
    // A spawn call, then 202 subagent rows under it. Paging carries the
    // newest 200, so the two oldest are out of reach and must not match.
    const spawn: Row = {
      ...row('a-1', 2, 'ASSISTANT', 'turn-1', 'Asking a subagent.'),
      contentBlocks: [
        { type: 'text', text: 'Asking a subagent.' },
        { type: 'tool_call', toolCallId: 'toolu_spawn', toolName: 'Task' },
      ],
    };
    const children: Row[] = Array.from({ length: 202 }, (_, index) => ({
      ...row(
        `c-${String(index)}`,
        3 + index,
        'ASSISTANT',
        'turn-1',
        index < 2 ? 'hidden needle' : index === 201 ? 'shown needle' : 'step',
      ),
      sourceKey: 'turn-1:task:task-sub',
      taskId: 'task-sub',
    }));
    const transcript: WebCoreTranscriptSource = {
      open: async () => ({
        snapshot: {
          messages: [
            row('u-1', 1, 'USER', 'turn-1', 'Survey the repo'),
            spawn,
            ...children,
          ],
          hasMoreHistory: false,
          historyCursor: null,
          turns: [turn('turn-1', '1', 'u-1')],
          toolActivity: [
            {
              kind: 'call',
              sourceKey: 'turn-1',
              call: {
                toolCallId: 'toolu_spawn',
                toolName: 'Task',
                input: '{"description":"Survey the repo"}',
              },
            },
          ],
          tasks: [
            {
              taskId: 'task-sub',
              kind: 'subagent',
              spawnToolCallId: 'toolu_spawn',
            },
          ],
        },
        revision: 1,
        older: () => Promise.reject(new Error('no older page')),
      }),
    };
    const answer = await WEB_CORE_TRANSCRIPT_HANDLERS.search(
      transcript,
      SESSION,
      { scope: SCOPE, query: 'needle' },
    );
    expect(answer.totalCount).toBe(1);
    // A subagent row renders inside the spawn call's row, so its match is
    // credited there, where the find bar can highlight it.
    expect(answer.matches).toEqual([
      {
        messageId: 'c-201',
        renderMessageId: 'a-1',
        turnId: 'u-1',
        count: 1,
      },
    ]);
  });

  it("searches a delegation's own chat, as a transcript page reads it", async () => {
    const target = {
      kind: 'delegation',
      chatId: 'chat-1',
      delegationId: 'run-1',
      runGeneration: 1,
    } as const;
    const open = jest.fn(
      async (_session: unknown, _scope: unknown, opened?: typeof target) => ({
        snapshot: {
          messages:
            opened?.kind === 'delegation'
              ? [
                  row('d-1', 1, 'USER', 'turn-d', 'Check the launch list'),
                  row('d-2', 2, 'ASSISTANT', 'turn-d', 'Launch list checked.'),
                ]
              : [row('p-1', 1, 'USER', 'turn-p', 'Plan the launch')],
          hasMoreHistory: false,
          historyCursor: null,
          turns: [
            opened?.kind === 'delegation'
              ? turn('turn-d', '1', 'd-1')
              : turn('turn-p', '1', 'p-1'),
          ],
        },
        revision: 1,
        older: () => Promise.reject(new Error('no older page')),
      }),
    );
    const answer = await WEB_CORE_TRANSCRIPT_HANDLERS.search(
      { open } as WebCoreTranscriptSource,
      SESSION,
      { scope: SCOPE, target, query: 'launch' },
    );
    expect(open).toHaveBeenCalledWith(SESSION, SCOPE, target);
    expect(answer).toEqual({
      matches: [
        { messageId: 'd-1', turnId: 'd-1', count: 1 },
        { messageId: 'd-2', turnId: 'd-1', count: 1 },
      ],
      totalCount: 2,
    });
  });

  it('refuses a conversation v1 chat, which has no paged transcript', async () => {
    const answer = await outcome(
      WEB_CORE_TRANSCRIPT_HANDLERS.search(
        { open: async () => null } as WebCoreTranscriptSource,
        SESSION,
        { scope: SCOPE, query: 'launch' },
      ),
    );
    expect(answer).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
  });
});
