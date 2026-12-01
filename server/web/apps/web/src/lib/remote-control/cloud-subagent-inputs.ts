/**
 * What a cloud worktree adds to the Subagents panel and the subagent chat
 * from Core's task reads (CAN-5206): summary counts per root, closed tabs
 * whose work is still live (REG-3065 decision D3), and the selected root's
 * task rows. Keyed by local chat id.
 */
import { cloudChatLocalId } from '@/lib/cloud-client/cloud-snapshot';
import type { CloudChatTaskRowsEntry } from '@/lib/cloud-client/agent-tasks/cloud-subagent-store';
import type { CloudSubagentRootRow } from '@/lib/cloud-client/agent-tasks/cloud-subagent-reads';
import type { AgentDelegationSnapshot } from '@canopy/protocol/delegation';
import type {
  RemoteControlClosedSubagentRoot,
  RemoteControlSubagentRootCounts,
  RemoteControlSubagentTaskRows,
} from './subagent-tree-projection';

const UNTITLED_ROOT = 'New chat';

export interface RemoteControlCloudSubagentInputs {
  readonly countsByChatId?: ReadonlyMap<
    string,
    RemoteControlSubagentRootCounts
  >;
  /** Closed tabs whose work is still live. */
  readonly closedRoots?: readonly RemoteControlClosedSubagentRoot[];
  readonly taskRowsByChatId?: ReadonlyMap<
    string,
    RemoteControlSubagentTaskRows
  >;
  /**
   * A root's delegates as the web core reads them now (CAN-6303): their
   * cards keep the first snapshot, so the tree reads these over them.
   */
  readonly managedSnapshotsByChatId?: ReadonlyMap<
    string,
    ReadonlyMap<string, AgentDelegationSnapshot>
  >;
}

/** Inputs from the server's root rows; closed means not among open tabs. */
export function cloudSubagentInputsFrom(input: {
  readonly roots: readonly CloudSubagentRootRow[];
  readonly openChatIds: ReadonlySet<string>;
  readonly rootChatId: string | undefined;
  readonly rootTaskRows: CloudChatTaskRowsEntry | undefined;
}): RemoteControlCloudSubagentInputs {
  const countsByChatId = new Map<string, RemoteControlSubagentRootCounts>();
  const closedRoots: RemoteControlClosedSubagentRoot[] = [];
  for (const root of input.roots) {
    const chatId = cloudChatLocalId(root.chatId);
    countsByChatId.set(chatId, {
      total: root.subagentTotal,
      live: root.subagentLive,
      ...(root.lastActivityAtMs === undefined
        ? {}
        : { lastActivityAt: root.lastActivityAtMs }),
    });
    // A tab the user just closed reads as open on the server until its next
    // read; while its work is live it stays listed.
    const live = root.subagentLive > 0 || root.backgroundLive > 0;
    if (!input.openChatIds.has(chatId) && (root.closed || live))
      closedRoots.push({ chatId, title: root.title ?? UNTITLED_ROOT });
  }
  const taskRows = input.rootTaskRows?.taskRows;
  return {
    countsByChatId,
    closedRoots,
    ...(input.rootChatId !== undefined && taskRows !== undefined
      ? { taskRowsByChatId: new Map([[input.rootChatId, taskRows]]) }
      : {}),
  };
}
