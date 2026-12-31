import {
  hasAnyTombstones,
  normalizePluginSelectionTombstones,
} from '@canopy/core-runtime/node/workspace/plugin-selection-tombstones';
import {
  isAccountMcpInstanceConfigId,
  keepMcpServerChoice,
} from '@canopy/protocol/mcp-servers';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  selectionRefOwnerKey,
} from '@canopy/protocol/plugins';
import type { ConnectorScope } from './connector-scope';
import {
  allowedOrganizationItemsOf,
  withOnlyAllowedOrganizationRefs,
  type AllowedOrganizationItems,
  type OrganizationLayerView,
} from './organization-capabilities';
import { buildTryItCapabilityKey } from '@canopy/protocol/try-it';
import {
  accountMcpDefaultConnection,
  resolveAccountMcpRef,
  type AccountMcpRefResolution,
} from '@canopy/protocol/mcp-servers';

import {
  chatInheritsProjectDefaults,
  INHERITED_PLUGIN_DEFAULTS_VERSION,
  type ChatTabPluginSelections,
  type PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type {
  AccountMcpConnection,
  McpHttpAuthPreference,
} from '@canopy/execution-engine/types/mcp-servers';
import { mcpHttpAuthTargetKey } from '@canopy/execution-engine/lib/mcp-http-auth';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';

export function chatSurfaceUsesGlobalPluginDefaults(
  projectId: string,
): boolean {
  return (
    !isBotProjectId(projectId) &&
    projectId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    projectId !== CODE_REVIEW_CHAT_PROJECT_ID &&
    projectId !== PIPELINE_EDITOR_PROJECT_ID
  );
}

type SkillRef = ChatTabPluginSelections['skillRefs'][number];
type PluginRef = ChatTabPluginSelections['pluginRefs'][number];
type McpServerRef = NonNullable<
  ChatTabPluginSelections['mcpServerRefs']
>[number];

function unionByKey<T>(
  a: readonly T[],
  b: readonly T[],
  keyOf: (item: T) => string,
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of [...a, ...b]) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function subtractByKey<T>(
  a: readonly T[],
  b: readonly T[],
  keyOf: (item: T) => string,
): T[] {
  const removeKeys = new Set(b.map(keyOf));
  return a.filter((item) => !removeKeys.has(keyOf(item)));
}

const collectionIdKey = (id: string): string => id;
const skillRefKey = (ref: SkillRef): string =>
  JSON.stringify([
    ref.sourceId,
    ref.skillName,
    selectionRefOwnerKey(ref.owner),
  ]);
const pluginRefKey = (ref: PluginRef): string =>
  JSON.stringify([
    ref.marketplaceId,
    ref.pluginName,
    selectionRefOwnerKey(ref.owner),
  ]);
const mcpServerRefKey = (ref: McpServerRef): string =>
  JSON.stringify([ref.serverId, ref.configId, selectionRefOwnerKey(ref.owner)]);
const mcpHttpAuthPreferenceKey = (preference: McpHttpAuthPreference): string =>
  mcpHttpAuthTargetKey(preference.target);

function mergeMcpHttpAuthPreferences(
  a: readonly McpHttpAuthPreference[] | undefined,
  b: readonly McpHttpAuthPreference[] | undefined,
): McpHttpAuthPreference[] {
  const indexByKey = new Map<string, number>();
  const result: McpHttpAuthPreference[] = [];
  for (const preference of [...(a ?? []), ...(b ?? [])]) {
    const key = mcpHttpAuthPreferenceKey(preference);
    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, result.length);
      result.push(preference);
    } else {
      result[existingIndex] = preference;
    }
  }
  return result;
}

