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

/** The most badges a tile shows; a third harness folds into a "+N" badge. */
const MAX_CHIP_BADGES = 2;

/** A harness's short name; the Works with filter keeps the full names. */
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

/** "Claude Code, Codex and Cursor". */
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
  /** Not supported: the mark takes the muted text color. */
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
      // GitHub retired Copilot's own icon and mascot head; the approved
      // product lockup is the Invertocat beside "Copilot"
      // (https://brand.github.com/brand-identity/copilot).
      return <GitHubIcon size={px} exactSize className={className} />;
    case 'opencode':
      return <OpenCodeLogo width={px} height={px} className={className} />;
  }
}

/**
 * A Customize row's "Works with" chips (CAN-6813): one logo chip per
 * harness it works with, at most two badges, the second a "+N" counter past
 * that; each tooltip names its harness. Reads the CAN-6807 compatibility
 * through `customizeWorksWithChips`, which falls back to the published harness.
 */
function isChipHarness(id: string): id is CustomizeDiscoveryHarness {
  return Object.prototype.hasOwnProperty.call(CHIP_NAMES, id);
}

/**
 * A plugin's chips from the one harness reading its page's Works with table
 * also uses (`customizeHarnessRows`): every offered harness, in the table's
 * order. A harness a copy found elsewhere serves looks like one this copy
 * serves; one nothing serves is muted. Each tooltip says where it comes from.
 */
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
  // At most two badges, and only the harnesses it works in (Sergii's QA):
  // past two, the second badge becomes a "+N" counter whose tooltip lists
  // every harness the way the page's Works with table reads it.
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
  // One chip per harness, never the same harness twice.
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

/**
 * The harnesses a host reaches right now, from its own live reading (the
 * desktop's signed-in Claude and Codex, and an enabled Cursor): `true` live,
 * `false` not, `null` still checking. A harness left out is one the host
 * cannot read.
 */
export type CustomizeLiveHarnesses = Partial<
  Readonly<Record<CustomizeDiscoveryHarness, boolean | null>>
>;

/**
 * A detail page's Works with rows, from the same selector as the tile's
 * chips: the entry's harness rows when it has them, else every harness with
 * whether this item works there (installed items read Installed; an MCP
 * server reads its install record and the harnesses `live` reads as set up,
 * see `mcpServerInstallEvidence`). Without compatibility metadata, a harness
 * `live` reports reachable works too: the published fallback cannot know a
 * custom server reaches Cursor.
 */
export function customizeWorksWithRows(
  entry: Parameters<typeof CustomizeWorksWithChips>[0]['entry'] &
    Pick<UnifiedPluginEntry, 'state' | 'harnessInstalls'> &
    Partial<Pick<UnifiedPluginEntry, 'ref' | 'integration' | 'surface'>>,
  live?: CustomizeLiveHarnesses,
  /**
   * Whether the host knows this item is not added, when its state says
   * otherwise (a curated plugin on disk reads `installed` before a harness
   * has it).
   */
  notAddedYet = entry.state === 'available',
  /** A plugin's source: its rows name a marketplace and a support label. */
  source?: WorksWithSource,
  onOpenEntryId?: (entryId: string) => void,
): PluginWorksWithRow[] {
  // A harness another copy serves names that copy's marketplace, opening the
  // copy, and never this listing's support label.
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
    // An installed copy in the group (another marketplace's listing) fills
    // the harnesses it serves, once this listing is added: before that its
    // Add installs this listing, not the copy (Sergii's QA B).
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
  // Compatibility metadata on any copy is authoritative; only without it
  // does the host's live reading add harnesses.
  const liveHarnesses = listings.some(
    (listing) => listing.harnessCompatibility !== undefined,
  )
    ? undefined
    : live;
  const supported = new Set(customizeWorksWithHarnesses(entry));
  // The live reading is device-wide, so a harness it alone adds reads Not
  // installed when this item's own install there failed (no copy landed it).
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
  // Not added, and no copy's files read: only the marketplace's own
  // harness is known, so the others are unknown rather than unsupported.
  // Per harness: compatibility may cover only some of them.
  const copyRead =
    !notAddedYet ||
    listings.some(
      (listing) =>
        listing !== entry &&
        (listing.state === 'installed' || listing.state === 'needs-auth'),
    );
  // A harness an installed copy in the group serves reads Installed, once
  // this item is added: a not-added item's Add installs it, not the copy.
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
      ? // A harness still being read is not known to be unsupported yet.
        liveHarnesses?.[value] === null
        ? 'Checking…'
        : verified(value)
          ? 'Not supported'
          : 'Unknown until added'
      : // Not added: a copy's installs count only once this item is added.
        notAddedYet
        ? 'Not installed'
        : serverInstalls !== undefined
          ? serverInstalls(value, installedVia.has(value))
          : installedVia.has(value) || !failedLive.has(value)
            ? 'Installed'
            : 'Not installed';
  }
}

/**
 * An added MCP server's installation in one harness (CAN-9843), or
 * `undefined` for any other item, which keeps the rule above. Sessions load
 * a selected server in every set-up harness whose adapter accepts it; One
 * Add records exactly that per harness, so the server's own record is the
 * evidence where it exists. Without one (an account connection, which every
 * harness reaches through the account proxy, or a server saved before
 * records), every supported harness has it. Either way a harness the host
 * reads as not set up can't load it.
 */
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
  // A folded plugin's results are merged into `harnessInstalls`; only the
  // server's own record speaks for the server.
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
  // An account connection on the card reaches every set-up harness through
  // the account proxy, whatever this device's own server recorded. A
  // desktop-only card's leftover account connection reaches nothing: the
  // cloud never runs that server (REG-3035), so only its record counts.
  const accountReach =
    entry.surface !== 'desktop' &&
    entry.integration?.connections.some(
      (connection) => connection.binding === 'account',
    ) === true;
  // Every set-up harness reaches a server without a record, or one the card
  // also connects through the account.
  const reachesSetUp = record === undefined || accountReach;
  return (harness, viaCopy) => {
    const setUp = live?.[harness];
    if (setUp === false) return 'Not installed';
    // A recorded install stands while the set-up reading loads.
    if (viaCopy || record?.installed.includes(harness) === true)
      return 'Installed';
    if (!reachesSetUp) return 'Not installed';
    return setUp === null ? 'Checking…' : 'Installed';
  };
}

/** The Works with table for an entry, as its tile's chips read it. */
export function CustomizeEntryWorksWith({
  entry,
  checking = false,
  liveHarnesses,
  notAddedYet,
  source,
  onOpenEntryId,
}: {
  readonly entry: Parameters<typeof customizeWorksWithRows>[0];
  /** A preview of the plugin's files is being read: unknown rows say so. */
  readonly checking?: boolean;
  /** The host's live harness reading, for entries without compatibility. */
  readonly liveHarnesses?: CustomizeLiveHarnesses;
  /** The host's answer for an item its state calls added; see `customizeWorksWithRows`. */
  readonly notAddedYet?: boolean;
  /** A plugin's source (CAN-7546), for the Marketplace column; not for MCP. */
  readonly source?: WorksWithSource;
  /** Opens the copy that serves a harness. */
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
