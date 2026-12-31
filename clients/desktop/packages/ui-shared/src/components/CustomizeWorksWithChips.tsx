import type { JSX } from 'react';
import { BADGE_ICON_BY_SIZE, badgeClassName } from '../lib/badge';
import {
  CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS,
  customizeWorksWithChipLabel,
  customizeWorksWithChips,
  customizeWorksWithHarnesses,
  type CustomizeDiscoveryHarness,
} from '../lib/customize-discovery';
import {
  customizeEntryHarnessRows,
  ownHarnessSource,
  type CustomizeHarnessRow,
  type WorksWithSource,
} from '../lib/customize-harness-rows';
import type { UnifiedPluginEntry } from '../lib/unified-plugin-entry';
import { GitHubIcon } from '../icons/AppIcons';
import { ClaudeLogo } from '../icons/ClaudeLogo';
import { CodexLogo } from '../icons/CodexLogo';
import { CursorLogo } from '../icons/CursorLogo';
import { OpenCodeLogo } from '../icons/OpenCodeLogo';
import { Tooltip } from '../primitives/Tooltip';
import {
  PluginWorksWith,
  type PluginWorksWithRow,
} from './PluginHarnessConnections';

const MAX_CHIP_BADGES = 2;

const CHIP_NAMES: Readonly<Record<CustomizeDiscoveryHarness, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  opencode: 'OpenCode',
};

function harnessFullName(harness: CustomizeDiscoveryHarness): string {
  return (
    CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS.find(
      (option) => option.value === harness,
    )?.label ?? CHIP_NAMES[harness]
  );
}

