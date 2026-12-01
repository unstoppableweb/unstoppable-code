import { CANOPY_COMPATIBILITY_VERSION } from '@canopy/plugin-interop';
import { loadMarketplaceCatalog } from '../marketplace-catalog';

const sha = 'a'.repeat(64);
// Prod shape: a synced system plugin whose nullable harnessCompatibility column is null.
const row = {
  systemKey: 'claude-plugins-official',
  displayName: 'Claude plugins',
  pinnedRevision: 'rev1',
  plugins: [
    {
      pluginKey: 'demo',
      name: 'Demo',
      description: 'Demo plugin',
      tryNowPrompt: null,
      version: '1.0.0',
      categories: [],
      homepage: null,
      logoUrl: null,
      logoPath: null,
      authorName: null,
      readme: null,
      readmeTruncated: false,
      catalogProjection: null,
      harnessCompatibility: null,
      contentHash: sha,
      sourceUrl: null,
      license: null,
      memberInventory: {
        skills: [{ name: 's', description: 'd', path: 'skills/s' }],
        commands: [],
        agents: [],
        hooks: [],
        mcpServers: [],
        lspServers: [],
      },
      claudeTreeManifest: [
        { path: 'skills/s/SKILL.md', sha256: sha, size: 10 },
      ],
      codexProjectionManifest: [],
      capabilityMaterializerVersion: CANOPY_COMPATIBILITY_VERSION,
      updatedAt: new Date('2026-11-14T00:00:00Z'),
    },
  ],
};

const emptyCounts = {
  skill: 0,
  plugin: 0,
  pipeline: 0,
  agent: 0,
  blueprint: 0,
  automation: 0,
};
jest.mock('@/lib/prisma', () => ({
  prisma: { pluginMarketplace: { findMany: () => Promise.resolve([row]) } },
}));
jest.mock('@/lib/feature-flags/plugin-marketplaces', () => ({
  isCloudPluginMarketplacesEnabled: () => Promise.resolve(true),
}));
// Guests never reach the account lanes; stub them so the auth graph isn't loaded.
jest.mock('@/lib/plans/plan-web-session', () => ({
  getCanopyApiUserForWebSession: () => Promise.reject(new Error('guest only')),
}));
jest.mock('@/lib/account/onboarding-profile-service', () => ({
  getRecommendationProfile: () => Promise.resolve({ profileRoles: [] }),
}));
jest.mock('@/lib/saved-public-shares', () => ({
  listSavedPublicShares: () => Promise.resolve([]),
  listSavedPublicShareIds: () =>
    Promise.resolve({
      skillExternalIds: new Set(),
      pipelineExternalIds: new Set(),
    }),
}));
jest.mock('next/headers', () => ({
  headers: () => Promise.resolve(new Headers()),
}));
jest.mock('@/lib/curated-plugins/catalog-service', () => ({
  listActiveCuratedPlugins: () => Promise.resolve([]),
}));
jest.mock('@/lib/feature-flags/curated-plugins', () => ({
  isCuratedPluginCatalogEnabled: () => Promise.resolve(false),
}));
jest.mock('@/lib/curated-mcp/catalog-service', () => ({
  listActiveCuratedServers: () => Promise.resolve([]),
}));
jest.mock('@/lib/curated-automations/catalog-service', () => ({
  listCuratedAutomations: () =>
    Promise.resolve({ version: 1, data: [], nextCursor: null }),
}));
jest.mock('@/lib/curated-pipelines/catalog-service', () => ({
  listCuratedPipelines: () =>
    Promise.resolve({ version: 1, data: [], nextCursor: null }),
}));
jest.mock('@/lib/public-share-directory', () => ({
  ...jest.requireActual('@/lib/public-share-directory'),
  listPublicShareDirectory: () =>
    Promise.resolve({ items: [], counts: emptyCounts, hasNextPage: true }),
  listPublicCollectionShareDirectory: () =>
    Promise.resolve({ items: [], count: 0, hasNextPage: false }),
  getPublicShareAvailability: () =>
    Promise.resolve({ agents: true, projectTemplates: true }),
}));

// CAN-6807 added a nullable column; plugins synced before it made every
// /portal/plugins page throw "Marketplace view must contain only JSON values".
test('a synced plugin with no harness compatibility renders the catalog view', async () => {
  const view = await loadMarketplaceCatalog(
    { kind: 'guest' },
    'canopy',
    'marketplace',
  );
  expect(view.unavailableLanes).toEqual([]);
  const plugin = view.systemMarketplaces[0]?.plugins[0];
  expect(plugin?.name).toBe('Demo');
  expect(plugin && 'harnessCompatibility' in plugin).toBe(false);
  expect(Object.values(plugin ?? {})).not.toContain(undefined);
});
