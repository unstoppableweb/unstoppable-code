import { isHostedPluginSelections } from '@canopy/protocol/remote-control/channels';
import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalog,
  RemoteControlPluginCatalogMcpServer,
} from '@canopy/protocol/remote-control/shell';
import { pluginCatalogSchema } from '../../remotes/direct/hosted-host-operations';
import type { ResolvedRemote } from '../../remotes/types';
import { resolveRemoteEntity } from '../../remotes/entity-identities';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { readDirectHost } from './direct-reads';
import { openDirectSession } from './target';

const selectionKinds = [
  { kind: 'plugin', entityKind: 'PLUGIN' },
  { kind: 'skill', entityKind: 'SKILL' },
  { kind: 'collection', entityKind: 'COLLECTION' },
  { kind: 'mcp_server', entityKind: 'MCP_SERVER' },
] as const;

export type ConnectedInventoryKind = (typeof selectionKinds)[number]['kind'];
export type ConnectedInventoryIdentity = {
  kind: ConnectedInventoryKind;
  values: string[];
};

export type ConnectedPluginSelectionResolution =
  | { ok: true; selections: RemoteControlChatTabPluginSelections }
  | { ok: false; error: ToolError };

function inventoryNamespace(kind: ConnectedInventoryKind): string {
  return JSON.stringify(['inventory', kind]);
}

function decodeIdentity(
  kind: ConnectedInventoryKind,
  parentNamespace: string,
  localId: string,
): ConnectedInventoryIdentity | null {
  if (parentNamespace !== inventoryNamespace(kind)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(localId);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some((value) => typeof value !== 'string' || value.length === 0) ||
    JSON.stringify(parsed) !== localId
  ) {
    return null;
  }
  const expectedLength = kind === 'collection' ? 1 : 2;
  if (parsed.length !== expectedLength) return null;
  return { kind, values: parsed };
}

async function resolveConnectedInventoryIdentity(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  itemId: string,
): Promise<ConnectedInventoryIdentity | null> {
  const matches = await Promise.all(
    selectionKinds.map(async ({ kind, entityKind }) => {
      const identity = await resolveRemoteEntity(context, remote, {
        entityKind,
        externalId: itemId,
      });
      if (identity === null) return null;
      return decodeIdentity(kind, identity.parentNamespace, identity.localId);
    }),
  );
  const resolved = matches.filter(
    (value): value is ConnectedInventoryIdentity => value !== null,
  );
  return resolved.length === 1 ? resolved[0] : null;
}

export function isConnectedMcpCatalogItemAvailable(
  item: Pick<
    RemoteControlPluginCatalogMcpServer,
    'connectionEnabled' | 'connectionState' | 'connectionRequiresAuth'
  >,
): boolean {
  return (
    item.connectionEnabled !== false &&
    item.connectionState !== 'not_connected' &&
    item.connectionState !== 'reauth_required' &&
    !(
      item.connectionRequiresAuth === true &&
      item.connectionState !== 'connected'
    )
  );
}

export function isConnectedInventoryItemAvailable(
  identity: ConnectedInventoryIdentity,
  catalog: RemoteControlPluginCatalog,
  providerType: RemoteControlChatAgentProviderType | undefined,
): boolean {
  switch (identity.kind) {
    case 'plugin': {
      const [marketplaceId, pluginName] = identity.values;
      const item = catalog.plugins.find(
        (candidate) =>
          candidate.marketplaceId === marketplaceId &&
          candidate.pluginName === pluginName,
      );
      if (item === undefined) return false;
      if (providerType === 'claude') return item.claudeSupported;
      if (providerType === 'codex') return item.codexSupported;
      return true;
    }
    case 'skill': {
      const [sourceId, skillName] = identity.values;
      return catalog.skills.some(
        (candidate) =>
          candidate.sourceId === sourceId && candidate.skillName === skillName,
      );
    }
    case 'collection': {
      const [collectionId] = identity.values;
      return catalog.collections.some(
        (candidate) => candidate.id === collectionId,
      );
    }
    case 'mcp_server': {
      const [serverId, configId] = identity.values;
      const item = catalog.mcpServers.find(
        (candidate) =>
          candidate.serverId === serverId && candidate.configId === configId,
      );
      return item !== undefined && isConnectedMcpCatalogItemAvailable(item);
    }
  }
}

function selectionForIdentity(
  identity: ConnectedInventoryIdentity,
  selections: RemoteControlChatTabPluginSelections,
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
      selections.mcpServerRefs?.push({ serverId, configId });
      return;
    }
  }
}

/**
 * The host's plugin catalog (`plugin-catalog:list`), read live over the
 * call's direct session to resolve or list a chat's plugin selections. It
 * runs before any write step, so an older computer that refuses the channel
 * ends the call `host_unsupported` with nothing written. A malformed reply or
 * failed read is `unavailable`.
 */
export async function readConnectedPluginCatalog(
  remote: ResolvedRemote,
  localProjectId: string,
): Promise<
  | { ok: true; catalog: RemoteControlPluginCatalog }
  | { ok: false; error: ToolError }
> {
  const read = await readDirectHost(
    () => openDirectSession(remote),
    (session) => session.host.listPluginCatalog(localProjectId),
  );
  return read.ok ? { ok: true, catalog: read.value } : read;
}

/** Resolve host-inventory UUIDs to the exact selection identities used by Portal. */
export async function resolveConnectedPluginSelections(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  itemIds: readonly string[],
  catalog: RemoteControlPluginCatalog,
  providerType?: RemoteControlChatAgentProviderType,
): Promise<ConnectedPluginSelectionResolution> {
  if (itemIds.length > 100 || new Set(itemIds).size !== itemIds.length) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'Plugin selections must contain unique available item IDs.',
      ),
    };
  }
  if (itemIds.length === 0) {
    return {
      ok: true,
      selections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [],
      },
    };
  }
  const parsedCatalog = pluginCatalogSchema.safeParse(catalog);
  if (!parsedCatalog.success) {
    return {
      ok: false,
      error: toolError(
        'unavailable',
        'The available items could not be loaded.',
      ),
    };
  }

  const selections: RemoteControlChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  try {
    for (const itemId of itemIds) {
      const identity = await resolveConnectedInventoryIdentity(
        context,
        remote,
        itemId,
      );
      if (identity === null) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'One or more selected items do not belong to this project.',
          ),
        };
      }
      if (
        !isConnectedInventoryItemAvailable(
          identity,
          parsedCatalog.data,
          providerType,
        )
      ) {
        return {
          ok: false,
          error: toolError(
            'failed_precondition',
            'One or more selected items are not available in the current project catalog.',
          ),
        };
      }
      selectionForIdentity(identity, selections);
    }
    if (!isHostedPluginSelections(selections)) {
      return {
        ok: false,
        error: toolError(
          'failed_precondition',
          'One or more selected items have an ID too long for an agent to choose.',
        ),
      };
    }
    return { ok: true, selections };
  } catch {
    return {
      ok: false,
      error: toolError(
        'unavailable',
        'The selected items could not be resolved.',
      ),
    };
  }
}
