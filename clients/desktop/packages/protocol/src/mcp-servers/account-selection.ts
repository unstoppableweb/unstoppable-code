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

/**
 * A chat's own changes to the accounts it inherits from its project: those it
 * added, and those it turned off.
 */
export interface McpServerChoice {
  readonly added: readonly McpAccountSelectionRef[];
  readonly removed: readonly McpAccountSelectionRef[];
}

/**
 * A chat's changes for when "All projects" gives its project another account
 * of `serverId` (CAN-7661). A chat that added or turned off an account of the
 * server, one since deleted included, made its own choice there and keeps
 * exactly the accounts it has. Any other, one that undid its choice included,
 * follows its project: null, nothing to save. A legacy `account:` ref may be
 * of any server. Only the person's own accounts change.
 *
 * `current` is what the chat selects now, as its host works it out, and
 * `defaults` are its project's after the change.
 */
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
  // Its own addition stays one even where the project now has the account,
  // and a turn-off stays on record while its account isn't inherited.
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
