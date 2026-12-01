// CAN-6492: a delegation transcript target reads the delegate's own chat.
// It pages newest first by an opaque cursor bound to that delegation, and
// only the parent chat's owner reads it: a recipient of the shared parent, a
// delegation the parent didn't start and a child row the caller doesn't own
// are all not_found. The chat access, the delegate lookup and the
// conversation reads are faked at their module boundaries.
const mockChatInScope = jest.fn();
const mockFindDelegate = jest.fn();
const mockResolveAccess = jest.fn();
const mockSnapshot = jest.fn();
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/web-core/chat', () => ({
  chatInScope: (...args: unknown[]) => mockChatInScope(...args),
  revisionOf: (stateVersion: string) => Number(stateVersion),
  translated: (error: unknown) => Promise.reject(error),
}));
jest.mock('@/lib/cloud/conversation-route-error', () => ({
  conversationRouteError: () => null,
}));
jest.mock('@/lib/cloud/cloud-delegated-children', () => ({
  findDelegateChatExternalId: (...args: unknown[]) => mockFindDelegate(...args),
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: (...args: unknown[]) => mockResolveAccess(...args),
}));
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  loadOwnedConversationSnapshot: (...args: unknown[]) => mockSnapshot(...args),
  loadOwnedConversation: () => Promise.reject(new Error('no older page')),
}));
jest.mock('@/lib/web-core/manifest', () => ({
  webCoreGrants: () => new Set(['core.chat.read']),
}));

import { CORE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  VIEWER_TRANSCRIPT_READS,
  WEB_CORE_TRANSCRIPT_HANDLERS,
  type HistoryWindow,
  type TranscriptHistory,
  type TranscriptViewer,
  type WebCoreTranscriptSource,
} from '@/lib/web-core/transcript';
import type * as WebCoreManifestModule from '@/lib/web-core/manifest';

const D1 = '0b7a3f8e-2c4d-4e6f-9a1b-3c5d7e9f1a2b';
const PARENT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';

function rows(count: number): TranscriptHistory['messages'] {
  return Array.from({ length: count }, (_, index) => ({
    id: `m-${index}`,
    role: 'ASSISTANT',
    content: `step ${index}`,
    createdAt: new Date(1_000 + index).toISOString(),
    turnId: 'turn-1',
    sourceKey: 'source-1',
    seq: index,
  }));
}

/** Core's snapshot of `count` rows, holding the window it was asked for. */
function history(count: number, window?: HistoryWindow): TranscriptHistory {
  const limit = window?.limit ?? 100;
  const from = window?.offset ?? Math.max(0, count - limit);
  return {
    messages: rows(count).slice(from, from + limit),
    hasMoreHistory: from > 0,
    historyCursor: null,
    historyCount: count,
    turns: [{ turnId: 'turn-1', status: 'COMPLETED', queueOrder: '1' }],
    toolActivity: [],
  };
}

const scope = {
  workspaceId: 'workspace-1',
  worktreeId: PARENT,
  chatId: PARENT,
};
const target = {
  kind: 'delegation',
  chatId: PARENT,
  delegationId: D1,
  runGeneration: 1,
} as const;

