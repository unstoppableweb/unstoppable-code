import { z } from 'zod';
import type { RemoteControlPluginCatalog } from '@canopy/protocol/remote-control/shell';
import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostTaskChatPluginsListInput,
  HostTaskChatPluginsListResult,
} from '../../host-wire/task-chat';
import { hostTaskChatPluginsListResultSchema } from '../../host-wire/task-chat';
import type { ToolServiceOutcome } from '../../define-tool';
import { mintCloudEntityIds } from '../../cloud-entity-identities';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { fitReadPage, truncateReadText } from '../hosts/read-result-budget';
import {
  isManagedPluginItemAvailable,
  managedInventoryIdentityKey,
  managedInventoryNamespace,
  managedPluginCatalogItems,
  managedSelectedPluginKeys,
  resolveManagedChatPluginContext,
  type ManagedInventoryKind,
  type ManagedPluginCatalogItem,
} from './cloud-plugin-selections';

const TOOL_NAME = 'task_chat_plugins_list';
const MAX_CATALOG_ITEMS = 10_000;
const MAX_CURSOR_ITEMS = 10_000;
const MAX_NAME_CHARACTERS = 255;
const PLACEHOLDER_CURSOR = '00000000-0000-4000-8000-000000000000';

const cursorPayloadSchema = z.strictObject({
  itemIds: z.array(z.uuid()).max(MAX_CURSOR_ITEMS),
  offset: z.number().int().positive().max(MAX_CURSOR_ITEMS),
});

type PluginItem = HostTaskChatPluginsListResult['items'][number];

function outputItem(
  item: ManagedPluginCatalogItem,
  itemId: string,
  selected: boolean,
  catalog: RemoteControlPluginCatalog,
  providerType: 'claude' | 'codex' | undefined,
): PluginItem {
  const available = isManagedPluginItemAvailable(item, catalog, providerType);
  return {
    itemId,
    kind: item.kind,
    name: truncateReadText(item.name, MAX_NAME_CHARACTERS),
    selected,
    available,
    ...(!available
      ? { unavailableReason: 'This item is not available for this chat.' }
      : {}),
  };
}

function filterItems(
  items: readonly PluginItem[],
  query: string | undefined,
): PluginItem[] {
  if (query === undefined) return [...items];
  const needle = query.toLocaleLowerCase();
  return items.filter((item) => item.name.toLocaleLowerCase().includes(needle));
}

function entityKind(
  kind: ManagedInventoryKind,
): 'PLUGIN' | 'SKILL' | 'COLLECTION' | 'MCP_SERVER' {
  switch (kind) {
    case 'plugin':
      return 'PLUGIN';
    case 'skill':
      return 'SKILL';
    case 'collection':
      return 'COLLECTION';
    case 'mcp_server':
      return 'MCP_SERVER';
  }
}

function unavailable(): ToolServiceOutcome<HostTaskChatPluginsListResult> {
  return {
    ok: false,
    error: toolError('unavailable', 'Plugin items could not be loaded.'),
  };
}

function tooLarge(): ToolServiceOutcome<HostTaskChatPluginsListResult> {
  return {
    ok: false,
    error: toolError(
      'resource_exhausted',
      'The result is larger than this server returns in one call.',
    ),
  };
}

function invalidCursor(): ToolServiceOutcome<HostTaskChatPluginsListResult> {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

export async function runManagedTaskChatPluginsList(
  input: HostTaskChatPluginsListInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<HostTaskChatPluginsListResult>> {
  try {
    const resolved = await resolveManagedChatPluginContext(context, input);
    if (!resolved.ok) return resolved;
    const { catalog, selections, providerType } = resolved.value;
    const catalogRows = managedPluginCatalogItems(catalog);
    if (catalogRows.length > MAX_CATALOG_ITEMS) return tooLarge();

    const entries = new Map<string, ManagedPluginCatalogItem>();
    for (const item of catalogRows) {
      const key = managedInventoryIdentityKey(item.kind, item.values);
      if (!entries.has(key)) entries.set(key, item);
    }
    const kinds: ManagedInventoryKind[] = [
      'collection',
      'skill',
      'plugin',
      'mcp_server',
    ];
    const idsByKey = new Map<string, string>();
    for (const kind of kinds) {
      const rows = [...entries.entries()].filter(
        ([, item]) => item.kind === kind,
      );
      if (rows.length === 0) continue;
      const minted = await mintCloudEntityIds(context, {
        entityKind: entityKind(kind),
        parentNamespace: managedInventoryNamespace(kind),
        localIds: rows.map(([, item]) => item.localId),
      });
      for (const [key, item] of rows) {
        const itemId = minted.get(item.localId);
        if (itemId === undefined) return unavailable();
        idsByKey.set(key, itemId);
      }
    }

    const selected = managedSelectedPluginKeys(selections);
    const items = [...entries.entries()]
      .flatMap(([key, item]) => {
        const itemId = idsByKey.get(key);
        return itemId === undefined
          ? []
          : [
              outputItem(
                item,
                itemId,
                selected.has(key),
                catalog,
                providerType === 'claude' || providerType === 'codex'
                  ? providerType
                  : undefined,
              ),
            ];
      })
      .sort(
        (left, right) =>
          left.kind.localeCompare(right.kind) ||
          left.name.localeCompare(right.name) ||
          left.itemId.localeCompare(right.itemId),
      );
    const filtered = filterItems(items, input.query);
    if (filtered.length > MAX_CURSOR_ITEMS) return tooLarge();

    const binding = {
      host: input.host,
      taskId: input.taskId,
      chatId: input.chatId,
      query: input.query ?? null,
      limit: input.limit,
    };
    const allItemIds = filtered.map((item) => item.itemId);
    let offset = 0;
    if (input.cursor !== undefined) {
      const cursor = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: TOOL_NAME,
          cursor: input.cursor,
          binding,
        }),
      );
      if (
        !cursor.success ||
        cursor.data.offset >= allItemIds.length ||
        cursor.data.itemIds.length !== allItemIds.length ||
        cursor.data.itemIds.some(
          (itemId, index) => itemId !== allItemIds[index],
        )
      ) {
        return invalidCursor();
      }
      offset = cursor.data.offset;
    }

    const page = filtered.slice(offset, offset + input.limit);
    const fitted = fitReadPage(page, (candidate) => ({
      structuredContent: {
        host: input.host,
        items: candidate,
        nextCursor: candidate.length < page.length ? PLACEHOLDER_CURSOR : null,
      },
      text: `Loaded ${candidate.length} plugin items.`,
    }));
    if (fitted === null) return tooLarge();
    const nextOffset = offset + fitted.items.length;
    const nextCursor =
      nextOffset < filtered.length
        ? await createToolCursor(context, {
            toolName: TOOL_NAME,
            binding,
            payload: { itemIds: allItemIds, offset: nextOffset },
          })
        : null;
    const output = hostTaskChatPluginsListResultSchema.safeParse({
      host: input.host,
      items: fitted.items,
      nextCursor,
    });
    if (!output.success || fitted.items.length > input.limit)
      return unavailable();
    return {
      ok: true,
      output: output.data,
      text: `Loaded ${fitted.items.length} plugin items.`,
    };
  } catch {
    return unavailable();
  }
}

export const managedTaskChatPluginsListRoute: ManagedHostRoute<
  HostTaskChatPluginsListInput,
  HostTaskChatPluginsListResult
> = {
  managed: runManagedTaskChatPluginsList,
};