function subtractMcpHttpAuthPreferences(
  a: readonly McpHttpAuthPreference[] | undefined,
  b: readonly McpHttpAuthPreference[] | undefined,
): McpHttpAuthPreference[] {
  const unchangedDefaultKeys = new Set(
    (b ?? []).map((preference) =>
      JSON.stringify([
        mcpHttpAuthPreferenceKey(preference),
        preference.handler,
      ]),
    ),
  );
  return (a ?? []).filter(
    (preference) =>
      !unchangedDefaultKeys.has(
        JSON.stringify([
          mcpHttpAuthPreferenceKey(preference),
          preference.handler,
        ]),
      ),
  );
}

export function unionPluginSelections(
  a: ChatTabPluginSelections,
  b: ChatTabPluginSelections,
): ChatTabPluginSelections {
  const normalizedA = normalizePluginSelections(a);
  const normalizedB = normalizePluginSelections(b);
  const mcpHttpAuthPreferences = mergeMcpHttpAuthPreferences(
    normalizedA.mcpHttpAuthPreferences,
    normalizedB.mcpHttpAuthPreferences,
  );
  return {
    ...((normalizedA.unresolvedCapabilities?.length ?? 0) ||
    (normalizedB.unresolvedCapabilities?.length ?? 0)
      ? {
          unresolvedCapabilities: unionByKey(
            normalizedA.unresolvedCapabilities ?? [],
            normalizedB.unresolvedCapabilities ?? [],
            (entry) => buildTryItCapabilityKey('', entry),
          ),
        }
      : {}),
    collectionIds: unionByKey(
      normalizedA.collectionIds,
      normalizedB.collectionIds,
      collectionIdKey,
    ),
    skillRefs: unionByKey(
      normalizedA.skillRefs,
      normalizedB.skillRefs,
      skillRefKey,
    ),
    pluginRefs: unionByKey(
      normalizedA.pluginRefs,
      normalizedB.pluginRefs,
      pluginRefKey,
    ),
    mcpServerRefs: unionByKey(
      normalizedA.mcpServerRefs ?? [],
      normalizedB.mcpServerRefs ?? [],
      mcpServerRefKey,
    ),
    ...(mcpHttpAuthPreferences.length > 0 ? { mcpHttpAuthPreferences } : {}),
  };
}

export function subtractPluginSelections(
  a: ChatTabPluginSelections,
  b: ChatTabPluginSelections,
): ChatTabPluginSelections {
  const normalizedA = normalizePluginSelections(a);
  const normalizedB = normalizePluginSelections(b);
  const mcpHttpAuthPreferences = subtractMcpHttpAuthPreferences(
    normalizedA.mcpHttpAuthPreferences,
    normalizedB.mcpHttpAuthPreferences,
  );
  return {
    ...((normalizedA.unresolvedCapabilities?.length ?? 0) ||
    (normalizedB.unresolvedCapabilities?.length ?? 0)
      ? {
          unresolvedCapabilities: subtractByKey(
            normalizedA.unresolvedCapabilities ?? [],
            normalizedB.unresolvedCapabilities ?? [],
            (entry) => buildTryItCapabilityKey('', entry),
          ),
        }
      : {}),
    collectionIds: subtractByKey(
      normalizedA.collectionIds,
      normalizedB.collectionIds,
      collectionIdKey,
    ),
    skillRefs: subtractByKey(
      normalizedA.skillRefs,
      normalizedB.skillRefs,
      skillRefKey,
    ),
    pluginRefs: subtractByKey(
      normalizedA.pluginRefs,
      normalizedB.pluginRefs,
      pluginRefKey,
    ),
    mcpServerRefs: subtractByKey(
      normalizedA.mcpServerRefs ?? [],
      normalizedB.mcpServerRefs ?? [],
      mcpServerRefKey,
    ),
    ...(mcpHttpAuthPreferences.length > 0 ? { mcpHttpAuthPreferences } : {}),
  };
}

export function pluginSelectionsEqual(
  a: ChatTabPluginSelections | undefined,
  b: ChatTabPluginSelections | undefined,
): boolean {
  return canonicalSelectionsKey(a) === canonicalSelectionsKey(b);
}

