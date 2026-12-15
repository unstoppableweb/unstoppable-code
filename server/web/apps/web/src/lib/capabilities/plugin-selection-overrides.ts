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

/**
 * Live workspace plugin defaults (REG-3015). A cloud chat no longer owns a
 * frozen copy of its workspace's default plugin selections: it stores only
 * its own changes relative to them, and its effective selection is derived
 * from the workspace's CURRENT defaults whenever a bundle is built.
 *
 *   effective(chat) = (workspace defaults ∪ added) − removed
 *
 * So a default added to the workspace reaches every chat that did not turn it
 * off, a default removed from the workspace leaves every chat that only
 * inherited it, and an explicit per-chat choice survives both. A chat created
 * before overrides existed keeps exactly the selection its bundle has
 * ({@link legacyPluginSelectionOverrides}).
 *
 * Pure (protocol imports only), like `cloud-chat-capabilities.ts`: the cloud
 * service, the hot-swap service, and the routes all derive selections through
 * these functions, so they agree on one definition. Selections are compared
 * by ref identity, never by position; `mcpHttpAuthPreferences` is not a
 * capability ref and never reaches a bundle, so it is not carried here.
 */
export interface PluginSelectionOverrides {
  /** Selected in this chat although the workspace does not default to it. */
  readonly added: RemoteControlChatTabPluginSelections;
  /** Workspace defaults this chat turned off. */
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

/** Overrides of a chat that follows its workspace defaults exactly. */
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
// A ref's owner is part of its identity (CAN-6235): a person's item and an
// organization's item with the same two fields are separate entries.
const ownerKey = (owner: SelectionRefOwner | undefined): string =>
  selectionRefOwnerKey(owner);
const skillKey = (ref: SkillRef): string =>
  `${ref.sourceId}\u0000${ref.skillName}\u0000${ownerKey(ref.owner)}`;
const pluginKey = (ref: PluginRef): string =>
  `${ref.marketplaceId}\u0000${ref.pluginName}\u0000${ownerKey(ref.owner)}`;
const mcpKey = (ref: McpRef): string =>
  `${ref.serverId}\u0000${ref.configId}\u0000${ownerKey(ref.owner)}`;

/**
 * `include`, in order and de-duplicated, minus every entry whose key is in
 * `exclude`.
 */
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

/**
 * The selection a chat's next bundle is built from: its workspace's current
 * defaults, in their order, followed by the chat's own additions, with every
 * ref the chat removed taken out.
 */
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

/**
 * Express a chat's desired effective selection as overrides against the
 * workspace's current defaults: what it selects beyond them, and which of
 * them it leaves out. `effectivePluginSelections(defaults, split(desired,
 * defaults))` selects exactly the refs `desired` does.
 *
 * `previous` is the chat's overrides before this save. An earlier addition
 * the chat still selects stays an addition even when it is now also a
 * default, so removing that default later does not take it away; an earlier
 * turn-off the chat still leaves out stays a removal even while that default
 * is absent, so re-adding the default later does not turn it back on. This
 * mirrors the desktop `splitChosenChatPluginSelections`.
 */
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

/**
 * {@link keepMcpServerChoice} for a chat's overrides, when "All projects"
 * moves its project's defaults from `previous` to `next` (CAN-7661).
 */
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

/**
 * Overrides for a chat created before overrides existed, whose only record of
 * its selection is the bundle it runs: what the bundle selects beyond
 * `defaults` is the chat's own addition, and every default it lacks is one it
 * left out. The chat so keeps exactly the selection it had, and only defaults
 * added after these overrides are recorded reach it. A chat without a bundle
 * selected nothing, so it leaves every default out.
 *
 * `defaults` are the ones the chat is pinned against: the outgoing defaults
 * when a defaults change pins it first, the current ones when it is
 * normalized on first use.
 */
export function legacyPluginSelectionOverrides(
  bundleSelections: RemoteControlChatTabPluginSelections | null | undefined,
  defaults: RemoteControlChatTabPluginSelections | null | undefined,
): PluginSelectionOverrides {
  return {
    added: difference(bundleSelections, defaults),
    removed: difference(defaults, bundleSelections),
  };
}

/** The workspace defaults a chat currently inherits (defaults − removed). */
export function inheritedPluginSelections(
  defaults: RemoteControlChatTabPluginSelections | null | undefined,
  overrides: PluginSelectionOverrides,
): RemoteControlChatTabPluginSelections {
  return difference(defaults, overrides.removed);
}

/** The refs `from` selects that `minus` does not, in `from`'s order. */
export function subtractPluginSelections(
  from: RemoteControlChatTabPluginSelections | null | undefined,
  minus: RemoteControlChatTabPluginSelections | null | undefined,
): RemoteControlChatTabPluginSelections {
  return difference(from, minus);
}

/** The refs both select, in `a`'s order. */
export function intersectPluginSelections(
  a: RemoteControlChatTabPluginSelections | null | undefined,
  b: RemoteControlChatTabPluginSelections | null | undefined,
): RemoteControlChatTabPluginSelections {
  return intersection(a, b);
}

/** True when `next` leaves out a ref that `current` selects. */
export function dropsPluginSelections(
  current: RemoteControlChatTabPluginSelections | null | undefined,
  next: RemoteControlChatTabPluginSelections | null | undefined,
): boolean {
  return !isEmptyPluginSelection(difference(current, next));
}

/** True when the selection references no capability at all. */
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

/**
 * Same refs on both sides, order and duplicates ignored. Null and undefined
 * read as the empty selection, so clearing an already-empty default is not a
 * change.
 */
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

/**
 * Read a stored `pluginSelectionOverrides` column back. Null for SQL NULL
 * (a chat that predates overrides) and for anything unreadable; callers treat
 * both as a chat to normalize, never as a reason to fail a turn.
 */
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

// ---------------------------------------------------------------------------
// Organization defaults in cloud chats (CAN-6237, CAN-6240).
//
// A cloud workspace an organization owns inherits that organization's default
// skills and plugins beside its own defaults. The organization layer is read
// with the chat and composed here, at the chat-level reads only: it is never
// written into the workspace's own stored defaults.
// ---------------------------------------------------------------------------

/**
 * The organization's defaults as cloud selection refs, each owned by the
 * organization, and the revision of the defaults they were read at.
 */
export interface OrganizationDefaultsLayer {
  /** The organization's external id: the `owner.organizationId` of its refs. */
  readonly organizationId: string;
  readonly selections: RemoteControlChatTabPluginSelections;
  readonly revision: number;
}

/**
 * `selections` without any organization-owned ref the workspace's layer does
 * not hold: one of another organization, one in a Personal workspace, or one
 * the organization no longer has as a default. The person's own refs always
 * stay. Mirrors desktop `withOnlyAllowedOrganizationRefs`. Answers
 * `selections` itself when nothing goes, so a selection without organization
 * refs keeps its exact shape.
 */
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
  // Connectors carry no organization owner on the web yet.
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

/**
 * The defaults a chat in the workspace inherits: the organization layer's
 * refs first, then the workspace's own defaults, de-duplicated by owner-aware
 * identity, without an organization ref the layer does not hold. Every other
 * field of the workspace defaults (auth preferences, collections, pending
 * capabilities) is kept as stored. With no layer (a Personal workspace, or an
 * organization without defaults) the workspace's own defaults answer
 * unchanged.
 */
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

/** A chat's own changes without an organization ref the layer does not hold. */
export function withOnlyAllowedOrganizationOverrides(
  overrides: PluginSelectionOverrides | null,
  layer: OrganizationDefaultsLayer | null | undefined,
): PluginSelectionOverrides | null {
  if (overrides === null) return null;
  const added = withOnlyAllowedOrganizationRefs(overrides.added, layer);
  return added === overrides.added ? overrides : { ...overrides, added };
}

/**
 * The stamp of the defaults a chat's selection was worked out from, which a
 * picker names when it saves (CAN-9977): the workspace's defaults revision,
 * then the organization's when the chat has that layer. Stored versions, so it
 * means the same after a restart and on every server.
 */
export function pluginDefaultsRevision(
  workspaceRevision: number,
  organizationDefaults: OrganizationDefaultsLayer | null | undefined,
): string {
  return organizationDefaults == null
    ? String(workspaceRevision)
    : `${String(workspaceRevision)}.${String(organizationDefaults.revision)}`;
}

/** The organization defaults revision a chat reads now; null = no layer. */
export function organizationDefaultsRevisionOf(chat: {
  readonly organizationDefaults?: OrganizationDefaultsLayer | null;
}): number | null {
  return chat.organizationDefaults?.revision ?? null;
}

/**
 * Whether a chat's bundle was built against other organization defaults than
 * the workspace's now: a newer revision, a first one, or none any more (the
 * workspace moved to Personal). Null on both sides is a chat with no
 * organization layer, which is never behind.
 */
export function organizationDefaultsBehind(
  applied: number | null | undefined,
  current: number | null | undefined,
): boolean {
  return (applied ?? null) !== (current ?? null);
}

/**
 * The selection refs unavailability records name, each with the owner the
 * record kept (CAN-6237), so an organization's unavailable item is not taken
 * for the person's own ref of the same item.
 */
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

/**
 * `incoming` with each owner-less skill and plugin ref given the owner the
 * chat already has for that item (CAN-6237). Managed writers and pickers key
 * an item by its two fields, so a resent organization default would
 * otherwise read as the person's own pick, and the split would record it as
 * an organization removal plus a personal addition that outlives the
 * organization's change. An item `previous` (the chat's current effective
 * selection) holds takes every owner it had there: both the person's own ref
 * and the organization's when both were selected. An item new to the chat
 * takes the organization's owner when the layer holds it. Anything else, and
 * every ref that already names an owner, stays as it is. Mirrors desktop
 * `withSelectionOwnersRestored`.
 */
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

/**
 * The workspace's own stored defaults, without the organization layer
 * (CAN-6237). A chat read without the split (fixtures) has no layer, so its
 * defaults are its own.
 */
export function workspaceOwnDefaultsOf(chat: {
  readonly workspaceDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly workspaceOwnDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
}): RemoteControlChatTabPluginSelections | null {
  return chat.workspaceOwnDefaultPluginSelections === undefined
    ? (chat.workspaceDefaultPluginSelections ?? null)
    : chat.workspaceOwnDefaultPluginSelections;
}

/**
 * {@link legacyPluginSelectionOverrides} for a chat that may inherit an
 * organization layer (CAN-6237): derived against the workspace's own
 * defaults only, so an organization default the bundle lacks is never taken
 * for the person's removal, and the layer applies on top. An organization
 * ref the bundle carries that the layer no longer holds is not kept as an
 * addition.
 */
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

/**
 * Whether `selections` (what a bundle carries) names an organization ref the
 * chat's layer no longer holds: an item deleted or taken out of the
 * organization without a defaults revision change, or one of another owner.
 */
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
