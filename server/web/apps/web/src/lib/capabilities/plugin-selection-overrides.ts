import {
  buildTryItCapabilityKey,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import type { CapabilityUnavailable } from '@canopy/protocol/capability-bundle';
import { keepMcpServerChoice } from '@canopy/protocol/mcp-servers';
import {
  selectionRefOwnerKey,
  withSelectionRefOwner,
  type SelectionRefOwner,
} from '@canopy/protocol/plugins';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';

export interface PluginSelectionOverrides {
  readonly added: RemoteControlChatTabPluginSelections;
  readonly removed: RemoteControlChatTabPluginSelections;
}

interface SelectionLists {
  readonly unresolvedCapabilities: readonly TryItCapability[];
  readonly collectionIds: readonly string[];
  readonly skillRefs: readonly SkillRef[];
  readonly pluginRefs: readonly PluginRef[];
  readonly mcpServerRefs: readonly McpRef[];
}

type SkillRef = RemoteControlChatTabPluginSelections['skillRefs'][number];
type PluginRef = RemoteControlChatTabPluginSelections['pluginRefs'][number];
type McpRef = NonNullable<
  RemoteControlChatTabPluginSelections['mcpServerRefs']
>[number];

function emptySelections(): RemoteControlChatTabPluginSelections {
  return {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
}

export const NO_PLUGIN_SELECTION_OVERRIDES: PluginSelectionOverrides = {
  added: emptySelections(),
  removed: emptySelections(),
};

function listsOf(
  selections: RemoteControlChatTabPluginSelections | null | undefined,
): SelectionLists {
  if (selections === null || selections === undefined) {
    return {
      unresolvedCapabilities: [],
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
    };
  }
  return {
    unresolvedCapabilities: selections.unresolvedCapabilities ?? [],
    collectionIds: [
      ...selections.collectionIds,
      ...(selections.bundleIds ?? []),
    ],
    skillRefs: selections.skillRefs,
    pluginRefs: selections.pluginRefs,
    mcpServerRefs: selections.mcpServerRefs ?? [],
  };
}

const collectionKey = (id: string): string => id;
const ownerKey = (owner: SelectionRefOwner | undefined): string =>
  selectionRefOwnerKey(owner);
const skillKey = (ref: SkillRef): string =>
  `${ref.sourceId}\u0000${ref.skillName}\u0000${ownerKey(ref.owner)}`;
const pluginKey = (ref: PluginRef): string =>
  `${ref.marketplaceId}\u0000${ref.pluginName}\u0000${ownerKey(ref.owner)}`;
const mcpKey = (ref: McpRef): string =>
  `${ref.serverId}\u0000${ref.configId}\u0000${ownerKey(ref.owner)}`;

function without<T>(
  include: readonly T[],
  exclude: readonly T[],
  key: (value: T) => string,
): T[] {
  const excluded = new Set(exclude.map(key));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const value of include) {
    const identity = key(value);
    if (excluded.has(identity) || seen.has(identity)) continue;
    seen.add(identity);
    out.push(value);
  }
  return out;
}

function mapLists(
  a: SelectionLists,
  b: SelectionLists,
  op: <T>(
    left: readonly T[],
    right: readonly T[],
    key: (v: T) => string,
  ) => T[],
): RemoteControlChatTabPluginSelections {
  return {
    ...(a.unresolvedCapabilities.length || b.unresolvedCapabilities.length
      ? {
          unresolvedCapabilities: op(
            a.unresolvedCapabilities,
            b.unresolvedCapabilities,
            (entry) => buildTryItCapabilityKey('', entry),
          ),
        }
      : {}),
    collectionIds: op(a.collectionIds, b.collectionIds, collectionKey),
    skillRefs: op(a.skillRefs, b.skillRefs, skillKey).map((ref) =>
      withSelectionRefOwner(
        { sourceId: ref.sourceId, skillName: ref.skillName },
        ref.owner,
      ),
    ),
    pluginRefs: op(a.pluginRefs, b.pluginRefs, pluginKey).map((ref) =>
      withSelectionRefOwner(
        { marketplaceId: ref.marketplaceId, pluginName: ref.pluginName },
        ref.owner,
      ),
    ),
    mcpServerRefs: op(a.mcpServerRefs, b.mcpServerRefs, mcpKey).map((ref) =>
      withSelectionRefOwner(
        { serverId: ref.serverId, configId: ref.configId },
        ref.owner,
      ),
    ),
  };
}

function difference(
  from: RemoteControlChatTabPluginSelections | null | undefined,
  minus: RemoteControlChatTabPluginSelections | null | undefined,
): RemoteControlChatTabPluginSelections {
  return mapLists(listsOf(from), listsOf(minus), without);
}

function intersection(
  a: RemoteControlChatTabPluginSelections | null | undefined,
  b: RemoteControlChatTabPluginSelections | null | undefined,
): RemoteControlChatTabPluginSelections {
  return difference(a, difference(a, b));
}

function union(
  a: RemoteControlChatTabPluginSelections,
  b: RemoteControlChatTabPluginSelections,
): RemoteControlChatTabPluginSelections {
  const left = listsOf(a);
  const right = listsOf(b);
  return mapLists(
    {
      unresolvedCapabilities: [
        ...left.unresolvedCapabilities,
        ...right.unresolvedCapabilities,
      ],
      collectionIds: [...left.collectionIds, ...right.collectionIds],
      skillRefs: [...left.skillRefs, ...right.skillRefs],
      pluginRefs: [...left.pluginRefs, ...right.pluginRefs],
      mcpServerRefs: [...left.mcpServerRefs, ...right.mcpServerRefs],
    },
    listsOf(null),
    without,
  );
}

export function effectivePluginSelections(
  defaults: RemoteControlChatTabPluginSelections | null | undefined,
  overrides: PluginSelectionOverrides,
): RemoteControlChatTabPluginSelections {
  const base = listsOf(defaults);
  const added = listsOf(overrides.added);
  const union: SelectionLists = {
    unresolvedCapabilities: [
      ...base.unresolvedCapabilities,
      ...added.unresolvedCapabilities,
    ],
    collectionIds: [...base.collectionIds, ...added.collectionIds],
    skillRefs: [...base.skillRefs, ...added.skillRefs],
    pluginRefs: [...base.pluginRefs, ...added.pluginRefs],
    mcpServerRefs: [...base.mcpServerRefs, ...added.mcpServerRefs],
  };
  return mapLists(union, listsOf(overrides.removed), without);
}

export function splitPluginSelections(
  desired: RemoteControlChatTabPluginSelections,
  defaults: RemoteControlChatTabPluginSelections | null | undefined,
  previous?: PluginSelectionOverrides | null,
): PluginSelectionOverrides {
  const keptAdded = intersection(previous?.added, desired);
  return {
    added: difference(desired, difference(defaults, keptAdded)),
    removed: union(
      difference(defaults, desired),
      difference(previous?.removed, desired),
    ),
  };
}

export function keepOverridesMcpServerChoice(
  overrides: PluginSelectionOverrides,
  serverId: string,
  previous: RemoteControlChatTabPluginSelections | null,
  next: RemoteControlChatTabPluginSelections,
): PluginSelectionOverrides {
  const kept = keepMcpServerChoice(
    {
      added: overrides.added.mcpServerRefs ?? [],
      removed: overrides.removed.mcpServerRefs ?? [],
    },
    serverId,
    effectivePluginSelections(previous, overrides).mcpServerRefs ?? [],
    next.mcpServerRefs ?? [],
  );
  return kept === null
    ? overrides
    : {
        added: { ...overrides.added, mcpServerRefs: [...kept.added] },
        removed: { ...overrides.removed, mcpServerRefs: [...kept.removed] },
      };
}

export function legacyPluginSelectionOverrides(
  bundleSelections: RemoteControlChatTabPluginSelections | null | undefined,
  defaults: RemoteControlChatTabPluginSelections | null | undefined,
): PluginSelectionOverrides {
  return {
    added: difference(bundleSelections, defaults),
    removed: difference(defaults, bundleSelections),
  };
}

export function inheritedPluginSelections(
  defaults: RemoteControlChatTabPluginSelections | null | undefined,
  overrides: PluginSelectionOverrides,
): RemoteControlChatTabPluginSelections {
  return difference(defaults, overrides.removed);
}

export function subtractPluginSelections(
  from: RemoteControlChatTabPluginSelections | null | undefined,
  minus: RemoteControlChatTabPluginSelections | null | undefined,
): RemoteControlChatTabPluginSelections {
  return difference(from, minus);
}

export function intersectPluginSelections(
  a: RemoteControlChatTabPluginSelections | null | undefined,
  b: RemoteControlChatTabPluginSelections | null | undefined,
): RemoteControlChatTabPluginSelections {
  return intersection(a, b);
}

export function dropsPluginSelections(
  current: RemoteControlChatTabPluginSelections | null | undefined,
  next: RemoteControlChatTabPluginSelections | null | undefined,
): boolean {
  return !isEmptyPluginSelection(difference(current, next));
}

export function isEmptyPluginSelection(
  selections: RemoteControlChatTabPluginSelections | null | undefined,
): boolean {
  const lists = listsOf(selections);
  return (
    lists.collectionIds.length === 0 &&
    lists.skillRefs.length === 0 &&
    lists.pluginRefs.length === 0 &&
    lists.mcpServerRefs.length === 0 &&
    lists.unresolvedCapabilities.length === 0
  );
}

export function samePluginSelections(
  a: RemoteControlChatTabPluginSelections | null | undefined,
  b: RemoteControlChatTabPluginSelections | null | undefined,
): boolean {
  return (
    isEmptyPluginSelection(difference(a, b)) &&
    isEmptyPluginSelection(difference(b, a))
  );
}

export function samePluginSelectionOverrides(
  a: PluginSelectionOverrides | null | undefined,
  b: PluginSelectionOverrides | null | undefined,
): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null);
  }
  return (
    samePluginSelections(a.added, b.added) &&
    samePluginSelections(a.removed, b.removed)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parsePluginSelectionOverrides(
  value: unknown,
): PluginSelectionOverrides | null {
  if (!isRecord(value)) return null;
  const added = parsePluginSelectionsInput(value.added);
  const removed = parsePluginSelectionsInput(value.removed);
  if (!added.ok || !removed.ok) return null;
  const strip = (
    selections: RemoteControlChatTabPluginSelections,
  ): RemoteControlChatTabPluginSelections => ({
    ...(selections.unresolvedCapabilities?.length
      ? {
          unresolvedCapabilities: selections.unresolvedCapabilities.map(
            (entry) => ({ ...entry }),
          ),
        }
      : {}),
    collectionIds: selections.collectionIds,
    skillRefs: selections.skillRefs,
    pluginRefs: selections.pluginRefs,
    mcpServerRefs: selections.mcpServerRefs ?? [],
  });
  return { added: strip(added.selections), removed: strip(removed.selections) };
}

export interface OrganizationDefaultsLayer {
  readonly organizationId: string;
  readonly selections: RemoteControlChatTabPluginSelections;
  readonly revision: number;
}

export function withOnlyAllowedOrganizationRefs<
  Selections extends RemoteControlChatTabPluginSelections | null | undefined,
>(
  selections: Selections,
  layer: OrganizationDefaultsLayer | null | undefined,
): Selections {
  if (selections === null || selections === undefined) return selections;
  const allowedSkills = new Set(
    (layer?.selections.skillRefs ?? []).map(skillKey),
  );
  const allowedPlugins = new Set(
    (layer?.selections.pluginRefs ?? []).map(pluginKey),
  );
  const keep = (
    owner: SelectionRefOwner | undefined,
    allowed: ReadonlySet<string>,
    key: string,
  ): boolean =>
    owner === undefined ||
    (layer !== null &&
      layer !== undefined &&
      owner.organizationId === layer.organizationId &&
      allowed.has(key));
  const skillRefs = selections.skillRefs.filter((ref) =>
    keep(ref.owner, allowedSkills, skillKey(ref)),
  );
  const pluginRefs = selections.pluginRefs.filter((ref) =>
    keep(ref.owner, allowedPlugins, pluginKey(ref)),
  );
  const mcpServerRefs = selections.mcpServerRefs?.filter(
    (ref) => ref.owner === undefined,
  );
  if (
    skillRefs.length === selections.skillRefs.length &&
    pluginRefs.length === selections.pluginRefs.length &&
    (mcpServerRefs?.length ?? 0) === (selections.mcpServerRefs?.length ?? 0)
  )
    return selections;
  return {
    ...selections,
    skillRefs,
    pluginRefs,
    ...(mcpServerRefs === undefined ? {} : { mcpServerRefs }),
  };
}

export function chatDefaultPluginSelections(
  workspaceDefaults: RemoteControlChatTabPluginSelections | null | undefined,
  layer: OrganizationDefaultsLayer | null | undefined,
): RemoteControlChatTabPluginSelections | null {
  const own = withOnlyAllowedOrganizationRefs(workspaceDefaults ?? null, layer);
  if (
    layer === null ||
    layer === undefined ||
    (layer.selections.skillRefs.length === 0 &&
      layer.selections.pluginRefs.length === 0)
  )
    return own;
  const base = own ?? emptySelections();
  return {
    ...base,
    skillRefs: without(
      [...layer.selections.skillRefs, ...base.skillRefs],
      [],
      skillKey,
    ),
    pluginRefs: without(
      [...layer.selections.pluginRefs, ...base.pluginRefs],
      [],
      pluginKey,
    ),
  };
}

export function withOnlyAllowedOrganizationOverrides(
  overrides: PluginSelectionOverrides | null,
  layer: OrganizationDefaultsLayer | null | undefined,
): PluginSelectionOverrides | null {
  if (overrides === null) return null;
  const added = withOnlyAllowedOrganizationRefs(overrides.added, layer);
  return added === overrides.added ? overrides : { ...overrides, added };
}

export function pluginDefaultsRevision(
  workspaceRevision: number,
  organizationDefaults: OrganizationDefaultsLayer | null | undefined,
): string {
  return organizationDefaults == null
    ? String(workspaceRevision)
    : `${String(workspaceRevision)}.${String(organizationDefaults.revision)}`;
}

export function organizationDefaultsRevisionOf(chat: {
  readonly organizationDefaults?: OrganizationDefaultsLayer | null;
}): number | null {
  return chat.organizationDefaults?.revision ?? null;
}

export function organizationDefaultsBehind(
  applied: number | null | undefined,
  current: number | null | undefined,
): boolean {
  return (applied ?? null) !== (current ?? null);
}

export function selectionsOfUnavailableRecords(
  records: readonly CapabilityUnavailable[],
): RemoteControlChatTabPluginSelections {
  const selections: RemoteControlChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  for (const { ref } of records) {
    if (ref.kind === 'skill')
      selections.skillRefs.push(
        withSelectionRefOwner(
          { sourceId: ref.sourceId, skillName: ref.skillName },
          ref.owner,
        ),
      );
    else if (ref.kind === 'plugin')
      selections.pluginRefs.push(
        withSelectionRefOwner(
          { marketplaceId: ref.marketplaceId, pluginName: ref.pluginName },
          ref.owner,
        ),
      );
    else
      selections.mcpServerRefs?.push({
        serverId: ref.serverId,
        configId: ref.configId,
      });
  }
  return selections;
}

export function withSelectionOwnersRestored(
  incoming: RemoteControlChatTabPluginSelections,
  context: {
    readonly previous?: RemoteControlChatTabPluginSelections | null;
    readonly layer?: OrganizationDefaultsLayer | null;
  },
): RemoteControlChatTabPluginSelections {
  const identityOfSkill = (ref: SkillRef): string =>
    `${ref.sourceId}\u0000${ref.skillName}`;
  const identityOfPlugin = (ref: PluginRef): string =>
    `${ref.marketplaceId}\u0000${ref.pluginName}`;
  const ownersBy = <Ref extends { owner?: SelectionRefOwner }>(
    refs: readonly Ref[] | undefined,
    identity: (ref: Ref) => string,
  ): Map<string, (SelectionRefOwner | undefined)[]> => {
    const owners = new Map<string, (SelectionRefOwner | undefined)[]>();
    for (const ref of refs ?? []) {
      const list = owners.get(identity(ref)) ?? [];
      if (!list.some((owner) => ownerKey(owner) === ownerKey(ref.owner)))
        list.push(ref.owner);
      owners.set(identity(ref), list);
    }
    return owners;
  };
  const restore = <Ref extends SkillRef | PluginRef>(
    refs: readonly Ref[],
    identity: (ref: Ref) => string,
    previous: ReadonlyMap<string, (SelectionRefOwner | undefined)[]>,
    layer: ReadonlyMap<string, (SelectionRefOwner | undefined)[]>,
    rebuild: (ref: Ref, owner: SelectionRefOwner | undefined) => Ref,
  ): Ref[] =>
    refs.flatMap((ref) => {
      if (ref.owner !== undefined) return [ref];
      const owners = previous.get(identity(ref)) ?? layer.get(identity(ref));
      return owners === undefined || owners.length === 0
        ? [ref]
        : owners.map((owner) => rebuild(ref, owner));
    });
  const skillRefs = without(
    restore(
      incoming.skillRefs,
      identityOfSkill,
      ownersBy(context.previous?.skillRefs, identityOfSkill),
      ownersBy(context.layer?.selections.skillRefs, identityOfSkill),
      (ref, owner) =>
        withSelectionRefOwner(
          { sourceId: ref.sourceId, skillName: ref.skillName },
          owner,
        ),
    ),
    [],
    skillKey,
  );
  const pluginRefs = without(
    restore(
      incoming.pluginRefs,
      identityOfPlugin,
      ownersBy(context.previous?.pluginRefs, identityOfPlugin),
      ownersBy(context.layer?.selections.pluginRefs, identityOfPlugin),
      (ref, owner) =>
        withSelectionRefOwner(
          { marketplaceId: ref.marketplaceId, pluginName: ref.pluginName },
          owner,
        ),
    ),
    [],
    pluginKey,
  );
  return { ...incoming, skillRefs, pluginRefs };
}

export function workspaceOwnDefaultsOf(chat: {
  readonly workspaceDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly workspaceOwnDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
}): RemoteControlChatTabPluginSelections | null {
  return chat.workspaceOwnDefaultPluginSelections === undefined
    ? (chat.workspaceDefaultPluginSelections ?? null)
    : chat.workspaceOwnDefaultPluginSelections;
}

export function legacyChatPluginSelectionOverrides(
  bundleSelections: RemoteControlChatTabPluginSelections | null | undefined,
  ownDefaults: RemoteControlChatTabPluginSelections | null | undefined,
  layer: OrganizationDefaultsLayer | null | undefined,
): PluginSelectionOverrides {
  const overrides = legacyPluginSelectionOverrides(
    bundleSelections,
    ownDefaults,
  );
  return withOnlyAllowedOrganizationOverrides(overrides, layer) ?? overrides;
}

export function carriesWithdrawnOrganizationRefs(
  selections: RemoteControlChatTabPluginSelections | null | undefined,
  layer: OrganizationDefaultsLayer | null | undefined,
): boolean {
  return (
    selections !== null &&
    selections !== undefined &&
    withOnlyAllowedOrganizationRefs(selections, layer) !== selections
  );
}
