import type { SelectionRefOwner } from '../plugins/selection-ref-owner';

/**
 * A selected MCP server account as a selection set stores it. `owner` marks
 * an organization's connection (CAN-6235); absent is the person's own.
 */
export interface McpAccountSelectionRef {
  readonly serverId: string;
  readonly configId: string;
  readonly owner?: SelectionRefOwner;
}

interface WithMcpServerRefs {
  readonly mcpServerRefs?: readonly McpAccountSelectionRef[];
}

/**
 * Whether a selection set already picks one of the person's own accounts of
 * `serverId`. An organization's connection of the same server doesn't count:
 * it isn't the person's account.
 */
export function selectsPersonalMcpAccount(
  selections: WithMcpServerRefs | null | undefined,
  serverId: string,
): boolean {
  return (selections?.mcpServerRefs ?? []).some(
    (ref): boolean => ref.serverId === serverId && ref.owner === undefined,
  );
}

/**
 * Adds one of the person's own accounts of a connector to a selection set
 * and drops their other accounts of it (CAN-6229): a project or chat that
 * picks an account uses that one, not two at once. `otherAccountConfigIds`
 * are the configurations of the person's other accounts of `ref.serverId`.
 * A stored personal `default` ref of the connector goes too when they hold
 * more than one, since it reaches the default account. Organization
 * connections are never touched. The same object comes back when nothing
 * changes, so callers can skip a redundant save.
 */
export function withPersonalMcpAccount<T extends WithMcpServerRefs>(
  selections: T,
  ref: { readonly serverId: string; readonly configId: string },
  otherAccountConfigIds: readonly string[],
): T {
  const others = new Set(
    otherAccountConfigIds.filter((configId) => configId !== ref.configId),
  );
  if (others.size > 0 && ref.configId !== 'default') others.add('default');
  const refs = selections.mcpServerRefs ?? [];
  const kept = refs.filter(
    (existing): boolean =>
      existing.owner !== undefined ||
      existing.serverId !== ref.serverId ||
      !others.has(existing.configId),
  );
  const present = kept.some(
    (existing): boolean =>
      existing.owner === undefined &&
      existing.serverId === ref.serverId &&
      existing.configId === ref.configId,
  );
  if (present && kept.length === refs.length) return selections;
  return {
    ...selections,
    mcpServerRefs: present
      ? kept
      : [...kept, { serverId: ref.serverId, configId: ref.configId }],
  };
}
