const MOCK_CHAT = '00000000-0000-4000-8000-0000000000c1';
const mockFindBatches = jest.fn();
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async () => ({
        taskChatExternalId: null,
        createdAt: new Date(0),
      }),
    },
    cloudChatFeedScope: { findFirst: async () => ({ revision: BigInt(3) }) },
    cloudChatFeedBatch: {
      findMany: (...args: unknown[]) => mockFindBatches(...args),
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
      chatId: MOCK_CHAT,
      workspaceId: '00000000-0000-4000-8000-0000000000a1',
      accountId: 'core-account-1',
      coreAgentSessionId: 'session-1',
      // A conversation v1 chat: Core has no queue for it.
      protocolVersion: 1,
      title: 'Chat',
      modelDefinitionId: null,
    },
  }),
}));
const mockGetSession = jest.fn();
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => ({
    getAgentSession: (...args: unknown[]) => mockGetSession(...args),
  }),
}));

import { CORE_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { listedWorkspaceOwnerWhere } from '@/lib/cloud/cloud-lifecycle-service';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { visibleTaskBatches } from '../chat-feed';
import { webCoreTestSession } from './outcome';

const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const scope = { workspaceId: PROJECT, worktreeId: MOCK_CHAT };

async function v1SnapshotStatus(session: {
  status: string;
  activeTurnId?: string;
}): Promise<unknown> {
  mockGetSession.mockResolvedValue(session);
  const operation = WEB_CORE_CHAT_HANDLERS['core.chat.snapshot.get'];
  if (!operation) throw new Error('core.chat.snapshot.get is not registered');
  const answer = await operation.handle({
    session: webCoreTestSession(1),
    params: { scope, chatId: MOCK_CHAT },
  });
  return CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'].result.parse(answer)
    .runtimeByChatId[MOCK_CHAT];
}

describe("a v1 chat's status on core.chat.snapshot.get (CAN-6106)", () => {
  // As REST's loadChatStatus reads it: live first, then Core's terminal
  // status, named as the v2 runtime names it.
  it.each([
    [{ status: 'RUNNING' }, 'streaming'],
    [{ status: 'COMPLETED', activeTurnId: 'turn-1' }, 'streaming'],
    [{ status: 'OPEN' }, 'idle'],
    [{ status: 'COMPLETED' }, 'completed'],
    [{ status: 'failed' }, 'failed'],
    [{ status: 'CANCELLED' }, 'cancelled'],
    [{ status: 'CANCELED' }, 'cancelled'],
    [{ status: 'TIMED_OUT' }, 'interrupted'],
    [{ status: 'STALE' }, 'interrupted'],
    [{ status: 'EXPIRED' }, 'interrupted'],
    [{ status: 'TERMINATED' }, 'interrupted'],
  ])('a Core session %o is %s', async (core, status) => {
    await expect(v1SnapshotStatus(core)).resolves.toEqual({
      status,
      queuedMessageIds: [],
    });
  });
});

describe("a git project's task events (CAN-6106)", () => {
  it('reads the batches of every project core.workspace.list lists, git ones included', async () => {
    mockFindBatches.mockResolvedValue([]);
    await visibleTaskBatches(1, PROJECT, { after: 0, exclude: [], limit: 5 });
    const [{ where }] = mockFindBatches.mock.calls[0] as [
      { where: { scope: { cloudChat: { workspace: unknown } } } },
    ];
    expect(where.scope.cloudChat.workspace).toEqual({
      externalId: PROJECT,
      archivedAt: null,
      purgedAt: null,
      account: { userId: 1 },
      ...listedWorkspaceOwnerWhere(1),
    });
  });
});
