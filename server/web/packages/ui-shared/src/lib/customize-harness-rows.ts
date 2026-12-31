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

export type CustomizeHarnessSupport = 'own' | 'copy' | 'none';

export interface CustomizeHarnessCopy {
  readonly entryId: string;
  readonly name: string;
  readonly source?: string;
  readonly marketplace: string;
  readonly base: { readonly name: string; readonly publisher?: string };
}

export interface CustomizeHarnessRow extends UnifiedEntryHarnessRow {
  readonly support: CustomizeHarnessSupport;
  readonly copy?: CustomizeHarnessCopy;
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

export function customizeHarnessRows(
  own: readonly UnifiedEntryHarnessRow[],
  alternatives: readonly UnifiedEntryAlternative[] = [],
  added = true,
): CustomizeHarnessRow[] {
  const copies = alternatives.filter(
    (alternative) => alternative.addedWithItem === true,
  );
  return own.map((row): CustomizeHarnessRow => {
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
    const best = copies.find(
      (alternative) =>
        alternative.harnessRows?.find((candidate) => candidate.id === row.id)
          ?.installation === 'Installed',
    );
    if (best === undefined)
      return {
        ...row,
        support: 'none',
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

export function customizeEntryHarnessRows(
  entry: Pick<UnifiedPluginEntry, 'harnessRows' | 'alsoAvailableFrom'> &
    Partial<Pick<UnifiedPluginEntry, 'state'>>,
  added = entry.state !== 'available',
): CustomizeHarnessRow[] | undefined {
  return entry.harnessRows
    ? customizeHarnessRows(entry.harnessRows, entry.alsoAvailableFrom, added)
    : undefined;
}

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

export const ROOT_APP_CONTENTS_ROW = {
  type: 'App',
  name: 'Apps',
  description: '.app.json',
} as const;

export function scannedAppConnectors(
  details: Pick<PluginDetails, 'apps' | 'rootApp'> | null | undefined,
): number | true {
  return details?.rootApp ? true : (details?.apps?.length ?? 0);
}

export interface CustomizeHarnessSupportLabel {
  readonly label: 'Native' | 'Converted' | 'Partial';
  readonly tip: string;
}

export function customizeHarnessSupport(
  harness: string,
  harnessName: string,
  compatibility: HarnessCompatibility | undefined,
  appConnectors: number | true = 0,
): CustomizeHarnessSupportLabel | undefined {
  const result = Object.entries(compatibility?.harnesses ?? {}).find(
    ([id]) => id === harness,
  )?.[1];
  const hasApps = appConnectors === true || appConnectors > 0;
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

export interface WorksWithMarketplace {
  readonly name: string;
  readonly onOpen?: () => void;
}

export interface WorksWithSource {
  readonly marketplace: WorksWithMarketplace;
  readonly compatibility?: HarnessCompatibility;
  readonly appConnectors?: number | true;
}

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
