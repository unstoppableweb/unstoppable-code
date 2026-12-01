import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import { buildCapabilityCatalog } from '@/lib/capabilities/capability-catalog-service';
import { managedChatPluginSelectionOverrides } from '@/lib/capabilities/capability-hot-swap-service';
import { effectivePluginSelections } from '@/lib/capabilities/plugin-selection-overrides';
import { resolveChatOwnerCapabilityProducerContext } from '@/lib/capabilities/cloud-chat-capability-request';
import { loadCloudModelCatalogForUser } from '@/lib/cloud/model-catalog';
import { resolveEffectiveChatModelDefinitionId } from '@/lib/cloud/cloud-service';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';
import type { VerifiedWorkOwner } from '@/lib/work-owner/verified-work-owner';
import { resolveCloudEntity } from '../../cloud-entity-identities';
import {
  resolveCloudTaskChat,
  type CloudTaskChatResolution,
} from './task-identities';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';

export type ManagedInventoryKind =
  | 'plugin'
  | 'skill'
  | 'collection'
  | 'mcp_server';
type CloudEntityKind = 'PLUGIN' | 'SKILL' | 'COLLECTION' | 'MCP_SERVER';

const selectionKinds: readonly {
  kind: ManagedInventoryKind;
  entityKind: CloudEntityKind;
}[] = [
  { kind: 'plugin', entityKind: 'PLUGIN' },
  { kind: 'skill', entityKind: 'SKILL' },
  { kind: 'collection', entityKind: 'COLLECTION' },
  { kind: 'mcp_server', entityKind: 'MCP_SERVER' },
];

export type ManagedInventoryIdentity = {
  kind: ManagedInventoryKind;
  values: string[];
};

export type ManagedPluginCatalogItem = {
  kind: ManagedInventoryKind;
  localId: string;
  values: string[];
  name: string;
};

export type ManagedChatPluginContext = {
  target: Extract<CloudTaskChatResolution, { ok: true }>;
  catalog: RemoteControlPluginCatalog;
  selections: RemoteControlChatTabPluginSelections;
  providerType?: RemoteControlChatAgentProviderType;
};

export type ManagedPluginSelectionResolution =
  | { ok: true; selections: RemoteControlChatTabPluginSelections }
  | { ok: false; error: ToolError };

type CompletePluginSelections = RemoteControlChatTabPluginSelections & {
  mcpServerRefs: NonNullable<
    RemoteControlChatTabPluginSelections['mcpServerRefs']
  >;
};

function inventoryNamespace(kind: ManagedInventoryKind): string {
  return JSON.stringify(['inventory', kind]);
}

function decodeIdentity(
  kind: ManagedInventoryKind,
  localId: string,
): ManagedInventoryIdentity | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(localId);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const values = parsed.filter(
    (value: unknown): value is string =>
      typeof value === 'string' && value.length > 0,
  );
  const expectedLength = kind === 'collection' ? 1 : 2;
  if (
    values.length !== parsed.length ||
    values.length !== expectedLength ||
    JSON.stringify(values) !== localId
  ) {
    return null;
  }
  return { kind, values };
}

export function managedInventoryIdentityKey(
  kind: ManagedInventoryKind,
  values: readonly string[],
): string {
  return JSON.stringify([kind, ...values]);
}

async function resolveInventoryIdentity(
  context: ServerAuthorizedToolContext,
  itemId: string,
): Promise<ManagedInventoryIdentity | null> {
  const matches = await Promise.all(
    selectionKinds.map(async ({ kind, entityKind }) => {
      const resolved = await resolveCloudEntity(context, {
        entityKind,
        parentNamespace: inventoryNamespace(kind),
        externalId: itemId,
      });
      return resolved === null ? null : decodeIdentity(kind, resolved.localId);
    }),
  );
  const identities = matches.filter(
    (identity): identity is ManagedInventoryIdentity => identity !== null,
  );
  const [identity] = identities;
  return identities.length === 1 ? (identity ?? null) : null;
}

function catalogMatches(
  identity: ManagedInventoryIdentity,
  catalog: RemoteControlPluginCatalog,
): ManagedPluginCatalogItem[] {
  return managedPluginCatalogItems(catalog).filter(
    (item) =>
      item.kind === identity.kind &&
      item.values.length === identity.values.length &&
      item.values.every((value, index) => value === identity.values[index]),
  );
}

export function managedPluginCatalogItems(
  catalog: RemoteControlPluginCatalog,
): ManagedPluginCatalogItem[] {
  return [
    ...catalog.collections.map((item) =>
      catalogItem('collection', [item.id], item.name),
    ),
    ...catalog.skills.map((item) =>
      catalogItem('skill', [item.sourceId, item.skillName], item.name),
    ),
    ...catalog.plugins.map((item) =>
      catalogItem('plugin', [item.marketplaceId, item.pluginName], item.name),
    ),
    ...catalog.mcpServers.map((item) =>
      catalogItem(
        'mcp_server',
        [item.serverId, item.configId],
        item.configName,
      ),
    ),
  ];
}