function canonicalSelectionsKey(
  selections: ChatTabPluginSelections | undefined,
): string {
  if (!selections) return 'null';
  return JSON.stringify({
    unresolvedCapabilities: (selections.unresolvedCapabilities ?? [])
      .map((entry) => buildTryItCapabilityKey('', entry))
      .sort(),
    collectionIds: [...selections.collectionIds].sort(),
    skillRefs: selections.skillRefs.map(skillRefKey).sort(),
    pluginRefs: selections.pluginRefs.map(pluginRefKey).sort(),
    mcpServerRefs: (selections.mcpServerRefs ?? []).map(mcpServerRefKey).sort(),
    mcpHttpAuthPreferences: (selections.mcpHttpAuthPreferences ?? [])
      .map((preference) =>
        JSON.stringify([
          mcpHttpAuthPreferenceKey(preference),
          preference.handler,
        ]),
      )
      .sort(),
  });
}

export {
  hasAnyTombstones,
  normalizePluginSelectionTombstones,
} from '@canopy/core-runtime/node/workspace/plugin-selection-tombstones';

export function subtractPluginSelectionTombstones(
  selections: ChatTabPluginSelections,
  tombstones: PluginSelectionTombstones | undefined,
): ChatTabPluginSelections {
  if (!hasAnyTombstones(tombstones)) return selections;
  return {
    ...selections,
    collectionIds: subtractByKey(
      selections.collectionIds,
      tombstones?.collectionIds ?? [],
      collectionIdKey,
    ),
    skillRefs: subtractByKey(
      selections.skillRefs,
      tombstones?.skillRefs ?? [],
      skillRefKey,
    ),
    pluginRefs: subtractByKey(
      selections.pluginRefs,
      tombstones?.pluginRefs ?? [],
      pluginRefKey,
    ),
    mcpServerRefs: subtractByKey(
      selections.mcpServerRefs ?? [],
      tombstones?.mcpServerRefs ?? [],
      mcpServerRefKey,
    ),
  };
}

export function effectiveGlobalPluginSelections(
  global: ChatTabPluginSelections,
  tombstoneLayers: readonly (PluginSelectionTombstones | undefined)[],
): ChatTabPluginSelections {
  let result = global;
  for (const layer of tombstoneLayers) {
    result = subtractPluginSelectionTombstones(result, layer);
  }
  return result;
}

export function effectivePluginSelections(
  local: ChatTabPluginSelections,
  global: ChatTabPluginSelections | undefined,
  tombstoneLayers: readonly (PluginSelectionTombstones | undefined)[] = [],
): ChatTabPluginSelections {
  if (!global) return local;
  const overlay = effectiveGlobalPluginSelections(global, tombstoneLayers);
  return unionPluginSelections(overlay, local);
}

export { chatInheritsProjectDefaults, INHERITED_PLUGIN_DEFAULTS_VERSION };

