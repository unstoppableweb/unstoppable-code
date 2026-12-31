import {
  aggregateInstalledItemStatus,
  installedItemKey,
  installedItemTargetForEntry,
  type InstalledItemMutationResult,
  type InstalledItemRef,
  type InstalledItemNotice,
  type InstalledItemSnapshot,
  type InstalledItemSnapshotEntry,
  type InstalledItemStatus,
  type InstalledItemTarget,
  type InstalledItemUninstallTarget,
  type SetInstalledItemStatusRequest,
  type UninstallInstalledItemRequest,
} from '@canopy/protocol/installed-items';
import type { UnifiedEntryRef } from '@canopy/protocol/unified-entry';
import type {
  UnifiedPluginEntry,
  UnifiedEntryConnection,
} from './unified-plugin-entry';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/protocol/plugins';

export const INSTALLED_ITEM_STATUS_ORDER: readonly InstalledItemStatus[] = [
  'active',
  'available',
  'disabled',
];

export const INSTALLED_ITEM_STATUS_COPY: Record<
  InstalledItemStatus,
  { readonly label: string; readonly description: string }
> = {
  active: {
    label: 'Always on',
    description: 'Added to new chats by default',
  },
  available: {
    label: 'On demand',
    description: 'Left out of new chats until you or an agent call it',
  },
  disabled: {
    label: 'Disabled',
    description: 'Off everywhere until you turn it back on',
  },
};

export const ACTIVE_PLUGINS_LABEL = 'Active plugins';

export function activePluginsCountText(count: number): string {
  return count === 0 ? 'No active plugins' : `${String(count)} active`;
}

export function installedMcpServersSummaryText({
  installed,
  active,
}: {
  readonly installed: number;
  readonly active: number;
}): string {
  if (installed === 0) return 'No MCP servers installed yet.';
  const noun = installed === 1 ? 'MCP server' : 'MCP servers';
  return `${String(installed)} ${noun} installed, ${String(active)} active.`;
}

export interface SelectionTableCopy {
  readonly headerLabel: string;
  readonly rowLabel: (name: string) => string;
  readonly countTooltip: (summary: string) => string;
  readonly selectedFilterLabel: string;
  readonly unselectedFilterLabel: string;
  readonly rowStateText?: (selected: boolean) => string;
}

export const DEFAULT_SELECTION_TABLE_COPY: SelectionTableCopy = {
  headerLabel: 'Selected',
  rowLabel: (name) => `Select ${name}`,
  countTooltip: (summary) => `${summary} selected`,
  selectedFilterLabel: 'Selected',
  unselectedFilterLabel: 'Not selected',
};

export interface PluginPickerSelectionCopy extends SelectionTableCopy {
  readonly title: string;
  readonly countText: (count: number) => string;
}

export const ACTIVE_PLUGINS_SELECTION_COPY: PluginPickerSelectionCopy = {
  title: ACTIVE_PLUGINS_LABEL,
  countText: activePluginsCountText,
  headerLabel: INSTALLED_ITEM_STATUS_COPY.active.label,
  rowLabel: (name) => `Make ${name} active`,
  countTooltip: (summary) => `${summary} active`,
  selectedFilterLabel: INSTALLED_ITEM_STATUS_COPY.active.label,
  unselectedFilterLabel: 'Not active',
};

export const ORCHESTRATOR_PLUGINS_LABEL = 'Orchestrator plugins';

export function orchestratorPluginsCountText(count: number): string {
  return count === 0 ? 'None added' : `${count} added`;
}

export const ORCHESTRATOR_PLUGINS_SELECTION_COPY: PluginPickerSelectionCopy = {
  title: ORCHESTRATOR_PLUGINS_LABEL,
  countText: orchestratorPluginsCountText,
  headerLabel: 'Added',
  rowLabel: (name) => `Add ${name}`,
  countTooltip: (summary) => `${summary} added`,
  selectedFilterLabel: 'Added',
  unselectedFilterLabel: 'Not added',
  rowStateText: (selected) => (selected ? 'Added' : 'Not added'),
};

export const BOT_PLUGINS_LABEL = 'Plugins';

export const BOT_PLUGINS_DESCRIPTION =
  'Loaded when this Bot starts a new chat.';

export const BOT_PLUGINS_SELECTION_COPY: PluginPickerSelectionCopy = {
  ...ORCHESTRATOR_PLUGINS_SELECTION_COPY,
  title: BOT_PLUGINS_LABEL,
};

export function installedItemStatusDescription(
  status: InstalledItemStatus,
  targetKind?: InstalledItemTarget['kind'],
): string {
  if (status === 'available' && targetKind !== undefined) {
    if (targetKind === 'skill') return 'Type / and the skill name to use it';
    if (targetKind !== 'plugin') return 'Loads when you or an agent need it';
  }
  return INSTALLED_ITEM_STATUS_COPY[status].description;
}

