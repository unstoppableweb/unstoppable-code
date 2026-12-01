import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatTabPluginSelections,
} from '@canopy/protocol/remote-control/shell';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  readConnectedPluginCatalog,
  resolveConnectedPluginSelections as resolveSelections,
} from './plugin-selections';

export type ConnectedPluginSelectionsResult =
  | { ok: true; selections: RemoteControlChatTabPluginSelections }
  | { ok: false; error: import('../../tool-errors').ToolError };

export async function resolveConnectedChatPluginSelections(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  localProjectId: string,
  itemIds: readonly string[],
  providerType?: RemoteControlChatAgentProviderType,
): Promise<ConnectedPluginSelectionsResult> {
  const catalog = await readConnectedPluginCatalog(remote, localProjectId);
  if (!catalog.ok) return catalog;
  return resolveSelections(
    context,
    remote,
    itemIds,
    catalog.catalog,
    providerType,
  );
}
