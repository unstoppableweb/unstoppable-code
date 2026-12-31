import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  selectsPersonalMcpAccount,
  withPersonalMcpAccount,
} from '@canopy/protocol/mcp-servers';

export type WorkspaceMcpAccountAddSkip =
  | 'alreadySelected'
  | 'ownerChanged'
  | 'unresolvedSelection';

const EMPTY_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

export function decideWorkspaceMcpAccountAdd(
  state: {
    readonly previous: RemoteControlChatTabPluginSelections | null;
    readonly storedValuePresent: boolean;
    readonly ownerOrganizationId: string | null;
  },
  input: {
    readonly ref: { readonly serverId: string; readonly configId: string };
    readonly replaceConfigIds: readonly string[];
    readonly onlyIfNoneSelected: boolean;
    readonly expectedOrganizationId?: string;
  },
):
  | { readonly kind: 'skip'; readonly skipped: WorkspaceMcpAccountAddSkip }
  | { readonly kind: 'unchanged' }
  | {
      readonly kind: 'write';
      readonly next: RemoteControlChatTabPluginSelections;
    } {
  if (
    input.expectedOrganizationId !== undefined &&
    state.ownerOrganizationId?.toLowerCase() !==
      input.expectedOrganizationId.toLowerCase()
  )
    return { kind: 'skip', skipped: 'ownerChanged' };
  const { previous } = state;
  if (previous === null && state.storedValuePresent)
    return { kind: 'skip', skipped: 'unresolvedSelection' };
  if (input.onlyIfNoneSelected) {
    if (selectsPersonalMcpAccount(previous, input.ref.serverId))
      return { kind: 'skip', skipped: 'alreadySelected' };
    if (
      (previous?.mcpServerRefs ?? []).some(
        (ref): boolean =>
          ref.owner === undefined && ref.serverId.startsWith('account:'),
      )
    )
      return { kind: 'skip', skipped: 'unresolvedSelection' };
  }
  const base = previous ?? EMPTY_SELECTIONS;
  const next = withPersonalMcpAccount(base, input.ref, input.replaceConfigIds);
  return next === previous ? { kind: 'unchanged' } : { kind: 'write', next };
}
