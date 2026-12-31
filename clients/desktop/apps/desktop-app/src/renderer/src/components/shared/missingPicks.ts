import {
  accountMcpPinnedServerKey,
  legacyAccountMcpConnectionId,
  VISUALIZE_PLUGIN,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  CAPABILITY_TURNED_OFF_LABEL,
  mcpSelectionKey,
  pluginSelectionKey,
  skillSelectionKey,
} from '@canopy/ui-app/capability';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import { isDeviceMcpServerId } from '@canopy/protocol/mcp-servers';
import type { ListedKind, ListedPickKeys } from '@/lib/listedPickKeys';

export interface NotFoundServer {
  readonly key: string;
  readonly name: string;
}

export interface UnlistedPick {
  readonly kind: 'skill' | 'plugin' | 'collection' | 'mcp';
  readonly key: string;
  readonly name: string;
  readonly label: string;
}

export interface MissingPicks {
  readonly notFound: readonly NotFoundServer[];
  readonly unlisted: readonly UnlistedPick[];
  readonly unavailable: readonly CapabilityUnavailable[];
  readonly gone: Required<
    Pick<ChatTabPluginSelections, 'pluginRefs' | 'mcpServerRefs'>
  >;
  readonly selections: ChatTabPluginSelections;
}

export const UNLISTED_COLLECTION_NAME = 'Collection';
export const DELETED_MCP_SERVER_NAME = 'Deleted MCP server';
export const NOT_FOUND_LABEL = 'Not found right now';
export const TURN_OFF_FOR_CHAT_LABEL = 'Turn off for this chat';

const DIRECT = { kind: 'direct' } as const;
const GONE = { reason: 'deleted', disposition: 'gone' } as const;
const VISUALIZE_KEY = `${VISUALIZE_PLUGIN.marketplaceId}/${VISUALIZE_PLUGIN.pluginName}`;

const mcpServerName = (serverId: string): string =>
  serverId.includes(':') ? 'MCP server' : serverId;

const isOrganizations = ({
  owner,
}: {
  readonly owner?: { readonly type: string };
}): boolean => owner?.type === 'organization';

function notFoundServers(
  { mcpServerRefs = [] }: ChatTabPluginSelections,
  { sharedMcp }: ListedPickKeys,
  lockedKeys: ReadonlySet<string>,
): NotFoundServer[] {
  if (!sharedMcp) return [];
  return mcpServerRefs.flatMap((ref) => {
    const organizations = isOrganizations(ref);
    if (
      !organizations &&
      legacyAccountMcpConnectionId(ref.serverId) === undefined
    )
      return [];
    const server = accountMcpPinnedServerKey(ref.serverId);
    const key = mcpSelectionKey(server ?? ref.serverId, ref.configId);
    if (sharedMcp.has(key) || lockedKeys.has(key)) return [];
    return [
      {
        key,
        name:
          server ??
          (organizations ? 'Organization MCP server' : 'Account MCP server'),
      },
    ];
  });
}

export function missingPicks(
  selected: ChatTabPluginSelections,
  listed: ListedPickKeys,
  lockedKeys: ReadonlySet<string>,
): MissingPicks {
  const absent = (kind: ListedKind, key: string): boolean =>
    listed[kind] !== undefined &&
    !listed[kind].has(key) &&
    !lockedKeys.has(key) &&
    key !== VISUALIZE_KEY;
  const skillRefs = selected.skillRefs.filter(
    (ref) =>
      !isOrganizations(ref) &&
      absent('skill', `${ref.sourceId}/${ref.skillName}`),
  );
  const pluginRefs = selected.pluginRefs.filter(
    (ref) =>
      !isOrganizations(ref) &&
      absent('plugin', `${ref.marketplaceId}/${ref.pluginName}`),
  );
  const mcpServerRefs = (selected.mcpServerRefs ?? []).filter(
    (ref) =>
      !isOrganizations(ref) &&
      legacyAccountMcpConnectionId(ref.serverId) === undefined &&
      absent(
        isDeviceMcpServerId(ref.serverId) ? 'sharedMcp' : 'mcp',
        `${ref.serverId}/${ref.configId}`,
      ),
  );
  const collectionIds = selected.collectionIds.filter((id) =>
    absent('collection', id),
  );
  const turnedOff = ({
    serverId,
    configId,
  }: (typeof mcpServerRefs)[number]): string | undefined =>
    listed.turnedOffMcp?.get(mcpSelectionKey(serverId, configId));
  const isGoneServer = (ref: (typeof mcpServerRefs)[number]): boolean =>
    isDeviceMcpServerId(ref.serverId) && turnedOff(ref) === undefined;
  const gone = {
    pluginRefs: pluginRefs.filter(
      ({ marketplaceId }) =>
        listed.readMarketplaces?.has(marketplaceId) === true,
    ),
    mcpServerRefs: mcpServerRefs.filter(isGoneServer),
  };
  return {
    notFound: notFoundServers(selected, listed, lockedKeys),
    gone,
    selections: { collectionIds, skillRefs, pluginRefs, mcpServerRefs },
    unlisted: [
      ...collectionIds.map((key) => ({
        kind: 'collection' as const,
        key,
        name: UNLISTED_COLLECTION_NAME,
        label: NOT_FOUND_LABEL,
      })),
      ...skillRefs.map(({ sourceId, skillName }) => ({
        kind: 'skill' as const,
        key: skillSelectionKey(sourceId, skillName),
        name: skillName,
        label: NOT_FOUND_LABEL,
      })),
      ...pluginRefs.map(({ marketplaceId, pluginName }) => ({
        kind: 'plugin' as const,
        key: pluginSelectionKey(marketplaceId, pluginName),
        name: pluginName,
        label: NOT_FOUND_LABEL,
      })),
      ...mcpServerRefs
        .filter((ref) => !isGoneServer(ref))
        .map((ref) => {
          const name = turnedOff(ref);
          return {
            kind: 'mcp' as const,
            key: mcpSelectionKey(ref.serverId, ref.configId),
            name: name ?? mcpServerName(ref.serverId),
            label:
              name === undefined
                ? NOT_FOUND_LABEL
                : CAPABILITY_TURNED_OFF_LABEL,
          };
        }),
    ],
    unavailable: gone.mcpServerRefs.map(({ serverId, configId }) => ({
      ...GONE,
      ref: { kind: 'mcpServer' as const, serverId, configId, via: DIRECT },
      displayName: DELETED_MCP_SERVER_NAME,
    })),
  };
}
