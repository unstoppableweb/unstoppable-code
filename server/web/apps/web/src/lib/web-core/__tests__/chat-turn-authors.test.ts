jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { CORE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  transcriptMessagesById,
  turnAuthorsOf,
  WEB_CORE_TRANSCRIPT_HANDLERS,
  type TranscriptHistory,
  type WebCoreTranscriptSource,
} from '@/lib/web-core/transcript';

const MINE = '00000000-0000-4000-8000-0000000000f1';
const THEIRS = '00000000-0000-4000-8000-0000000000f2';
const MEMBER = { userId: 'user-ext-2', name: 'Member', image: null };

function snapshot(): TranscriptHistory {
  const row = (
    id: string,
    seq: number,
    role: 'USER' | 'ASSISTANT',
    turnId: string,
  ) => ({
    id,
    seq,
    role,
    turnId,
    content: id,
    sourceKey: turnId,
    createdAt: new Date(1_000 + seq).toISOString(),
  });
  return {
    messages: [
      row('u-1', 1, 'USER', 'turn-1'),
      row('a-1', 2, 'ASSISTANT', 'turn-1'),
      row('u-2', 3, 'USER', 'turn-2'),
      row('a-2', 4, 'ASSISTANT', 'turn-2'),
    ],
    hasMoreHistory: false,
    historyCursor: null,
    historyCount: 4,
    turns: [
      {
        turnId: 'turn-1',
        status: 'COMPLETED',
        queueOrder: '1',
        userMessageId: 'u-1',
        clientRequestId: MINE,
      },
      {
        turnId: 'turn-2',
        status: 'COMPLETED',
        queueOrder: '2',
        userMessageId: 'u-2',
        clientRequestId: THEIRS,
      },
    ],
  };
}

function page(authors?: (ids: readonly string[]) => Promise<unknown>) {
  const source: WebCoreTranscriptSource = {
    open: async () => ({
      snapshot: snapshot(),
      revision: 1,
      older: () => Promise.reject(new Error('no older page')),
      ...(authors === undefined ? {} : { authors: authors as never }),
    }),
  };
  return WEB_CORE_TRANSCRIPT_HANDLERS.page(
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
}

const authorOf = (messages: readonly { id: string }[], id: string) =>
  messages.find((message) => message.id === id) as { author?: unknown };

describe('turn authors on the web core (CAN-6106)', () => {
  it("a shared chat's page carries another member's turn author, from one read", async () => {
    const lookup = jest.fn(async () => ({ [THEIRS]: MEMBER }));
    const answer = await page(lookup);
    expect(authorOf(answer.messages, 'u-2').author).toEqual(MEMBER);
    expect(authorOf(answer.messages, 'u-1')).not.toHaveProperty('author');
    expect(authorOf(answer.messages, 'a-2')).not.toHaveProperty('author');
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith([MINE, THEIRS]);
    // The declared field passes the operation's own result schema.
    expect(
      CORE_QUERY_DEFINITIONS['core.chat.transcript.page'].result.parse(answer),
    ).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ id: 'u-2', author: MEMBER }),
      ]),
    });
  });

  it('an unshared chat answers no author field at all', async () => {
    const answer = await page(async () => ({}));
    for (const message of answer.messages)
      expect(message).not.toHaveProperty('author');
  });

  it('a page whose user turns name no request id reads no authors', async () => {
    const lookup = jest.fn(async () => ({}));
    const source: WebCoreTranscriptSource = {
      open: async () => ({
        snapshot: {
          ...snapshot(),
          turns: snapshot().turns?.map((turn) => ({
            ...turn,
            clientRequestId: null,
          })),
        },
        revision: 1,
        older: () => Promise.reject(new Error('no older page')),
        authors: lookup,
      }),
    };
    await WEB_CORE_TRANSCRIPT_HANDLERS.page(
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
    expect(lookup).not.toHaveBeenCalled();
  });

  it("fails the whole read when the attribution read fails, as REST's bootstrap does", async () => {
    await expect(
      page(async () => {
        throw new Error('attribution unavailable');
      }),
    ).rejects.toThrow('attribution unavailable');
  });

  it("the feed's messages carry the same author, so a live turn shows it", async () => {
    const lookup = jest.fn(async () => ({ [THEIRS]: MEMBER }));
    const history = snapshot();
    const byId = transcriptMessagesById(history);
    const attach = await turnAuthorsOf(
      [...byId.values()].flat(),
      history.turns,
      lookup,
    );
    expect(byId.get('u-2')?.map(attach)).toEqual([
      expect.objectContaining({ id: 'u-2', role: 'user', author: MEMBER }),
    ]);
    expect(byId.get('u-1')?.map(attach)[0]).not.toHaveProperty('author');
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});
