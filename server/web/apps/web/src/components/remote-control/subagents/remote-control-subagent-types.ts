/**
 * Portal-side data contracts for the subagent viewer: managed delegations and
 * native Claude agents. The Portal builds every tree from the loaded messages
 * of a root chat, so its trees are partial; a cloud tree adds the chat's Core
 * task rows and is complete once every row is read.
 */
import type {
  ManagedSubagentInput,
  SubagentTree,
} from '@canopy/agent-transcript';
import type { AgentDelegationCardData } from '@canopy/protocol/delegation';
import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';

/**
 * One managed delegation `agent` part observed in a Portal root chat, at any
 * nesting inside `data.subBlocks`. A delegation that ran more than once (or
 * whose card was re-published) contributes one entry per observed part.
 */
export interface RemoteControlManagedDelegationPart {
  /** The validated card (`data.delegation`). */
  readonly delegation: AgentDelegationCardData;
  /** Tree input derived from the card. */
  readonly input: ManagedSubagentInput;
  /** Valid child parts in transcript order (desktop sends at most the latest 24). */
  readonly subBlocks: readonly RemoteControlChatPart[];
  /** True when the desktop dropped earlier child parts (`subBlocksTruncated`). */
  readonly subBlocksTruncated: boolean;
  /** How many earlier child parts were dropped (`omittedSubBlocks`); 0 when unknown. */
  readonly omittedSubBlocks: number;
  /** Zero-based observation order across the root chat's loaded transcript. */
  readonly order: number;
  /** Epoch ms of the message that carried the part, when known. */
  readonly observedAt?: number;
}

/** A root chat's subagent tree and the parts it was built from. */
export interface RemoteControlSubagentTreeData {
  /** Complete only when built with every Core task row of a cloud chat. */
  readonly tree: SubagentTree;
  /** Observed parts per delegation id, oldest first. */
  readonly partsByDelegationId: ReadonlyMap<
    string,
    readonly RemoteControlManagedDelegationPart[]
  >;
  /**
   * The latest observed native `agent` part, by node id: a Claude tool-use id
   * or a single-receiver Codex thread id.
   */
  readonly nativePartsByNodeId?: ReadonlyMap<string, RemoteControlChatPart>;
  /** Native nodes whose part comes from a Core task row (no child rows). */
  readonly taskRowNodeIds?: ReadonlySet<string>;
  /** Latest message time among messages carrying a delegation or a native agent, epoch ms. */
  readonly lastActivityAt?: number;
}
