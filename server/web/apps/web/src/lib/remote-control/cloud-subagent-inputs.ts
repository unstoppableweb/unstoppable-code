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
  readonly closedRoots?: readonly RemoteControlClosedSubagentRoot[];
  readonly taskRowsByChatId?: ReadonlyMap<
    string,
    RemoteControlSubagentTaskRows
  >;
  readonly managedSnapshotsByChatId?: ReadonlyMap<
    string,
    ReadonlyMap<string, AgentDelegationSnapshot>
  >;
}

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
