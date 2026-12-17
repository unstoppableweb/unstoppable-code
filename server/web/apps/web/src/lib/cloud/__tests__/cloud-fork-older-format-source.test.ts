const SOURCE = '00000000-0000-4000-8000-0000000000c1';
const CLAIM = '00000000-0000-4000-8000-0000000000d1';
const SESSION = 'session-ended';

/** Anything past the source's protocol check that this test doesn't fake. */
class Reached extends Error {}

const mockSourceRow = {
  id: 1,
  workspaceId: 10,
  externalId: SOURCE,
  coreAgentSessionId: SESSION,
  protocolVersion: 1,
  title: 'Chat',
  modelDefinitionId: null,
  modelSelectionMode: 'MANUAL',
  thinkingLevel: null,
  fastMode: null,
  taskChatExternalId: null,
  activeCapabilityBundleDigest: null,
  pendingCapabilityBundleDigest: null,
  pluginSelectionOverrides: null,
  appliedDefaultsRevision: 0,
  catalogBrandId: null,
  createdAt: new Date(0),
  archivedAt: null,
  purgedAt: null,
  provisioningState: 'READY',
  boundCoreSandboxId: null,
  cloudWorktree: null,
  workspace: {
    externalId: '00000000-0000-4000-8000-0000000000a1',
    archivedAt: null,
    purgedAt: null,
    executionKind: 'COWORK',
    ownerOrganization: null,
    account: {
      userId: 7,
      coreContextAccountId: 'core-account-1',
      user: { isAnonymous: false, email: null, externalId: 'user-7' },
    },
  },
};
const mockTransaction = jest.fn();
/** The claim transaction's client: a live project and source, and the row it creates. */
const mockTx = {
  $queryRaw: async () => [],
  cloudWorkspace: {
    findUnique: async () => ({
      archivedAt: null,
      purgedAt: null,
      account: { userId: 7 },
    }),
  },
  cloudChat: {
    findUnique: async () => mockSourceRow,
    create: async ({ data }: { data: Record<string, unknown> }) => ({
      id: 2,
      ...data,
    }),
  },
};
/** A read the case replaces the source row with, as a concurrent delete leaves it. */
let mockReadRow: unknown = null;
jest.mock('@/lib/prisma', () => ({
  prisma: new Proxy(
    {
      cloudChat: {
        findUnique: async (args: { where: { externalId?: string } }) =>
          args.where.externalId === SOURCE
            ? (mockReadRow ?? mockSourceRow)
            : null,
      },
      $transaction: (...args: unknown[]) => mockTransaction(...args),
    },
    {
      get: (target, key) => {
        if (key in target) return Reflect.get(target, key);
        throw new Reached(`prisma.${String(key)}`);
      },
    },
  ),
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/cloud/cloud-work-owner', () => ({
  assertCloudWorkOwner: async () => undefined,
}));
jest.mock('@/lib/billing/model-library-access', () => ({
  createModelLibraryAccessResolver: () => async () => 'unlocked',
}));
jest.mock('@/lib/cloud/cloud-lifecycle-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-lifecycle-service'),
  beginCloudProvisioning: async () => 'provisioning-1',
}));
const mockRehome = jest.fn();
jest.mock('@/lib/cloud/cloud-worktree-chat-continuation', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-worktree-chat-continuation'),
  continueStaleWorktreeChat: (...args: unknown[]) => mockRehome(...args),
}));
const mockSessionProtocol: { version: 2 | undefined } = { version: undefined };
const mockForkAgentSession = jest.fn();
const mockSessionRead = jest.fn();
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => ({
    getAgentSession: (account: string, id: string) =>
      mockSessionRead(account, id),
    forkAgentSession: (...args: unknown[]) => mockForkAgentSession(...args),
  }),
}));

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { AgentPortError } from '@canopy/agent-actions';
import { cloudAgentBackend } from '@/lib/agent-actions/cloud-agent-backend';
import {
  continueCloudChat,
  forkCloudChat,
  getOwnedChat,
} from '../cloud-service';

const forks = [
  ['continue', () => continueCloudChat(7, SOURCE, SESSION)],
  ['branch', () => forkCloudChat(7, SOURCE, SESSION, CLAIM)],
] as const;

