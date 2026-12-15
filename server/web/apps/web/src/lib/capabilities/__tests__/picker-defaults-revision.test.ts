// CAN-9977: a cloud chat's picker save names the stamp of the project
// defaults it showed. Every listing answer carries the stamp, a chat that
// selects nothing included. A save made against defaults that changed since
// is refused before anything is written, and the write itself is held to the
// defaults the save was split against, so a change landing mid-request
// refuses it too. The fake chat moves its revision with its defaults, as the
// workspace row does.
const WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
const CHAT = '00000000-0000-4000-8000-0000000000c1';
/** A project with no defaults yet, and one chat with no bundle. */
const mockListedWorkspace = {
  id: 1,
  externalId: WORKSPACE,
  accountId: 7,
  name: 'Project',
  description: null,
  color: null,
  executionKind: 'COWORK',
  temporary: false,
  ownerOrganizationId: null,
  ownerOrganization: null,
  defaultPluginSelections: null,
  defaultPluginSelectionsRevision: 0,
  defaultAgentInstructions: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  repositories: [],
  worktrees: [],
  _count: { chats: 0 },
  itemGroups: null,
  chats: [
    {
      externalId: CHAT,
      title: null,
      taskChatExternalId: null,
      modelDefinitionId: null,
      modelSelectionMode: 'MANUAL',
      thinkingLevel: null,
      fastMode: null,
      coreAgentSessionId: 'session-1',
      protocolVersion: 2,
      createdAt: new Date(0),
      activeCapabilityBundleDigest: null,
      pendingCapabilityBundleDigest: null,
      pluginSelectionOverrides: null,
      catalogBrand: null,
      cloudWorktree: null,
    },
  ],
};
const mockStage = jest.fn();
const mockRecord = jest.fn();
/** Chat rows by external id or id, as the fork reads and writes them. */
const mockFindChat = jest.fn();
const mockCreateChat = jest.fn();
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
    findUnique: (...args: unknown[]) => mockFindChat(...args),
    create: (...args: unknown[]) => mockCreateChat(...args),
  },
};
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudWorkspace: { findMany: async () => [mockListedWorkspace] },
    cloudChat: { findUnique: (...args: unknown[]) => mockFindChat(...args) },
    $transaction: async (work: (tx: typeof mockTx) => Promise<unknown>) =>
      work(mockTx),
  },
}));
jest.mock('@/lib/auth', () => ({}));
// A fork's Core session and provisioning bookkeeping (CAN-10037).
jest.mock('@/lib/agentic-core/core-facade', () => ({
  ...jest.requireActual('@/lib/agentic-core/core-facade'),
  getCoreFacade: () => ({
    getAgentSession: async (_account: string, id: string) => ({
      id,
      protocolVersion: 2,
    }),
    forkAgentSession: async () => ({ agentSessionId: 'session-fork' }),
  }),
}));
jest.mock('@/lib/cloud/cloud-work-owner', () => ({
  assertCloudWorkOwner: async () => undefined,
}));
jest.mock('@/lib/billing/model-library-access', () => ({
  createModelLibraryAccessResolver: () => async () => 'unlocked',
}));
jest.mock('@/lib/cloud/cloud-lifecycle-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-lifecycle-service'),
  beginCloudProvisioning: async () => 'provisioning-1',
  finalizeProvisionedChat: async () => ({ count: 1 }),
}));
jest.mock('@/lib/cloud/cloud-provisioning-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-provisioning-service'),
  recordCloudProvisioningSession: async () => undefined,
}));
jest.mock('@/lib/cloud/cloud-worktree-chat-continuation', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-worktree-chat-continuation'),
  continueStaleWorktreeChat: async (
    _user: number,
    _chat: string,
    source: unknown,
  ) => source,
}));
jest.mock('@/lib/cloud/cloud-workspace-realtime-publish', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-workspace-realtime-publish'),
  publishCloudChatCreated: async () => undefined,
}));
// The real listing projection; only the two capability-state writers fake.
jest.mock('@/lib/cloud/cloud-service', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-service'),
  stageChatCapabilityBundle: (...args: unknown[]) => mockStage(...args),
  recordChatPluginSelectionState: (...args: unknown[]) => mockRecord(...args),
}));
jest.mock('@/lib/capabilities/capability-bundle-producer', () => ({
  resolveCapabilityBundle: async () => ({
    digest: 'sha256:next',
    bundle: {
      version: 1,
      provenance: { catalogBrand: 'canopy', unavailable: [] },
    },
  }),
}));
jest.mock('@/lib/capabilities/capability-blob-sync', () => ({
  syncCapabilityBundleBlobs: async (_account: unknown, synced: unknown) =>
    synced,
}));
jest.mock('@/lib/capabilities/capability-bundle-service', () => ({
  capabilityDetailsForDigest: async () => undefined,
  getCapabilityBundleByDigest: async () => null,
  getCapabilityBundleDetailsByDigests: async () => new Map(),
  getCapabilityBundleProvenanceByDigest: async () => null,
  getOrCreateCapabilityBundle: async () => undefined,
}));
jest.mock('@/lib/capabilities/cloud-chat-capability-request', () => ({
  resolveChatOwnerCapabilityProducerContext: async () => null,
}));