export function projectDefaultsForChat(
  tab: { inheritedPluginDefaultsVersion?: number } | undefined,
  projectDefaults: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections | undefined {
  return chatInheritsProjectDefaults(tab) ? projectDefaults : undefined;
}

export function newChatPluginDefaultsStamp(projectId: string): {
  inheritedPluginDefaultsVersion?: number;
} {
  return chatSurfaceUsesGlobalPluginDefaults(projectId)
    ? { inheritedPluginDefaultsVersion: INHERITED_PLUGIN_DEFAULTS_VERSION }
    : {};
}

export interface InheritedPluginLayers {
  projectDefaults?: ChatTabPluginSelections;
  global?: ChatTabPluginSelections;
  projectTombstones?: PluginSelectionTombstones;
  connectorScope?: ConnectorScope;
  organization?: ChatTabPluginSelections;
  allowedOrganizationItems?: AllowedOrganizationItems;
}

export function organizationLayersFor(
  view: OrganizationLayerView | null | undefined,
  inheritsProjectDefaults: boolean,
): Pick<InheritedPluginLayers, 'organization' | 'allowedOrganizationItems'> {
  if (!view) return {};
  return {
    ...(inheritsProjectDefaults ? { organization: view.layer } : {}),
    allowedOrganizationItems: allowedOrganizationItemsOf(view),
  };
}

export function globalLayerForConnectorScope(
  global: ChatTabPluginSelections | undefined,
  scope: ConnectorScope | undefined,
): ChatTabPluginSelections | undefined {
  if (!global || scope === undefined || scope.kind === 'personal')
    return global;
  const pluginAuthPreferences = (global.mcpHttpAuthPreferences ?? []).filter(
    (preference) => preference.target.kind === 'plugin',
  );
  return {
    ...(global.unresolvedCapabilities
      ? { unresolvedCapabilities: global.unresolvedCapabilities }
      : {}),
    collectionIds: global.collectionIds,
    skillRefs: global.skillRefs,
    pluginRefs: global.pluginRefs,
    mcpServerRefs: [],
    ...(pluginAuthPreferences.length > 0
      ? { mcpHttpAuthPreferences: pluginAuthPreferences }
      : {}),
  };
}

export function withoutAccountsPickedOver(
  layer: ChatTabPluginSelections | undefined,
  picks: Pick<ChatTabPluginSelections, 'mcpServerRefs'> | undefined,
): ChatTabPluginSelections | undefined {
  const picked = picks?.mcpServerRefs ?? [];
  if (!layer || picked.length === 0) return layer;
  const global = layer;
  const refs = global.mcpServerRefs ?? [];
  const kept = refs.filter((ref) => !accountPickedOver(ref, picked));
  return kept.length === refs.length
    ? global
    : { ...global, mcpServerRefs: kept };
}

export function accountPickedOver(
  ref: McpServerRef,
  picks: readonly McpServerRef[],
): boolean {
  if (ref.owner !== undefined) return false;
  return picks.some(
    (choice) =>
      choice.owner === undefined &&
      choice.serverId === ref.serverId &&
      choice.configId !== ref.configId &&
      (isAccountMcpInstanceConfigId(choice.configId) ||
        isAccountMcpInstanceConfigId(ref.configId)),
  );
}

export function globalConnectorsLeftOut(input: {
  global: ChatTabPluginSelections | undefined;
  scope: ConnectorScope | undefined;
  local?: ChatTabPluginSelections;
  projectDefaults?: ChatTabPluginSelections;
  projectTombstones?: PluginSelectionTombstones;
  chatTombstones?: PluginSelectionTombstones;
}): McpServerRef[] {
  if (input.scope === undefined || input.scope.kind === 'personal') return [];
  const kept = new Set(
    [
      ...(input.local?.mcpServerRefs ?? []),
      ...(input.projectDefaults?.mcpServerRefs ?? []),
      ...(input.projectTombstones?.mcpServerRefs ?? []),
      ...(input.chatTombstones?.mcpServerRefs ?? []),
    ].map(mcpServerRefKey),
  );
  const global = withoutAccountsPickedOver(input.global, input.projectDefaults);
  return (global?.mcpServerRefs ?? []).filter(
    (ref) => !kept.has(mcpServerRefKey(ref)),
  );
}

export function inheritedPluginSelections(
  layers: InheritedPluginLayers,
): ChatTabPluginSelections | undefined {
  const { projectDefaults, projectTombstones, organization } = layers;
  const global = withoutAccountsPickedOver(
    globalLayerForConnectorScope(layers.global, layers.connectorScope),
    projectDefaults,
  );
  if (!projectDefaults && !global && !organization) return undefined;
  const empty: ChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  return unionPluginSelections(
    unionPluginSelections(
      global
        ? effectiveGlobalPluginSelections(global, [projectTombstones])
        : empty,
      organization ?? empty,
    ),
    projectDefaults ?? empty,
  );
}

export function effectiveChatPluginSelections(
  input: InheritedPluginLayers & {
    local: ChatTabPluginSelections | undefined;
    chatTombstones?: PluginSelectionTombstones;
  },
): ChatTabPluginSelections {
  const local = normalizePluginSelections(input.local);
  const effective = effectivePluginSelections(
    local,
    withoutAccountsPickedOver(inheritedPluginSelections(input), local),
    [input.chatTombstones],
  );
  return withOnlyAllowedOrganizationRefs(
    effective,
    input.allowedOrganizationItems,
  ).selections;
}

export const VISUALIZE_PLUGIN = {
  marketplaceId: BUILTIN_PLUGIN_MARKETPLACE_ID,
  pluginName: 'builtin-visualize',
} as const;

export const VISUALIZE_DEFAULT: ChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [VISUALIZE_PLUGIN],
};

