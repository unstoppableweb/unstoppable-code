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

export type CustomizeHarnessTableRow = PluginHarnessConnectionRow & {
  readonly support: CustomizeHarnessSupport;
  readonly note?: string;
  readonly via?: PluginHarnessViaCopy;
  readonly alternative?: { label: string; onOpen: () => void };
  readonly marketplace?: PluginWorksWithRow['marketplace'];
};

export function customizeHarnessTableRows(
  own: readonly (PluginHarnessConnectionRow & { readonly note?: string })[],
  alternatives: readonly UnifiedEntryAlternative[] | undefined,
  onOpenEntryId?: (entryId: string) => void,
  onAddCopies?: (promised: readonly HarnessCompatibilityHarness[]) => void,
  harnessesNotSetUp: readonly HarnessCompatibilityHarness[] = [],
): {
  readonly rows: CustomizeHarnessTableRow[];
  readonly mcpServerVia: PluginMcpServerVia[];
  readonly usedCopies: ReadonlySet<string>;
} {
  const usedCopies = new Set<string>();
  const mcpServerVia: PluginMcpServerVia[] = [];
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
        const copy =
          row.installation === 'Not supported'
            ? alternatives?.find((copy) =>
                copy.addsWithItem?.some((harness) => harness === row.id),
              )
            : undefined;
        if (copy === undefined) return base;
        const unready = notSetUp(row.id);
        if (unready !== undefined)
          return { ...base, note: harnessSetUpReason(unready, row.name) };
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