beforeEach(() => {
  jest.clearAllMocks();
  mockReadRow = null;
  mockSourceRow.protocolVersion = 1;
  mockSessionProtocol.version = undefined;
  mockTransaction.mockImplementation(
    async (work: (tx: typeof mockTx) => Promise<unknown>) => work(mockTx),
  );
  mockForkAgentSession.mockRejectedValue(new Reached('forked a Core session'));
  // Published Core omits the field for a persisted v1 session.
  mockSessionRead.mockImplementation(async (_account: string, id: string) => ({
    id,
    ...(mockSessionProtocol.version === undefined
      ? {}
      : { protocolVersion: mockSessionProtocol.version }),
  }));
  // A session on a retired sandbox is rehomed first; here it is current.
  mockRehome.mockImplementation(
    async (_user: number, _chat: string, source: unknown) => source,
  );
});

describe('a fork or continue of an older-format chat (CAN-6924)', () => {
  it.each(forks)(
    "refuses a %s of a v1 source with send's older-format refusal, before a rehome, a Core fork or a claimed row",
    async (_mode, run) => {
      const error: unknown = await run().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CoreApiError);
      expect(error).toMatchObject({
        status: 409,
        code: 'AGENT_CONVERSATION_PROTOCOL_MISMATCH',
        message: 'Conversation protocol v2 is not active for this session',
      });
      // A stale worktree session would be rehomed onto a new v1 session here.
      expect(mockRehome).not.toHaveBeenCalled();
      expect(mockForkAgentSession).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['continue', forks[0][1], { mode: 'continue' }],
    ['branch', forks[1][1], {}],
  ] as const)(
    'forks a %s of a v2 source as a v2 session',
    async (_mode, run, mode) => {
      mockSourceRow.protocolVersion = 2;
      mockSessionProtocol.version = 2;
      await expect(run()).rejects.toBeInstanceOf(Reached);
      expect(mockForkAgentSession).toHaveBeenCalledWith(
        'core-account-1',
        SESSION,
        expect.objectContaining({ ...mode, protocolVersion: 2 }),
        expect.any(String),
      );
    },
  );
});

describe('the agent fork action on an older-format chat (CAN-6924)', () => {
  const forkAsAgent = () =>
    cloudAgentBackend.forkChat(
      {
        user: { id: 7 },
        chat: { chatId: SOURCE, coreAgentSessionId: SESSION },
      } as never,
      {
        forkClaimId: CLAIM,
        lineage: { parentChatId: SOURCE, depth: 1 },
      } as never,
      () => undefined,
    );

  it('answers a v1 source as a final invalid_target with the notice title, not an unknown write', async () => {
    const error: unknown = await forkAsAgent().catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AgentPortError);
    expect(error).toMatchObject({
      code: 'invalid_target',
      retryable: false,
      message: "This chat uses an older format, so it can't continue",
    });
    expect(mockForkAgentSession).not.toHaveBeenCalled();
  });

  it('keeps another Core 409 an unknown outcome to retry', async () => {
    mockSourceRow.protocolVersion = 2;
    mockSessionRead.mockRejectedValueOnce(
      new CoreApiError(409, 'Session busy.', 'AGENT_SESSION_CONFLICT'),
    );
    await expect(forkAsAgent()).rejects.toMatchObject({
      code: 'surface_unavailable',
      retryable: true,
    });
  });
});

// CAN-10279: Prisma reads each included relation in its own query, outside a
// transaction, so a cascade delete between them leaves a required relation
// null. Such a chat is gone: its owner check reads it as not found.
describe('a source chat whose owner rows a concurrent delete removed (CAN-10279)', () => {
  const { workspace } = mockSourceRow;
  it.each([
    ['project', { ...mockSourceRow, workspace: null }],
    [
      'account',
      { ...mockSourceRow, workspace: { ...workspace, account: null } },
    ],
    [
      'user',
      {
        ...mockSourceRow,
        workspace: {
          ...workspace,
          account: { ...workspace.account, user: null },
        },
      },
    ],
  ])(
    'reads as not found, never a TypeError, when its %s is gone',
    async (_gone, row) => {
      mockReadRow = row;
      await expect(getOwnedChat(7, SOURCE)).resolves.toBeNull();
    },
  );
});
