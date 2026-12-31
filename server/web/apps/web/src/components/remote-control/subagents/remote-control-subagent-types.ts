import type {
  ManagedSubagentInput,
  SubagentTree,
} from '@canopy/agent-transcript';
import type { AgentDelegationCardData } from '@canopy/protocol/delegation';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';

export interface RemoteControlManagedDelegationPart {
  readonly delegation: AgentDelegationCardData;
  readonly input: ManagedSubagentInput;
  readonly subBlocks: readonly RemoteControlChatPart[];
  readonly subBlocksTruncated: boolean;
  readonly omittedSubBlocks: number;
  readonly order: number;
  readonly observedAt?: number;
}

export interface RemoteControlSubagentTreeData {
  readonly tree: SubagentTree;
  readonly partsByDelegationId: ReadonlyMap<
    string,
    readonly RemoteControlManagedDelegationPart[]
  >;
  readonly nativePartsByNodeId?: ReadonlyMap<string, RemoteControlChatPart>;
  readonly taskRowNodeIds?: ReadonlySet<string>;
  readonly lastActivityAt?: number;
}
