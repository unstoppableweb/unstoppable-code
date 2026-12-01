/**
 * The Subagents tree data a cloud subagent chat renders (CAN-5206): the
 * opened node's card replaced by the one built from its paged Core task
 * transcript, so the chat shows every fetched row while the tree's own card
 * stays bounded.
 */
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSubagentTreeData } from '@/components/remote-control/subagents/remote-control-subagent-types';

export function withPagedSubagentPart(
  treeData: RemoteControlSubagentTreeData | null,
  nodeId: string | undefined,
  pagedPart: RemoteControlChatPart | undefined,
): RemoteControlSubagentTreeData | null {
  if (treeData === null || nodeId === undefined || pagedPart === undefined)
    return treeData;
  const nativePartsByNodeId = new Map(treeData.nativePartsByNodeId);
  nativePartsByNodeId.set(nodeId, pagedPart);
  return { ...treeData, nativePartsByNodeId };
}
