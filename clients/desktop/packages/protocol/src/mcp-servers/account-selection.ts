import type { SelectionRefOwner } from '../plugins/selection-ref-owner';

export interface McpAccountSelectionRef {
  readonly serverId: string;
  readonly configId: string;
  readonly owner?: SelectionRefOwner;
}

interface WithMcpServerRefs {
  readonly mcpServerRefs?: readonly McpAccountSelectionRef[];
}

export function selectsPersonalMcpAccount(
  selections: WithMcpServerRefs | null | undefined,
  serverId: string,
): boolean {
  return (selections?.mcpServerRefs ?? []).some(
    (ref): boolean => ref.serverId === serverId && ref.owner === undefined,
  );
}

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

export interface McpServerChoice {
  readonly added: readonly McpAccountSelectionRef[];
  readonly removed: readonly McpAccountSelectionRef[];
}

export function keepMcpServerChoice(
  choice: McpServerChoice,
  serverId: string,
  current: readonly McpAccountSelectionRef[],
  defaults: readonly McpAccountSelectionRef[],
): McpServerChoice | null {
  const isOwn = (ref: McpAccountSelectionRef): boolean =>
    ref.owner === undefined && ref.serverId === serverId;
  const chose = [...choice.added, ...choice.removed].some(
    (ref) => ref.serverId === serverId || ref.serverId.startsWith('account:'),
  );
  if (!chose) return null;
  const without = (
    refs: readonly McpAccountSelectionRef[],
    others: readonly McpAccountSelectionRef[],
  ): McpAccountSelectionRef[] =>
    refs.filter(
      (ref) =>
        !isOwn(ref) ||
        !others.some(
          (other) => isOwn(other) && other.configId === ref.configId,
        ),
    );
  const runs = current.filter(isOwn);
  const added = without(
    choice.added,
    without(choice.added.filter(isOwn), runs),
  );
  const removed = without(choice.removed, runs);
  return {
    added: [...added, ...without(without(runs, defaults), added)],
    removed: [
      ...removed,
      ...without(without(defaults.filter(isOwn), runs), removed),
    ],
  };
}
