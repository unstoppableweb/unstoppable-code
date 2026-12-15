import { CANOPY_COMPATIBILITY_VERSION } from '@canopy/plugin-interop';
import { pluginHarnessCompatibility } from '@canopy/plugin-interop/harness-compatibility';
import type {
  HarnessCompatibility,
  PluginDetails,
} from '@canopy/protocol/plugins';
import { loadCatalogPluginDetail } from '../catalog-plugin-detail';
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
let mockRows: { systemKey: string }[] = [row];
jest.mock('@/lib/prisma', () => ({
  prisma: {
    pluginMarketplace: {
      findMany: ({ where }: { where: { systemKey?: unknown } }) =>
        Promise.resolve(
          mockRows.filter(
            (item) =>
              typeof where.systemKey !== 'string' ||
              item.systemKey === where.systemKey,
          ),
        ),
    },
  },
}));
beforeEach(() => {
  mockRows = [row];
});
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

// CAN-9979: both publisher manifests are in the repository, so ingestion
// rates Claude, Codex and Cursor Native. A desktop row from one app's
// official marketplace has only that app's facet and loads a converted copy
// for the other; the plugin page must show the desktop's label or none.
const skill = { name: 'review', description: 'Reviews', path: 'skills/review' };
const hook = { event: 'PreToolUse', hookType: 'command', command: 'check' };
const ingested: HarnessCompatibility = {
  version: 1,
  rulesVersion: 1,
  harnesses: {
    claude: { level: 'native' },
    codex: { level: 'native' },
    cursor: { level: 'native' },
  },
};
const tree = [{ path: 'skills/review/SKILL.md', sha256: sha, size: 10 }];
const dualRow = (systemKey: string) => ({
  ...row,
  systemKey,
  plugins: [
    {
      ...row.plugins[0],
      pluginKey: 'dual',
      harnessCompatibility: ingested,
      memberInventory: {
        ...row.plugins[0]?.memberInventory,
        skills: [skill],
        hooks: [hook],
      },
      claudeTreeManifest: tree,
      codexProjectionManifest: tree,
    },
  ],
});
// The same plugin as the desktop scans it, hook included.
const scanned: PluginDetails = {
  skills: [skill],
  commands: [],
  agents: [],
  hooks: [hook],
  mcpServers: [],
  lspServers: [],
  hasReadme: false,
  rootApp: false,
};

test.each([
  ['claude-plugins-official', 'claude-plugins-official', 'claude', 'codex'],
  ['openai-plugins', 'openai-curated', 'codex', 'claude'],
] as const)(
  'a plugin with both manifests shows the desktop support label or none (%s)',
  async (systemKey, marketplaceId, own, other) => {
    mockRows = [dualRow(systemKey)];
    const desktop = pluginHarnessCompatibility({
      facets: { [own]: { name: 'dual', details: scanned } },
      harnessCompatibility: ingested,
    })?.harnesses;
    const web = (await loadCatalogPluginDetail('canopy', marketplaceId, 'dual'))
      ?.harnessCompatibility?.harnesses;

    expect(desktop?.[own]).toEqual({ level: 'native' });
    expect(desktop?.[other]).toEqual({ level: 'partial', missing: ['hooks'] });
    expect(web?.[own]).toEqual({ level: 'native' });
    expect(web?.[other]).toBeUndefined();
    for (const harness of ['claude', 'codex', 'cursor'] as const) {
      if (web?.[harness] !== undefined)
        expect(web[harness]).toEqual(desktop?.[harness]);
    }
  },
);
