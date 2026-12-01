jest.mock('server-only', () => ({}));
jest.mock('@/lib/capabilities/capability-catalog-service', () => ({
  CLOUD_CUSTOM_SKILL_SOURCE_ID: 'cloud-custom',
  CAPABILITY_CATALOG_AUTH_REQUIRED_SUFFIX: ' (needs an account connection)',
}));

import { CatalogEntrySchema } from '@canopy/protocol/canopy-core';
import type { RemoteControlPluginCatalog } from '@canopy/protocol/remote-control/shell';
import type { HarnessCompatibility } from '@canopy/protocol/plugins';
import { capabilityEntries } from '../catalogs/entries';

const AT = '2026-11-10T00:00:00.000Z';

const catalog: RemoteControlPluginCatalog = {
  collections: [],
  skills: [
    {
      sourceId: 'source',
      skillName: 'review',
      name: 'review',
      description: 'Reviews code.',
      source: 'Team skills',
    },
  ],
  plugins: [
    {
      marketplaceId: 'market',
      pluginName: 'both',
      name: 'both',
      description: 'Runs everywhere.',
      marketplaceName: 'Team marketplace',
      claudeSupported: true,
      codexSupported: false,
    },
  ],
  mcpServers: [
    {
      serverId: 'server',
      configId: 'config',
      serverName: 'Linear',
      configName: 'Work',
      description: 'Issues.',
      transport: 'http',
    },
  ],
};

describe('web core catalog entries (CAN-6034)', () => {
  const entries = capabilityEntries(catalog, AT);
  const byKind = (kind: string) => entries.find((entry) => entry.kind === kind);

  it('reports every harness for a plugin, the cloud ones as installed', () => {
    const content = byKind('plugin')?.content;
    expect(content?.kind === 'plugin' ? content.harnesses : null).toEqual({
      claude: { supported: true, enabled: true, installed: true, members: [] },
      codex: { supported: false, enabled: true, installed: true, members: [] },
      ollama: {
        supported: false,
        enabled: true,
        installed: false,
        members: [],
      },
      copilot: {
        supported: false,
        enabled: true,
        installed: false,
        members: [],
      },
      opencode: {
        supported: false,
        enabled: true,
        installed: false,
        members: [],
      },
      // Google subscription chats run only on the desktop (CAN-6684).
      antigravity: {
        supported: false,
        enabled: true,
        installed: false,
        members: [],
      },
    });
  });

  it('labels each entry with its source', () => {
    expect(entries.map((entry) => [entry.kind, entry.sourceLabel])).toEqual([
      ['skill', 'Team skills'],
      ['plugin', 'Team marketplace'],
      ['mcp_server', 'Linear'],
    ]);
    const content = byKind('mcp_server')?.content;
    expect(content?.kind === 'mcp_server' ? content.configName : null).toBe(
      'Work',
    );
  });

  it('serves entries the snapshot schema accepts', () => {
    for (const entry of entries)
      expect(CatalogEntrySchema.safeParse(entry).success).toBe(true);
  });

  it('negotiates compatibility separately from current cloud availability', () => {
    const harnessCompatibility: HarnessCompatibility = {
      version: 1,
      rulesVersion: 1,
      harnesses: {
        cursor: { level: 'full' },
        codex: { level: 'partial', missing: ['hooks'] },
      },
    };
    const withMetadata: RemoteControlPluginCatalog = {
      ...catalog,
      plugins: catalog.plugins.map((plugin) => ({
        ...plugin,
        harnessCompatibility,
      })),
    };
    for (const options of [{ servedBy: false }, { servedBy: true }]) {
      expect(
        capabilityEntries(withMetadata, AT, options).every(
          (entry) => !Object.hasOwn(entry, 'harnessCompatibility'),
        ),
      ).toBe(true);
    }
    const newer = capabilityEntries(withMetadata, AT, {
      servedBy: true,
      compatibility: true,
    });
    expect(
      newer.find((entry) => entry.kind === 'plugin')?.harnessCompatibility,
    ).toEqual(harnessCompatibility);
    expect(
      newer.map((entry) => ({ ...entry, harnessCompatibility: undefined })),
    ).toEqual(
      entries.map((entry) => ({ ...entry, harnessCompatibility: undefined })),
    );
    for (const entry of newer)
      expect(CatalogEntrySchema.safeParse(entry).success).toBe(true);
    const row = newer.find((entry) => entry.kind === 'plugin');
    const invalidMetadata = CatalogEntrySchema.parse({
      ...row,
      harnessCompatibility: { version: 999 },
    });
    expect(invalidMetadata.harnessCompatibility).toBeUndefined();
    expect(invalidMetadata.entryId).toBe(row?.entryId);
  });
});
