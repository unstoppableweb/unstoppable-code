jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/auth', () => ({}));

import {
  CORE_CHAT_EVENTS_SCHEMA_REVISION,
  CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  CORE_QUERY_DEFINITIONS,
  CORE_STREAM_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  WEB_CORE_CHAT_EVENT_HANDLERS,
  type ChatFeedSource,
} from '@/lib/web-core/chat-events';
import { WEB_CORE_SCHEMA_REVISIONS } from '@/lib/web-core/manifest';
import {
  transcriptMessagesById,
  WEB_CORE_TRANSCRIPT_HANDLERS,
  type TranscriptHistory,
  type WebCoreTranscriptSource,
} from '@/lib/web-core/transcript';

// CAN-6509 S4b1: revision 2 of core.chat.transcript.page and core.chat.events
// carries each assistant message's meter, and a page the chat's latest
// compaction. A client that does not ask gets revision 1 output, unchanged.

const session = { user: { id: 1 }, brandId: 'canopy' } as never;
const scope = {
  workspaceId: 'workspace-1',
  worktreeId: 'chat-1',
  chatId: 'chat-1',
};

function history(): TranscriptHistory {
  return {
    messages: [
      {
        id: 'u-1',
        seq: 1,
        role: 'USER',
        turnId: 'turn-1',
        content: 'Hello',
        createdAt: new Date(1_001).toISOString(),
      },
      {
        id: 'a-1',
        seq: 2,
        role: 'ASSISTANT',
        turnId: 'turn-1',
        content: 'Hi',
        sourceKey: 'turn-1',
        createdAt: new Date(1_002).toISOString(),
        // As REST's conversation wire carries them.
        model: { id: 'claude-x', name: 'Claude X', contextWindow: 200_000 },
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          inputTokenDetails: { cacheReadTokens: 2, cacheWriteTokens: null },
        },
        costUsd: '0.0123',
        incurredCostUsd: '0.0123',
        costBilledViaLlmProxy: true,
      },
    ],
    hasMoreHistory: false,
    historyCursor: null,
    historyCount: 2,
    turns: [
      {
        turnId: 'turn-1',
        status: 'COMPLETED',
        queueOrder: '1',
        userMessageId: 'u-1',
      },
    ],
    latestCompaction: { tokensBefore: 9_000, tokensAfter: 1_200 },
  };
}

const METER = {
  model: { id: 'claude-x', name: 'Claude X', contextWindow: 200_000 },
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    cacheReadTokens: 2,
  },
  costUsd: '0.0123',
  incurredCostUsd: '0.0123',
  costBilledViaLlmProxy: true,
  sourceKey: 'turn-1',
};

const source: WebCoreTranscriptSource = {
  open: async () => ({
    snapshot: history(),
    revision: 1,
    older: () => Promise.reject(new Error('no older page')),
  }),
};

const PAGE = CORE_QUERY_DEFINITIONS['core.chat.transcript.page'];

describe('meters and the latest compaction on the web core (CAN-6509)', () => {
  it('advertises revision 2 of both operations, or a later one that keeps it', () => {
    expect(WEB_CORE_SCHEMA_REVISIONS['core.chat.transcript.page']).toBe(
      CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
    );
    expect(
      WEB_CORE_SCHEMA_REVISIONS['core.chat.events'],
    ).toBeGreaterThanOrEqual(CORE_CHAT_EVENTS_SCHEMA_REVISION);
  });

  it("a revision 2 page carries the assistant's meter and the latest compaction, and revision 1 is unchanged", async () => {
    const v1 = await WEB_CORE_TRANSCRIPT_HANDLERS.page(source, session, {
      scope,
    });
    const v2 = await WEB_CORE_TRANSCRIPT_HANDLERS.page(
      source,
      session,
      PAGE.params.parse({
        scope,
        revision: CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
      }),
    );
    expect(v2.messages.find((m) => m.id === 'a-1')?.meter).toEqual(METER);
    expect(v2.messages.find((m) => m.id === 'u-1')).not.toHaveProperty('meter');
    expect(v2.latestCompaction).toEqual({
      tokensBefore: 9_000,
      tokensAfter: 1_200,
    });
    expect(PAGE.result.parse(v2)).toMatchObject({
      latestCompaction: { tokensAfter: 1_200 },
    });
    // Revision 1: exactly revision 2 without the added fields.
    const text = JSON.stringify(v1);
    expect(text).not.toContain('meter');
    expect(text).not.toContain('latestCompaction');
    const { latestCompaction: _compaction, ...rest } = v2;
    expect(
      JSON.stringify({
        ...rest,
        messages: rest.messages.map(({ meter: _meter, ...message }) => message),
      }),
    ).toBe(text);
  });

  it('the feed projection attaches meters only when asked', () => {
    const plain = transcriptMessagesById(history());
    const metered = transcriptMessagesById(history(), { meters: true });
    expect(metered.get('a-1')?.[0]?.meter).toEqual(METER);
    expect(JSON.stringify([...plain])).not.toContain('meter');
    expect(
      JSON.stringify(
        [...metered].map(([id, shown]) => [
          id,
          shown.map(({ meter: _meter, ...message }) => message),
        ]),
      ),
    ).toBe(JSON.stringify([...plain]));
  });

  it('a core.chat.events subscription at revision 2 reads its Core messages with meters', async () => {
    const asked: boolean[] = [];
    const feed: ChatFeedSource = {
      authorize: async () => undefined,
      head: async () => 1,
      batches: async (_task, after) =>
        after >= 1
          ? []
          : [
              {
                revision: 1,
                chatId: 'chat-1',
                changed: ['core_events'],
                coreMessageIds: ['a-1'],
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
      core: async (_session, _task, _ids, meters) => {
        asked.push(meters);
        return new Map();
      },
      questions: async () => new Map(),
      watch: () => ({
        next: () => new Promise<never>(() => undefined),
        close: () => undefined,
      }),
    };
    const params = (revision?: number) =>
      CORE_STREAM_DEFINITIONS['core.chat.events'].params.parse({
        scope: { projectId: 'workspace-1', worktreeId: 'chat-1' },
        cursor: null,
        ...(revision === undefined ? {} : { revision }),
      });
    for (const revision of [undefined, CORE_CHAT_EVENTS_SCHEMA_REVISION]) {
      const frames = WEB_CORE_CHAT_EVENT_HANDLERS.frames(feed, {
        session,
        params: params(revision),
        from: { daemonEpoch: 'web-core', sequence: 0 },
        signal: new AbortController().signal,
      });
      await frames.next();
      await frames.return(undefined);
    }
    expect(asked).toEqual([false, true]);
  });
});
