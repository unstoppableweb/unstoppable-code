import type {
  AgentDelegationQueueState,
  AgentDelegationSnapshot,
  DelegationCapabilityKind,
  DelegationCapabilitySkipReason,
  DelegationCapabilitySource,
  DelegationCapabilitySummary,
} from '@canopy/protocol/delegation';

export const DELEGATED_AGENT_QUEUED_LABEL = 'Queued';

export const DELEGATED_AGENT_DONE_LABEL = 'Done';

export const DELEGATED_AGENT_CANCELLED_LABEL = 'Cancelled';

export const DELEGATED_AGENT_STOPPED_BY_PARENT_LABEL = 'Stopped by parent';

export const DELEGATED_AGENT_STOP_ACCESSIBLE_LABEL = 'Stop helper agent';

export const DELEGATED_AGENT_STOP_WITH_DESCENDANTS_LABEL =
  'Stop helper agent and the tasks it started';

export const DELEGATED_AGENT_STOPPING_LABEL = 'Stopping…';

export const DELEGATED_AGENT_STOP_FAILED_LABEL =
  "Couldn't stop the helper agent.";

export const AGENT_ACTIVITY_STOP_ALL_LABEL = 'Stop all helper agents';

export const AGENT_ACTIVITY_STOP_ALL_CONFIRM_LABEL = 'Stop all';

export const AGENT_ACTIVITY_STOP_ALL_CANCEL_LABEL = 'Keep running';

export const AGENT_ACTIVITY_STOP_ALL_FAILED_LABEL =
  "Couldn't stop the helper agents.";

export const DELEGATED_AGENT_SHOW_CHANGES_LABEL = 'Show changes';

export const DELEGATED_AGENT_REFRESH_CHANGES_LABEL = 'Refresh changes';

export const DELEGATED_AGENT_LOADING_CHANGES_LABEL = 'Loading changes…';

export const DELEGATED_AGENT_NO_CHANGES_LABEL =
  "No changes in the helper agent's worktree";

export const DELEGATED_AGENT_NO_DIFF_LABEL = 'No diff shown for this file';

export const DELEGATED_AGENT_DIFF_SHORTENED_LABEL = 'Diff shortened to fit';

export const DELEGATED_AGENT_CHANGES_FAILED_LABEL =
  "Couldn't read the helper agent's changes.";

export const DELEGATED_AGENT_CHANGES_RETRY_LABEL = 'Try again';

export function delegatedAgentChangesShownLabel(count: number): string {
  return `Showing first ${count} ${count === 1 ? 'file' : 'files'}`;
}

export function agentActivityStopAllPrompt(count: number): string {
  return `Stop ${count} ${count === 1 ? 'delegation' : 'delegations'}?`;
}

export function delegatedAgentStoppedByParent(
  snapshot: Pick<
    AgentDelegationSnapshot,
    'status' | 'stopReason' | 'stoppedBy'
  >,
): boolean {
  if (snapshot.status !== 'cancelled') return false;
  return (
    snapshot.stopReason === 'stopped_by_parent' ||
    snapshot.stopReason === 'ancestor_stopped' ||
    snapshot.stoppedBy?.kind === 'agent'
  );
}

const statusLabels: Readonly<
  Record<AgentDelegationSnapshot['status'], string>
> = {
  pending: DELEGATED_AGENT_QUEUED_LABEL,
  running: '',
  completed: DELEGATED_AGENT_DONE_LABEL,
  failed: 'Failed',
  cancelled: DELEGATED_AGENT_CANCELLED_LABEL,
  interrupted: 'Interrupted',
  deadline_exceeded: 'Deadline exceeded',
};

export function delegatedAgentStatusLabel(
  snapshot: Pick<
    AgentDelegationSnapshot,
    'status' | 'stopReason' | 'stoppedBy'
  >,
): string {
  if (delegatedAgentStoppedByParent(snapshot))
    return DELEGATED_AGENT_STOPPED_BY_PARENT_LABEL;
  return statusLabels[snapshot.status] ?? '';
}

export const DELEGATED_AGENT_CAPABILITIES_LABEL = 'Capabilities';

