import {
  isFilledMcpRef,
  McpScopeFillSchema,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';

// ---------------------------------------------------------------------------
// The run variant of a cloud chat's turn bundle (CAN-10104). An account the
// "All projects" fill put in a project's defaults is the person's choice for
// the chats they start, never for a scheduled run: a run's turns are built
// from the defaults less those accounts, and keep everything else, including
// an account the chat itself added. A person's turns use the defaults as
// they are. Both views are checked against the bundle's recorded selection
// when a turn is reconciled, so nothing about the variant is stored.
// ---------------------------------------------------------------------------

type McpServerRef = NonNullable<
  RemoteControlChatTabPluginSelections['mcpServerRefs']
>[number];

const NO_REFS: readonly McpServerRef[] = [];

/**
 * The default server refs a fill put in the chat's project: owner-less refs
 * of its own defaults that a stored fill names. Any fill counts, of whatever
 * scope: that fill put the ref there. Absent fills (fixtures) name none.
 */
export function filledDefaultRefs(chat: {
  readonly workspaceOwnDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly workspaceDefaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly workspaceMcpScopeFills?: unknown;
}): readonly McpServerRef[] {
  const stored = chat.workspaceMcpScopeFills;
  if (typeof stored !== 'object' || stored === null) return NO_REFS;
  const fills = Object.entries(stored).flatMap(([serverKey, value]) => {
    const fill = McpScopeFillSchema.safeParse(value);
    return fill.success ? [{ serverKey, fill: fill.data }] : [];
  });
  if (fills.length === 0) return NO_REFS;
  const own =
    chat.workspaceOwnDefaultPluginSelections === undefined
      ? chat.workspaceDefaultPluginSelections
      : chat.workspaceOwnDefaultPluginSelections;
  return (own?.mcpServerRefs ?? []).filter((ref) =>
    fills.some(({ serverKey, fill }) => isFilledMcpRef(ref, serverKey, fill)),
  );
}

/** `defaults` without the owner-less server refs in `refs`. */
export function withoutRefs<
  Defaults extends RemoteControlChatTabPluginSelections | null | undefined,
>(defaults: Defaults, refs: readonly McpServerRef[]): Defaults {
  if (refs.length === 0 || defaults === null || defaults === undefined)
    return defaults;
  return {
    ...defaults,
    mcpServerRefs: (defaults.mcpServerRefs ?? []).filter(
      (ref) =>
        ref.owner !== undefined || !refs.some((left) => sameRef(left, ref)),
    ),
  };
}

/**
 * Whether a bundle built for `built` and a turn that selects `wanted` differ
 * on a filled ref: the bundle is then the other view's. A chat with no bundle
 * (`null`) selects nothing.
 */
export function variantDiffers(
  built: RemoteControlChatTabPluginSelections | null,
  wanted: RemoteControlChatTabPluginSelections,
  filled: readonly McpServerRef[],
): boolean {
  return filled.some(
    (ref) => (built !== null && selects(built, ref)) !== selects(wanted, ref),
  );
}

/**
 * Whether a bundle built for `built` carries a ref a scheduled run leaves out:
 * one of `excluded` the chat did not add itself (`added`).
 */
export function carriesExcluded(
  built: RemoteControlChatTabPluginSelections,
  excluded: readonly McpServerRef[],
  added: RemoteControlChatTabPluginSelections | null | undefined,
): boolean {
  return excluded.some(
    (ref) => selects(built, ref) && (added == null || !selects(added, ref)),
  );
}

/** Whether `selections` selects `ref` (an owner-less ref of the filled kind). */
function selects(
  selections: RemoteControlChatTabPluginSelections,
  ref: McpServerRef,
): boolean {
  return (selections.mcpServerRefs ?? []).some(
    (selected) => selected.owner === undefined && sameRef(selected, ref),
  );
}

function sameRef(left: McpServerRef, right: McpServerRef): boolean {
  return left.serverId === right.serverId && left.configId === right.configId;
}
