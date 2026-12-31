import type { AgentDelegationSnapshot } from '@canopy/protocol/delegation';
import type { DelegatedAgentCallBlock } from '../types';

export const STREAM_CARD_KEY_CLASSES = {
  type: 'creation',
  delegationId: 'creation',
  runGeneration: 'creation',
  depth: 'creation',
  parentDelegationId: 'creation',
  parentDescription: 'creation',
  permissions: 'creation',
  agentBlockId: 'creation',
  sequence: 'creation',
  parentHarnessId: 'creation',
  parentTurnId: 'creation',
  parentToolCallId: 'creation',
  createdAt: 'creation',
  selectedModelId: 'creation',
  runtimeModelId: 'creation',
  targetHarnessId: 'creation',
  requestedThinkingLevel: 'creation',
  effectiveThinkingLevel: 'creation',
  description: 'creation',
  prompt: 'creation',
  executionMode: 'creation',
  transcriptStore: 'creation',
  status: 'draft',
  routeSnapshot: 'draft',
  requestedModelId: 'draft',
  nativeSessionId: 'draft',
  nestedDelegation: 'draft',
  childDelegationIds: 'draft',
  capabilities: 'draft',
  isolatedWorkspace: 'draft',
  workspaceDiscarded: 'draft',
  control: 'draft',
  cancelledByUser: 'draft',
  stoppedBy: 'draft',
  outputTruncated: 'draft',
  resultIndex: 'canonical',
  error: 'canonical',
  usage: 'canonical',
  stopReason: 'canonical',
  finalText: 'canonical',
  finalTextRef: 'canonical',
  partialTextRef: 'canonical',
  partialText: 'live-only',
  phase: 'live-only',
  queue: 'live-only',
  approvalPending: 'live-only',
  stopRequested: 'live-only',
  workspaceObservation: 'live-only',
  feed: 'live-only',
  feedAssignment: 'live-only',
  requestedModelLabel: 'live-only',
  reportedRoute: 'live-only',
  streamRevision: 'read-only',
} as const satisfies Record<
  keyof DelegatedAgentCallBlock,
  'creation' | 'draft' | 'canonical' | 'live-only' | 'read-only'
>;

const SETTLED_STATUSES: ReadonlySet<AgentDelegationSnapshot['status']> =
  new Set<AgentDelegationSnapshot['status']>([
    'completed',
    'failed',
    'cancelled',
    'deadline_exceeded',
    'interrupted',
  ]);

type MutableSnapshot = {
  -readonly [
    Key in keyof AgentDelegationSnapshot
  ]: AgentDelegationSnapshot[Key];
};

export function persistedDelegationSnapshot(
  snapshot: AgentDelegationSnapshot,
): AgentDelegationSnapshot {
  const persisted: MutableSnapshot & { streamRevision?: unknown } = {
    ...snapshot,
  };
  delete persisted.streamRevision;
  delete persisted.partialText;
  delete persisted.phase;
  delete persisted.queue;
  delete persisted.approvalPending;
  delete persisted.stopRequested;
  delete persisted.workspaceObservation;
  delete persisted.feed;
  delete persisted.feedAssignment;
  if (persisted.control?.status === 'accepted') delete persisted.control;
  if (!SETTLED_STATUSES.has(snapshot.status)) delete persisted.usage;
  return persisted;
}
