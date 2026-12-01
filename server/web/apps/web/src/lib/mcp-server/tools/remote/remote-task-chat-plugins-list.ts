import { resolveModelSelectionMetadata } from '@canopy/protocol/models';
import {
  isRemoteControlChatAgentProviderType,
  type RemoteControlChatAgentProviderType,
  type RemoteControlChatTabPluginSelections,
  type RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import { readModelCatalogPayload } from '@/lib/model-catalog/read-model-catalog';
import { z } from 'zod';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostTaskChatPluginsListInput,
  HostTaskChatPluginsListResult,
} from '../../host-wire/task-chat';
import { hostTaskChatPluginsListResultSchema } from '../../host-wire/task-chat';
import type { ToolServiceOutcome } from '../../define-tool';
import { mintRemoteEntityIds } from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { loadConnectedChat } from './connected-loaders';
import { connectedOrganizationError } from './connected-organization';
import {
  type ConnectedInventoryIdentity,
  type ConnectedInventoryKind,
  isConnectedInventoryItemAvailable,
  readConnectedPluginCatalog,
} from './plugin-selections';
import { remoteNotFound, selectedRemoteProjectIds } from './projection';
import { requireActiveRemote, remoteAgentReads } from './target';
import { fitReadPage, truncateReadText } from '../hosts/read-result-budget';

const TOOL_NAME = 'task_chat_plugins_list';
const MAX_CATALOG_ITEMS = 10_000;
const MAX_CURSOR_ITEMS = 10_000;
const MAX_NAME_CHARACTERS = 255;
const PLACEHOLDER_CURSOR = '00000000-0000-4000-8000-000000000000';

const selectionsSchema = z
  .object({
    collectionIds: z.array(z.string().min(1).max(1024)).max(10_000),
    bundleIds: z.array(z.string().min(1).max(1024)).max(10_000).optional(),
    skillRefs: z
      .array(
        z.strictObject({
          sourceId: z.string().min(1).max(1024),
          skillName: z.string().min(1).max(255),
        }),
      )
      .max(10_000),
    pluginRefs: z
      .array(
        z.strictObject({
          marketplaceId: z.string().min(1).max(1024),
          pluginName: z.string().min(1).max(255),
        }),
      )
      .max(10_000),
    mcpServerRefs: z
      .array(
        z.strictObject({
          serverId: z.string().min(1).max(1024),
          configId: z.string().min(1).max(1024),
        }),
      )
      .max(10_000)
      .optional(),
  })
  .passthrough();

const cursorPayloadSchema = z.strictObject({
  itemIds: z.array(z.uuid()).max(MAX_CURSOR_ITEMS),
  offset: z.number().int().positive().max(MAX_CURSOR_ITEMS),
});

