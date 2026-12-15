/**
 * @jest-environment node
 */
// CAN-6856: the ordering supersede relies on. A send's session move (a Core
// continue here) is committed before the post that follows it, and that
// post's fence check runs inside the send fence's `send()`, which postTurn
// gives the turn's command. A superseded send does no work at all.

// CAN-6880: a send that meets Core's fenced refusal while the chat holds no
// fence settles its command, reading the lineage within a budget.

// The send fence's admissions always succeed: no archive in these tests. The
// chat's command fence reads as none unless a test sets its row.
const mockProvenanceWrite = jest.fn();
let mockFenceRow: { settled: boolean; pending: boolean } | undefined;
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: { findFirst: async () => ({ id: 1 }) },
    cloudMemoryTurnAdmission: {
      createMany: (...args: unknown[]) => mockProvenanceWrite(...args),
    },
    $executeRaw: async () => 1,
    $queryRaw: async () => (mockFenceRow === undefined ? [] : [mockFenceRow]),
  },
}));
/** Each session's conversation history, newest page first. */
const mockHistory = new Map<
  string,
  Array<{
    clientRequestId: string;
    text: string;
    /**
     * Its files: a content hash, or a name, type and size where the stored
     * turn kept no hash, or null where it kept neither. Absent, no context.
     */
    files?: Array<
      string | { name: string; mediaType: string; size: number } | null
    >;
  }>[]
>();
const mockPagesRead: string[] = [];
jest.mock('@/lib/agentic-core/core-facade', () => {
  class CoreApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string,
    ) {
      super(message);
    }
  }
  // A page of a session's conversation, as Core pages it: 100 turns, newest
  // first, each with its user message.
  const getAgentConversation = async (
    _account: string,
    sessionId: string,
    options: { cursor?: string },
  ) => {
    const pages = mockHistory.get(sessionId) ?? [[]];
    const index = options.cursor === undefined ? 0 : Number(options.cursor);
    mockPagesRead.push(`${sessionId}#${index}`);
    const turns = pages[index] ?? [];
    return {
      sessionId,
      stateVersion: '9',
      turns: turns.map((turn, at) => ({
        turnId: `turn-${sessionId}-${index}-${at}`,
        userMessageId: `message-${sessionId}-${index}-${at}`,
        clientRequestId: turn.clientRequestId,
        queueOrder: String(1000 - index * 100 - at),
      })),
      messages: turns.map((turn, at) => ({
        id: `message-${sessionId}-${index}-${at}`,
        turnId: `turn-${sessionId}-${index}-${at}`,
        role: 'USER',
        clientRequestId: turn.clientRequestId,
        content: [{ type: 'text', text: turn.text }],
        ...(turn.files === undefined
          ? {}
          : {
              additionalContext: turn.files.map((stored, file) => ({
                kind: 'user-file',
                attachment: {
                  attachmentId: `copied-${file}`,
                  ...(stored === null
                    ? {}
                    : typeof stored === 'string'
                      ? { contentSha256: stored }
                      : {
                          filename: stored.name,
                          mediaType: stored.mediaType,
                          size: stored.size,
                        }),
                },
              })),
            }),
      })),
      hasMoreHistory: index + 1 < pages.length,
      historyCursor: index + 1 < pages.length ? String(index + 1) : null,
    };
  };
  return {
    CORE_CONTRACT_VIOLATION: 'CORE_CONTRACT_VIOLATION',
    CoreApiError,
    getCoreFacade: () => ({ getAgentConversation }),
  };
});

const mockEvents: string[] = [];
const mockFenced = new Set<string>();
const mockSupersede = jest.fn();
jest.mock('@/lib/cloud/cloud-chat-command-fence', () => {
  const actual = jest.requireActual('@/lib/cloud/cloud-chat-command-fence');
  return {
    ...actual,
    supersedeChatCommand: (...args: unknown[]) => mockSupersede(...args),
    assertChatCommandNotSuperseded: async (
      _chat: string,
      commandId: string | undefined,
    ) => {
      mockEvents.push('check');
      if (commandId !== undefined && mockFenced.has(commandId))
        throw new actual.ChatSendSupersededError(commandId);
    },
  };
});