export const INSTALLED_ITEM_STATUS_DESCRIPTION_LINE =
  'Active items are used in new chats by default or in specific projects. Available ones load when you or an agent need them. Disabled ones stay installed but are hidden.';

export type InstalledStatusFilterValue =
  | InstalledItemStatus
  | 'update-available';

const INSTALLED_STATUS_FILTER_VALUES: readonly InstalledStatusFilterValue[] = [
  ...INSTALLED_ITEM_STATUS_ORDER,
  'update-available',
];

export function parseInstalledStatusFilter(
  value: unknown,
): InstalledStatusFilterValue | undefined {
  return INSTALLED_STATUS_FILTER_VALUES.find((filter) => filter === value);
}

export function installedStatusFilterEmptyText(
  status: InstalledStatusFilterValue,
): string {
  if (status === 'update-available') return 'No updates are available.';
  return `Nothing is ${INSTALLED_ITEM_STATUS_COPY[status].label.toLowerCase()}.`;
}

export function installedItemTargetKey(target: InstalledItemTarget): string {
  return target.kind === 'mcp-server'
    ? JSON.stringify(['v1', target.kind, target.serverId])
    : installedItemKey(target);
}

export function findInstalledItem(
  snapshot: InstalledItemSnapshot,
  target: InstalledItemTarget,
): InstalledItemSnapshotEntry | undefined {
  const key = installedItemTargetKey(target);
  return snapshot.items.find(
    (item) => installedItemTargetKey(item.target) === key,
  );
}

export function deviceServerDeletedWithIncompleteCleanup(
  result: InstalledItemMutationResult,
  target: InstalledItemTarget,
): boolean {
  if (target.kind !== 'mcp-server') return false;
  const key = installedItemTargetKey(target);
  return result.errors.some(
    (error) =>
      error.code === 'uninstall_incomplete' &&
      error.serverRemoved === true &&
      installedItemTargetKey(error.target) === key,
  );
}

export function installedSelectionIsDisabled(
  snapshot: InstalledItemSnapshot,
  ref: InstalledItemRef,
): boolean {
  if (ref.kind === 'mcp-config') {
    const account = snapshot.items.find(
      (item) =>
        item.target.kind === 'account-mcp' &&
        (item.selectionRef?.serverId === ref.serverId ||
          `account:${item.target.connectionId}` === ref.serverId) &&
        item.selectionRef?.configId === ref.configId,
    );
    if (account) return account.status === 'disabled';
  }
  return findInstalledItem(snapshot, ref)?.status === 'disabled';
}

export type InstalledItemSnapshotState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'unsupported'; readonly reason: string }
  | {
      readonly kind: 'ready';
      readonly snapshot: InstalledItemSnapshot;
      readonly syncedAt?: string;
      readonly syncPaused?: { readonly deviceName: string | null };
    };

export type InstalledEntryStatusState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'read-only'; readonly reason: string }
  | {
      readonly kind: 'fixed';
      readonly status: InstalledItemStatus;
      readonly reason: string;
    }
  | {
      readonly kind: 'ready';
      readonly item: InstalledItemSnapshotEntry;
      readonly configurations: readonly InstalledItemSnapshotEntry[];
    };

export type InstalledEntryStatusStates = Readonly<
  Record<string, InstalledEntryStatusState>
>;

const STATUS_REF_TYPES: ReadonlySet<UnifiedEntryRef['type']> = new Set([
  'marketplace-plugin',
  'skill',
  'local-collection',
  'local-mcp',
  'mcp-server',
  'curated-plugin',
  'curated-mcp',
]);

export const BUILT_IN_WORKFLOW_STATUS_REASON =
  "Built-in workflows are always available and can't be turned off.";

export function alwaysAvailableReason(
  entry: Pick<UnifiedPluginEntry, 'ref'>,
): string | undefined {
  return entry.ref.type === 'pipeline' && entry.ref.source === 'bundled'
    ? BUILT_IN_WORKFLOW_STATUS_REASON
    : undefined;
}

export const PROVIDER_CONNECTED_STATUS_REASON =
  'Active in chats through your connected provider account. Disconnect it there to turn it off.';

function providerConnected(
  ref: UnifiedEntryRef,
  connections: readonly UnifiedEntryConnection[] | undefined,
): boolean {
  return (
    ref.type === 'curated-mcp' &&
    connections !== undefined &&
    connections.length > 0 &&
    connections.every(
      (connection) =>
        connection.binding === 'provider' && connection.state === 'installed',
    )
  );
}

export function entryHasInstalledStatus(
  entry: Pick<UnifiedPluginEntry, 'state' | 'ref' | 'integration'>,
  state?: InstalledItemSnapshotState,
): boolean {
  if (!STATUS_REF_TYPES.has(entry.ref.type)) return false;
  if (entry.state !== 'available') return true;
  if (state?.kind !== 'ready') return false;
  const resolved = installedEntryStatusState(
    entry.ref,
    state,
    entry.integration?.connections,
  );
  return (
    resolved.kind === 'ready' &&
    resolved.item.notices.some((notice) => notice.code === 'partial_removal')
  );
}