type PluginItem = HostTaskChatPluginsListResult['items'][number];
type CatalogItem = {
  kind: ConnectedInventoryKind;
  localId: string;
  values: string[];
  name: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inventoryLocalId(values: readonly string[]): string {
  return JSON.stringify(values);
}

function catalogItems(catalog: RemoteControlPluginCatalog): CatalogItem[] {
  return [
    ...catalog.collections.map((item) => ({
      kind: 'collection' as const,
      values: [item.id],
      localId: inventoryLocalId([item.id]),
      name: item.name,
    })),
    ...catalog.skills.map((item) => ({
      kind: 'skill' as const,
      values: [item.sourceId, item.skillName],
      localId: inventoryLocalId([item.sourceId, item.skillName]),
      name: item.name,
    })),
    ...catalog.plugins.map((item) => ({
      kind: 'plugin' as const,
      values: [item.marketplaceId, item.pluginName],
      localId: inventoryLocalId([item.marketplaceId, item.pluginName]),
      name: item.name,
    })),
    ...catalog.mcpServers.map((item) => ({
      kind: 'mcp_server' as const,
      values: [item.serverId, item.configId],
      localId: inventoryLocalId([item.serverId, item.configId]),
      name: item.configName,
    })),
  ];
}

function identityKey(
  kind: ConnectedInventoryKind,
  values: readonly string[],
): string {
  return JSON.stringify([kind, ...values]);
}

function selectedKeys(
  detail: RemoteControlChatTabPluginSelections | undefined,
): Set<string> {
  if (detail === undefined) return new Set();
  const parsed = selectionsSchema.safeParse(detail);
  if (!parsed.success) return new Set();
  const selections = parsed.data;
  const collections = new Set([
    ...selections.collectionIds,
    ...(selections.bundleIds ?? []),
  ]);
  return new Set([
    ...[...collections].map((id) => identityKey('collection', [id])),
    ...selections.skillRefs.map((ref) =>
      identityKey('skill', [ref.sourceId, ref.skillName]),
    ),
    ...selections.pluginRefs.map((ref) =>
      identityKey('plugin', [ref.marketplaceId, ref.pluginName]),
    ),
    ...(selections.mcpServerRefs ?? []).map((ref) =>
      identityKey('mcp_server', [ref.serverId, ref.configId]),
    ),
  ]);
}

function selectedItems(
  detail: RemoteControlChatTabPluginSelections | undefined,
  known: ReadonlySet<string>,
): CatalogItem[] {
  if (detail === undefined) return [];
  const parsed = selectionsSchema.safeParse(detail);
  if (!parsed.success) return [];
  const selections = parsed.data;
  const refs: CatalogItem[] = [
    ...[
      ...new Set([
        ...selections.collectionIds,
        ...(selections.bundleIds ?? []),
      ]),
    ].map((id) => ({
      kind: 'collection' as const,
      values: [id],
      localId: inventoryLocalId([id]),
      name: id,
    })),
    ...selections.skillRefs.map((ref) => ({
      kind: 'skill' as const,
      values: [ref.sourceId, ref.skillName],
      localId: inventoryLocalId([ref.sourceId, ref.skillName]),
      name: ref.skillName,
    })),
    ...selections.pluginRefs.map((ref) => ({
      kind: 'plugin' as const,
      values: [ref.marketplaceId, ref.pluginName],
      localId: inventoryLocalId([ref.marketplaceId, ref.pluginName]),
      name: ref.pluginName,
    })),
    ...(selections.mcpServerRefs ?? []).map((ref) => ({
      kind: 'mcp_server' as const,
      values: [ref.serverId, ref.configId],
      localId: inventoryLocalId([ref.serverId, ref.configId]),
      name: ref.configId,
    })),
  ];
  return refs.filter((item) => !known.has(identityKey(item.kind, item.values)));
}

function asProviderType(
  value: unknown,
): RemoteControlChatAgentProviderType | undefined {
  return isRemoteControlChatAgentProviderType(value) ? value : undefined;
}

/** The chat's provider, from its live summary facts, as Portal derived it. */
function providerTypeFromChat(
  chat: Readonly<Record<string, unknown>>,
): RemoteControlChatAgentProviderType | undefined {
  const facts = isRecord(chat.settings) ? { ...chat, ...chat.settings } : chat;
  const capturedHarness = asProviderType(facts.executionHarness);
  if (capturedHarness !== undefined) return capturedHarness;
  if (typeof facts.providerType === 'string') {
    return asProviderType(facts.providerType);
  }
  const availableModels = readModelCatalogPayload(facts);
  const rawModel = facts.model ?? facts.modelId;
  const modelId =
    typeof rawModel === 'string'
      ? rawModel
      : isRecord(rawModel) && typeof rawModel.id === 'string'
        ? rawModel.id
        : undefined;
  if (modelId === undefined) return undefined;
  const metadata = resolveModelSelectionMetadata({
    catalog: availableModels,
    selection: modelId,
    executionHarness:
      typeof facts.executionHarness === 'string'
        ? facts.executionHarness
        : undefined,
  });
  return asProviderType(
    metadata.executionHarness ?? metadata.metadataRow?.provider,
  );
}

function detailFromChat(
  chat: unknown,
  kind: 'worktree' | 'standalone',
): { ok: true; detail: RemoteControlChatTabPluginSelections } | { ok: false } {
  if (!isRecord(chat)) return { ok: false };
  if (chat.pluginSelectionsDetail === undefined) {
    // Worktree summary contract: omitted means the tab has no selections.
    // Standalone summary contract distinguishes absent (unknown) from [] (none).
    return kind === 'worktree'
      ? {
          ok: true,
          detail: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
            mcpServerRefs: [],
          },
        }
      : { ok: false };
  }
  const parsed = selectionsSchema.safeParse(chat.pluginSelectionsDetail);
  return parsed.success ? { ok: true, detail: parsed.data } : { ok: false };
}