import {
  CloudWorkspaceDefaultsConflictError,
  WORKSPACE_DEFAULTS_CONFLICT_CODES,
} from '@/lib/cloud/cloud-errors';
import {
  branchForkExternalId,
  forkCloudChat,
  listWorkspaces,
  type OwnedChat,
} from '@/lib/cloud/cloud-service';
import {
  hotSwapAnswer,
  hotSwapChatCapabilities,
} from '../capability-hot-swap-service';

const A = { serverId: 'linear', configId: 'acct-a' };
const B = { serverId: 'linear', configId: 'acct-b' };
const selections = (mcpServerRefs: (typeof A)[]) => ({
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs,
});

/** A chat whose project's defaults are `defaults` at `revision`. */
function chat(defaults: (typeof A)[], revision: number): OwnedChat {
  const owned: Partial<OwnedChat> = {
    chatId: CHAT,
    userId: 1,
    accountId: 'core-account-1',
    coreAgentSessionId: 'session-1',
    worktree: null,
    catalogBrand: 'canopy',
    workspaceOwnerOrganizationId: null,
    organizationDefaults: null,
    workspaceDefaultPluginSelections: selections(defaults),
    workspaceDefaultPluginSelectionsRevision: revision,
    workspaceDefaultAgentInstructions: null,
    pluginSelectionOverrides: {
      added: selections([]),
      removed: selections([]),
    },
    appliedDefaultsRevision: revision,
    activeCapabilityBundleDigest: 'sha256:active',
    pendingCapabilityBundleDigest: null,
  };
  return owned as OwnedChat;
}

const producer = async () => ({ brandExternalId: 'canopy' }) as never;

beforeEach(() => {
  jest.clearAllMocks();
  mockStage.mockResolvedValue({
    outcome: 'staged',
    capabilityBundleStateVersion: 2,
    capabilityBundles: {
      activeBundle: { version: 1, digest: 'sha256:active' },
      pendingBundle: { version: 1, digest: 'sha256:next' },
    },
  });
});