export const DELEGATED_AGENT_CAPABILITIES_SHOW_LABEL = 'Show capabilities';
export const DELEGATED_AGENT_CAPABILITIES_HIDE_LABEL = 'Hide capabilities';

export const DELEGATED_AGENT_CAPABILITIES_SKIPPED_LABEL = 'Skipped';

export const DELEGATED_AGENT_CAPABILITY_SOURCE_ORDER: readonly DelegationCapabilitySource[] =
  ['agent', 'inherited', 'explicit', 'loaded'];

const sourceLabels: Readonly<Record<DelegationCapabilitySource, string>> = {
  agent: 'Agent',
  inherited: 'Inherited',
  explicit: 'Assigned',
  loaded: 'Loaded',
};

const kindLabels: Readonly<Record<DelegationCapabilityKind, string>> = {
  skill: 'skill',
  plugin: 'plugin',
  mcp: 'MCP server',
};

const skipReasonLabels: Readonly<
  Record<DelegationCapabilitySkipReason, string>
> = {
  missing_selection: 'Not installed or turned off',
  unsupported_capability: "Can't run in a helper agent",
  unsupported_hooks: "Uses hooks, which helper agents can't run",
  unsupported_lsp: "Uses a language server, which helper agents can't run",
  unsupported_skill_execution: 'Runs commands outside approvals',
  unavailable_asset: 'Too large to share with a helper agent',
};

export const DELEGATED_AGENT_CAPABILITY_UNKNOWN_SKIP_REASON = 'Not available';

export function delegatedAgentCapabilitySourceLabel(
  source: DelegationCapabilitySource,
): string {
  return sourceLabels[source] ?? source;
}

export function delegatedAgentCapabilityKindLabel(
  kind: DelegationCapabilityKind,
): string {
  return kindLabels[kind] ?? kind;
}

export function delegatedAgentCapabilitySkipReasonLabel(
  reason: DelegationCapabilitySkipReason,
): string {
  return (
    skipReasonLabels[reason] ?? DELEGATED_AGENT_CAPABILITY_UNKNOWN_SKIP_REASON
  );
}

export function delegatedAgentOmittedLabel(count: number): string {
  return `and ${count} more`;
}

export function delegatedAgentSkippedCountLabel(count: number): string {
  return `${count} skipped`;
}

export function hasDelegatedAgentCapabilityEntries(
  summary: DelegationCapabilitySummary | undefined,
): summary is DelegationCapabilitySummary {
  if (!summary) return false;
  return (
    summary.items.length > 0 ||
    summary.skipped.length > 0 ||
    (summary.omittedItems ?? 0) > 0 ||
    (summary.omittedSkipped ?? 0) > 0
  );
}

export function delegatedAgentCapabilityCountsLabel(
  summary: DelegationCapabilitySummary,
): string {
  const parts: string[] = [];
  for (const source of DELEGATED_AGENT_CAPABILITY_SOURCE_ORDER) {
    const count = summary.items.filter((item) => item.source === source).length;
    if (count > 0)
      parts.push(`${delegatedAgentCapabilitySourceLabel(source)} ${count}`);
  }
  const omittedItems = summary.omittedItems ?? 0;
  if (omittedItems > 0) parts.push(`${omittedItems} more`);
  const skipped = summary.skipped.length + (summary.omittedSkipped ?? 0);
  if (skipped > 0) parts.push(delegatedAgentSkippedCountLabel(skipped));
  return parts.join(' · ');
}

export function delegatedAgentQueueDetail(
  queue: AgentDelegationQueueState | undefined,
): string | undefined {
  if (!queue) return undefined;
  if (queue.waitingFor === 'app') return 'App limit reached';
  if (queue.waitingFor === 'slot') return 'Waiting for a slot';
  const position = queue.position;
  if (position === undefined || !Number.isSafeInteger(position) || position < 1)
    return undefined;
  if (position === 1) return 'Up next';
  const ahead = position - 1;
  return `${ahead} ${ahead === 1 ? 'task' : 'tasks'} ahead`;
}
