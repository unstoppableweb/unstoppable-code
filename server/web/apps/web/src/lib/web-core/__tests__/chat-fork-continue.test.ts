const MOCK_CHAT = '00000000-0000-4000-8000-0000000000c1';
const MOCK_SOURCE = { session: 'session-ended' };
/** Branch fork rows already claimed, by external id (CAN-7007). */
const mockHeld = new Map<string, { provisioningState: string }>();
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async (args?: {
        where?: { externalId?: string };
      }): Promise<unknown> =>
        mockHeld.get(args?.where?.externalId ?? '') ?? {
          taskChatExternalId: null,
          createdAt: new Date(0),
        },
      findMany: async () => [],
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
      coreAgentSessionId: MOCK_SOURCE.session,
      protocolVersion: 2,
      title: 'Chat',
      modelDefinitionId: null,
    },
  }),
}));
jest.mock('@/lib/web-core/chat-feed', () => ({ head: async () => 3 }));
jest.mock('@/lib/feature-flags/cloud', () => ({
  ...jest.requireActual('@/lib/feature-flags/cloud'),
  resolveCloudSurface: async () => 'available',
}));
jest.mock('@/lib/session-user', () => ({
  ...jest.requireActual('@/lib/session-user'),
  getCurrentSessionUser: async () => ({ ok: true, user: { id: 1 } }),
}));
const mockContinue = jest.fn();
const mockBranch = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  continueCloudChat: (...args: unknown[]) => mockContinue(...args),
  forkCloudChat: (...args: unknown[]) => mockBranch(...args),
}));

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  branchForkExternalId,
  CloudContinuationReceiptConflictError,
  CloudTerminalSourceConflictError,
} from '@/lib/cloud/cloud-service';
import { CloudRepositoryError } from '@/lib/cloud/cloud-repository-errors';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { CloudBillingError } from '@/lib/cloud/cloud-billing';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { conversationProtocolMismatch } from '@/lib/cloud/cloud-service';
import { POST as restFork } from '@/app/api/cloud/chats/[chatId]/fork/route';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

const session = webCoreTestSession(1);
const CHAT = MOCK_CHAT;
const ENDED = 'session-ended';

function fork(
  action: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  const operation = WEB_CORE_CHAT_HANDLERS['core.chat.fork'];
  if (!operation) throw new Error('core.chat.fork is not registered');
  return outcome(
    operation.handle({
      session,
      params: {
        projectId: '00000000-0000-4000-8000-0000000000a1',
        worktreeId: CHAT,
        commandId: 'continue-1',
        action: {
          type: 'chat.fork_tab',
          sourceTabId: CHAT,
          targetTabId: CHAT,
          ...action,
        },
        _meta: { idempotencyKey: 'continue-1' },
        ...extra,
      },
    }),
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockHeld.clear();
  MOCK_SOURCE.session = ENDED;
  mockContinue.mockResolvedValue({ externalId: CHAT });
});