describe('delegation transcript targets (CAN-6492)', () => {
  it('lists the delegation target in the manifest, which a desktop reads before it asks for one (CAN-7027)', () => {
    const { webCoreManifestOperations } = jest.requireActual<
      typeof WebCoreManifestModule
    >('@/lib/web-core/manifest');
    expect(
      webCoreManifestOperations(
        new Set(['core.chat.read']),
        new Set(),
        false,
      ).find((operation) => operation.name === 'core.chat.transcript.page')
        ?.details,
    ).toEqual(['delegation']);
  });

  it("pages the delegate's own chat newest first by a cursor bound to it", async () => {
    const opened: unknown[] = [];
    const source: WebCoreTranscriptSource = {
      open: (_session, _scope, openedTarget, window) => {
        opened.push(openedTarget);
        return Promise.resolve({
          snapshot: history(130, window),
          revision: 7,
          older: () => Promise.reject(new Error('no older page')),
        });
      },
    };
    const session = { user: { id: 1 }, brandId: 'canopy' } as never;
    const newest = await WEB_CORE_TRANSCRIPT_HANDLERS.page(source, session, {
      scope,
      target,
    });
    expect(opened.at(-1)).toEqual(target);
    expect(newest.messages).toHaveLength(50);
    expect(newest.messages[0]?.id).toBe('m-80');
    expect(newest.before).toBeUndefined();
    expect(newest.transcriptRevision).toBe(7);
    expect(typeof newest.cursor).toBe('string');
    const older = await WEB_CORE_TRANSCRIPT_HANDLERS.page(source, session, {
      scope,
      target,
      ...(newest.cursor === undefined ? {} : { cursor: newest.cursor }),
    });
    expect(older.messages.map((message) => message.id)).toEqual(
      rows(80).map((row) => row.id),
    );
    expect(older.cursor).toBeUndefined();
    await expect(
      WEB_CORE_TRANSCRIPT_HANDLERS.page(source, session, {
        scope,
        target: { ...target, delegationId: 'another-delegation' },
        ...(newest.cursor === undefined ? {} : { cursor: newest.cursor }),
      }),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  });

  it("refuses a cursor forged to name another delegate's rows, before reading any (CAN-7027)", async () => {
    const opened: unknown[] = [];
    const source: WebCoreTranscriptSource = {
      open: (_session, _scope, openedTarget, window) => {
        opened.push(openedTarget);
        return Promise.resolve({
          snapshot: history(130, window),
          revision: 7,
          older: () => Promise.reject(new Error('no older page')),
        });
      },
    };
    const session = { user: { id: 1 }, brandId: 'canopy' } as never;
    const otherDelegate = '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
    for (const cursor of [
      `child-v1:${otherDelegate}:50`,
      `child-v1:${otherDelegate}:50:${D1}`,
    ])
      await expect(
        WEB_CORE_TRANSCRIPT_HANDLERS.page(source, session, {
          scope,
          target,
          cursor,
        }),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    // Refused before anything was opened: the cursor names no other chat to
    // read (REG-3112 reads the window a cursor names, so it is checked first).
    expect(opened).toEqual([]);
  });

  describe("only the parent's owner reads a delegate's chat", () => {
    const viewer: TranscriptViewer = {
      user: { id: 7, externalId: 'user-7', isAnonymous: false },
    } as TranscriptViewer;
    const chat = (chatId: string) => ({
      chatId,
      protocolVersion: 2,
    });
    const params = CORE_QUERY_DEFINITIONS['core.chat.transcript.page'].params;
    const read = () =>
      VIEWER_TRANSCRIPT_READS.page(viewer, params.parse({ scope, target }));

    beforeEach(() => {
      mockChatInScope.mockResolvedValue({
        chat: chat(PARENT),
        actor: { isOwner: true },
      });
      mockFindDelegate.mockResolvedValue(CHILD);
      mockResolveAccess.mockResolvedValue({
        chat: chat(CHILD),
        actor: { isOwner: true },
      });
      mockSnapshot.mockResolvedValue({
        snapshot: { ...history(3), stateVersion: '4' },
        toolActivity: [],
        keptSettingsWarnings: [],
      });
    });

    it("opens the delegate's chat for the parent's owner", async () => {
      const page = await read();
      expect(mockFindDelegate).toHaveBeenCalledWith(PARENT, D1);
      expect(mockSnapshot.mock.calls[0]?.[0]).toMatchObject({ chatId: CHILD });
      expect(page.messages).toHaveLength(3);
      expect(page.transcriptRevision).toBe(4);
    });

    it('refuses a recipient of the shared parent', async () => {
      mockChatInScope.mockResolvedValue({
        chat: chat(PARENT),
        actor: { isOwner: false },
      });
      await expect(read()).rejects.toMatchObject({
        payload: { kind: 'not_found' },
      });
      expect(mockFindDelegate).not.toHaveBeenCalled();
      expect(mockSnapshot).not.toHaveBeenCalled();
    });

    it("refuses a delegation the parent didn't start", async () => {
      mockFindDelegate.mockResolvedValue(null);
      await expect(read()).rejects.toMatchObject({
        payload: { kind: 'not_found' },
      });
      expect(mockSnapshot).not.toHaveBeenCalled();
    });

    it("refuses a child row the caller doesn't own", async () => {
      mockResolveAccess.mockResolvedValue({
        chat: chat(CHILD),
        actor: { isOwner: false },
      });
      await expect(read()).rejects.toMatchObject({
        payload: { kind: 'not_found' },
      });
      expect(mockSnapshot).not.toHaveBeenCalled();
    });
  });
});