function toOutputItem(
  catalogItem: CatalogItem,
  itemId: string,
  selected: boolean,
  catalog: RemoteControlPluginCatalog,
  providerType: RemoteControlChatAgentProviderType | undefined,
): PluginItem {
  const identity: ConnectedInventoryIdentity = {
    kind: catalogItem.kind,
    values: catalogItem.values,
  };
  const available = isConnectedInventoryItemAvailable(
    identity,
    catalog,
    providerType,
  );
  return {
    itemId,
    kind: catalogItem.kind,
    name: truncateReadText(catalogItem.name, MAX_NAME_CHARACTERS),
    selected,
    available,
    ...(!available
      ? { unavailableReason: 'This item is not available for this chat.' }
      : {}),
  };
}

export function filterConnectedPluginItems(
  items: readonly PluginItem[],
  query: string | undefined,
): PluginItem[] {
  if (query === undefined) return [...items];
  const needle = query.toLocaleLowerCase();
  return items.filter((item) => item.name.toLocaleLowerCase().includes(needle));
}

export function fitConnectedPluginPage(
  items: readonly PluginItem[],
  host: string,
): { items: PluginItem[]; hasMore: boolean } | null {
  return fitReadPage(items, (candidate) => ({
    structuredContent: {
      host,
      items: candidate,
      nextCursor: candidate.length < items.length ? PLACEHOLDER_CURSOR : null,
    },
    text: `Loaded ${candidate.length} plugin items.`,
  }));
}

function binding(
  input: HostTaskChatPluginsListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  localWorkspaceId: string,
  localTaskId: string,
  localChatId: string,
): Record<string, unknown> {
  const selected = selectedRemoteProjectIds(context, remote);
  return {
    host: input.host,
    remoteId: remote.remoteId,
    remoteIdentityId: remote.identityId,
    remoteSessionId: remote.sessionId,
    taskId: input.taskId,
    chatId: input.chatId,
    localWorkspaceId,
    localTaskId,
    localChatId,
    query: input.query ?? null,
    limit: input.limit,
    selectedProjectIds: selected === null ? null : [...selected].sort(),
    policy: context.policy,
  };
}

function unavailable(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('unavailable', 'Plugin items could not be loaded.'),
  };
}

function tooLarge(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'resource_exhausted',
      'The result is larger than this server returns in one call.',
    ),
  };
}