describe('fork in continue mode on core.chat.fork (CAN-6106)', () => {
  it('continues an ended chat in place, carrying fast mode to the new session', async () => {
    await expect(
      fork({
        cloneMode: 'in-place',
        sourceSdkSessionId: ENDED,
        fastMode: true,
      }),
    ).resolves.toEqual({
      ok: true,
      result: {
        commandId: 'continue-1',
        revision: 0,
        outcome: 'applied',
        entityId: CHAT,
      },
    });
    expect(mockContinue).toHaveBeenCalledWith(1, CHAT, ENDED, true);
    expect(mockBranch).not.toHaveBeenCalled();
  });

  it('leaves fast mode unset when the caller does not name it', async () => {
    await fork({ cloneMode: 'in-place', sourceSdkSessionId: ENDED });
    expect(mockContinue).toHaveBeenCalledWith(1, CHAT, ENDED, undefined);
  });

  it('answers already_applied for a chat that already moved off that session, through the service', async () => {
    MOCK_SOURCE.session = 'session-continued';
    await expect(
      fork({ cloneMode: 'in-place', sourceSdkSessionId: ENDED }),
    ).resolves.toMatchObject({
      ok: true,
      result: { outcome: 'already_applied', entityId: CHAT },
    });
    // The service answers a moved chat without forking (its own guard).
    expect(mockContinue).toHaveBeenCalledWith(1, CHAT, ENDED, undefined);
  });

  it.each([
    [
      'another target tab',
      {
        targetTabId: '00000000-0000-4000-8000-0000000000c2',
        sourceSdkSessionId: ENDED,
      },
    ],
    ['no expected session', {}],
  ])(
    'refuses an in-place fork with %s before any effect',
    async (_label, extra) => {
      await expect(
        fork({ cloneMode: 'in-place', ...extra }),
      ).resolves.toMatchObject({
        ok: false,
        error: { kind: 'invalid_argument' },
      });
      expect(mockContinue).not.toHaveBeenCalled();
      expect(mockBranch).not.toHaveBeenCalled();
    },
  );

  it('refuses fast mode outside an in-place fork', async () => {
    await expect(fork({ fastMode: true })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(mockContinue).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a pre-fix continuation receipt',
      new CloudContinuationReceiptConflictError(),
    ],
    ['a source that changed', new CloudTerminalSourceConflictError()],
    [
      "Core's conflict",
      new CoreApiError(409, 'Session changed.', 'AGENT_SESSION_CONFLICT'),
    ],
  ])('answers %s as a revision conflict', async (_label, error) => {
    mockContinue.mockRejectedValueOnce(error);
    await expect(
      fork({ cloneMode: 'in-place', sourceSdkSessionId: ENDED }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.chat.revisionConflict' },
    });
  });

  it('keeps a fork onto its own tab, without a clone mode, a replay', async () => {
    await expect(fork({})).resolves.toMatchObject({
      ok: true,
      result: { outcome: 'already_applied', entityId: CHAT },
    });
    expect(mockContinue).not.toHaveBeenCalled();
  });

  it("keeps the desktop's continuation clone unserved", async () => {
    await expect(
      fork({ cloneMode: 'continuation', sourceSdkSessionId: ENDED }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(mockContinue).not.toHaveBeenCalled();
  });
});

describe('a branch fork into a new task on core.chat.fork (CAN-7007)', () => {
  it('replays a lost reply under the same claim as the same fork: the service gets the same claim and source session, and the replay answers already_applied with the same chat (CAN-5541)', async () => {
    const claim = '00000000-0000-4000-8000-0000000000f1';
    const forked = '00000000-0000-4000-8000-0000000000f2';
    mockBranch.mockResolvedValue({ externalId: forked });
    // The first send claims the fork's row, and its reply is lost.
    await expect(fork({ targetTabId: claim })).resolves.toMatchObject({
      ok: true,
      result: { outcome: 'applied', entityId: forked },
    });
    // The user's Try again resends the claim; the row is settled by then.
    mockHeld.set(branchForkExternalId(CHAT, ENDED, claim), {
      provisioningState: 'READY',
    });
    await expect(fork({ targetTabId: claim })).resolves.toMatchObject({
      ok: true,
      result: { outcome: 'already_applied', entityId: forked },
    });
    expect(mockBranch).toHaveBeenCalledTimes(2);
    for (const call of mockBranch.mock.calls)
      expect(call.slice(0, 4)).toEqual([session.user.id, CHAT, ENDED, claim]);
    expect(mockContinue).not.toHaveBeenCalled();
  });

  it('refuses a claim that is not a UUID before reaching the service', async () => {
    await expect(fork({ targetTabId: 'not-a-claim' })).resolves.toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });
    expect(mockBranch).not.toHaveBeenCalled();
  });
});

