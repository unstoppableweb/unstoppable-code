import { subagentDescendants } from '@canopy/agent-transcript';
import { useSubagentComposerStore } from '@canopy/ui-app/subagents';
import type { SubagentHostScope } from './subagent-scope';
import { getSubagentTreeSnapshot } from './subagent-tree-store';

export function holdMessagesForStop(
  scope: SubagentHostScope,
  rootChatId: string,
  subagentId: string,
): void {
  const { tree } = getSubagentTreeSnapshot(scope, rootChatId);
  const inner = tree ? subagentDescendants(tree, subagentId) : [];
  useSubagentComposerStore
    .getState()
    .holdForStop(rootChatId, [subagentId, ...inner.map(({ id }) => id)]);
}

export function holdMessagesForStopAll(rootChatId: string): void {
  useSubagentComposerStore.getState().holdForStop(rootChatId);
}