function nameList(harnesses: readonly CustomizeDiscoveryHarness[]): string {
  const names = harnesses.map(harnessFullName);
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function HarnessMark({
  harness,
  muted = false,
}: {
  readonly harness: CustomizeDiscoveryHarness;
  readonly muted?: boolean;
}): JSX.Element {
  const { px } = BADGE_ICON_BY_SIZE.regular;
  const className = `${BADGE_ICON_BY_SIZE.regular.className}${muted ? ' fg-disabled' : ''}`;
  switch (harness) {
    case 'claude':
      return <ClaudeLogo width={px} height={px} className={className} />;
    case 'codex':
      return <CodexLogo width={px} height={px} className={className} />;
    case 'cursor':
      return <CursorLogo width={px} height={px} className={className} />;
    case 'copilot':
      return <GitHubIcon size={px} exactSize className={className} />;
    case 'opencode':
      return <OpenCodeLogo width={px} height={px} className={className} />;
  }
}

function isChipHarness(id: string): id is CustomizeDiscoveryHarness {
  return Object.prototype.hasOwnProperty.call(CHIP_NAMES, id);
}

function HarnessRowChips({
  entryId,
  rows,
}: {
  readonly entryId: string;
  readonly rows: readonly CustomizeHarnessRow[];
}): JSX.Element | null {
  const chipRows = rows.flatMap((row) =>
    isChipHarness(row.id) ? [{ ...row, harness: row.id }] : [],
  );
  if (chipRows.length === 0) return null;
  const chip = badgeClassName('neutral');
  const working = chipRows.filter((row) => row.support !== 'none');
  if (working.length === 0) return null;
  const overflow = working.length > MAX_CHIP_BADGES;
  const shownRows = overflow ? working.slice(0, MAX_CHIP_BADGES - 1) : working;
  const hiddenRows = overflow ? working.slice(MAX_CHIP_BADGES - 1) : [];
  return (
    <span
      data-testid={`customize-row-works-with-${entryId}`}
      className="pointer-events-auto flex shrink-0 items-center gap-1"
    >
      <span className="sr-only">
        {`Works with the ${nameList(working.map((row) => row.harness))} ${working.length === 1 ? 'harness' : 'harnesses'}`}
      </span>
      {shownRows.map((row) => (
        <Tooltip key={row.harness} label={row.tooltip}>
          <span
            aria-hidden="true"
            data-testid={`customize-row-works-with-${entryId}-${row.harness}`}
            data-harness-support={row.support}
            className={chip}
          >
            <HarnessMark harness={row.harness} />
          </span>
        </Tooltip>
      ))}
      {overflow && (
        <Tooltip
          label={
            <span className="flex flex-col gap-0.5">
              {chipRows.map((row) => (
                <span key={row.harness}>{row.tooltip}</span>
              ))}
            </span>
          }
        >
          <span
            aria-hidden="true"
            data-testid={`customize-row-works-with-${entryId}-more`}
            className={chip}
          >
            {`+${hiddenRows.length}`}
          </span>
        </Tooltip>
      )}
    </span>
  );
}

export function CustomizeWorksWithChips({
  entry,
}: {
  readonly entry: Pick<
    UnifiedPluginEntry,
    | 'id'
    | 'providerSupport'
    | 'harnessCompatibility'
    | 'marketplaceListings'
    | 'chatGptAppStandIn'
    | 'harnessRows'
    | 'alsoAvailableFrom'
  > &
    Partial<Pick<UnifiedPluginEntry, 'state'>>;
}): JSX.Element | null {
  const rows = customizeEntryHarnessRows(entry);
  if (rows !== undefined)
    return <HarnessRowChips entryId={entry.id} rows={rows} />;
  const chips = customizeWorksWithChips(entry);
  const shown = [...new Set([...chips.shown, ...chips.more])];
  if (shown.length === 0) return null;
  const chip = badgeClassName('neutral');
  const overflow = shown.length > MAX_CHIP_BADGES;
  const visible = overflow ? shown.slice(0, MAX_CHIP_BADGES - 1) : shown;
  const hidden = overflow ? shown.slice(MAX_CHIP_BADGES - 1) : [];
  return (
    <span
      data-testid={`customize-row-works-with-${entry.id}`}
      className="pointer-events-auto flex shrink-0 items-center gap-1"
    >
      <span className="sr-only">
        {`Works with the ${nameList(shown)} ${shown.length === 1 ? 'harness' : 'harnesses'}`}
      </span>
      {visible.map((harness) => (
        <Tooltip
          key={harness}
          label={customizeWorksWithChipLabel(
            entry,
            harness,
            harnessFullName(harness),
          )}
        >
          <span
            aria-hidden="true"
            data-testid={`customize-row-works-with-${entry.id}-${harness}`}
            className={chip}
          >
            <HarnessMark harness={harness} />
          </span>
        </Tooltip>
      ))}
      {overflow && (
        <Tooltip
          label={
            <span className="flex flex-col gap-0.5">
              {CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS.map(({ value: harness }) => (
                <span key={harness}>
                  {shown.includes(harness)
                    ? customizeWorksWithChipLabel(
                        entry,
                        harness,
                        harnessFullName(harness),
                      )
                    : `${harnessFullName(harness)}: not supported`}
                </span>
              ))}
            </span>
          }
        >
          <span
            aria-hidden="true"
            data-testid={`customize-row-works-with-${entry.id}-more`}
            className={chip}
          >
            {`+${hidden.length}`}
          </span>
        </Tooltip>
      )}
    </span>
  );
}

export type CustomizeLiveHarnesses = Partial<
  Readonly<Record<CustomizeDiscoveryHarness, boolean | null>>
>;

export function customizeWorksWithRows(
  entry: Parameters<typeof CustomizeWorksWithChips>[0]['entry'] &
    Pick<UnifiedPluginEntry, 'state' | 'harnessInstalls'> &
    Partial<Pick<UnifiedPluginEntry, 'ref' | 'integration' | 'surface'>>,
  live?: CustomizeLiveHarnesses,
  notAddedYet = entry.state === 'available',
  source?: WorksWithSource,
  onOpenEntryId?: (entryId: string) => void,
): PluginWorksWithRow[] {
  const copySource = (
    entryId: string,
    name: string,
  ): Pick<PluginWorksWithRow, 'marketplace'> =>
    source === undefined
      ? {}
      : {
          marketplace: {
            name,
            ...(onOpenEntryId
              ? { onOpen: (): void => onOpenEntryId(entryId) }
              : {}),
          },
        };
  const rows = customizeEntryHarnessRows(entry, !notAddedYet);
  if (rows !== undefined) {
    const installedListings = (
      notAddedYet ? [] : (entry.marketplaceListings ?? [])
    ).filter(
      (listing) =>
        listing.state === 'installed' || listing.state === 'needs-auth',
    );
    return rows.map((row) => {
      const listing =
        row.installation === 'Installed'
          ? undefined
          : installedListings.find((candidate) =>
              candidate.harnessRows?.some(
                (theirs) =>
                  theirs.id === row.id && theirs.installation === 'Installed',
              ),
            );
      const base = { id: row.id, name: row.name };
      if (listing !== undefined)
        return {
          ...base,
          installation: 'Installed',
          ...copySource(
            listing.id,
            listing.marketplaceSourceName ??
              listing.sourceLabel ??
              listing.name,
          ),
        };
      return {
        ...base,
        installation: row.installation,
        ...(row.copy !== undefined
          ? copySource(row.copy.entryId, row.copy.marketplace)
          : ownHarnessSource(row, source)),
      };
    });
  }
  const listings = [entry, ...(entry.marketplaceListings ?? [])];
  const liveHarnesses = listings.some(
    (listing) => listing.harnessCompatibility !== undefined,
  )
    ? undefined
    : live;
  const supported = new Set(customizeWorksWithHarnesses(entry));
  const failedLive = new Set<CustomizeDiscoveryHarness>();
  for (const { value } of CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS) {
    if (liveHarnesses?.[value] !== true || supported.has(value)) continue;
    supported.add(value);
    if (
      listings.some((listing) =>
        listing.harnessInstalls?.failed.some(
          (failure) => failure.harness === value,
        ),
      ) &&
      !listings.some((listing) =>
        listing.harnessInstalls?.installed.some((harness) => harness === value),
      )
    )
      failedLive.add(value);
  }
  const copyRead =
    !notAddedYet ||
    listings.some(
      (listing) =>
        listing !== entry &&
        (listing.state === 'installed' || listing.state === 'needs-auth'),
    );
  const installedVia = new Set(
    listings
      .filter(
        (listing) =>
          !notAddedYet &&
          listing !== entry &&
          (listing.state === 'installed' || listing.state === 'needs-auth'),
      )
      .flatMap((listing) =>
        customizeWorksWithHarnesses({ ...listing, marketplaceListings: [] }),
      ),
  );
  const verified = (harness: CustomizeDiscoveryHarness): boolean =>
    copyRead ||
    listings.some(
      (listing) =>
        listing.harnessCompatibility?.harnesses[harness] !== undefined,
    );
  const serverInstalls = mcpServerInstallEvidence(entry, live);
  return CUSTOMIZE_DISCOVERY_HARNESS_OPTIONS.map(({ value }) => {
    const row = {
      id: value,
      name: CHIP_NAMES[value],
      installation: installationOf(value),
    };
    return installedVia.has(value)
      ? row
      : { ...row, ...ownHarnessSource(row, source) };
  });
  function installationOf(
    value: CustomizeDiscoveryHarness,
  ): PluginWorksWithRow['installation'] {
    return !supported.has(value)
      ? liveHarnesses?.[value] === null
        ? 'Checking…'
        : verified(value)
          ? 'Not supported'
          : 'Unknown until added'
      : notAddedYet
        ? 'Not installed'
        : serverInstalls !== undefined
          ? serverInstalls(value, installedVia.has(value))
          : installedVia.has(value) || !failedLive.has(value)
            ? 'Installed'
            : 'Not installed';
  }
}

function mcpServerInstallEvidence(
  entry: Pick<UnifiedPluginEntry, 'harnessInstalls'> &
    Partial<Pick<UnifiedPluginEntry, 'ref' | 'integration' | 'surface'>>,
  live: CustomizeLiveHarnesses | undefined,
):
  | ((
      harness: CustomizeDiscoveryHarness,
      viaCopy: boolean,
    ) => PluginWorksWithRow['installation'])
  | undefined {
  const ref = entry.ref?.type;
  if (ref !== 'curated-mcp' && ref !== 'local-mcp') return undefined;
  const own =
    entry.integration?.plugin !== undefined
      ? entry.integration.mcpHarnessInstalls
      : entry.harnessInstalls;
  const record =
    own !== undefined &&
    (own.records?.some((item) => 'serverId' in item) === true ||
      own.installed.length > 0 ||
      own.failed.length > 0)
      ? own
      : undefined;
  const accountReach =
    entry.surface !== 'desktop' &&
    entry.integration?.connections.some(
      (connection) => connection.binding === 'account',
    ) === true;
  const reachesSetUp = record === undefined || accountReach;
  return (harness, viaCopy) => {
    const setUp = live?.[harness];
    if (setUp === false) return 'Not installed';
    if (viaCopy || record?.installed.includes(harness) === true)
      return 'Installed';
    if (!reachesSetUp) return 'Not installed';
    return setUp === null ? 'Checking…' : 'Installed';
  };
}

export function CustomizeEntryWorksWith({
  entry,
  checking = false,
  liveHarnesses,
  notAddedYet,
  source,
  onOpenEntryId,
}: {
  readonly entry: Parameters<typeof customizeWorksWithRows>[0];
  readonly checking?: boolean;
  readonly liveHarnesses?: CustomizeLiveHarnesses;
  readonly notAddedYet?: boolean;
  readonly source?: WorksWithSource;
  readonly onOpenEntryId?: (entryId: string) => void;
}): JSX.Element | null {
  const rows = customizeWorksWithRows(
    entry,
    liveHarnesses,
    notAddedYet,
    source,
    onOpenEntryId,
  );
  return (
    <PluginWorksWith
      rows={
        checking
          ? rows.map((row) =>
              row.installation === 'Unknown until added'
                ? { ...row, installation: 'Checking…' }
                : row,
            )
          : rows
      }
      caption="Installation by harness"
    />
  );
}
