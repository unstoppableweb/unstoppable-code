import {
  isFilledMcpRef,
  McpScopeFillSchema,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';

type McpServerRef = NonNullable<
  RemoteControlChatTabPluginSelections['mcpServerRefs']
>[number];

const NO_REFS: readonly McpServerRef[] = [];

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

export function variantDiffers(
  built: RemoteControlChatTabPluginSelections | null,
  wanted: RemoteControlChatTabPluginSelections,
  filled: readonly McpServerRef[],
): boolean {
  return filled.some(
    (ref) => (built !== null && selects(built, ref)) !== selects(wanted, ref),
  );
}

export function carriesExcluded(
  built: RemoteControlChatTabPluginSelections,
  excluded: readonly McpServerRef[],
  added: RemoteControlChatTabPluginSelections | null | undefined,
): boolean {
  return excluded.some(
    (ref) => selects(built, ref) && (added == null || !selects(added, ref)),
  );
}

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
