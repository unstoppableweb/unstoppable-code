import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import type { CollectionIndexEntry } from '@canopy/desktop-shared/types/collections';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import type { McpServerIndexEntry } from '@canopy/execution-engine/types/mcp-servers';
import type { MarketplaceInfo } from '@canopy/execution-engine/types/plugins';

export type ListedKind =
  | 'skill'
  | 'plugin'
  | 'collection'
  | 'mcp'
  | 'sharedMcp';

export interface ListedPickKeys extends Readonly<
  Partial<Record<ListedKind, ReadonlySet<string>>>
> {
  readonly readMarketplaces?: ReadonlySet<string>;
  readonly turnedOffMcp?: ReadonlyMap<string, string>;
}

export interface ReadPickLists {
  readonly skills?: readonly Pick<InstalledSkillInfo, 'sourceId' | 'name'>[];
  readonly marketplaces?: readonly Pick<
    MarketplaceInfo,
    'id' | 'builtIn' | 'plugins'
  >[];
  readonly collections?: readonly Pick<CollectionIndexEntry, 'id'>[];
  readonly servers?: McpServerIndexEntry[];
  readonly accountsRead: boolean;
}

export function listedPickKeys({
  skills,
  marketplaces,
  collections,
  servers,
  accountsRead,
}: ReadPickLists): ListedPickKeys {
  const rows = servers && flattenMcpServerRows(servers);
  const mcp =
    rows &&
    new Set(
      rows.flatMap(({ id, configs, accountConnection }) => {
        const on = configs.filter(({ enabled }) => enabled);
        return [
          ...on.map((config) => `${id}/${config.id}`),
          ...(on.length > 0 && accountConnection
            ? [`${accountConnection.serverKey}/default`]
            : []),
        ];
      }),
    );
  return {
    ...(skills && {
      skill: new Set(skills.map((each) => `${each.sourceId}/${each.name}`)),
    }),
    ...(marketplaces && {
      plugin: new Set(
        marketplaces.flatMap(({ plugins }) =>
          plugins.map((each) => `${each.marketplaceId}/${each.name}`),
        ),
      ),
    }),
    ...(marketplaces && {
      readMarketplaces: new Set(
        marketplaces.flatMap(({ id, builtIn, plugins }) =>
          builtIn || plugins.length === 0 ? [] : [id],
        ),
      ),
    }),
    ...(collections && {
      collection: new Set(collections.map(({ id }) => id)),
    }),
    ...(mcp && accountsRead && { mcp }),
    ...(mcp && { sharedMcp: mcp }),
    ...(rows && {
      turnedOffMcp: new Map(
        rows.flatMap(({ id, name, configs }) =>
          configs
            .filter(({ enabled }) => !enabled)
            .map((config) => [
              `${id}/${config.id}`,
              configs.length > 1 ? `${name} — ${config.name}` : name,
            ]),
        ),
      ),
    }),
  };
}
