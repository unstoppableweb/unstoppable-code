import type {
  InstalledItemSnapshot,
  InstalledItemTarget,
} from '@canopy/protocol/installed-items';
import type {
  RemoteControlCollectionRow,
  RemoteControlMarketplaceRow,
  RemoteControlMcpServerRow,
  RemoteControlSkillRow,
} from '@canopy/protocol/remote-control/shell';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/protocol/plugins';
import { hasCuratedPluginInstallEvidence } from '@canopy/ui-app/capability';

export interface MarketplaceOverlayPlugin {
  readonly marketplaceId: string;
  readonly pluginName: string;
}

type OverlayTarget = Extract<
  InstalledItemTarget,
  { kind: 'plugin' | 'skill' | 'collection' | 'mcp-server' }
>;

interface OverlayEntry {
  readonly target: OverlayTarget;
  readonly confirmed: boolean;
}

export interface MarketplaceSessionOverlay {
  readonly installed: readonly OverlayEntry[];
  readonly removed: readonly OverlayEntry[];
}

export const EMPTY_MARKETPLACE_OVERLAY: MarketplaceSessionOverlay = {
  installed: [],
  removed: [],
};

export interface MarketplaceOverlayRows {
  readonly marketplaces: RemoteControlMarketplaceRow[];
  readonly skills: RemoteControlSkillRow[];
  readonly mcpServers: RemoteControlMcpServerRow[];
  readonly collections: RemoteControlCollectionRow[];
}

function isOverlayTarget(target: InstalledItemTarget): target is OverlayTarget {
  return (
    target.kind === 'plugin' ||
    target.kind === 'skill' ||
    target.kind === 'collection' ||
    target.kind === 'mcp-server'
  );
}

function sameTarget(a: InstalledItemTarget, b: InstalledItemTarget): boolean {
  switch (a.kind) {
    case 'plugin':
      return (
        b.kind === 'plugin' &&
        a.marketplaceId === b.marketplaceId &&
        a.pluginName.toLowerCase() === b.pluginName.toLowerCase()
      );
    case 'skill':
      return (
        b.kind === 'skill' &&
        a.sourceId === b.sourceId &&
        a.skillName === b.skillName
      );
    case 'collection':
      return b.kind === 'collection' && a.collectionId === b.collectionId;
    case 'mcp-server':
      return b.kind === 'mcp-server' && a.serverId === b.serverId;
    case 'mcp-config':
      return (
        b.kind === 'mcp-config' &&
        a.serverId === b.serverId &&
        a.configId === b.configId
      );
    case 'account-mcp':
      return b.kind === 'account-mcp' && a.connectionId === b.connectionId;
  }
}

function without(
  entries: readonly OverlayEntry[],
  targets: readonly InstalledItemTarget[],
): OverlayEntry[] {
  return entries.filter(
    (entry) => !targets.some((target) => sameTarget(entry.target, target)),
  );
}

export function withInstalledPlugin(
  overlay: MarketplaceSessionOverlay,
  plugin: MarketplaceOverlayPlugin,
): MarketplaceSessionOverlay {
  const target: OverlayTarget = { kind: 'plugin', ...plugin };
  return {
    installed: [
      ...without(overlay.installed, [target]),
      { target, confirmed: false },
    ],
    removed: without(overlay.removed, [target]),
  };
}

export function withRemovedTargets(
  overlay: MarketplaceSessionOverlay,
  removed: readonly InstalledItemTarget[],
): MarketplaceSessionOverlay {
  const targets = removed.filter(isOverlayTarget);
  if (targets.length === 0) return overlay;
  return {
    installed: without(overlay.installed, targets),
    removed: [
      ...without(overlay.removed, targets),
      ...targets.map((target) => ({ target, confirmed: false })),
    ],
  };
}

export function marketplacePluginSessionInstalls(
  overlay: MarketplaceSessionOverlay,
  marketplaceId: string,
): ReadonlyMap<string, boolean> {
  const changes = new Map<string, boolean>();
  for (const [entries, installed] of [
    [overlay.installed, true],
    [overlay.removed, false],
  ] as const) {
    for (const { target } of entries)
      if (target.kind === 'plugin' && target.marketplaceId === marketplaceId)
        changes.set(target.pluginName.toLowerCase(), installed);
  }
  return changes;
}

