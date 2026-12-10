import {
  companionLinkKeys,
  harnessInstallItemKey,
  type ItemHarnessCompanion,
} from '@canopy/protocol/plugins';
import type { RemoteControlPluginHarnessRow } from '@canopy/protocol/remote-control/shell';
import {
  buildUnifiedPluginEntries,
  type UnifiedMarketplaceInput,
} from '@canopy/ui-app/capability';
import { customizeEntryHarnessRows } from '@canopy/ui-shared';
import { remoteControlMarketplaceInput } from '@/components/remote-control/plugins/marketplace-catalog-entries';
import { parseMarketplacesListResult } from '../inventory-result-parsers';

// CAN-9832: Works with marks the copies an item's saved companion links name,
// on the desktop (from its saved records) and in Portal Customize (from the
// synced `portal.plugins.list_marketplaces` projection's record keys). One
// fixture inventory goes through both paths and must give the same Works
// with.

interface FixturePlugin {
  readonly marketplaceId: string;
  readonly name: string;
  readonly installed: boolean;
  readonly harnessRows: readonly RemoteControlPluginHarnessRow[];
  /** Saved in this order, which is not the sorted wire order. */
  readonly companions?: readonly ItemHarnessCompanion[];
}

const ownRows = (
  claude: RemoteControlPluginHarnessRow['installation'],
  codex: RemoteControlPluginHarnessRow['installation'],
): RemoteControlPluginHarnessRow[] => [
  { id: 'claude', name: 'Claude Code', installation: claude },
  { id: 'codex', name: 'Codex', installation: codex },
];

const link = (
  marketplaceId: string,
  pluginName: string,
): ItemHarnessCompanion => ({
  item: { kind: 'plugin', marketplaceId, pluginName },
  harnesses: ['codex'],
});

const FIXTURE: readonly FixturePlugin[] = [
  // A links two copies, one of them B links too, plus a key that names
  // nothing listed. Saved in reverse order.
  {
    marketplaceId: 'acme',
    name: 'linear',
    installed: true,
    harnessRows: ownRows('Installed', 'Not supported'),
    companions: [
      link('ghost', 'linear'),
      link('mirror', 'linear'),
      link('fourth', 'linear'),
    ],
  },
  {
    marketplaceId: 'third',
    name: 'linear',
    installed: true,
    harnessRows: ownRows('Installed', 'Not supported'),
    companions: [link('mirror', 'linear')],
  },
  {
    marketplaceId: 'mirror',
    name: 'linear',
    installed: true,
    harnessRows: ownRows('Not supported', 'Installed'),
  },
  {
    marketplaceId: 'fourth',
    name: 'linear',
    installed: true,
    harnessRows: ownRows('Not supported', 'Installed'),
  },
  // D links a copy that is listed but not installed.
  {
    marketplaceId: 'acme',
    name: 'notion',
    installed: true,
    harnessRows: ownRows('Installed', 'Not supported'),
    companions: [link('mirror', 'notion')],
  },
  {
    marketplaceId: 'mirror',
    name: 'notion',
    installed: false,
    harnessRows: ownRows('Not supported', 'Not installed'),
  },
  // F's link was saved before the catalog renamed its copy by case.
  {
    marketplaceId: 'acme',
    name: 'figma',
    installed: true,
    harnessRows: ownRows('Installed', 'Not supported'),
    companions: [link('mirror', 'figma')],
  },
  {
    marketplaceId: 'mirror',
    name: 'Figma',
    installed: true,
    harnessRows: ownRows('Not supported', 'Installed'),
  },
  // An uninstalled item's links mark nothing under it.
  {
    marketplaceId: 'acme',
    name: 'slack',
    installed: false,
    harnessRows: ownRows('Not installed', 'Not supported'),
    companions: [link('mirror', 'slack')],
  },
  {
    marketplaceId: 'mirror',
    name: 'slack',
    installed: true,
    harnessRows: ownRows('Not supported', 'Installed'),
  },
];