const mockContinue = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  continueCloudChat: (...args: unknown[]) => mockContinue(...args),
  getOwnedChat: async () => ({ ...CHAT, coreAgentSessionId: 'session-2' }),
  resolveEffectiveChatModelDefinitionId: async () => undefined,
}));
jest.mock('@/lib/cloud/cloud-worktree-chat-continuation', () => ({
  currentChatForTurn: async (chat: unknown) => chat,
  turnSessionRebound: async () => null,
}));
jest.mock('@/lib/cloud/cloud-chat-attachments', () => ({
  // The send's refs, as a route parsed them.
  parseCloudAttachmentRefs: (refs: unknown) => refs,
  prepareCloudChatAttachmentsForTurn: async () => undefined,
}));
jest.mock('@/lib/agentic-core/config', () => ({
  getAgenticCoreConfig: () => ({ baseUrl: 'http://core.test' }),
}));
jest.mock('@/lib/capabilities/capability-defaults-reconcile-service', () => ({
  reconcileChatCapabilitiesBeforeTurn: async (chat: unknown) => chat,
}));
jest.mock('@/lib/capabilities/cloud-chat-capability-request', () => ({
  resolveChatOwnerCapabilityProducerContext: async () => ({}),
}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  adoptCloudChatActorCatalogBrand: async (chat: unknown) => chat,
  CloudChatActorInputError: class extends Error {},
  resolveCloudChatActorOwnChatProducerContext: async () => ({}),
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  findCloudChatContainer: async () => null,
}));
jest.mock('@/lib/cloud/cloud-chat-turn-authors', () => ({
  findCloudChatTurnAttributionActor: async () => null,
  recordCloudChatTurnAttribution: async () => undefined,
}));
const mockPost = jest.fn();
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  // The real paged read, over the Core fake above.
  acceptedClientRequest: (...args: unknown[]) =>
    jest
      .requireActual('@/lib/cloud/cloud-conversation-service')
      .acceptedClientRequest(...args),
  acceptedTurnInEarlierSession: async () => null,
  postOwnedConversationTurn: (...args: unknown[]) => mockPost(...args),
}));
jest.mock('@/lib/cloud/cloud-latency', () => ({
  measureCloudLatency: async (
    _phase: string,
    _fields: unknown,
    run: () => Promise<unknown>,
  ) => run(),
  recordCloudLatency: () => undefined,
}));
const mockResolveDelivery = jest.fn();
const mockMarkDeliveryUnknown = jest.fn();
const mockClaimFence = jest.fn();
/** Claims whose row is still held; a release removes only its own claim. */
const mockHeldClaims = new Set<string>();
jest.mock('@/lib/cloud/capability-bundle-delivery-lease', () => ({
  ...jest.requireActual('@/lib/cloud/capability-bundle-delivery-lease'),
  claimCapabilityBundleDelivery: async () => ({ leaseId: 'lease-1' }),
  claimCapabilityBundleFence: (...args: unknown[]) => mockClaimFence(...args),
  beginCapabilityBundleDeliveryHandoff: async () => true,
  releaseCapabilityBundleDelivery: async (lease: { leaseId: string }) => {
    mockEvents.push(`release:${lease.leaseId}`);
    mockHeldClaims.delete(lease.leaseId);
  },
  resolveCapabilityBundleDelivery: (...args: unknown[]) =>
    mockResolveDelivery(...args),
  markCapabilityBundleDeliveryAcceptanceUnknown: (...args: unknown[]) =>
    mockMarkDeliveryUnknown(...args),
}));
let mockStoredBundle: unknown = {
  bundle: { version: 1, skills: [], fileTrees: [] },
};
jest.mock('@/lib/capabilities/capability-bundle-service', () => ({
  ...jest.requireActual('@/lib/capabilities/capability-bundle-service'),
  getCapabilityBundleByDigest: async () => mockStoredBundle,
}));
jest.mock('@/lib/cloud/cloud-work-owner', () => ({
  assertCloudWorkOwner: async () => undefined,
}));
jest.mock('@/lib/cloud/cloud-billing', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-billing'),
  assertSpendableBalance: async () => undefined,
}));
jest.mock('@/lib/product-activity/product-activity-service', () => ({
  recordCloudChatTurnActivity: async () => undefined,
}));
jest.mock('@/lib/cloud/cloud-chat-attention', () => ({
  recordCloudChatTurnSender: async () => undefined,
}));
const mockWithChatSendFence = jest.fn();
jest.mock('@/lib/cloud/cloud-chat-send-fence', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-chat-send-fence'),
  withChatSendFence: (...args: unknown[]) => mockWithChatSendFence(...args),
}));
jest.mock('@/lib/cloud/cloud-turn-end-effects', () => ({
  withTurnEffectsMarked: (_chat: string, run: () => Promise<unknown>) => run(),
}));

