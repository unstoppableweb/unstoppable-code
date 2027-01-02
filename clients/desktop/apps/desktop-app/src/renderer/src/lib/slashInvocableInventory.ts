import type {
  ChatTabPluginSelections,
  InvocableInventoryEntry,
  InvocableInventoryProvider,
  ResolveInvocableSelectionRequest,
  ResolveInvocableSelectionResponse,
  PluginSelectionTombstones,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { PluginInfo } from '@canopy/execution-engine/types/plugins';
import { appendEnableRef } from '@canopy/desktop-shared/lib/slash-invocable-inventory';

export {
  appendEnableRef,
  buildSlashInventoryCommands,
  flattenCollectionRefs,
  inventoryRowNeedsResolution,
  type BuildSlashInventoryCommandsParams,
  type CollectionEnabledRefs,
  type SlashInventoryCommand,
  type SlashInventoryCommandLists,
} from '@canopy/desktop-shared/lib/slash-invocable-inventory';

export const INVENTORY_ENABLE_ERROR_COPY =
  'Could not enable that item. Try again or use the Plugins picker.';

export interface RunInventorySelectionDeps {
  prepareCodexCompatibilityPlugin: (
    marketplaceId: string,
    pluginName: string,
  ) => Promise<IPCResult<PluginInfo>>;
  resolveSelection: (
    request: ResolveInvocableSelectionRequest,
  ) => Promise<IPCResult<ResolveInvocableSelectionResponse>>;
  applySelections: (next: ChatTabPluginSelections) => void | Promise<void>;
  insertResolvedText: (insertText: string) => void;
  onError: () => void;
  refreshInventory: () => void;
}

export interface RunInventorySelectionParams {
  entry: InvocableInventoryEntry;
  providerType: InvocableInventoryProvider;
  currentSelections: ChatTabPluginSelections;
  chatTombstones?: PluginSelectionTombstones;
  projectPath?: string;
  deps: RunInventorySelectionDeps;
}

export type InventorySelectionStatus =
  | 'inserted'
  | 'prepare-failed'
  | 'resolve-failed'
  | 'save-failed';

export async function runInventorySelection(
  params: RunInventorySelectionParams,
): Promise<InventorySelectionStatus> {
  const {
    entry,
    providerType,
    currentSelections,
    chatTombstones,
    projectPath,
    deps,
  } = params;
  const nextSelections = appendEnableRef(currentSelections, entry.enableRef);

  if (entry.requiresCodexCompatPrepare && entry.enableRef.kind === 'plugin') {
    try {
      const prepared = await deps.prepareCodexCompatibilityPlugin(
        entry.enableRef.marketplaceId,
        entry.enableRef.pluginName,
      );
      if (!prepared.success) {
        deps.onError();
        return 'prepare-failed';
      }
    } catch {
      deps.onError();
      return 'prepare-failed';
    }
  }

  let resolved: IPCResult<ResolveInvocableSelectionResponse>;
  try {
    resolved = await deps.resolveSelection({
      providerType,
      entry,
      selections: nextSelections,
      ...(chatTombstones ? { chatTombstones } : {}),
      ...(projectPath ? { projectPath } : {}),
    });
  } catch {
    deps.onError();
    deps.refreshInventory();
    return 'resolve-failed';
  }

  if (!resolved.success || !resolved.data) {
    deps.onError();
    deps.refreshInventory();
    return 'resolve-failed';
  }

  if (entry.enableRef.kind !== 'none') {
    try {
      await deps.applySelections(nextSelections);
    } catch (error) {
      reportClientAppError(error);
      deps.onError();
      return 'save-failed';
    }
  }
  deps.insertResolvedText(resolved.data.insertText);
  return 'inserted';
}