const MARKETPLACE_IDS = [
  ...new Set(FIXTURE.map((plugin) => plugin.marketplaceId)),
];
const PROVIDER_SUPPORT = { claude: 'native', codex: 'native' } as const;

/** The desktop: the marketplaces its renderer reads, records served on them. */
function desktopMarketplaces(): UnifiedMarketplaceInput[] {
  return MARKETPLACE_IDS.map((id) => ({
    id,
    name: id,
    plugins: FIXTURE.filter((plugin) => plugin.marketplaceId === id).map(
      (plugin) => ({
        name: plugin.name,
        marketplaceId: id,
        providerSupport: PROVIDER_SUPPORT,
        installed: plugin.installed,
        harnessRows: plugin.harnessRows,
        ...(plugin.companions
          ? {
              harnessInstalls: {
                version: 1,
                harnesses: {},
                companions: plugin.companions,
                createdAt: '2026-12-09T00:00:00.000Z',
                updatedAt: '2026-12-09T00:00:00.000Z',
              },
            }
          : {}),
      }),
    ),
  }));
}

/**
 * The projection main sends: each plugin row's harness rows and its links as
 * `toPluginRow` serializes them (`companionLinkKeys`, naming only listed
 * plugins), then the wire, then the web's parser and input.
 */
function projectedDocument(
  options: {
    truncated?: boolean;
    companionKeys?: (plugin: FixturePlugin) => unknown;
    /** A desktop record on the wire, which the web must never read. */
    records?: boolean;
  } = {},
): unknown {
  const listed = new Set(
    FIXTURE.map((plugin) =>
      harnessInstallItemKey({
        kind: 'plugin',
        marketplaceId: plugin.marketplaceId,
        pluginName: plugin.name,
      }),
    ),
  );
  const keysFor =
    options.companionKeys ??
    ((plugin: FixturePlugin): string[] =>
      companionLinkKeys(plugin.companions).filter((key) => listed.has(key)));
  const status = (provider: 'claude' | 'codex') => ({
    provider,
    state: 'valid',
    accepted: true,
    pluginCount: 0,
    lastCheckedAt: '2026-12-09T00:00:00.000Z',
  });
  // Untyped on purpose: the wire carries whatever the desktop sent.
  const marketplaces = MARKETPLACE_IDS.map((id) => ({
    id,
    name: id,
    sourceType: 'github',
    sourceUrl: `https://github.com/example/${id}`,
    pluginCount: 0,
    validProviders: ['claude', 'codex'],
    providerStatus: { claude: status('claude'), codex: status('codex') },
    plugins: FIXTURE.filter((plugin) => plugin.marketplaceId === id).map(
      (plugin) => {
        const keys = keysFor(plugin);
        return {
          name: plugin.name,
          marketplaceId: id,
          providerSupport: PROVIDER_SUPPORT,
          installed: plugin.installed,
          harnessRows: plugin.harnessRows,
          ...(Array.isArray(keys) && keys.length === 0
            ? {}
            : { companionKeys: keys }),
          ...(options.records && plugin.companions
            ? {
                harnessInstalls: {
                  version: 1,
                  harnesses: {},
                  companions: plugin.companions,
                },
              }
            : {}),
        };
      },
    ),
  }));
  return JSON.parse(
    JSON.stringify({
      marketplaces,
      lastRefreshed: '2026-12-09T00:00:00.000Z',
      ...(options.truncated ? { truncated: true } : {}),
    }),
  );
}

function webMarketplaces(document: unknown): UnifiedMarketplaceInput[] {
  const parsed = parseMarketplacesListResult(document);
  if (parsed === null) throw new Error('The synced document did not parse.');
  return parsed.marketplaces.map(remoteControlMarketplaceInput);
}