export function splitChosenChatPluginSelections(
  input: InheritedPluginLayers & {
    chosen: ChatTabPluginSelections;
    previousLocal?: ChatTabPluginSelections;
    previousTombstones?: PluginSelectionTombstones;
  },
): {
  localSelections: ChatTabPluginSelections;
  tombstones: PluginSelectionTombstones;
} {
  let inherited = inheritedPluginSelections(input);
  if (
    input.previousLocal?.pluginRefs.some(
      (ref) => pluginRefKey(ref) === pluginRefKey(VISUALIZE_PLUGIN),
    )
  ) {
    inherited = inherited
      ? unionPluginSelections(inherited, VISUALIZE_DEFAULT)
      : VISUALIZE_DEFAULT;
  }
  const split = splitChosenSelectionsAgainstGlobal(
    input.chosen,
    inherited,
    [],
    input.previousLocal,
  );
  if (!hasAnyTombstones(input.previousTombstones)) return split;
  const empty: ChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  const retained = subtractPluginSelections(
    subtractPluginSelections(
      { ...empty, ...input.previousTombstones },
      inherited ?? empty,
    ),
    input.chosen,
  );
  const merged = unionPluginSelections(
    { ...empty, ...split.tombstones },
    retained,
  );
  return {
    localSelections: split.localSelections,
    tombstones:
      normalizePluginSelectionTombstones({
        collectionIds: merged.collectionIds,
        skillRefs: merged.skillRefs,
        pluginRefs: merged.pluginRefs,
        mcpServerRefs: merged.mcpServerRefs,
      }) ?? {},
  };
}

export function splitChosenSelectionsAgainstGlobal(
  chosen: ChatTabPluginSelections,
  global: ChatTabPluginSelections | undefined,
  parentTombstoneLayers: readonly (
    | PluginSelectionTombstones
    | undefined
  )[] = [],
  previousLocalSelections?: ChatTabPluginSelections,
): {
  localSelections: ChatTabPluginSelections;
  tombstones: PluginSelectionTombstones;
} {
  if (!global) {
    return { localSelections: chosen, tombstones: {} };
  }
  const overlay = effectiveGlobalPluginSelections(
    global,
    parentTombstoneLayers,
  );
  const overlayOnly = previousLocalSelections
    ? subtractPluginSelections(overlay, previousLocalSelections)
    : overlay;
  const localSelections: ChatTabPluginSelections = {
    ...subtractPluginSelectionTombstones(chosen, {
      collectionIds: overlayOnly.collectionIds,
      skillRefs: overlayOnly.skillRefs,
      pluginRefs: overlayOnly.pluginRefs,
      mcpServerRefs: overlayOnly.mcpServerRefs,
    }),
    ...(chosen.mcpHttpAuthPreferences !== undefined
      ? { mcpHttpAuthPreferences: chosen.mcpHttpAuthPreferences }
      : {}),
  };
  const rejected = subtractPluginSelections(overlay, chosen);
  const tombstones: PluginSelectionTombstones = {};
  if (rejected.collectionIds.length > 0) {
    tombstones.collectionIds = rejected.collectionIds;
  }
  if (rejected.skillRefs.length > 0) {
    tombstones.skillRefs = rejected.skillRefs;
  }
  if (rejected.pluginRefs.length > 0) {
    tombstones.pluginRefs = rejected.pluginRefs;
  }
  if ((rejected.mcpServerRefs?.length ?? 0) > 0) {
    tombstones.mcpServerRefs = rejected.mcpServerRefs;
  }
  return { localSelections, tombstones };
}

