import {
  isItemInstallHarness,
  type HarnessCompatibilityHarness,
} from '@canopy/protocol/plugins';
import type {
  PluginHarnessConnectionRow,
  PluginHarnessViaCopy,
  PluginMcpServerVia,
  PluginWorksWithRow,
} from '@canopy/ui-shared/components';
import {
  customizeHarnessRows,
  harnessSetUpReason,
  type CustomizeHarnessSupport,
  type UnifiedEntryAlternative,
} from '@canopy/ui-shared/lib';

/** A Works with table row in New Customize, with where its support comes from. */
export type CustomizeHarnessTableRow = PluginHarnessConnectionRow & {
  readonly support: CustomizeHarnessSupport;
  readonly note?: string;
  readonly via?: PluginHarnessViaCopy;
  readonly alternative?: { label: string; onOpen: () => void };
  /** The marketplace of the copy that serves this harness (CAN-7546). */
  readonly marketplace?: PluginWorksWithRow['marketplace'];
};

/**
 * New Customize's Works with table (Sergii's QA): the same
 * `customizeHarnessRows` a tile's chips read, so the table and the chips
 * always agree. A harness another copy serves names that copy, linked.
 *
 * A promise row ("Adds Slack for Claude") offers Add only for a harness the
 * host can install for (CAN-9849): one in `harnessesNotSetUp` says why
 * instead, and its copy stays under Other versions. This is the one place
 * both promises (`addsWithItem`, `addedWithItem`) become an Add.
 */
export function customizeHarnessTableRows(
  own: readonly (PluginHarnessConnectionRow & { readonly note?: string })[],
  alternatives: readonly UnifiedEntryAlternative[] | undefined,
  onOpenEntryId?: (entryId: string) => void,
  /**
   * Installs the copies an installed item is missing, for a harness a copy
   * would serve: the same one Add for every harness, run again. Called with
   * the harnesses whose rows offered that Add.
   */
  onAddCopies?: (promised: readonly HarnessCompatibilityHarness[]) => void,
  /**
   * The harnesses the host knows are not set up, so an Add can't install
   * for them. Omitted where the host can't tell: every promise stands.
   */
  harnessesNotSetUp: readonly HarnessCompatibilityHarness[] = [],
): {
  readonly rows: CustomizeHarnessTableRow[];
  /** Harnesses whose MCP server is another copy's. */
  readonly mcpServerVia: PluginMcpServerVia[];
  /** The copies the rows name, so Other versions doesn't repeat them. */
  readonly usedCopies: ReadonlySet<string>;
} {
  const usedCopies = new Set<string>();
  const mcpServerVia: PluginMcpServerVia[] = [];
  // The harnesses whose rows offer the one Add, so its caller can tell the
  // person about one it couldn't add for.
  const promised: HarnessCompatibilityHarness[] = [];
  const addCopies = onAddCopies
    ? (): void => onAddCopies([...promised])
    : undefined;
  const notSetUp = (id: string): HarnessCompatibilityHarness | undefined =>
    harnessesNotSetUp.find((harness) => harness === id);
  const offerAdd = (id: string): void => {
    if (isItemInstallHarness(id) && !promised.includes(id)) promised.push(id);
  };
  const rows = customizeHarnessRows(own, alternatives).map(
    (row): CustomizeHarnessTableRow => {
      const base = {
        id: row.id,
        name: row.name,
        installation: row.installation,
        support: row.support,
        ...(row.note !== undefined ? { note: row.note } : {}),
        ...(row.failureDetail !== undefined
          ? { failureDetail: row.failureDetail }
          : {}),
      };
      if (row.copy === undefined) {
        // A harness the item can't serve, that a native copy its one Add
        // brings along would (`addsWithItem`, the rule main's Add installs
        // by, never a copy already installed for it): say so before the Add.
        // Any other copy stays under Other versions.
        const copy =
          row.installation === 'Not supported'
            ? alternatives?.find((copy) =>
                copy.addsWithItem?.some((harness) => harness === row.id),
              )
            : undefined;
        if (copy === undefined) return base;
        // A harness that isn't set up says why, whether or not this page
        // offers the Add right now (none before the item is added, none while
        // one runs).
        const unready = notSetUp(row.id);
        if (unready !== undefined)
          return { ...base, note: harnessSetUpReason(unready, row.name) };
        // Only a host that runs the one Add (`addCopies`) promises it: the
        // Portal never installs copies.
        if (addCopies === undefined) return base;
        usedCopies.add(copy.entryId);
        offerAdd(row.id);
        return {
          ...base,
          note: `Adds ${copy.copyBase?.name ?? copy.label} for ${row.name}`,
          alternative: { label: 'Add', onOpen: addCopies },
        };
      }
      const { entryId } = row.copy;
      // Not installed yet: say what Add brings, and offer it here so the
      // item needs no second Add. Only a copy the item's Add brings along is
      // promised; any other stays under Other versions.
      if (row.installation !== 'Installed') {
        const addable = alternatives?.some(
          (copy) => copy.entryId === entryId && copy.addedWithItem === true,
        );
        if (addable !== true) return base;
        const unready = notSetUp(row.id);
        if (unready !== undefined)
          return { ...base, note: harnessSetUpReason(unready, row.name) };
        usedCopies.add(entryId);
        if (addCopies) offerAdd(row.id);
        return {
          ...base,
          note: `Adds ${row.copy.base.name} for ${row.name}`,
          ...(addCopies
            ? { alternative: { label: 'Add', onOpen: addCopies } }
            : {}),
        };
      }
      usedCopies.add(entryId);
      const via: PluginHarnessViaCopy = {
        name: row.copy.name,
        ...(row.copy.source !== undefined ? { source: row.copy.source } : {}),
        ...(onOpenEntryId
          ? { onOpen: (): void => onOpenEntryId(entryId) }
          : {}),
      };
      if (
        alternatives?.some(
          (copy) => copy.entryId === entryId && copy.hasMcpServers === true,
        )
      )
        mcpServerVia.push({
          harness: row.id,
          via,
          installed: row.installation === 'Installed',
        });
      return {
        ...base,
        via,
        marketplace: {
          name: row.copy.marketplace,
          ...(via.onOpen ? { onOpen: via.onOpen } : {}),
        },
      };
    },
  );
  return { rows, mcpServerVia, usedCopies };
}
