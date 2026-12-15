const MOCK_CHAT = '00000000-0000-4000-8000-0000000000c1';
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async () => ({
        taskChatExternalId: null,
        createdAt: new Date(0),
      }),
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
      coreAgentSessionId: 'session-1',
      protocolVersion: 2,
      title: 'Chat',
      modelDefinitionId: null,
    },
  }),
}));
const mockSwap = jest.fn();
jest.mock('@/lib/capabilities/capability-hot-swap-service', () => ({
  ...jest.requireActual('@/lib/capabilities/capability-hot-swap-service'),
  hotSwapChatCapabilities: (...args: unknown[]) => mockSwap(...args),
}));
jest.mock('@/lib/capabilities/cloud-chat-capability-request', () => ({
  adoptOwnerRequestCatalogBrand: async (chat: unknown) => chat,
  resolveOwnChatCapabilityProducerContext: async () => ({}),
}));

import { CORE_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { WEB_CORE_CHAT_HANDLERS } from '../chat';
import { outcome, webCoreTestSession } from './outcome';

const session = webCoreTestSession(1);
const SELECTIONS = { pluginRefs: [{ marketplaceId: 'm', pluginName: 'p' }] };

function patch(
  pluginSelections: unknown,
  revision: 2 | null = 2,
  basedOnDefaultsRevision?: string,
) {
  const operation = WEB_CORE_CHAT_HANDLERS['core.chat.update'];
  if (!operation) throw new Error('core.chat.update is not registered');
  return outcome(
    operation.handle({
      session,
      params: {
        projectId: '00000000-0000-4000-8000-0000000000a1',
        worktreeId: MOCK_CHAT,
        commandId: 'save-1',
        ...(revision === null ? {} : { revision }),
        action: {
          type: 'chat.patch_tab_settings',
          tabId: MOCK_CHAT,
          patch: { pluginSelections },
          ...(basedOnDefaultsRevision === undefined
            ? {}
            : { basedOnDefaultsRevision }),
        },
        _meta: { idempotencyKey: 'save-1' },
      },
    }),
  );
}

const STAGED = {
  kind: 'staged',
  staged: {
    outcome: 'staged',
    capabilityBundleStateVersion: 12,
    capabilityBundles: {
      activeBundle: { version: 1, digest: 'sha256:active' },
      pendingBundle: { version: 1, digest: 'sha256:pending' },
    },
  },
  details: {
    selections: SELECTIONS,
    warnings: ['one skill is too large'],
    unavailable: [{ reason: 'removed', ref: { kind: 'plugin' } }],
  },
  inheritedSelections: { collectionIds: ['c-1'] },
  pruned: [{ kind: 'plugin', name: 'gone' }],
};

/** What PUT /cloud/chats/:id/capabilities answers for STAGED (hotSwapAnswer). */
const PUT_ANSWER = {
  capabilityBundles: STAGED.staged.capabilityBundles,
  capabilityBundleStateVersion: 12,
  outcome: 'staged',
  capabilitySelections: SELECTIONS,
  inheritedCapabilitySelections: { collectionIds: ['c-1'] },
  capabilityUnavailable: STAGED.details.unavailable,
  capabilityPruned: STAGED.pruned,
  warnings: ['one skill is too large'],
};

beforeEach(() => jest.clearAllMocks());

describe('plugin selections answer their capability state on core.chat.update (CAN-6092)', () => {
  it('answers the staged state exactly as PUT /cloud/chats/:id/capabilities does', async () => {
    mockSwap.mockResolvedValue(STAGED);
    const answer = await patch(SELECTIONS);
    expect(answer).toEqual({
      ok: true,
      result: {
        commandId: 'save-1',
        revision: 0,
        outcome: 'applied',
        entityId: MOCK_CHAT,
        // The PUT's own fields, so the browser adopts it as it adopts the PUT.
        capabilities: PUT_ANSWER,
      },
    });
    if (!answer.ok) throw new Error('refused');
    // Declared on update's own result, not left to the catchall.
    expect(
      CORE_INSTRUCTION_DEFINITIONS['core.chat.update'].result.parse(
        answer.result,
      ),
    ).toEqual(answer.result);
  });

  it('answers a pruning list beyond the 32 KiB JSON detail bound, as the PUT does', async () => {
    // About 170 marketplace refs prune to more than 32,768 characters.
    const pruned = Array.from({ length: 400 }, (_, index) => ({
      kind: 'plugin',
      marketplaceId: `marketplace-${index}`,
      pluginName: `a-plugin-with-a-long-name-${index}`,
      reason: 'removed',
    }));
    expect(JSON.stringify(pruned).length).toBeGreaterThan(32_768);
    mockSwap.mockResolvedValue({ ...STAGED, pruned });
    await expect(patch(SELECTIONS)).resolves.toMatchObject({
      ok: true,
      result: { capabilities: { capabilityPruned: pruned } },
    });
  });

  it('answers a caller without revision 2 the previous receipt exactly, after the same save', async () => {
    mockSwap.mockResolvedValue(STAGED);
    await expect(patch(SELECTIONS, null)).resolves.toEqual({
      ok: true,
      result: {
        commandId: 'save-1',
        revision: 0,
        outcome: 'applied',
        entityId: MOCK_CHAT,
      },
    });
    expect(mockSwap).toHaveBeenCalledTimes(1);
  });

  it('answers an unchanged empty selection with its state version', async () => {
    mockSwap.mockResolvedValue({
      kind: 'unchanged-empty',
      capabilityBundleStateVersion: 7,
      defaultsRevision: '3',
    });
    await expect(patch({})).resolves.toMatchObject({
      ok: true,
      result: {
        capabilities: {
          capabilityBundles: {},
          capabilityBundleStateVersion: 7,
          outcome: 'unchanged',
          // An empty selection still names its defaults (CAN-9977).
          capabilityDefaultsRevision: '3',
          warnings: [],
        },
      },
    });
  });

  it("answers the stamp of the defaults the staged selection used, on update's own result (CAN-9977)", async () => {
    mockSwap.mockResolvedValue({ ...STAGED, defaultsRevision: '4.1' });
    const answer = await patch(SELECTIONS, 2, '4.1');
    if (!answer.ok) throw new Error('refused');
    expect(answer.result).toMatchObject({
      capabilities: { ...PUT_ANSWER, capabilityDefaultsRevision: '4.1' },
    });
    expect(
      CORE_INSTRUCTION_DEFINITIONS['core.chat.update'].result.parse(
        answer.result,
      ),
    ).toEqual(answer.result);
  });

  it('hands the swap the defaults stamp the picker showed, and refuses a save over changed defaults with their code (CAN-9977)', async () => {
    mockSwap.mockResolvedValue({ kind: 'defaults-changed' });
    await expect(patch(SELECTIONS, 2, '4.1')).resolves.toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        code: 'core.chat.revisionConflict',
        details: { cloudCode: 'workspace_defaults_changed' },
      },
    });
    expect(mockSwap.mock.calls[0]?.[3]).toBe('4.1');
  });

  it('keeps refusing a lost version race as a revision conflict, with no state', async () => {
    mockSwap.mockResolvedValue({ kind: 'conflict', message: 'raced' });
    await expect(patch(SELECTIONS)).resolves.toMatchObject({
      ok: false,
      error: { kind: 'conflict', code: 'core.chat.revisionConflict' },
    });
  });
});