import { NextRequest } from 'next/server';
import { handleBackendApiRequest } from '@/lib/backend-api/cors';
import { CLOUD_TURN_DELIVERY_ATTEMPT_HEADER } from '@/lib/backend-api/request-headers';
import { parseConversationAcceptedTurn } from '@/lib/cloud/conversation-v2-wire';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  ChatSendCommandFencedError,
  ChatSendSupersededError,
  ChatSendSupersedePendingError,
} from '@/lib/cloud/cloud-chat-command-fence';
import type { CloudChatActor } from '@/lib/cloud/cloud-chat-actor';
import type { CloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import {
  CloudCapabilityDeliveryBusyError,
  postTurn,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import {
  ChatSendArchivedError,
  ChatSendHeldError,
  withChatSendFence,
} from '@/lib/cloud/cloud-chat-send-fence';
import {
  HistoryReadBudget,
  HistoryReadExhaustedError,
} from '@/lib/cloud/cloud-history-read-budget';
import {
  FENCED_COMMAND_READ,
  sendCloudConversationTurnForActor,
} from '@/lib/cloud/cloud-conversation-turn-for-actor';

const COMMAND = '00000000-0000-4000-8000-0000000000d1';
const CHAT = {
  chatId: '00000000-0000-4000-8000-0000000000c1',
  workspaceId: 'workspace-1',
  accountId: 'core-account-1',
  coreAgentSessionId: 'session-1',
  userId: 7,
  title: 'Named already',
  ownerRoutingUser: { id: 7 },
} as unknown as OwnedChat;
const ACTOR = { user: { id: 7, isAnonymous: false } } as CloudChatActor;
const ACCESS = {
  actor: { isOwner: true, userId: 7 },
  chat: CHAT,
} as unknown as CloudChatAccess;

const accepted = (sessionId: string) => ({
  sessionId,
  replayed: false,
  turn: { turnId: `turn-${sessionId}` },
  message: { id: `message-${sessionId}`, createdAt: 0 },
});

beforeEach(() => {
  mockEvents.length = 0;
  mockFenced.clear();
  mockContinue.mockReset();
  mockPost.mockReset();
  mockWithChatSendFence.mockReset();
  mockWithChatSendFence.mockImplementation(
    jest.requireActual('@/lib/cloud/cloud-chat-send-fence').withChatSendFence,
  );
  mockResolveDelivery.mockReset();
  mockResolveDelivery.mockResolvedValue({ activeDigest: null });
  mockMarkDeliveryUnknown.mockReset();
  mockClaimFence.mockReset();
  mockHeldClaims.clear();
  mockStoredBundle = { bundle: { version: 1, skills: [], fileTrees: [] } };
  mockFenceRow = undefined;
  mockHistory.clear();
  mockPagesRead.length = 0;
  mockSupersede.mockReset();
});

describe('the order a superseded send relies on (CAN-6856)', () => {
  it('commits the continue before posting the turn to the session it moved to', async () => {
    mockPost.mockImplementation(async (chat: OwnedChat) => {
      mockEvents.push(`post:${chat.coreAgentSessionId}`);
      if (chat.coreAgentSessionId === 'session-1')
        throw new CoreApiError(409, 'ended', 'AGENT_SESSION_ALREADY_TERMINAL');
      return accepted(chat.coreAgentSessionId);
    });
    let release!: () => void;
    mockContinue.mockImplementation(async () => {
      mockEvents.push('continue');
      // The lineage write is still running: nothing may post yet.
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      mockEvents.push('continued');
    });

    const sending = sendCloudConversationTurnForActor(ACTOR, {
      access: ACCESS,
      clientRequestId: COMMAND,
      content: 'Hello',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockEvents).toEqual(['check', 'post:session-1', 'continue']);
    release();
    await sending;

    expect(mockEvents).toEqual([
      'check',
      'post:session-1',
      'continue',
      'continued',
      'post:session-2',
    ]);
  });

  it('refuses a superseded send before any work, so it never posts or continues', async () => {
    mockFenced.add(COMMAND);

    await expect(
      sendCloudConversationTurnForActor(ACTOR, {
        access: ACCESS,
        clientRequestId: COMMAND,
        content: 'Hello',
      }),
    ).rejects.toBeInstanceOf(ChatSendSupersededError);
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockContinue).not.toHaveBeenCalled();
  });

  it("gives the turn's command to the send fence, which checks it before each Core post", async () => {
    const stop = new Error('stopped at the send fence');
    mockWithChatSendFence.mockRejectedValue(stop);

    await expect(
      postTurn(
        CHAT,
        { text: 'Hello', clientRequestId: COMMAND },
        { postMessage: async () => ({}) as never },
      ),
    ).rejects.toBe(stop);
    expect(mockWithChatSendFence).toHaveBeenCalledWith(
      CHAT.chatId,
      expect.any(Function),
      undefined,
      { commandId: COMMAND },
    );
  });

  it.each([
    ['the send fence', () => undefined],
    [
      'Agentic Core',
      () => {
        throw new CoreApiError(409, 'fenced', 'CONVERSATION_COMMAND_FENCED');
      },
    ],
  ])(
    'gives back a staged capability bundle when %s refuses the superseded send',
    async (by, core) => {
      // The fence refuses it before Core; Core refuses it when only Core's
      // fence holds.
      if (by === 'the send fence') mockFenced.add(COMMAND);
      const staged = {
        ...CHAT,
        pendingCapabilityBundleDigest: 'digest-1',
        syncedCapabilityBundleDigest: 'digest-1',
        capabilityBundleStateVersion: 1,
        resolveModelLibraryAccess: async () => 'unlocked',
      } as unknown as OwnedChat;
      let posted = false;

      const refused = await postTurn(
        staged,
        { text: 'Hello', clientRequestId: COMMAND },
        {
          postMessage: async () => {
            posted = true;
            return core() as never;
          },
        },
      ).catch((error: unknown) => error);

      // The send fence answers both: Core's refusal of a command whose
      // supersede hasn't settled is only pending.
      expect(refused).toBeInstanceOf(
        by === 'the send fence'
          ? ChatSendSupersededError
          : ChatSendSupersedePendingError,
      );
      expect(posted).toBe(by !== 'the send fence');
      // Not accepted, so the bundle stays deliverable to the next send,
      // never parked as acceptance-unknown.
      expect(mockResolveDelivery).toHaveBeenCalledWith(
        'lease-1',
        'digest-1',
        'not-accepted',
      );
      expect(mockMarkDeliveryUnknown).not.toHaveBeenCalled();
    },
  );
});

describe("a scheduled run's post runs on the bundle it reconciled (CAN-10104)", () => {
  const ready = {
    ...CHAT,
    activeCapabilityBundleDigest: 'digest-run',
    pendingCapabilityBundleDigest: null,
    retryCapabilityBundleDigest: null,
    capabilityBundleStateVersion: 3,
    resolveModelLibraryAccess: async () => 'unlocked',
  } as unknown as OwnedChat;
  const post = (chat: OwnedChat) =>
    postTurn(
      chat,
      { text: 'Hello', clientRequestId: COMMAND },
      {
        holdCapabilityState: true,
        postMessage: async () => {
          mockEvents.push('post');
          return accepted('session-1') as never;
        },
      },
    );

  it('holds a fence at the state it read through the post when it hands no bundle', async () => {
    mockClaimFence.mockImplementation(async () => {
      mockEvents.push('fence');
      return { leaseId: 'fence-1' };
    });
    await post(ready).catch(() => undefined);
    expect(mockClaimFence).toHaveBeenCalledWith(CHAT.chatId, 'digest-run', 3);
    expect(mockEvents).toEqual(['fence', 'check', 'post', 'release:fence-1']);
  });

  it('posts nothing once another handoff holds the chat or it moved', async () => {
    mockClaimFence.mockResolvedValue(null);
    await expect(post(ready)).rejects.toBeInstanceOf(
      CloudCapabilityDeliveryBusyError,
    );
    expect(mockEvents).not.toContain('post');
  });

  // The chat's one fence row, as the lease table holds it: a claim is refused
  // while another is held, and a release frees only the claim it names.
  const fenceRow = (): void => {
    let claims = 0;
    mockClaimFence.mockImplementation(async () => {
      if (mockHeldClaims.size > 0) return null;
      claims += 1;
      const leaseId = `fence-${claims}`;
      mockHeldClaims.add(leaseId);
      mockEvents.push(`fence:${leaseId}`);
      return { leaseId };
    });
  };
  const refusedThenPosted = (refusal: unknown) => {
    let calls = 0;
    return (chat: OwnedChat) =>
      postTurn(
        chat,
        { text: 'Hello', clientRequestId: COMMAND },
        {
          holdCapabilityState: true,
          postMessage: async () => {
            calls += 1;
            mockEvents.push(`post:${calls}`);
            if (calls === 1) throw refusal;
            return accepted('session-1') as never;
          },
        },
      );
  };

  it.each([
    [
      'an ended session',
      new CoreApiError(409, 'ended', 'AGENT_SESSION_ALREADY_TERMINAL'),
    ],
    ['a reused key', new CoreApiError(409, 'key', 'IDEMPOTENCY_KEY_CONFLICT')],
    [
      'a reused key (legacy code)',
      new CoreApiError(409, 'key', 'IDEMPOTENCY_CONFLICT'),
    ],
    [
      "Core's command fence",
      new CoreApiError(409, 'fenced', 'CONVERSATION_COMMAND_FENCED'),
    ],
    ['a superseded send', new ChatSendSupersededError(COMMAND)],
    ['a send being superseded', new ChatSendSupersedePendingError(COMMAND)],
    ['an archived chat', new ChatSendArchivedError()],
    ['a chat being archived', new ChatSendHeldError()],
  ])(
    'gives its fence back when Core refused it for %s, so the re-post is fenced again',
    async (_name, refusal) => {
      fenceRow();
      const post = refusedThenPosted(refusal);
      // The send fence answers Core's fenced refusal as its own.
      await expect(post(ready)).rejects.toBeInstanceOf(Error);
      expect(mockEvents).toContain('release:fence-1');
      expect(mockHeldClaims.size).toBe(0);

      await post(ready);
      expect(mockEvents).toContain('fence:fence-2');
      expect(mockEvents.at(-1)).toBe('release:fence-2');
      expect(mockHeldClaims.size).toBe(0);
    },
  );

  it.each([
    [
      'a timeout',
      new CoreApiError(504, 'agentic-core message handoff timed out'),
    ],
    ['a server error', new CoreApiError(502, 'bad gateway')],
    ['a transport failure', new Error('socket hang up')],
    ['another conflict', new CoreApiError(409, 'conflict', 'SOMETHING_ELSE')],
  ])(
    'keeps its fence when Core may still take a post after %s',
    async (_name, failure) => {
      fenceRow();
      const post = refusedThenPosted(failure);
      await expect(post(ready)).rejects.toBe(failure);
      expect(mockEvents).not.toContain('release:fence-1');
      expect([...mockHeldClaims]).toEqual(['fence-1']);
      await expect(post(ready)).rejects.toBeInstanceOf(
        CloudCapabilityDeliveryBusyError,
      );
      expect(mockEvents).not.toContain('post:2');
    },
  );

  it('refuses a staged bundle it cannot load instead of posting without one', async () => {
    mockStoredBundle = null;
    const staged = {
      ...ready,
      pendingCapabilityBundleDigest: 'digest-staged',
      syncedCapabilityBundleDigest: 'digest-staged',
    } as unknown as OwnedChat;
    await expect(post(staged)).rejects.toBeInstanceOf(
      CloudCapabilityDeliveryBusyError,
    );
    expect(mockEvents).toEqual(['release:lease-1']);
    expect(mockClaimFence).not.toHaveBeenCalled();
  });
});

describe('settling a half-fenced send (CAN-6880)', () => {
  // A supersede fenced the chat's current session in Core, then failed on an
  // older one or found the send applied there, and lifted the chat's fence.
  const FENCED = { ...CHAT, coreAgentSessionId: 'session-3' } as OwnedChat;
  const FENCED_ACCESS = { ...ACCESS, chat: FENCED } as CloudChatAccess;
  /** A full page of other sends. */
  const page = (key: string) =>
    Array.from({ length: 100 }, (_, at) => ({
      clientRequestId: `other-${key}-${at}`,
      text: 'other',
    }));
  /** A Core post the fence refuses, made through the real send fence. */
  const fencedPost =
    (beforeRefusal: () => void = () => undefined) =>
    (chat: OwnedChat) =>
      withChatSendFence(
        chat.chatId,
        (sendRequest) =>
          sendRequest(async () => {
            beforeRefusal();
            throw new CoreApiError(
              409,
              'fenced',
              'CONVERSATION_COMMAND_FENCED',
            );
          }),
        undefined,
        { commandId: COMMAND },
      );
  const applied = (sessionId: string) => ({
    outcome: 'applied',
    sessionId,
    turnId: 'turn',
    messageId: 'message',
  });
  /** A sent file: its hash names it, and its name, type and size follow. */
  const sentFile = (hash: string, size = 10, name = `${hash}.txt`) => ({
    attachmentId: `sent-${hash}`,
    contentSha256: hash,
    filename: name,
    mediaType: 'text/plain',
    size,
  });
  const send = (
    content = 'Hello',
    files?: Array<ReturnType<typeof sentFile>>,
  ) =>
    sendCloudConversationTurnForActor(ACTOR, {
      access: FENCED_ACCESS,
      clientRequestId: COMMAND,
      content,
      ...(files === undefined ? {} : { cloudAttachments: files }),
    });

  beforeEach(() => {
    // Core's fence on the current session refuses every post of the command,
    // inside the send fence that postTurn wraps each Core post in.
    mockPost.mockImplementation(fencedPost());
  });

  it('replays the turn the session supersede found applied, however long ago the chat left it', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    mockHistory.set('session-1', [
      page('a'),
      [{ clientRequestId: COMMAND, text: 'Hello' }, ...page('b').slice(1)],
    ]);

    const sent = await send();

    expect(sent).toMatchObject({
      replayed: true,
      sessionId: 'session-3',
      acceptedStateVersion: '0',
      turn: { turnId: 'turn-session-1-1-0', clientRequestId: COMMAND },
    });
    expect(mockSupersede).toHaveBeenCalledWith({
      chatExternalId: FENCED.chatId,
      accountId: FENCED.accountId,
      commandId: COMMAND,
    });
    // Only the session supersede named was read.
    expect(new Set(mockPagesRead.map((read) => read.split('#')[0]))).toEqual(
      new Set(['session-1']),
    );
  });

  it('refuses for good, never replaying, when the command was accepted for other content', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    mockHistory.set('session-1', [
      [{ clientRequestId: COMMAND, text: 'Other' }],
    ]);

    await expect(send()).rejects.toBeInstanceOf(ChatSendSupersededError);
  });

  it('refuses for good once supersede settles, reading no history however long the lineage', async () => {
    mockSupersede.mockResolvedValue({ outcome: 'superseded' });

    await expect(send()).rejects.toBeInstanceOf(ChatSendSupersededError);
    expect(mockPagesRead).toEqual([]);
  });

  it('replays when the text and the files match, though the files were copied under new ids', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    mockHistory.set('session-1', [
      [
        {
          clientRequestId: COMMAND,
          text: 'Hello',
          files: ['hash-b', 'hash-a'],
        },
      ],
    ]);

    await expect(
      send('Hello', [sentFile('hash-a'), sentFile('hash-b')]),
    ).resolves.toMatchObject({
      replayed: true,
      turn: { turnId: 'turn-session-1-0-0' },
    });
  });

  it('refuses for good, never replaying, the same text with a swapped attachment', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    mockHistory.set('session-1', [
      [{ clientRequestId: COMMAND, text: 'Hello', files: ['hash-a'] }],
    ]);

    await expect(send('Hello', [sentFile('hash-b')])).rejects.toBeInstanceOf(
      ChatSendSupersededError,
    );
  });

  it('refuses for good the same text with a different number of files', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    mockHistory.set('session-1', [
      [{ clientRequestId: COMMAND, text: 'Hello' }],
    ]);

    await expect(send('Hello', [sentFile('hash-a')])).rejects.toBeInstanceOf(
      ChatSendSupersededError,
    );
  });

  it('matches a stored file without a hash by its name, type and size', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    const stored = { name: 'hash-a.txt', mediaType: 'text/plain', size: 10 };
    mockHistory.set('session-1', [
      [{ clientRequestId: COMMAND, text: 'Hello', files: [stored] }],
    ]);

    await expect(send('Hello', [sentFile('hash-a')])).resolves.toMatchObject({
      replayed: true,
    });
    await expect(
      send('Hello', [sentFile('hash-a', 11)]),
    ).rejects.toBeInstanceOf(ChatSendSupersededError);
  });

  it('pairs mixed fingerprints whatever order the files are resent in', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    // One stored file kept only its name, type and size, which both sent
    // files share; the other kept its hash, which only one of them has.
    const details = { name: 'same.txt', mediaType: 'text/plain', size: 10 };
    mockHistory.set('session-1', [
      [{ clientRequestId: COMMAND, text: 'Hello', files: [details, 'hash-b'] }],
    ]);
    const a = sentFile('hash-a', 10, 'same.txt');
    const b = sentFile('hash-b', 10, 'same.txt');

    await expect(send('Hello', [b, a])).resolves.toMatchObject({
      replayed: true,
    });
    await expect(send('Hello', [a, b])).resolves.toMatchObject({
      replayed: true,
    });
  });

  it('falls back to the file count where the stored turn kept no fingerprint', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    mockHistory.set('session-1', [
      [{ clientRequestId: COMMAND, text: 'Hello', files: [null] }],
    ]);

    await expect(send('Hello', [sentFile('hash-a')])).resolves.toMatchObject({
      replayed: true,
    });
    await expect(
      send('Hello', [sentFile('hash-a'), sentFile('hash-b')]),
    ).rejects.toBeInstanceOf(ChatSendSupersededError);
  });

  it.each([
    ['fails', () => Promise.reject(new CoreApiError(503, 'unavailable'))],
    [
      'cannot fence',
      () => Promise.resolve({ outcome: 'unavailable', sessionId: 'session-1' }),
    ],
    ['finds the chat gone', () => Promise.resolve(null)],
    [
      "reports it applied where the session's history shows no turn",
      () => Promise.resolve(applied('session-2')),
    ],
  ])(
    'tells the send to retry, never refusing it for good, when supersede %s',
    async (_how, outcome) => {
      mockSupersede.mockImplementation(outcome);

      const refused = await send().catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ChatSendSupersedePendingError);
      expect(refused).not.toBeInstanceOf(ChatSendSupersededError);
    },
  );

  it('retries an applied command older than its page budget, writing nothing, and does the same bounded work on the next attempt', async () => {
    mockSupersede.mockResolvedValue(applied('session-1'));
    // Newest page first; the command was accepted 30 pages back.
    const history = Array.from({ length: 40 }, (_, at) => page(String(at)));
    history[30] = [{ clientRequestId: COMMAND, text: 'Hello' }];
    mockHistory.set('session-1', history);
    const newestFirst = Array.from(
      { length: FENCED_COMMAND_READ.pages },
      (_, at) => `session-1#${at}`,
    );

    for (const attempt of [1, 2]) {
      const refused = await send().catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ChatSendSupersedePendingError);
      expect(refused).not.toBeInstanceOf(ChatSendSupersededError);
      // Supersede again, then the same bounded read, newest page first.
      expect(mockSupersede).toHaveBeenCalledTimes(attempt);
      expect(mockPagesRead.slice(-FENCED_COMMAND_READ.pages)).toEqual(
        newestFirst,
      );
      expect(mockPagesRead).toHaveLength(attempt * FENCED_COMMAND_READ.pages);
    }
    // The send wrote no fence of its own: the chat's fence still reads none.
    expect(mockFenceRow).toBeUndefined();
  });

  it('leaves a send that meets a running supersede to retry, settling nothing itself', async () => {
    // The send passed its fence check; a supersede of it began before Core
    // refused it, so the chat's fence is pending: that supersede settles it.
    mockPost.mockImplementation(
      fencedPost(() => {
        mockFenceRow = { settled: false, pending: true };
      }),
    );

    const refused = await send().catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ChatSendSupersedePendingError);
    expect(refused).not.toBeInstanceOf(ChatSendCommandFencedError);
    expect(mockPagesRead).toEqual([]);
    expect(mockSupersede).not.toHaveBeenCalled();
  });
});

