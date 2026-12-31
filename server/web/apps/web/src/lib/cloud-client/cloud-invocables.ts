import type { SlashCommandOption } from '@canopy/ui-rich/types';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { CatalogInvocablesListParams } from '@canopy/protocol/canopy-core';
import type { CatalogInvocablesList } from '@canopy/app-core';
import {
  CAPABILITY_INVOCABLE_INVENTORY_CONTRACT_VERSION,
  isCapabilityInvocableInventoryResponse,
} from '@/lib/capabilities/invocable-inventory-contract';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

export interface CloudWorkspaceInvocableInventory {
  commands: SlashCommandOption[];
  defaultPluginSelections: RemoteControlChatTabPluginSelections | null;
}

export async function fetchCloudInvocables(
  chatId: string,
  modelDefinitionId?: string,
  webCore: WebCoreConnection | null = null,
): Promise<SlashCommandOption[]> {
  return invocableRowsToCommands(
    await fetchCloudInvocablesList(
      {
        chatId,
        ...(modelDefinitionId === undefined ? {} : { modelDefinitionId }),
      },
      webCore,
    ),
  );
}

export async function fetchCloudWorkspaceInvocables(
  workspaceId: string,
  modelDefinitionId?: string,
  pluginSelections?: RemoteControlChatTabPluginSelections,
  webCore: WebCoreConnection | null = null,
): Promise<CloudWorkspaceInvocableInventory> {
  return workspaceInvocableInventory(
    await fetchCloudInvocablesList(
      {
        workspaceId,
        ...(modelDefinitionId === undefined ? {} : { modelDefinitionId }),
        ...(pluginSelections === undefined ? {} : { pluginSelections }),
      },
      webCore,
    ),
  );
}

export async function fetchCloudInvocablesList(
  params: CatalogInvocablesListParams,
  webCore: WebCoreConnection | null,
): Promise<CatalogInvocablesList> {
  try {
    const body =
      webCore === null
        ? await routeInventory(params)
        : await webCore.invoker
            .request('core.catalog.invocables.list', params)
            .then((reply) => (reply.ok ? reply.value : null));
    if (!isCapabilityInvocableInventoryResponse(body)) return { rows: [] };
    if (!('defaultPluginSelections' in body)) return { rows: body.rows };
    const defaults: unknown = Reflect.get(body, 'defaultPluginSelections');
    if (defaults === null)
      return { rows: body.rows, defaultPluginSelections: null };
    const parsed = parsePluginSelectionsInput(defaults);
    return parsed.ok
      ? { rows: body.rows, defaultPluginSelections: parsed.selections }
      : { rows: [] };
  } catch {
    return { rows: [] };
  }
}

export function workspaceInvocableInventory(
  inventory: CatalogInvocablesList,
): CloudWorkspaceInvocableInventory {
  return inventory.defaultPluginSelections === undefined
    ? { commands: [], defaultPluginSelections: null }
    : {
        commands: invocableRowsToCommands(inventory),
        defaultPluginSelections: inventory.defaultPluginSelections,
      };
}

async function routeInventory(
  params: CatalogInvocablesListParams,
): Promise<unknown> {
  const endpoint =
    'chatId' in params
      ? `/cloud/chats/${encodeURIComponent(params.chatId)}/invocables`
      : `/cloud/workspaces/${encodeURIComponent(params.workspaceId)}/invocables`;
  const searchParams = new URLSearchParams({
    contractVersion: CAPABILITY_INVOCABLE_INVENTORY_CONTRACT_VERSION,
  });
  if (params.modelDefinitionId !== undefined) {
    searchParams.set('modelDefinitionId', params.modelDefinitionId);
  }
  if ('pluginSelections' in params && params.pluginSelections !== undefined) {
    searchParams.set(
      'pluginSelections',
      JSON.stringify(params.pluginSelections),
    );
  }
  const response = await fetchBackendUrl(
    `${endpoint}?${searchParams.toString()}`,
    {
      cache: 'no-store',
    },
  );
  if (!response.ok) return null;
  return response.json();
}

export function invocableRowsToCommands(
  inventory: CatalogInvocablesList,
): SlashCommandOption[] {
  return inventory.rows.map((row) => ({
    name: row.name,
    ...(row.pluginName ? { namespace: row.pluginName } : {}),
    ...(row.memberName ? { memberName: row.memberName } : {}),
    description: row.description,
    displayName: row.insertText.trim() || row.name,
    insertText: row.insertText,
    ...(row.unavailableReason ? { disabledReason: row.unavailableReason } : {}),
    ...(row.enableRef
      ? { section: 'available' as const, data: row.enableRef }
      : {}),
  }));
}