function catalogItem(
  kind: ManagedInventoryKind,
  values: string[],
  name: string,
): ManagedPluginCatalogItem {
  return { kind, values, localId: JSON.stringify(values), name };
}

function selectedIdentityKeys(
  selections: RemoteControlChatTabPluginSelections,
): Set<string> {
  return new Set([
    ...[...selections.collectionIds, ...(selections.bundleIds ?? [])].map(
      (id) => managedInventoryIdentityKey('collection', [id]),
    ),
    ...selections.skillRefs.map((ref) =>
      managedInventoryIdentityKey('skill', [ref.sourceId, ref.skillName]),
    ),
    ...selections.pluginRefs.map((ref) =>
      managedInventoryIdentityKey('plugin', [
        ref.marketplaceId,
        ref.pluginName,
      ]),
    ),
    ...(selections.mcpServerRefs ?? []).map((ref) =>
      managedInventoryIdentityKey('mcp_server', [ref.serverId, ref.configId]),
    ),
  ]);
}

export function isManagedPluginItemAvailable(
  item: ManagedPluginCatalogItem,
  catalog: RemoteControlPluginCatalog,
  providerType: RemoteControlChatAgentProviderType | undefined,
): boolean {
  if (item.kind === 'plugin') {
    const [marketplaceId, pluginName] = item.values;
    const plugin = catalog.plugins.find(
      (candidate) =>
        candidate.marketplaceId === marketplaceId &&
        candidate.pluginName === pluginName,
    );
    if (plugin === undefined) return false;
    if (providerType === 'claude') return plugin.claudeSupported;
    if (providerType === 'codex') return plugin.codexSupported;
    return true;
  }
  if (item.kind === 'mcp_server') {
    const [serverId, configId] = item.values;
    const server = catalog.mcpServers.find(
      (candidate) =>
        candidate.serverId === serverId && candidate.configId === configId,
    );
    return (
      server !== undefined &&
      server.connectionEnabled !== false &&
      (server.connectionState === 'connected' ||
        (server.connectionState === undefined &&
          server.connectionRequiresAuth !== true))
    );
  }
  return true;
}

function selectionsForIdentity(
  identity: ManagedInventoryIdentity,
  selections: CompletePluginSelections,
): void {
  switch (identity.kind) {
    case 'plugin': {
      const [marketplaceId, pluginName] = identity.values;
      selections.pluginRefs.push({ marketplaceId, pluginName });
      return;
    }
    case 'skill': {
      const [sourceId, skillName] = identity.values;
      selections.skillRefs.push({ sourceId, skillName });
      return;
    }
    case 'collection': {
      const [collectionId] = identity.values;
      selections.collectionIds.push(collectionId);
      return;
    }
    case 'mcp_server': {
      const [serverId, configId] = identity.values;
      selections.mcpServerRefs.push({ serverId, configId });
      return;
    }
  }
}

async function currentProviderType(
  target: Extract<CloudTaskChatResolution, { ok: true }>,
  requestedModelId?: string,
): Promise<RemoteControlChatAgentProviderType | undefined> {
  try {
    // A chat without a stored model runs on its effective default.
    const modelId =
      requestedModelId ??
      target.chat.modelDefinitionId ??
      (await resolveEffectiveChatModelDefinitionId(target.chat, undefined));
    if (modelId === undefined) return undefined;
    const owner = verifiedWorkOwnerForWorkspace(
      target.workspace.ownerOrganization,
    );
    const modelCatalog = await loadCloudModelCatalogForUser(
      target.chat.userId,
      { modelDefinitionId: modelId, owner, workOwner: owner },
    );
    const model = modelCatalog.models.find((entry) => entry.id === modelId);
    const provider = model?.harness ?? modelCatalog.modelHarnesses[modelId];
    return provider === 'claude' || provider === 'codex' ? provider : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveManagedChatPluginContext(
  context: ServerAuthorizedToolContext,
  input: {
    readonly taskId: string;
    readonly chatId: string;
    readonly organizationId?: string;
  },
): Promise<
  | { ok: true; value: ManagedChatPluginContext }
  | { ok: false; error: ToolError }
> {
  try {
    const target = await resolveCloudTaskChat(
      context,
      {
        taskId: input.taskId,
        chatId: input.chatId,
        ...(input.organizationId === undefined
          ? {}
          : { organizationId: input.organizationId }),
      },
      { mode: 'read', includeArchived: true },
    );
    if (!target.ok) return target;
    const producer = await resolveChatOwnerCapabilityProducerContext(
      target.chat,
    );
    if (producer === null) {
      return {
        ok: false,
        error: toolError('unavailable', 'Plugin items could not be loaded.'),
      };
    }
    const brandExternalId =
      target.chat.catalogBrand ?? producer.brandExternalId;
    if (brandExternalId === null) {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'The capability catalog is not available for this chat brand.',
        ),
      };
    }
    const catalog = await buildCapabilityCatalog(
      producer.user,
      brandExternalId,
      {
        ownerOrganizationId: producer.ownerOrganizationId,
        ownerUserId: producer.ownerUserId,
      },
    );
    // Legacy chats derive their overrides from the bundle, as the commit guard does.
    const selections = effectivePluginSelections(
      target.chat.workspaceDefaultPluginSelections,
      await managedChatPluginSelectionOverrides(target.chat),
    );
    const providerType = await currentProviderType(target);
    return {
      ok: true,
      value: { target, catalog: catalog.catalog, selections, providerType },
    };
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Plugin items could not be loaded.'),
    };
  }
}