/** Each plugin entry's Works with: its linked copies and its table rows. */
function worksWith(
  marketplaces: UnifiedMarketplaceInput[],
): Record<string, unknown> {
  const entries = buildUnifiedPluginEntries({
    curatedPlugins: [],
    retainProviderListings: true,
    marketplaces,
    installedSkills: [],
    mcpServers: [],
    mcpStatuses: [],
    curatedMcpServers: [],
    providerConnectors: [],
  });
  const result: Record<string, unknown> = {};
  for (const entry of entries) {
    if (entry.kind !== 'plugin' || result[entry.id] !== undefined) continue;
    result[entry.id] = {
      linked: (entry.alsoAvailableFrom ?? [])
        .filter((copy) => copy.addedWithItem === true)
        .map((copy) => copy.entryId)
        .sort(),
      rows: (customizeEntryHarnessRows(entry) ?? []).map((row) => ({
        id: row.id,
        installation: row.installation,
        support: row.support,
        copy: row.copy?.name,
      })),
    };
  }
  return result;
}

const linkedOf = (works: Record<string, unknown>, id: string): unknown =>
  (works[id] as { linked: string[] } | undefined)?.linked;

describe('Works with linked companion parity (CAN-9832)', () => {
  it('marks the same copies on the desktop and through the projection', () => {
    const desktop = worksWith(desktopMarketplaces());
    const web = worksWith(webMarketplaces(projectedDocument()));
    expect(web).toEqual(desktop);
    // Not vacuous: A keeps only the copy no other item links, F matches its
    // case-renamed copy, D's uninstalled copy is linked but serves nothing,
    // B shares its only copy with A, and an uninstalled item marks none.
    expect(linkedOf(desktop, 'mkt:acme/linear')).toEqual(['mkt:fourth/linear']);
    expect(linkedOf(desktop, 'mkt:third/linear')).toEqual([]);
    expect(linkedOf(desktop, 'mkt:acme/figma')).toEqual(['mkt:mirror/Figma']);
    expect(linkedOf(desktop, 'mkt:acme/notion')).toEqual(['mkt:mirror/notion']);
    expect(linkedOf(desktop, 'mkt:acme/slack')).toEqual([]);
    expect(desktop['mkt:acme/linear']).toMatchObject({
      rows: [
        { id: 'claude', installation: 'Installed', support: 'own' },
        { id: 'codex', installation: 'Installed', support: 'copy' },
      ],
    });
    expect(desktop['mkt:acme/notion']).toMatchObject({
      rows: [
        { id: 'claude', installation: 'Installed', support: 'own' },
        { id: 'codex', installation: 'Not supported', support: 'none' },
      ],
    });
  });

  it('reads no links from a truncated list, an older desktop or bad keys', () => {
    const unlinked = worksWith(
      webMarketplaces(projectedDocument({ companionKeys: () => [] })),
    );
    for (const id of ['mkt:acme/linear', 'mkt:acme/figma', 'mkt:acme/notion'])
      expect(linkedOf(unlinked, id)).toEqual([]);
    // Over budget: the same keys, flagged truncated, give no links at all.
    expect(
      worksWith(webMarketplaces(projectedDocument({ truncated: true }))),
    ).toEqual(unlinked);
    // A synced row's desktop record is dropped: links come from keys only.
    expect(
      worksWith(
        webMarketplaces(
          projectedDocument({ companionKeys: () => [], records: true }),
        ),
      ),
    ).toEqual(unlinked);
    // A key that is not a listed plugin's record key matches nothing.
    const hostile = worksWith(
      webMarketplaces(
        projectedDocument({
          companionKeys: (plugin) =>
            plugin.companions
              ? [
                  7,
                  'skill:mirror/linear',
                  `plugin:mirror/${'x'.repeat(2000)}`,
                  null,
                  'plugin:nowhere/linear',
                ]
              : [],
        }),
      ),
    );
    expect(hostile).toEqual(unlinked);
  });
});