export function installedEntryStatusStates(
  entries: readonly UnifiedPluginEntry[],
  state: InstalledItemSnapshotState,
): InstalledEntryStatusStates {
  const result: Record<string, InstalledEntryStatusState> = {};
  for (const entry of entries) {
    if (!entryHasInstalledStatus(entry, state)) continue;
    result[entry.id] = installedEntryStatusState(
      entry.ref,
      state,
      entry.integration?.connections,
    );
  }
  for (const entry of entries) {
    const installed = entry.installedEntryId && result[entry.installedEntryId];
    if (installed) result[entry.id] = installed;
  }
  return result;
}

export function installedEntryStatusState(
  ref: UnifiedEntryRef,
  state: InstalledItemSnapshotState,
  connections?: readonly UnifiedEntryConnection[],
): InstalledEntryStatusState {
  if (providerConnected(ref, connections))
    return {
      kind: 'fixed',
      status: 'active',
      reason: PROVIDER_CONNECTED_STATUS_REASON,
    };
  if (state.kind === 'loading') return { kind: 'loading' };
  if (state.kind === 'error')
    return { kind: 'read-only', reason: state.message };
  if (state.kind === 'unsupported')
    return { kind: 'read-only', reason: state.reason };
  let targetRef = ref;
  const bindings: Array<{
    entry: UnifiedEntryRef;
    target: InstalledItemTarget;
  }> = [];
  if (ref.type === 'curated-plugin')
    targetRef = {
      type: 'marketplace-plugin',
      marketplaceId: CURATED_PLUGIN_MARKETPLACE_ID,
      pluginName: ref.key,
    };
  if (ref.type === 'curated-mcp' && connections) {
    const items = new Map<string, InstalledItemSnapshotEntry>();
    for (const connection of connections) {
      const target: InstalledItemTarget = connection.accountConnectionId
        ? { kind: 'account-mcp', connectionId: connection.accountConnectionId }
        : { kind: 'mcp-server', serverId: connection.serverId };
      const item = findInstalledItem(state.snapshot, target);
      if (item) items.set(installedItemTargetKey(target), item);
    }
    if (items.size === 1)
      bindings.push({
        entry: ref,
        target: Array.from(items.values())[0].target,
      });
    if (items.size > 1) {
      const status = aggregateInstalledItemStatus(
        Array.from(items.values()).flatMap((item) => item.status ?? []),
      );
      if (status !== null)
        return {
          kind: 'fixed',
          status,
          reason: 'It has several accounts. Open it to change each one.',
        };
    }
  }
  const resolved = installedItemTargetForEntry(
    targetRef,
    state.snapshot,
    bindings,
  );
  if (!('target' in resolved))
    return { kind: 'read-only', reason: resolved.reason };
  const item = findInstalledItem(state.snapshot, resolved.target);
  if (!item)
    return {
      kind: 'read-only',
      reason: 'This item is not in the installed list.',
    };
  const configurations =
    item.target.kind === 'mcp-server'
      ? (item.configurations ?? []).flatMap((configuration) => {
          const found = findInstalledItem(state.snapshot, configuration);
          return found ? [found] : [];
        })
      : [];
  return { kind: 'ready', item, configurations };
}

export interface ActiveInstalledItemCounts {
  readonly plugins: number;
  readonly skills: number;
  readonly collections: number;
  readonly mcpServers: number;
}

export interface InstalledItemStatusSource {
  listStatus(): Promise<InstalledItemSnapshot>;
  unsupportedReason?(error: unknown): string | null;
  setStatus(
    request: SetInstalledItemStatusRequest,
  ): Promise<InstalledItemMutationResult>;
  uninstall(
    request: UninstallInstalledItemRequest,
  ): Promise<InstalledItemMutationResult>;
  subscribe?(refresh: () => Promise<boolean>): () => void;
}

export interface InstalledItemMutationOutcome {
  readonly ok: boolean;
  readonly message?: string;
  readonly notices: readonly InstalledItemNotice[];
  readonly effectiveStatus?: InstalledItemStatus;
  readonly cleanupIncomplete?: true;
  readonly copiesNotRemoved?: number;
}

export interface InstalledItemStatusController {
  readonly state: InstalledItemSnapshotState;
  readonly pendingKeys: ReadonlySet<string>;
  readonly refresh: () => void;
  readonly refreshAndReport: () => Promise<boolean>;
  readonly setStatus: (
    target: InstalledItemTarget,
    status: InstalledItemStatus,
  ) => Promise<InstalledItemMutationOutcome>;
  readonly uninstall: (
    target: InstalledItemUninstallTarget,
    companions?: UninstallInstalledItemRequest['companions'],
  ) => Promise<InstalledItemMutationOutcome>;
}