const LEGACY_ACCOUNT_MCP_REF_PREFIX = 'account:';

type AccountMcpRefConnection = Pick<
  AccountMcpConnection,
  'id' | 'serverKey' | 'configId' | 'kind' | 'isDefault'
>;

export function accountMcpPinnedRef(
  connection: Pick<AccountMcpRefConnection, 'id' | 'serverKey' | 'configId'>,
): McpServerRef {
  return {
    serverId: `account:${connection.id}|${connection.serverKey}`,
    configId: connection.configId,
  };
}

export function accountMcpPinnedServerKey(
  serverId: string,
): string | undefined {
  if (!serverId.startsWith(LEGACY_ACCOUNT_MCP_REF_PREFIX)) return undefined;
  const separator = serverId.indexOf('|');
  return separator === -1
    ? undefined
    : serverId.slice(separator + 1) || undefined;
}

export function legacyAccountMcpConnectionId(
  serverId: string,
): string | undefined {
  if (!serverId.startsWith(LEGACY_ACCOUNT_MCP_REF_PREFIX)) return undefined;
  const separator = serverId.indexOf('|');
  return serverId.slice(
    LEGACY_ACCOUNT_MCP_REF_PREFIX.length,
    separator === -1 ? undefined : separator,
  );
}

export function isCustomAccountMcpServerKey(serverId: string): boolean {
  return serverId.startsWith('custom:');
}

export function accountMcpConnectionForRef<T extends AccountMcpRefConnection>(
  ref: McpServerRef,
  connections: readonly T[],
  resolution: 'exact' | AccountMcpRefResolution = 'exact',
): T | undefined {
  const legacyId = legacyAccountMcpConnectionId(ref.serverId);
  if (legacyId !== undefined)
    return connections.find(
      (connection) =>
        connection.id === legacyId &&
        connection.configId === ref.configId &&
        (accountMcpPinnedServerKey(ref.serverId) ?? connection.serverKey) ===
          connection.serverKey,
    );
  const kind = isCustomAccountMcpServerKey(ref.serverId) ? 'CUSTOM' : 'CURATED';
  const ofKind = connections.filter((connection) => connection.kind === kind);
  if (resolution !== 'exact' && kind === 'CURATED')
    return resolveAccountMcpRef(ofKind, ref, resolution);
  return ofKind.find(
    (connection) =>
      connection.serverKey === ref.serverId &&
      connection.configId === ref.configId,
  );
}

export function pinnedCuratedAccountConnections<
  T extends AccountMcpRefConnection,
>(refs: readonly McpServerRef[], rows: readonly T[], serverKey: string): T[] {
  const curated = rows.filter(
    (row) => row.kind === 'CURATED' && row.serverKey === serverKey,
  );
  return [
    ...new Set(
      refs.flatMap((ref) => {
        if (
          ref.owner ||
          legacyAccountMcpConnectionId(ref.serverId) === undefined
        )
          return [];
        const match = accountMcpConnectionForRef(ref, curated);
        return match ? [match] : [];
      }),
    ),
  ];
}

export interface AccountMcpConnectionMatchTarget {
  curatedKey?: string;
  accountConnectionId?: string;
  configId?: string;
  resolution?: AccountMcpRefResolution;
}