function invalidCursor(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

export async function runConnectedTaskChatPluginsList(
  input: HostTaskChatPluginsListInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<HostTaskChatPluginsListResult>> {
  const organizationError = connectedOrganizationError(input);
  if (organizationError !== null) {
    return { ok: false, error: organizationError };
  }
  try {
    const inactive = await requireActiveRemote(remote);
    if (inactive !== null) return inactive;
    // A live chat read: its summary facts carry the tab's selections.
    const loaded = await loadConnectedChat(
      context,
      remote,
      remoteAgentReads(remote),
      input.taskId,
      input.chatId,
      false,
    );
    if (!loaded.ok) return loaded;
    if (loaded.value.chat.chatId !== input.chatId) return remoteNotFound();
    const chatIdentity = loaded.value.identity;
    const facts = loaded.value.local.statusInputs;
    const selectedDetail = detailFromChat(facts, chatIdentity.kind);
    if (!selectedDetail.ok) {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'Plugin selection details are not available for this chat yet.',
        ),
      };
    }
    const detail = selectedDetail.detail;
    const chatProviderType = providerTypeFromChat(facts);
    const catalogResult = await readConnectedPluginCatalog(
      remote,
      chatIdentity.localWorkspaceId,
    );
    if (!catalogResult.ok) return catalogResult;
    const catalog = catalogResult.catalog;
    const known = catalogItems(catalog);
    if (known.length > MAX_CATALOG_ITEMS) return tooLarge();

    const selected = selectedKeys(detail);
    const allEntries = new Map<string, CatalogItem>();
    for (const item of known) {
      const key = identityKey(item.kind, item.values);
      if (!allEntries.has(key)) allEntries.set(key, item);
    }
    for (const item of selectedItems(detail, new Set(allEntries.keys()))) {
      allEntries.set(identityKey(item.kind, item.values), item);
    }
    const catalogEntries = [...allEntries.entries()];
    const entityKinds = {
      collection: 'COLLECTION',
      skill: 'SKILL',
      plugin: 'PLUGIN',
      mcp_server: 'MCP_SERVER',
    } as const;
    const idsByKey = new Map<string, string>();
    for (const kind of [
      'collection',
      'skill',
      'plugin',
      'mcp_server',
    ] as const) {
      const entries = catalogEntries.filter(([, item]) => item.kind === kind);
      if (entries.length === 0) continue;
      const minted = await mintRemoteEntityIds(context, remote, {
        entityKind: entityKinds[kind],
        parentNamespace: JSON.stringify(['inventory', kind]),
        localIds: entries.map(([, item]) => item.localId),
      });
      for (const [key, item] of entries) {
        const itemId = minted.get(item.localId);
        if (itemId === undefined) return unavailable();
        idsByKey.set(key, itemId);
      }
    }
    const items = catalogEntries
      .flatMap(([key, item]) => {
        const itemId = idsByKey.get(key);
        if (itemId === undefined) return [];
        return [
          toOutputItem(
            item,
            itemId,
            selected.has(key),
            catalog,
            chatProviderType,
          ),
        ];
      })
      .sort(
        (left, right) =>
          left.kind.localeCompare(right.kind) ||
          left.name.localeCompare(right.name) ||
          left.itemId.localeCompare(right.itemId),
      );
    const filtered = filterConnectedPluginItems(items, input.query);
    if (filtered.length > MAX_CURSOR_ITEMS) return tooLarge();

    const cursorBinding = binding(
      input,
      context,
      remote,
      loaded.value.taskIdentity.localWorkspaceId,
      loaded.value.taskIdentity.localTaskId,
      chatIdentity.localChatId,
    );
    const allItemIds = filtered.map((item) => item.itemId);
    let offset = 0;
    if (input.cursor !== undefined) {
      const cursor = cursorPayloadSchema.safeParse(
        await readToolCursor(context, {
          toolName: TOOL_NAME,
          cursor: input.cursor,
          binding: cursorBinding,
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
    const fitted = fitConnectedPluginPage(page, input.host);
    if (fitted === null) return tooLarge();
    const nextOffset = offset + fitted.items.length;
    const nextCursor =
      nextOffset < filtered.length
        ? await createToolCursor(context, {
            toolName: TOOL_NAME,
            binding: cursorBinding,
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
    const inactive = await requireActiveRemote(remote).catch(() => null);
    return inactive ?? unavailable();
  }
}

export const connectedTaskChatPluginsListRoute: ConnectedHostRoute<
  HostTaskChatPluginsListInput,
  HostTaskChatPluginsListResult
> = {
  connected: runConnectedTaskChatPluginsList,
};