describe("the REST fork's answer and source session on core.chat.fork (CAN-6924)", () => {
  const claim = '00000000-0000-4000-8000-0000000000f1';
  const forked = '00000000-0000-4000-8000-0000000000f2';
  // The service's summary as the route serializes it: unset fields dropped.
  const summary = (externalId: string) => ({
    externalId,
    title: 'Fork: Chat',
    fastMode: true,
    worktreeId: undefined,
  });

  it.each([
    [
      'an in-place continue',
      { cloneMode: 'in-place', sourceSdkSessionId: ENDED },
      CHAT,
    ],
    ['a branch fork', { targetTabId: claim }, forked],
  ])(
    'answers the chat at revision 2 for %s, as the route does',
    async (_label, action, entityId) => {
      mockContinue.mockResolvedValue(summary(CHAT));
      mockBranch.mockResolvedValue(summary(forked));
      await expect(fork(action, { revision: 2 })).resolves.toMatchObject({
        ok: true,
        result: {
          entityId,
          chat: { externalId: entityId, title: 'Fork: Chat', fastMode: true },
        },
      });
      // Revision 1 output stays as it was.
      const before = await fork(action);
      expect(before).toMatchObject({ ok: true });
      expect(before).not.toMatchObject({ result: { chat: expect.anything() } });
    },
  );

  it('forks the session the client saw, not the current one, as the route does', async () => {
    MOCK_SOURCE.session = 'session-now';
    mockBranch.mockResolvedValue({ externalId: forked });
    await expect(
      fork({ targetTabId: claim, sourceSdkSessionId: ENDED }),
    ).resolves.toMatchObject({ ok: true, result: { entityId: forked } });
    expect(mockBranch).toHaveBeenCalledTimes(1);
    expect(mockBranch.mock.calls[0]?.slice(0, 4)).toEqual([
      session.user.id,
      CHAT,
      ENDED,
      claim,
    ]);
  });

  it("refuses a session the service won't fork with the route's code", async () => {
    mockBranch.mockRejectedValueOnce(new CloudTerminalSourceConflictError());
    await expect(
      fork({ targetTabId: claim, sourceSdkSessionId: 'another-session' }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        code: 'core.chat.revisionConflict',
        details: { cloudCode: 'terminal_chat_state_changed' },
      },
    });
  });

  it.each([
    [
      'a worktree',
      new CloudWorktreeError('cloud-worktree-provisioning-in-progress'),
      'cloud-worktree-provisioning-in-progress',
    ],
    [
      'a repository',
      new CloudRepositoryError('cloud-repository-execution-unavailable'),
      'cloud-repository-execution-unavailable',
    ],
    [
      'a work owner',
      new WorkOwnerRefusedError({
        status: 'refused',
        code: 'work_owner_not_member',
        message: 'Not a member.',
      }),
      'work_owner_not_member',
    ],
  ])(
    "keeps %s refusal's route code, as the route answers it",
    async (_label, error, cloudCode) => {
      mockContinue.mockRejectedValueOnce(error);
      mockBranch.mockRejectedValueOnce(error);
      for (const action of [
        { cloneMode: 'in-place', sourceSdkSessionId: ENDED },
        { targetTabId: claim, sourceSdkSessionId: ENDED },
      ])
        await expect(fork(action)).resolves.toMatchObject({
          ok: false,
          error: { details: { cloudCode } },
        });
    },
  );

  it('answers what the REST fork answers for a refusal neither it nor its wrapper codes', async () => {
    const forks = [
      [{ cloneMode: 'in-place', sourceSdkSessionId: ENDED }, mockContinue],
      [{ targetTabId: claim, sourceSdkSessionId: ENDED }, mockBranch],
    ] as const;
    for (const [action, service] of forks) {
      // A missing chat: the route's uncoded 404, as before.
      service.mockRejectedValueOnce(new CloudNotFoundError('gone'));
      const missing = await fork(action);
      expect(missing).toMatchObject({
        ok: false,
        error: { kind: 'not_found' },
      });
      expect(missing).not.toMatchObject({
        error: { details: { cloudCode: expect.anything() } },
      });
      // Billing: the fork route and its wrapper map none, so it propagates.
      const billing = new CloudBillingError('No credits.');
      service.mockRejectedValueOnce(billing);
      await expect(fork(action)).rejects.toBe(billing);
    }
  });

  it.each([
    [
      new CloudContinuationReceiptConflictError(),
      'continuation_receipt_conflict',
    ],
    [new CloudTerminalSourceConflictError(), 'terminal_chat_state_changed'],
    [
      new CoreApiError(409, 'Session changed.', 'AGENT_SESSION_CONFLICT'),
      'terminal_chat_state_changed',
    ],
  ])(
    "names a continue's conflict %p as the route's %s",
    async (error, cloudCode) => {
      mockContinue.mockRejectedValueOnce(error);
      await expect(
        fork({ cloneMode: 'in-place', sourceSdkSessionId: ENDED }),
      ).resolves.toMatchObject({
        ok: false,
        error: { details: { cloudCode } },
      });
    },
  );
});

describe('a fork or continue of an older-format chat (CAN-6924)', () => {
  const claim = '00000000-0000-4000-8000-0000000000f1';
  const OLDER_FORMAT =
    'Conversation protocol v2 is not active for this session';
  it.each([
    [
      'continue',
      { cloneMode: 'in-place', sourceSdkSessionId: ENDED },
      mockContinue,
      {},
    ],
    [
      'branch',
      { targetTabId: claim, sourceSdkSessionId: ENDED },
      mockBranch,
      { externalId: claim },
    ],
  ] as const)(
    "answers the service's older-format refusal of a %s as the REST fork does, never as a changed chat",
    async (mode, action, service, body) => {
      const refusal = () =>
        conversationProtocolMismatch({ sessionId: ENDED, protocolVersion: 1 });
      service.mockRejectedValueOnce(refusal());
      const rest = await restFork(
        new Request(`http://localhost/api/cloud/chats/${CHAT}/fork`, {
          method: 'POST',
          body: JSON.stringify({
            mode,
            sourceAgentSessionId: ENDED,
            ...body,
          }),
        }),
        { params: Promise.resolve({ chatId: CHAT }) },
      );
      expect(rest.status).toBe(409);
      await expect(rest.json()).resolves.toEqual({ error: OLDER_FORMAT });
      service.mockRejectedValueOnce(refusal());
      const answer = await fork(action);
      expect(answer).toMatchObject({
        ok: false,
        error: { kind: 'failed_precondition', message: OLDER_FORMAT },
      });
      expect(answer).not.toMatchObject({
        error: { details: { cloudCode: expect.anything() } },
      });
    },
  );
});