export function matchAccountMcpConnection<T extends AccountMcpRefConnection>(
  rows: readonly T[],
  target: AccountMcpConnectionMatchTarget,
): T | undefined {
  if (target.accountConnectionId)
    return rows.find((row): boolean => row.id === target.accountConnectionId);
  if (!target.curatedKey) return undefined;
  const curated = rows.filter((row): boolean => row.kind === 'CURATED');
  if (target.configId === undefined) {
    if (target.resolution !== 'unattended')
      return accountMcpDefaultConnection(curated, target.curatedKey);
    const matches = curated.filter(
      (row): boolean => row.serverKey === target.curatedKey,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  return resolveAccountMcpRef(
    curated,
    { serverId: target.curatedKey, configId: target.configId },
    target.resolution ?? 'attended',
  );
}

export function hasLegacyAccountMcpRefs(
  selections: Pick<PluginSelectionTombstones, 'mcpServerRefs'> | undefined,
): boolean {
  return (selections?.mcpServerRefs ?? []).some(
    (ref) =>
      ref.owner === undefined &&
      legacyAccountMcpConnectionId(ref.serverId) !== undefined,
  );
}

function normalizeAccountMcpRefs(
  refs: readonly McpServerRef[],
  connections: readonly AccountMcpRefConnection[],
): { refs: McpServerRef[]; dropped: McpServerRef[] } {
  const dropped: McpServerRef[] = [];
  const mapped: McpServerRef[] = [];
  for (const ref of refs) {
    if (
      ref.owner !== undefined ||
      legacyAccountMcpConnectionId(ref.serverId) === undefined
    ) {
      mapped.push(ref);
      continue;
    }
    const connection = accountMcpConnectionForRef(ref, connections);
    if (connection)
      mapped.push({
        serverId: connection.serverKey,
        configId: connection.configId,
      });
    else dropped.push(ref);
  }
  return { refs: unionByKey(mapped, [], mcpServerRefKey), dropped };
}

export function normalizeAccountMcpSelectionRefs<
  T extends ChatTabPluginSelections,
>(
  selections: T,
  connections: readonly AccountMcpRefConnection[],
): { selections: T; dropped: McpServerRef[] } {
  if (!hasLegacyAccountMcpRefs(selections)) return { selections, dropped: [] };
  const { refs, dropped } = normalizeAccountMcpRefs(
    selections.mcpServerRefs ?? [],
    connections,
  );
  return { selections: { ...selections, mcpServerRefs: refs }, dropped };
}

export function withoutAccountsPickedOverByAccount(
  layer: ChatTabPluginSelections | undefined,
  picks: Pick<ChatTabPluginSelections, 'mcpServerRefs'> | undefined,
  connections: readonly AccountMcpRefConnection[],
): ChatTabPluginSelections | undefined {
  if (!layer) return layer;
  const canonical = (ref: McpServerRef): McpServerRef =>
    normalizeAccountMcpRefs([ref], connections).refs[0] ?? ref;
  const canonicalPicks = {
    mcpServerRefs: (picks?.mcpServerRefs ?? []).map(canonical),
  };
  const pinnedPicks = (picks?.mcpServerRefs ?? []).flatMap((choice, index) => {
    const resolved = canonicalPicks.mcpServerRefs[index];
    return choice.owner === undefined &&
      accountMcpPinnedServerKey(choice.serverId) !== undefined &&
      resolved !== undefined &&
      resolved !== choice
      ? [{ choice, resolved }]
      : [];
  });
  const refs = layer.mcpServerRefs ?? [];
  const kept = refs.filter((ref) => {
    const resolved = canonical(ref);
    if (accountPickedOver(resolved, canonicalPicks.mcpServerRefs)) return false;
    if (
      ref.owner === undefined &&
      pinnedPicks.some(
        (pick) =>
          pick.resolved.serverId === resolved.serverId &&
          pick.resolved.configId === resolved.configId &&
          (pick.choice.serverId !== ref.serverId ||
            pick.choice.configId !== ref.configId),
      )
    )
      return false;
    const pinnedKey =
      ref.owner === undefined
        ? accountMcpPinnedServerKey(ref.serverId)
        : undefined;
    return !(
      pinnedKey !== undefined &&
      resolved === ref &&
      canonicalPicks.mcpServerRefs.some(
        (choice) =>
          choice.owner === undefined &&
          choice !== ref &&
          choice.serverId === pinnedKey,
      )
    );
  });
  return kept.length === refs.length
    ? layer
    : { ...layer, mcpServerRefs: kept };
}

export function normalizeAccountMcpTombstoneRefs(
  tombstones: PluginSelectionTombstones | undefined,
  connections: readonly AccountMcpRefConnection[],
): PluginSelectionTombstones | undefined {
  if (!tombstones || !hasLegacyAccountMcpRefs(tombstones)) return tombstones;
  const { refs } = normalizeAccountMcpRefs(
    tombstones.mcpServerRefs ?? [],
    connections,
  );
  const result: PluginSelectionTombstones = { ...tombstones };
  if (refs.length > 0) result.mcpServerRefs = refs;
  else delete result.mcpServerRefs;
  return result;
}

export interface McpChoiceTab {
  kind?: unknown;
  inheritedPluginDefaultsVersion?: unknown;
  pluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
}

export interface McpChoiceProjectSettings {
  readonly defaultPluginSelections?: ChatTabPluginSelections;
  readonly disabledGlobalPluginSelections?: PluginSelectionTombstones;
}

export interface McpChoiceKeepInputs {
  readonly serverKeys: readonly string[];
  readonly previous: McpChoiceProjectSettings;
  readonly next: Pick<McpChoiceProjectSettings, 'defaultPluginSelections'>;
  readonly connectorScope: ConnectorScope;
  readonly global: ChatTabPluginSelections | undefined;
}

export function needsInheritedDefaultsNormalization(tab: {
  kind?: unknown;
  inheritedPluginDefaultsVersion?: unknown;
}): boolean {
  return (
    tab.kind !== 'file' &&
    !(
      typeof tab.inheritedPluginDefaultsVersion === 'number' &&
      tab.inheritedPluginDefaultsVersion >= INHERITED_PLUGIN_DEFAULTS_VERSION
    )
  );
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    return (
      left.length === right.length &&
      left.every((value, index) => sameJson(value, right[index]))
    );
  }
  if (
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    left === null ||
    right === null
  )
    return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        sameJson(Reflect.get(left, key), Reflect.get(right, key)),
    )
  );
}