function syncedHas(
  rows: MarketplaceOverlayRows,
  target: OverlayTarget,
  useCuratedInstallEvidence: boolean,
  marketplaceListComplete: boolean,
): boolean | undefined {
  switch (target.kind) {
    case 'plugin': {
      const plugin = rows.marketplaces
        .find(({ id }) => id === target.marketplaceId)
        ?.plugins.find(({ marketplaceId, name }) =>
          sameTarget(target, {
            kind: 'plugin',
            marketplaceId,
            pluginName: name,
          }),
        );
      if (!plugin)
        return useCuratedInstallEvidence && !marketplaceListComplete
          ? undefined
          : false;
      if (
        !useCuratedInstallEvidence ||
        target.marketplaceId !== CURATED_PLUGIN_MARKETPLACE_ID
      )
        return plugin.installed;
      if (plugin.harnessRows === undefined) return undefined;
      const searchInstalled = hasCuratedPluginInstallEvidence(plugin);
      return searchInstalled === plugin.installed ? searchInstalled : undefined;
    }
    case 'skill':
      return rows.skills.some(
        (skill) =>
          skill.sourceId === target.sourceId && skill.name === target.skillName,
      );
    case 'collection':
      return rows.collections.some(
        (collection) => collection.id === target.collectionId,
      );
    case 'mcp-server':
      return rows.mcpServers.some((server) => server.id === target.serverId);
  }
}

function snapshotHas(
  snapshot: InstalledItemSnapshot,
  target: OverlayTarget,
): boolean {
  return snapshot.items.some((item) => sameTarget(item.target, target));
}

function reconcileEntries(
  entries: readonly OverlayEntry[],
  installed: boolean,
  rows: MarketplaceOverlayRows | null,
  snapshot: InstalledItemSnapshot | null,
  useCuratedInstallEvidence: boolean,
  marketplaceListComplete: boolean,
): { readonly entries: readonly OverlayEntry[]; readonly changed: boolean } {
  let changed = false;
  const next: OverlayEntry[] = [];
  for (const entry of entries) {
    if (
      rows !== null &&
      syncedHas(
        rows,
        entry.target,
        useCuratedInstallEvidence,
        marketplaceListComplete,
      ) === installed
    ) {
      changed = true;
      continue;
    }
    if (snapshot === null) {
      next.push(entry);
      continue;
    }
    const agrees = snapshotHas(snapshot, entry.target) === installed;
    if (agrees && !entry.confirmed) {
      changed = true;
      next.push({ ...entry, confirmed: true });
    } else if (!agrees && entry.confirmed) {
      changed = true;
    } else {
      next.push(entry);
    }
  }
  return { entries: changed ? next : entries, changed };
}

export function reconcileMarketplaceOverlay(
  overlay: MarketplaceSessionOverlay,
  rows: MarketplaceOverlayRows | null,
  snapshot: InstalledItemSnapshot | null,
  useCuratedInstallEvidence = false,
  marketplaceListComplete = true,
): MarketplaceSessionOverlay {
  const installed = reconcileEntries(
    overlay.installed,
    true,
    rows,
    snapshot,
    useCuratedInstallEvidence,
    marketplaceListComplete,
  );
  const removed = reconcileEntries(
    overlay.removed,
    false,
    rows,
    snapshot,
    useCuratedInstallEvidence,
    marketplaceListComplete,
  );
  return installed.changed || removed.changed
    ? { installed: installed.entries, removed: removed.entries }
    : overlay;
}

export function applyMarketplaceOverlay<Rows extends MarketplaceOverlayRows>(
  rows: Rows,
  overlay: MarketplaceSessionOverlay,
): Rows {
  if (overlay.installed.length === 0 && overlay.removed.length === 0)
    return rows;
  const listed = (
    entries: readonly OverlayEntry[],
    target: InstalledItemTarget,
  ): boolean => entries.some((entry) => sameTarget(entry.target, target));
  return {
    ...rows,
    marketplaces: rows.marketplaces.map((marketplace) => ({
      ...marketplace,
      plugins: marketplace.plugins.map((plugin) => {
        const target: InstalledItemTarget = {
          kind: 'plugin',
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.name,
        };
        if (listed(overlay.removed, target))
          return plugin.installed || plugin.parked
            ? { ...plugin, installed: false, parked: undefined }
            : plugin;
        if (listed(overlay.installed, target))
          return plugin.installed ? plugin : { ...plugin, installed: true };
        return plugin;
      }),
    })),
    skills: rows.skills.filter(
      (skill) =>
        !listed(overlay.removed, {
          kind: 'skill',
          sourceId: skill.sourceId,
          skillName: skill.name,
        }),
    ),
    collections: rows.collections.filter(
      (collection) =>
        !listed(overlay.removed, {
          kind: 'collection',
          collectionId: collection.id,
        }),
    ),
    mcpServers: rows.mcpServers.filter(
      (server) =>
        !listed(overlay.removed, { kind: 'mcp-server', serverId: server.id }),
    ),
  };
}
