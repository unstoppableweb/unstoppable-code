import type {
  HarnessCompatibility,
  HarnessCompatibilityPart,
  PluginDetails,
} from '@canopy/protocol/plugins';
import {
  type UnifiedEntryAlternative,
  type UnifiedEntryHarnessRow,
  type UnifiedPluginEntry,
} from './unified-plugin-entry';

/**
 * New Customize's one reading of where a plugin runs (Sergii's QA): a tile's
 * harness chips and its page's Works with table both come from
 * `customizeHarnessRows`, so they list the same harnesses, in the same
 * order, with the same state.
 *
 * - `own`: this copy runs there.
 * - `copy`: this copy doesn't, but a matching copy found elsewhere does.
 * - `none`: no copy runs there.
 */
export type CustomizeHarnessSupport = 'own' | 'copy' | 'none';

export interface CustomizeHarnessCopy {
  readonly entryId: string;
  /** "Slack (slackapi)", for a table row. */
  readonly name: string;
  /** Where the copy comes from: its marketplace or catalog. */
  readonly source?: string;
  /** What a Works with row's Marketplace cell names (CAN-7546). */
  readonly marketplace: string;
  /** The copy's own name and publisher, for a tooltip. */
  readonly base: { readonly name: string; readonly publisher?: string };
}

export interface CustomizeHarnessRow extends UnifiedEntryHarnessRow {
  readonly support: CustomizeHarnessSupport;
  /** The copy that serves this harness, when `support` is `copy`. */
  readonly copy?: CustomizeHarnessCopy;
  /** Says where the support comes from, in plain words. */
  readonly tooltip: string;
}

function copyOf(alternative: UnifiedEntryAlternative): CustomizeHarnessCopy {
  return {
    entryId: alternative.entryId,
    name: alternative.copyName ?? alternative.label,
    ...(alternative.copyName ? { source: alternative.label } : {}),
    marketplace: alternative.marketplaceSourceName ?? alternative.label,
    base: alternative.copyBase ?? { name: alternative.label },
  };
}

function tooltip(
  name: string,
  support: CustomizeHarnessSupport,
  installed: boolean,
  copy: CustomizeHarnessCopy | undefined,
): string {
  // Short on purpose: a tooltip line, not a sentence.
  if (support === 'own')
    return installed ? `${name}: installed` : `${name}: works natively`;
  if (support === 'copy' && copy !== undefined) {
    const version = copy.source ?? copy.name;
    return installed
      ? `${name}: installed from ${version}`
      : `${name}: uses the ${version} version`;
  }
  return `${name}: not supported`;
}

/**
 * The rows for one plugin: its own harness rows, with a harness it can't
 * serve taken by an installed copy the item's one Add linked to it, and, once
 * this copy is added, a harness it serves but isn't installed for taken by
 * such a copy too. Only saved links count (`addedWithItem`), and only an
 * installed copy: one Add installs no copies (CAN-9832), so none is promised.
 *
 * `added` is false for a listing not added yet (Sergii's QA B): its Add
 * installs this listing, so another copy being installed never makes its
 * own harness read Installed.
 */
export function customizeHarnessRows(
  own: readonly UnifiedEntryHarnessRow[],
  alternatives: readonly UnifiedEntryAlternative[] = [],
  added = true,
): CustomizeHarnessRow[] {
  // Only a copy the item's Add linked to it (`addedWithItem`) serves a
  // harness; any other copy stays under Other versions.
  const copies = alternatives.filter(
    (alternative) => alternative.addedWithItem === true,
  );
  return own.map((row): CustomizeHarnessRow => {
    // This copy serves the harness: its own row, unless it isn't installed
    // and a matching copy that is installed already serves it.
    const installedCopy =
      added && row.installation === 'Not installed'
        ? copies.find(
            (alternative) =>
              alternative.harnessRows?.find(
                (candidate) => candidate.id === row.id,
              )?.installation === 'Installed',
          )
        : undefined;
    if (installedCopy !== undefined) {
      const copy = copyOf(installedCopy);
      return {
        id: row.id,
        name: row.name,
        installation: 'Installed',
        support: 'copy',
        copy,
        tooltip: tooltip(row.name, 'copy', true, copy),
      };
    }
    // Unknown (nothing read the plugin's files yet) looks for a copy that
    // serves the harness, as Not supported does.
    if (
      row.installation !== 'Not supported' &&
      row.installation !== 'Unknown until added' &&
      row.installation !== 'Checking…'
    )
      return {
        ...row,
        support: 'own',
        tooltip: tooltip(
          row.name,
          'own',
          row.installation === 'Installed',
          undefined,
        ),
      };
    // Unknown is not support: only an installed copy whose own row says
    // Installed serves it.
    const best = copies.find(
      (alternative) =>
        alternative.harnessRows?.find((candidate) => candidate.id === row.id)
          ?.installation === 'Installed',
    );
    if (best === undefined)
      return {
        ...row,
        support: 'none',
        // Unknown is not unsupported: the tooltip says which it is.
        tooltip:
          row.installation === 'Unknown until added'
            ? `${row.name}: unknown until added`
            : tooltip(row.name, 'none', false, undefined),
      };
    const copy = copyOf(best);
    return {
      id: row.id,
      name: row.name,
      installation: 'Installed',
      support: 'copy',
      copy,
      tooltip: tooltip(row.name, 'copy', true, copy),
    };
  });
}