describe('a picker save names the defaults it showed (CAN-9977)', () => {
  it('is refused when a project with no defaults gains one while the picker is open', async () => {
    // The picker opens on the listed chat, which selects nothing.
    const [workspace] = await listWorkspaces(7);
    const listed = workspace?.chats.find((c) => c.externalId === CHAT);
    expect(listed?.capabilitySelections).toBeUndefined();
    const shown = listed?.capabilityDefaultsRevision;
    expect(shown).toBe('0');
    // An "All projects" fill gives the project B (revision 1) meanwhile.
    await expect(
      hotSwapChatCapabilities(chat([B], 1), selections([]), producer, shown),
    ).resolves.toEqual({ kind: 'defaults-changed' });
    expect(mockStage).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('is refused, writing nothing, when the defaults changed since the picker read them', async () => {
    // The picker showed defaults {A} at revision 1; B was added since.
    const result = await hotSwapChatCapabilities(
      chat([A, B], 2),
      selections([A]),
      producer,
      '1',
    );
    expect(result).toEqual({ kind: 'defaults-changed' });
    expect(mockStage).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('stages against the defaults it named, held to them at the write, and answers their stamp', async () => {
    const result = await hotSwapChatCapabilities(
      chat([A, B], 2),
      selections([A, B]),
      producer,
      '2',
    );
    expect(mockStage).toHaveBeenCalledTimes(1);
    const options = mockStage.mock.calls[0]?.[3];
    expect(options).toMatchObject({
      holdDefaultsRevision: true,
      selection: {
        appliedDefaultsRevision: 2,
        overrides: { removed: { mcpServerRefs: [] } },
      },
    });
    if (result.kind !== 'staged') throw new Error(result.kind);
    // The picker's next save names what this answer showed.
    expect(hotSwapAnswer(result).capabilityDefaultsRevision).toBe('2');
  });

  it('is refused when a defaults write lands between the read and the write', async () => {
    mockStage.mockRejectedValue(
      new CloudWorkspaceDefaultsConflictError(
        WORKSPACE_DEFAULTS_CONFLICT_CODES.changed,
      ),
    );
    await expect(
      hotSwapChatCapabilities(chat([A], 1), selections([A]), producer, '1'),
    ).resolves.toEqual({ kind: 'defaults-changed' });
  });

  it('keeps an older client on its former split, with no hold', async () => {
    await hotSwapChatCapabilities(chat([A, B], 2), selections([A]), producer);
    const options = mockStage.mock.calls[0]?.[3];
    expect(options.holdDefaultsRevision).toBeUndefined();
    expect(options.selection.overrides.removed.mcpServerRefs).toEqual([B]);
  });
});

describe("a freshly forked chat's picker names the defaults it showed (CAN-10037)", () => {
  const CLAIM = '00000000-0000-4000-8000-0000000000d1';
  const FORK = branchForkExternalId(CHAT, 'session-1', CLAIM);
  /** The source chat, in a project whose defaults are {A} at revision 1. */
  const sourceRow = {
    id: 1,
    workspaceId: 10,
    externalId: CHAT,
    coreAgentSessionId: 'session-1',
    protocolVersion: 2,
    title: 'Chat',
    titleGeneration: 0,
    modelDefinitionId: null,
    modelSelectionMode: 'MANUAL',
    thinkingLevel: null,
    fastMode: null,
    taskChatExternalId: null,
    activeCapabilityBundleDigest: null,
    pendingCapabilityBundleDigest: null,
    // Its own choices: none, so it follows the project's defaults.
    pluginSelectionOverrides: {
      added: selections([]),
      removed: selections([]),
    },
    appliedDefaultsRevision: 1,
    catalogBrandId: null,
    catalogBrand: null,
    capabilityBundleDeliveryLease: null,
    createdAt: new Date(0),
    archivedAt: null,
    purgedAt: null,
    provisioningState: 'READY',
    boundCoreSandboxId: null,
    cloudWorktree: null,
    workspace: {
      id: 10,
      externalId: WORKSPACE,
      archivedAt: null,
      purgedAt: null,
      executionKind: 'COWORK',
      coreSandboxId: null,
      ownerOrganization: null,
      ownerOrganizationId: null,
      defaultPluginSelections: selections([A]),
      defaultPluginSelectionsRevision: 1,
      defaultAgentInstructions: null,
      account: {
        userId: 7,
        coreContextAccountId: 'core-account-1',
        user: { isAnonymous: false, email: null, externalId: 'user-7' },
      },
    },
  };
  const forkRow = {
    ...sourceRow,
    id: 2,
    externalId: FORK,
    coreAgentSessionId: 'session-fork',
    title: 'Fork: Chat',
  };

  beforeEach(() => {
    let created = false;
    mockFindChat.mockImplementation(
      async ({ where }: { where: { id?: number; externalId?: string } }) =>
        where.externalId === CHAT || where.id === 1
          ? sourceRow
          : where.externalId === FORK || where.id === 2
            ? created
              ? forkRow
              : null
            : null,
    );
    mockCreateChat.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => {
        created = true;
        return { ...forkRow, ...data, id: 2, provisioningState: 'PENDING' };
      },
    );
  });

  it("answers the fork's selection and defaults stamp, so a save after the defaults change is refused", async () => {
    const forked = await forkCloudChat(7, CHAT, 'session-1', CLAIM);
    expect(mockCreateChat).toHaveBeenCalledTimes(1);
    // The fork's answer is filed as a new chat: the picker opens on it.
    expect(forked.externalId).toBe(FORK);
    expect(forked.capabilitySelections?.mcpServerRefs).toEqual([A]);
    const shown = forked.capabilityDefaultsRevision;
    expect(shown).toBe('1');
    // B joins the project defaults (revision 2) before the picker saves.
    await expect(
      hotSwapChatCapabilities(
        chat([A, B], 2),
        selections([A]),
        producer,
        shown,
      ),
    ).resolves.toEqual({ kind: 'defaults-changed' });
    expect(mockStage).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
