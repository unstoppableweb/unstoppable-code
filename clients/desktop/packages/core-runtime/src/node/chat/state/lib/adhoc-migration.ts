import { createHash } from 'node:crypto';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import { normalizeAgentArtifactCarryByTurn } from '@canopy/protocol/agent-artifacts';
import { stableStringify } from '@canopy/protocol/plans';
import type { CopySource } from '../../storage/adhoc-copy-baseline';
export {
  isUnchangedAdhocCopy,
  markAdhocCopy,
} from '../../storage/adhoc-copy-baseline';

export function adhocArtifactCarry(
  tab: PersistedChatTab,
): PersistedChatTab['agentArtifactCarryByTurn'] {
  return normalizeAgentArtifactCarryByTurn(
    tab.agentArtifactCarryByTurn,
    tab.transcript
      ? undefined
      : new Set(
          tab.messages
            .filter((message) => message.role === 'user')
            .map((message) => message.id),
        ),
  );
}

function sourceVersion(tab: PersistedChatTab): string {
  const transcript = tab.transcript;
  if (
    !transcript &&
    tab.messages.some((message) =>
      message.blocks.some(
        (block) =>
          block.type === 'delegated_agent_call' &&
          (block.transcriptStore === 'chat-stream-v2' ||
            block.transcriptStore === 'chat-log-v1'),
      ),
    )
  )
    throw new Error('Inline migration cannot verify a child stream');
  return createHash('sha256')
    .update(
      stableStringify({
        messages: transcript ? undefined : tab.messages,
        digest: transcript?.committedDigest,
        revision:
          transcript?.hasActiveSidecar || !transcript?.committedDigest
            ? transcript?.transcriptRevision
            : undefined,
        agentArtifactCarryByTurn: adhocArtifactCarry(tab),
        turnDiffs: tab.turnDiffs,
        usage: tab.usage,
        agentUsage: tab.agentUsage,
        discovery: tab.discovery,
        remoteTurnLatch: tab.remoteTurnLatch,
        freshContext: tab.forkedFrom?.modelContext === 'fresh' || undefined,
        title: tab.title,
        description: tab.description,
        planMode: tab.planMode,
        proposalMode: tab.proposalMode,
        thinkingLevel: tab.thinkingLevel,
        providerType: tab.providerType,
        model: tab.model,
        modelConfig: tab.modelConfig,
        codexFastModeEnabled: tab.codexFastModeEnabled,
        retainedCodexSpeed: tab.retainedCodexSpeed,
        sdkSessionId: tab.sdkSessionId,
        selectedRepoId: tab.selectedRepoId,
        pluginSelections: tab.pluginSelections,
        trackedPlanId: tab.trackedPlanId,
        trackedPlanSource: tab.trackedPlanSource,
        trackedPlanReviewStatus: tab.trackedPlanReviewStatus,
        pendingPlanExit: tab.pendingPlanExit,
        hasOutstandingProposal: tab.hasOutstandingProposal,
        latestRevisionNumber: tab.latestRevisionNumber,
      }),
    )
    .digest('hex');
}

export function adhocCopySource(
  projectId: string,
  worktreeId: string,
  tab: PersistedChatTab,
  streamVersion?: string,
): CopySource {
  return {
    projectId,
    worktreeId,
    tabId: tab.id,
    sourceVersion: sourceVersion(tab),
    ...(streamVersion && { streamVersion }),
  };
}

export function changedAdhocCopies(
  source: { projectId: string; worktreeId: string },
  originals: readonly PersistedChatTab[],
  destination: readonly PersistedChatTab[],
  streams: ReadonlyMap<string, string>,
): Set<string> {
  const changed = new Set<string>();
  const byId = new Map(originals.map((tab) => [tab.id, tab]));
  for (const copy of destination) {
    const from: CopySource | undefined = copy.adhocMigrationSource;
    if (
      copy.kind === 'file' ||
      from?.projectId !== source.projectId ||
      from.worktreeId !== source.worktreeId
    )
      continue;
    const original = byId.get(from.tabId);
    if (!original || original.kind === 'file') continue;
    if (
      from.streamVersion !== streams.get(original.id) ||
      from.sourceVersion !== sourceVersion(original)
    )
      changed.add(copy.id);
  }
  return changed;
}

export function adhocCopyPairs(
  source: { projectId: string; worktreeId: string },
  destination: readonly PersistedChatTab[],
): { sourceTabId: string; destinationTabId: string }[] {
  const newest = new Map<string, PersistedChatTab[]>();
  for (const copy of destination) {
    const from = copy.adhocMigrationSource;
    if (
      copy.kind === 'file' ||
      from?.projectId !== source.projectId ||
      from.worktreeId !== source.worktreeId
    )
      continue;
    const madeAt = newest.get(from.tabId)?.[0].createdAt;
    if (madeAt === undefined || copy.createdAt > madeAt)
      newest.set(from.tabId, [copy]);
    else if (copy.createdAt === madeAt) newest.get(from.tabId)?.push(copy);
  }
  return [...newest].flatMap(([sourceTabId, copies]) =>
    copies.length === 1
      ? [{ sourceTabId, destinationTabId: copies[0].id }]
      : [],
  );
}

export function replacedEditableChat(
  remembered: string | undefined,
  replacements: ReadonlyMap<string, string | undefined>,
  tabs: readonly PersistedChatTab[],
): string | undefined {
  const replacement = remembered && replacements.get(remembered);
  return replacement &&
    tabs.some(
      (tab) => tab.id === replacement && tab.kind !== 'file' && !tab.readOnly,
    )
    ? replacement
    : undefined;
}
