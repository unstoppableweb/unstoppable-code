/**
 * CAN-6751: a cloud chat's bundle is pinned, so the pre-turn reconcile is
 * what brings a carried custom skill up to date. A skill that stays visible
 * but whose content moved since the bundle recorded it rebuilds the bundle
 * before the turn, so the turn runs on the skill's current SKILL.md. The
 * same content does not rebuild, and a skill the owner can no longer see is
 * still refused as content that left (REG-3042). A rebuild that cannot stage
 * leaves the turn on the owner's previous version, logged by id.
 */
const mockWarn = jest.fn();
jest.mock('@/lib/logger', () => ({
  loggerFor: () => ({
    warn: (...args: unknown[]) => mockWarn(...args),
    info: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));
const mockFindMany = jest.fn();
jest.mock('@/lib/prisma', () => ({
  prisma: {
    customSkill: { findMany: (args: unknown) => mockFindMany(args) },
  },
}));
const mockProvenance = jest.fn();
jest.mock('@/lib/capabilities/capability-bundle-service', () => ({
  getCapabilityBundleProvenanceByDigest: (digest: string) =>
    mockProvenance(digest),
}));
const mockSwap = jest.fn();
jest.mock('@/lib/capabilities/capability-hot-swap-service', () => ({
  swapChatCapabilities: (...args: unknown[]) => mockSwap(...args),
}));
const mockGetOwnedChat = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => ({
  getOwnedChat: (...args: unknown[]) => mockGetOwnedChat(...args),
  recordChatPluginSelectionState: jest.fn(),
  CloudCapabilityStateConflictError: class extends Error {},
}));
jest.mock('@/lib/mcp-connections/service', () => ({
  listConnectionStatuses: async () => [],
}));
jest.mock('@/lib/feature-flags/mcp-account-connections', () => ({
  isMcpAccountConnectionsEnabled: async () => false,
}));
jest.mock('@/lib/curated-mcp/catalog-service', () => ({
  missingCloudUsableCuratedMcpKeys: async () => new Set<string>(),
}));
jest.mock('@/lib/curated-plugins/catalog-keys-cache', () => ({
  missingCuratedCatalogKeys: async () => ({ skillKeys: [], pluginKeys: [] }),
}));
jest.mock('@/lib/shared-resources/shared-resource-auth', () => ({
  buildCloudWorkspaceCustomSkillVisibilityWhere: () => ({}),
}));
jest.mock('@/lib/plugin-marketplaces/marketplace-service', () => ({
  cloudWorkspaceMarketplaceVisibilityWhere: () => ({}),
}));

import type { CapabilityBundleProvenance } from '@canopy/protocol/capability-bundle';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import { CloudCapabilityReconcileError } from '../capability-reconcile-error';
import { reconcileChatCapabilitiesBeforeTurn } from '../capability-defaults-reconcile-service';

const SKILL = '0f2b6c1e-6b7a-4e1f-9a2d-3c4b5a6d7e8f';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const BRAND = 'canopy';

const chat = (digest: string): OwnedChat =>
  ({
    chatId: '00000000-0000-4000-8000-0000000000c1',
    userId: 7,
    catalogBrand: BRAND,
    activeCapabilityBundleDigest: digest,
    pendingCapabilityBundleDigest: null,
    capabilityDeliveryAcceptanceUnknown: false,
    capabilityBundleStateVersion: 3,
    workspaceDefaultPluginSelections: null,
    workspaceDefaultPluginSelectionsRevision: 0,
    appliedDefaultsRevision: 0,
    pluginSelectionOverrides: {
      added: {
        collectionIds: [],
        skillRefs: [{ sourceId: 'cloud-custom', skillName: SKILL }],
        pluginRefs: [],
      },
      removed: { collectionIds: [], skillRefs: [], pluginRefs: [] },
    },
    workspaceOwnerOrganizationId: null,
  }) as unknown as OwnedChat;

/** A bundle that carries the custom skill at the content it was built from. */
const carrying = (
  contentHash: string,
): { provenance: CapabilityBundleProvenance; warnings: string[] } => ({
  warnings: [],
  provenance: {
    collectionIds: [],
    skillRefs: [{ sourceId: 'cloud-custom', skillName: SKILL }],
    pluginRefs: [],
    mcpServerRefs: [],
    resolved: [{ kind: 'skill', ref: `cloud-custom/${SKILL}`, contentHash }],
    unavailable: [],
    catalogBrand: BRAND,
  } as unknown as CapabilityBundleProvenance,
});

const owner = async (): Promise<never> =>
  ({
    user: { id: 7 },
    brandExternalId: BRAND,
    ownerOrganizationId: null,
  }) as never;

beforeEach(() => {
  jest.clearAllMocks();
  mockSwap.mockResolvedValue({ kind: 'staged', pruned: [] });
  // After the swap, the chat runs the bundle the rebuild staged.
  mockGetOwnedChat.mockResolvedValue(chat('sha256:bundle-b'));
});

describe('a carried custom skill updated since the bundle was built (CAN-6751)', () => {
  it('rebuilds before the turn, so the turn runs on its current content', async () => {
    // The bundle was built from version A; the skill is now at B.
    mockProvenance.mockResolvedValue(carrying(HASH_A));
    mockFindMany.mockResolvedValue([
      { externalId: SKILL, contentHash: HASH_B },
    ]);
    const next = await reconcileChatCapabilitiesBeforeTurn(
      chat('sha256:bundle-a'),
      owner,
    );
    expect(mockSwap).toHaveBeenCalledTimes(1);
    expect(next.activeCapabilityBundleDigest).toBe('sha256:bundle-b');
  });

  it('leaves a bundle whose skills are unchanged as it is', async () => {
    mockProvenance.mockResolvedValue(carrying(HASH_B));
    mockFindMany.mockResolvedValue([
      { externalId: SKILL, contentHash: HASH_B },
    ]);
    const before = chat('sha256:bundle-b');
    await expect(
      reconcileChatCapabilitiesBeforeTurn(before, owner),
    ).resolves.toBe(before);
    expect(mockSwap).not.toHaveBeenCalled();
  });

  it('runs on the previous version when the rebuild cannot stage, and logs the skill by id', async () => {
    mockProvenance.mockResolvedValue(carrying(HASH_A));
    mockFindMany.mockResolvedValue([
      { externalId: SKILL, contentHash: HASH_B },
    ]);
    mockSwap.mockResolvedValue({ kind: 'producer-response' });
    const before = chat('sha256:bundle-a');
    await expect(
      reconcileChatCapabilitiesBeforeTurn(before, owner),
    ).resolves.toBe(before);
    expect(mockWarn).toHaveBeenCalledWith(
      'updated custom skill not rebuilt into the bundle',
      {
        chatExternalId: before.chatId,
        skillExternalIds: [SKILL],
        outcome: 'producer-response',
      },
    );
  });

  it('still refuses a turn whose skill the owner can no longer see, when no rebuild drops it', async () => {
    mockProvenance.mockResolvedValue(carrying(HASH_A));
    mockFindMany.mockResolvedValue([]);
    mockSwap.mockResolvedValue({ kind: 'producer-response' });
    await expect(
      reconcileChatCapabilitiesBeforeTurn(chat('sha256:bundle-a'), owner),
    ).rejects.toBeInstanceOf(CloudCapabilityReconcileError);
  });
});
