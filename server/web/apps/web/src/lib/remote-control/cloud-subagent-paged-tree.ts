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