export async function resolveManagedChatPluginSelections(
  context: ServerAuthorizedToolContext,
  input: {
    readonly taskId: string;
    readonly chatId: string;
    readonly itemIds: readonly string[];
    readonly organizationId?: string;
    readonly providerType?: RemoteControlChatAgentProviderType;
    readonly modelDefinitionId?: string;
  },
): Promise<ManagedPluginSelectionResolution> {
  if (
    input.itemIds.length > 100 ||
    new Set(input.itemIds).size !== input.itemIds.length
  ) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Plugin selections must contain unique available item IDs.',
      ),
    };
  }
  const resolved = await resolveManagedChatPluginContext(context, input);
  if (!resolved.ok) return resolved;
  const providerType =
    input.providerType ??
    (input.modelDefinitionId === undefined
      ? resolved.value.providerType
      : await currentProviderType(
          resolved.value.target,
          input.modelDefinitionId,
        ));
  const selections: CompletePluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  for (const itemId of input.itemIds) {
    const identity = await resolveInventoryIdentity(context, itemId);
    if (
      identity === null ||
      catalogMatches(identity, resolved.value.catalog).length !== 1
    ) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'One or more selected items do not belong to this project.',
        ),
      };
    }
    const item = catalogMatches(identity, resolved.value.catalog)[0];
    if (
      item === undefined ||
      !isManagedPluginItemAvailable(item, resolved.value.catalog, providerType)
    ) {
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          'One or more selected items are not available in the current project catalog.',
        ),
      };
    }
    selectionsForIdentity(identity, selections);
  }
  return { ok: true, selections };
}

export function managedSelectedPluginKeys(
  selections: RemoteControlChatTabPluginSelections,
): Set<string> {
  return selectedIdentityKeys(selections);
}

export function managedInventoryNamespace(kind: ManagedInventoryKind): string {
  return inventoryNamespace(kind);
}

export async function resolveManagedCloudTaskCreatePluginSelections(
  context: ServerAuthorizedToolContext,
  input: {
    readonly owner: VerifiedWorkOwner;
    readonly catalogBrand: string | null;
    readonly providerType?: RemoteControlChatAgentProviderType;
    readonly itemIds: readonly string[];
  },
): Promise<ManagedPluginSelectionResolution> {
  if (
    input.itemIds.length > 100 ||
    new Set(input.itemIds).size !== input.itemIds.length
  ) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Plugin selections must contain unique available item IDs.',
      ),
    };
  }
  const selections: CompletePluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  if (input.itemIds.length === 0) return { ok: true, selections };
  if (input.catalogBrand === null || input.catalogBrand.trim().length === 0) {
    return {
      ok: false,
      error: toolError(
        'capability_missing',
        'The capability catalog is not available for this project brand.',
      ),
    };
  }

  let catalog: RemoteControlPluginCatalog;
  try {
    const producer = await resolveChatOwnerCapabilityProducerContext({
      userId: context.user.id,
      workspaceOwnerOrganizationId:
        input.owner.kind === 'organization' ? input.owner.id : null,
      catalogBrand: input.catalogBrand,
    });
    if (producer === null) {
      return {
        ok: false,
        error: toolError('unavailable', 'Plugin items could not be loaded.'),
      };
    }
    const result = await buildCapabilityCatalog(
      producer.user,
      input.catalogBrand,
      {
        ownerOrganizationId: producer.ownerOrganizationId,
        ownerUserId: producer.ownerUserId,
      },
    );
    catalog = result.catalog;
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Plugin items could not be loaded.'),
    };
  }

  try {
    for (const itemId of input.itemIds) {
      const identity = await resolveInventoryIdentity(context, itemId);
      if (identity === null || catalogMatches(identity, catalog).length !== 1) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'One or more selected items do not belong to this project.',
          ),
        };
      }
      const [item] = catalogMatches(identity, catalog);
      if (
        item === undefined ||
        !isManagedPluginItemAvailable(item, catalog, input.providerType)
      ) {
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            'One or more selected items are not available in the current project catalog.',
          ),
        };
      }
      selectionsForIdentity(identity, selections);
    }
  } catch {
    return {
      ok: false,
      error: toolError('unavailable', 'Plugin items could not be loaded.'),
    };
  }
  return { ok: true, selections };
}