export function keepTabMcpServerChoices<Tab extends McpChoiceTab>(
  tab: Tab,
  inputs: McpChoiceKeepInputs,
): Tab | null {
  let kept: Tab | null = null;
  for (const serverKey of inputs.serverKeys) {
    const chat: Tab = kept ?? tab;
    const local = normalizePluginSelections(chat.pluginSelections);
    const tombstones = normalizePluginSelectionTombstones(
      chat.disabledGlobalPluginSelections,
    );
    const choice = {
      added: local.mcpServerRefs ?? [],
      removed: tombstones?.mcpServerRefs ?? [],
    };
    const choices = keepMcpServerChoice(
      choice,
      serverKey,
      effectiveChatPluginSelections({
        global: inputs.global,
        connectorScope: inputs.connectorScope,
        projectDefaults: inputs.previous.defaultPluginSelections,
        projectTombstones: inputs.previous.disabledGlobalPluginSelections,
        local,
        chatTombstones: tombstones,
      }).mcpServerRefs ?? [],
      inputs.next.defaultPluginSelections?.mcpServerRefs ?? [],
    );
    if (choices === null || sameJson(choices, choice)) continue;
    kept = {
      ...chat,
      pluginSelections: { ...local, mcpServerRefs: [...choices.added] },
      disabledGlobalPluginSelections: normalizePluginSelectionTombstones({
        ...tombstones,
        mcpServerRefs: choices.removed,
      }),
    };
  }
  return kept;
}

export function keepReturningChat(
  inputs: McpChoiceKeepInputs,
): <Tab extends McpChoiceTab>(tab: Tab) => Tab {
  return <Tab extends McpChoiceTab>(tab: Tab): Tab =>
    needsInheritedDefaultsNormalization(tab)
      ? tab
      : (keepTabMcpServerChoices(tab, inputs) ?? tab);
}