describe('the history read budget (CAN-6880)', () => {
  it('never returns a page that answers after its deadline', async () => {
    const budget = new HistoryReadBudget(20, Date.now() + 20);

    await expect(
      budget.readPage(
        () => new Promise((resolve) => setTimeout(() => resolve('late'), 60)),
      ),
    ).rejects.toBeInstanceOf(HistoryReadExhaustedError);
  });

  it('aborts a request still running at its deadline', async () => {
    const budget = new HistoryReadBudget(20, Date.now() + 20);
    let aborted = false;

    await expect(
      budget.readPage(
        (signal) =>
          new Promise((_, reject) =>
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            }),
          ),
      ),
    ).rejects.toBeInstanceOf(HistoryReadExhaustedError);
    expect(aborted).toBe(true);
  });

  it('stops at its pages, and passes a request error through', async () => {
    const budget = new HistoryReadBudget(1, Date.now() + 10_000);
    const failure = new Error('core unavailable');

    await expect(budget.readPage(() => Promise.reject(failure))).rejects.toBe(
      failure,
    );
    await expect(budget.readPage(async () => 'page')).rejects.toBeInstanceOf(
      HistoryReadExhaustedError,
    );
  });
});

test.each(['initial', 'retry', 'missing'])(
  'delivery attempt %s controls owner provenance without changing send',
  async (attempt) => {
    const receipt = parseConversationAcceptedTurn({
      protocolVersion: 2,
      sessionId: 'session-1',
      replayed: false,
      acceptedStateVersion: '1',
      turn: {
        turnId: 'turn-1',
        revision: 1,
        queueOrder: '1',
        clientRequestId: COMMAND,
        userMessageId: 'message-1',
        inferenceRunId: null,
        assistantMessageId: null,
        status: 'QUEUED',
      },
      message: {
        id: 'message-1',
        seq: 1,
        role: 'USER',
        content: 'Hello',
        clientRequestId: COMMAND,
        createdAt: '2026-11-24T00:00:00.000Z',
        updatedAt: '2026-11-24T00:00:00.000Z',
        turnId: 'turn-1',
      },
    });
    mockProvenanceWrite.mockResolvedValue({ count: 1 });
    mockPost.mockResolvedValue(receipt);
    const person = webCoreTestSession(7);
    const owner: CloudChatActor = {
      kind: 'session',
      user: person.user,
      personAuthenticated: true,
      request: new Request(person.request, {
        headers:
          attempt === 'missing'
            ? {}
            : { 'X-Cloud-Turn-Delivery-Attempt': attempt },
      }),
      client: { surface: 'WEB', surfaceSource: 'HEADER', clientVersion: null },
    };
    const result = await sendCloudConversationTurnForActor(owner, {
      access: ACCESS,
      clientRequestId: COMMAND,
      content: 'Hello',
    });
    expect(result).toMatchObject(receipt);
    expect(mockPost).toHaveBeenCalledTimes(1);
    if (attempt !== 'initial') {
      expect(mockProvenanceWrite).not.toHaveBeenCalled();
      return;
    }
    expect(mockProvenanceWrite).toHaveBeenCalledWith({
      data: {
        cloudChatId: 1,
        coreSessionId: 'session-1',
        coreTurnId: 'turn-1',
        coreTurnRevision: 1,
        coreMessageId: 'message-1',
        clientRequestId: COMMAND,
        actorUserId: 7,
        // Core's acceptedStateVersion from the receipt, as an exact BIGINT.
        coreAcceptedStateVersion: BigInt(1),
      },
      skipDuplicates: true,
    });
  },
);

it('allows the cloud send delivery marker through split-backend preflight', () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    BACKEND_API_URL_PREFIX_ENABLED: 'true',
    BACKEND_API_URL_PREFIX: 'https://backend.example/agent',
    BETTER_AUTH_URL: 'https://chat.example',
  });
  const requestedHeaders = [
    'authorization',
    'content-type',
    CLOUD_TURN_DELIVERY_ATTEMPT_HEADER.toLowerCase(),
  ];
  const response = handleBackendApiRequest(
    new NextRequest('https://backend.example/api/cloud/chats/chat/turns', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://chat.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': requestedHeaders.join(','),
      },
    }),
  );
  expect(response?.status).toBe(204);
  expect(response?.headers.get('Access-Control-Allow-Origin')).toBe(
    'https://chat.example',
  );
  expect(response?.headers.get('Access-Control-Allow-Credentials')).toBe(
    'true',
  );
  expect(
    response?.headers.get('Access-Control-Allow-Methods')?.split(','),
  ).toContain('POST');
  expect(
    response?.headers
      .get('Access-Control-Allow-Headers')
      ?.toLowerCase()
      .split(','),
  ).toEqual(expect.arrayContaining(requestedHeaders));
});