/** A tile's rows: the entry's own harness rows and its copies elsewhere. */
export function customizeEntryHarnessRows(
  entry: Pick<UnifiedPluginEntry, 'harnessRows' | 'alsoAvailableFrom'> &
    Partial<Pick<UnifiedPluginEntry, 'state'>>,
  added = entry.state !== 'available',
): CustomizeHarnessRow[] | undefined {
  return entry.harnessRows
    ? customizeHarnessRows(entry.harnessRows, entry.alsoAvailableFrom, added)
    : undefined;
}

/** A part a harness leaves out, as the support tooltip lists it. */
const PART_NOUNS: Readonly<Record<HarnessCompatibilityPart, string>> = {
  skills: 'skills',
  commands: 'commands',
  agents: 'agents',
  apps: 'app connectors',
  hooks: 'hooks',
  mods: 'Mods',
  mcpServers: 'MCP servers',
  lspServers: 'language servers',
};

function appConnectorCount(count: number | true): string {
  if (count === true) return 'app connectors';
  return `${count} app connector${count === 1 ? '' : 's'}`;
}

function listParts(parts: readonly string[]): string {
  const sentence =
    parts.length <= 1
      ? (parts[0] ?? '')
      : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** The Contents row for a root app config, whose apps nothing reads by name. */
export const ROOT_APP_CONTENTS_ROW = {
  type: 'App',
  name: 'Apps',
  description: '.app.json',
} as const;

/**
 * The app connectors a scan of the plugin's files found, for its support
 * labels. A root app config is found but not read, so it has no count.
 */
export function scannedAppConnectors(
  details: Pick<PluginDetails, 'apps' | 'rootApp'> | null | undefined,
): number | true {
  return details?.rootApp ? true : (details?.apps?.length ?? 0);
}

/** How a harness runs a plugin, for the Works with table's support label. */
export interface CustomizeHarnessSupportLabel {
  readonly label: 'Native' | 'Converted' | 'Partial';
  /** What that label means for this plugin, as the label's tooltip. */
  readonly tip: string;
}

/**
 * The support label for one Works with row (CAN-7546), read from the rating
 * sessions load the plugin by (`pluginHarnessCompatibility`): Native (built
 * for the harness), Converted (every part loads) or Partial (the tooltip
 * names what doesn't). A harness without a rating, or one it can't run on,
 * has no label.
 */
export function customizeHarnessSupport(
  harness: string,
  harnessName: string,
  compatibility: HarnessCompatibility | undefined,
  /** The plugin's app connectors; `true` when present but not counted. */
  appConnectors: number | true = 0,
): CustomizeHarnessSupportLabel | undefined {
  const result = Object.entries(compatibility?.harnesses ?? {}).find(
    ([id]) => id === harness,
  )?.[1];
  const hasApps = appConnectors === true || appConnectors > 0;
  // Only Codex runs app connectors, so no other row says it includes them.
  const includes =
    hasApps && harness === 'codex'
      ? ` Includes ${appConnectorCount(appConnectors)}.`
      : '';
  switch (result?.level) {
    case 'native':
      return { label: 'Native', tip: `Built for ${harnessName}.${includes}` };
    case 'full':
      return {
        label: 'Converted',
        tip: `Converted for ${harnessName}. Every part loads.${includes}`,
      };
    case 'partial': {
      const parts = result.missing.map((part) =>
        part === 'apps' && hasApps
          ? appConnectorCount(appConnectors)
          : PART_NOUNS[part],
      );
      const one =
        result.missing.length === 1 &&
        result.missing[0] === 'apps' &&
        appConnectors === 1;
      return {
        label: 'Partial',
        tip: `Converted for ${harnessName}. ${listParts(parts)} ${one ? 'doesn’t' : 'don’t'} load.`,
      };
    }
    default:
      return undefined;
  }
}

/** A marketplace a Works with row names, linked when it has a page. */
export interface WorksWithMarketplace {
  readonly name: string;
  readonly onOpen?: () => void;
}

/** Where a plugin's own version comes from and how each harness runs it. */
export interface WorksWithSource {
  readonly marketplace: WorksWithMarketplace;
  /** The rating sessions load by (`pluginHarnessCompatibility`). */
  readonly compatibility?: HarnessCompatibility;
  readonly appConnectors?: number | true;
}

/**
 * The marketplace and support label of a row the plugin itself serves, the
 * same before and after Add. Nothing for a harness it doesn't run on, or
 * isn't known to; a row another copy serves names that copy instead.
 */
export function ownHarnessSource(
  row: Pick<UnifiedEntryHarnessRow, 'id' | 'name' | 'installation'>,
  source: WorksWithSource | undefined,
): {
  readonly marketplace?: WorksWithMarketplace;
  readonly supportLabel?: CustomizeHarnessSupportLabel;
} {
  if (
    source === undefined ||
    (row.installation !== 'Installed' && row.installation !== 'Not installed')
  )
    return {};
  const supportLabel = customizeHarnessSupport(
    row.id,
    row.name,
    source.compatibility,
    source.appConnectors,
  );
  return {
    marketplace: source.marketplace,
    ...(supportLabel ? { supportLabel } : {}),
  };
}
