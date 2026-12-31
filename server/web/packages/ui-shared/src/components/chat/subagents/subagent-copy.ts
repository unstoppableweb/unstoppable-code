import type {
  SubagentKind,
  SubagentNode,
  SubagentRecipient,
  SubagentStatus,
  SubagentStatusFilter,
} from '@canopy/agent-transcript';
import {
  DELEGATED_AGENT_CANCELLED_LABEL,
  DELEGATED_AGENT_DONE_LABEL,
  DELEGATED_AGENT_QUEUED_LABEL,
  DELEGATED_AGENT_STOPPED_BY_PARENT_LABEL,
} from '../delegated-agent-copy';

export const SUBAGENTS_PANEL_TITLE = 'Subagents';

export const SUBAGENT_OPEN_CHAT_LABEL = 'Open chat';

export const SUBAGENT_UNTITLED_LABEL = 'Subagent';

export const SUBAGENT_LINEAGE_SEPARATOR = ' › ';

const statusLabels: Readonly<Record<SubagentStatus, string>> = {
  queued: DELEGATED_AGENT_QUEUED_LABEL,
  starting: 'Running',
  running: 'Running',
  approval: 'Awaiting approval',
  idle: 'Idle',
  completed: DELEGATED_AGENT_DONE_LABEL,
  interrupted: 'Interrupted',
  failed: 'Failed',
  cancelled: DELEGATED_AGENT_CANCELLED_LABEL,
  'stopped-by-parent': DELEGATED_AGENT_STOPPED_BY_PARENT_LABEL,
};

export function subagentStatusLabel(status: SubagentStatus): string {
  return statusLabels[status];
}

export function subagentIdleWithLiveLabel(liveBelow: number): string {
  return `Idle · ${liveBelow} active below`;
}

export function subagentStatusDetail(
  node: Pick<SubagentNode, 'status' | 'liveDescendantCount'>,
): string {
  if (node.status === 'idle' && node.liveDescendantCount > 0)
    return subagentIdleWithLiveLabel(node.liveDescendantCount);
  return subagentStatusLabel(node.status);
}

export const SUBAGENT_FACTS_ERROR_MAX_LENGTH = 120;

export function subagentFailureText(
  node: Pick<SubagentNode, 'status' | 'errorMessage' | 'snapshot'>,
): string | undefined {
  if (node.status !== 'failed') return undefined;
  const error = (node.errorMessage ?? node.snapshot?.error?.message)?.trim();
  return error ? error : undefined;
}

export const SUBAGENT_WORKFLOW_AGENT_LABEL = 'Workflow agent';

export function subagentProviderLabel(kind: SubagentKind): string | null {
  if (kind === 'claude-native') return 'Claude subagent';
  if (kind === 'codex-native') return 'Codex subagent';
  if (kind === 'workflow-agent') return SUBAGENT_WORKFLOW_AGENT_LABEL;
  return null;
}

export function subagentWorkspaceShortLabel(
  node: Pick<SubagentNode, 'kind' | 'workspace'>,
): string | null {
  const provider = subagentProviderLabel(node.kind);
  if (provider) return provider;
  if (node.workspace === 'isolated') return 'Isolated';
  if (node.workspace === 'shared') return 'Shared';
  return null;
}

export function subagentWorkspaceLabel(
  node: Pick<SubagentNode, 'kind' | 'workspace'>,
): string | null {
  const provider = subagentProviderLabel(node.kind);
  if (provider) return provider;
  if (node.workspace === 'isolated') return 'Isolated worktree';
  if (node.workspace === 'shared') return 'Shared with parent';
  return null;
}

export function subagentViaLabel(
  via: readonly Pick<SubagentNode, 'title'>[],
): string {
  return `via ${via.map((node) => node.title).join(SUBAGENT_LINEAGE_SEPARATOR)}`;
}

export function subagentChangesAccessibleLabel(
  additions: number,
  deletions: number,
): string {
  return `${additions} ${additions === 1 ? 'line' : 'lines'} added, ${deletions} ${deletions === 1 ? 'line' : 'lines'} removed`;
}

export function subagentFilesCountLabel(count: number): string {
  return `in ${count} ${count === 1 ? 'file' : 'files'}`;
}

export const SUBAGENTS_ROOT_PICKER_LABEL = 'Root chat';

export const SUBAGENTS_ROOT_SECTION_ACTIVE = 'Active';

export const SUBAGENTS_ROOT_SECTION_FINISHED = 'Finished';

export function subagentsRootLiveDetail(live: number, total: number): string {
  return `${live} active · ${subagentsCountLabel(total)}`;
}

export function subagentsCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'subagent' : 'subagents'}`;
}

export const SUBAGENTS_FILTER_GROUP_LABEL = 'Show subagents';

const filterLabels: Readonly<Record<SubagentStatusFilter, string>> = {
  all: 'All',
  active: 'Active',
  attention: 'Needs attention',
};

export function subagentsFilterLabel(filter: SubagentStatusFilter): string {
  return filterLabels[filter];
}

export function subagentsFilterLabelWithCount(
  filter: SubagentStatusFilter,
  count: number | null,
): string {
  return count === null
    ? subagentsFilterLabel(filter)
    : `${subagentsFilterLabel(filter)} ${count}`;
}

export const SUBAGENTS_VIEW_GROUP_LABEL = 'View';
export const SUBAGENTS_VIEW_TREE_LABEL = 'Tree';
export const SUBAGENTS_VIEW_LIST_LABEL = 'List';

export const SUBAGENTS_LEVELS_LABEL = 'Levels';

export const SUBAGENTS_LEVELS_MENU_LABEL = 'Levels shown';

export const SUBAGENTS_LEVELS_AUTO_LABEL = 'Auto';
export const SUBAGENTS_LEVELS_ALL_LABEL = 'All';

export function subagentsLevelsValueLabel(
  setting: 'auto' | 'all' | number,
  autoLevels: number,
): string {
  if (setting === 'auto')
    return `${SUBAGENTS_LEVELS_AUTO_LABEL} · ${autoLevels}`;
  if (setting === 'all') return SUBAGENTS_LEVELS_ALL_LABEL;
  return String(setting);
}

export function subagentsLevelsAutoDescription(autoLevels: number): string {
  return `Fits this panel: ${subagentsLevelsCountLabel(autoLevels)}`;
}

export function subagentsLevelsAllDescription(depth: number): string {
  return `Every level (${depth}), scaled to fit`;
}

export function subagentsLevelsCountLabel(levels: number): string {
  return `${levels} ${levels === 1 ? 'level' : 'levels'}`;
}

export const SUBAGENTS_TREE_LABEL = 'Subagent tree';

export const SUBAGENTS_LIST_LABEL = 'Subagents';

export function subagentsRootActiveLabel(live: number): string {
  return live > 0 ? `${live} active` : 'none active';
}

export function subagentsMoreBelowLabel(hidden: number): string {
  return `${hidden} more below`;
}

export function subagentsMoreBelowLiveLabel(live: number): string {
  return `${live} active`;
}

export function subagentsMoreBelowAccessibleLabel(hidden: number): string {
  return `Focus to show ${hidden} more ${hidden === 1 ? 'task' : 'tasks'} below`;
}

export function subagentsFoldedParentsLabel(
  ancestors: readonly Pick<SubagentNode, 'title'>[],
): string {
  const first = ancestors[0];
  const last = ancestors[ancestors.length - 1];
  const count = `${ancestors.length} ${ancestors.length === 1 ? 'parent' : 'parents'}`;
  if (!first || !last) return count;
  return ancestors.length > 1
    ? `${count} · ${first.title}${SUBAGENT_LINEAGE_SEPARATOR}…${SUBAGENT_LINEAGE_SEPARATOR}${last.title}`
    : `${count} · ${first.title}`;
}

export function subagentsFoldedParentsAccessibleLabel(count: number): string {
  return `Show ${count} ${count === 1 ? 'parent' : 'parents'}`;
}

export const SUBAGENTS_COLUMN_TASK = 'Task';
export const SUBAGENTS_COLUMN_STATUS = 'Status';
export const SUBAGENTS_COLUMN_MODEL = 'Model';
export const SUBAGENTS_COLUMN_WORKSPACE = 'Workspace';
export const SUBAGENTS_COLUMN_CHANGES = 'Changes';
export const SUBAGENTS_COLUMN_TIME = 'Time';

export function subagentsDepthAccessibleLabel(depth: number): string {
  return `Depth ${depth}`;
}

export const SUBAGENTS_OPEN_ROW_LABEL = 'Open';

export const SUBAGENTS_EMPTY_TITLE = "This chat hasn't started subagents";

export const SUBAGENTS_EMPTY_BODY =
  'When its agent hands a task to a helper agent, the helper and anything it starts appear here. Pick another chat to see its helper agents.';

export const SUBAGENTS_NO_ROOTS_TITLE = 'No chats have started subagents';

export const SUBAGENTS_NO_ROOTS_BODY =
  'When an agent hands a task to a helper agent, its chat appears here.';

export const SUBAGENTS_FILTER_EMPTY_ACTIVE = 'No subagents are active';

export const SUBAGENTS_FILTER_EMPTY_ATTENTION = 'No subagents need attention';

export const SUBAGENTS_PARTIAL_TREE_NOTICE =
  'Showing subagents from the messages loaded so far';

export const SUBAGENTS_LOADING_LABEL = 'Loading subagents…';

export const SUBAGENTS_LOAD_FAILED_LABEL = "Couldn't load subagents.";

export const SUBAGENTS_UNAVAILABLE_TITLE =
  "Subagents aren't available for this task";

export const SUBAGENTS_RETRY_LABEL = 'Try again';

export const SUBAGENTS_FOCUS_LABEL = 'Focus';

export const SUBAGENTS_SHOW_ALL_LABEL = 'Show all';

export function subagentsFocusUpAccessibleLabel(parentTitle: string): string {
  return `Up to ${parentTitle}`;
}

export function subagentsFocusContextLabel(
  parentTitle: string,
  depth: number,
): string {
  return `in ${parentTitle} · depth ${depth}`;
}

export const SUBAGENTS_CLOSE_DETAILS_LABEL = 'Close details';

export const SUBAGENTS_INSPECTOR_MODEL = 'Model';
export const SUBAGENTS_INSPECTOR_WORKSPACE = 'Workspace';
export const SUBAGENTS_INSPECTOR_CHANGES = 'Changes';
export const SUBAGENTS_INSPECTOR_LINEAGE = 'Lineage';
export const SUBAGENTS_INSPECTOR_STARTED = 'Started';
export const SUBAGENTS_INSPECTOR_STARTED_NONE_CLASSIC = 'No subagents';

export const SUBAGENTS_STOP_FAILED_LABEL = "Couldn't stop the helper agent.";

export const SUBAGENTS_STOP_UNAVAILABLE_LABEL =
  "Stopping delegations isn't available here";

export const SUBAGENT_OPEN_WORKFLOW_LABEL = 'Open workflow';

export const SUBAGENT_STOP_WORKFLOW_LABEL = 'Stop workflow';

export const SUBAGENT_STOPPING_WORKFLOW_LABEL = 'Stopping…';

export const SUBAGENT_STOP_WORKFLOW_FAILED_LABEL =
  "Couldn't stop the workflow.";

export function subagentWorkflowAgentCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'agent' : 'agents'}`;
}

export function subagentWorkflowPhaseCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'phase' : 'phases'}`;
}

export function subagentWorkflowDoneOfLabel(
  done: number,
  total: number,
): string {
  return `${done} of ${total} done`;
}

export function subagentWorkflowFailedOfLabel(
  failed: number,
  total: number,
): string {
  return `${failed} of ${total} failed`;
}

export function subagentWorkflowFailedLabel(failed: number): string {
  return `${failed} failed`;
}

export function subagentWorkflowPhasePositionLabel(
  phaseIndex: number,
  phaseCount: number,
): string {
  return `${phaseIndex + 1} of ${phaseCount}`;
}

export function subagentWorkflowCurrentPhaseLabel(
  phaseIndex: number,
  phaseCount: number,
): string {
  return `Phase ${phaseIndex + 1} of ${phaseCount}`;
}

export const SUBAGENT_DETAIL_SEPARATOR = ' · ';

export function subagentWorkflowRunLiveNote(
  done: number,
  total: number,
  phaseIndex: number | undefined,
  phaseCount: number,
): string {
  const counts = subagentWorkflowDoneOfLabel(done, total);
  if (phaseIndex === undefined || phaseCount === 0) return counts;
  return `${counts} · phase ${phaseIndex + 1} of ${phaseCount}`;
}

export function subagentWorkflowRunSettledNote(
  total: number,
  phaseCount: number,
): string {
  const agents = subagentWorkflowAgentCountLabel(total);
  return phaseCount > 0
    ? `${agents} · ${subagentWorkflowPhaseCountLabel(phaseCount)}`
    : agents;
}

export function subagentWorkflowRunPositionLabel(
  runOrdinal: number,
  runCount: number,
): string {
  return `${runOrdinal} of ${runCount} in this chat`;
}

export function subagentWorkflowAgentPositionLabel(
  agentPosition: number | undefined,
  agentCount: number,
  phaseIndex: number | undefined,
  phaseCount: number,
): string | null {
  const parts: string[] = [];
  if (agentPosition !== undefined)
    parts.push(`Agent ${agentPosition} of ${agentCount}`);
  if (phaseIndex !== undefined && phaseCount > 0)
    parts.push(
      parts.length > 0
        ? `phase ${phaseIndex + 1} of ${phaseCount}`
        : `Phase ${phaseIndex + 1} of ${phaseCount}`,
    );
  return parts.length > 0 ? parts.join(' · ') : null;
}

function compactTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return `${tokens}`;
}

export function subagentWorkflowUsageLabel(
  tokens: number | undefined,
  toolCalls: number | undefined,
): string | null {
  const parts: string[] = [];
  if (tokens !== undefined) parts.push(`${compactTokenCount(tokens)} tokens`);
  if (toolCalls !== undefined)
    parts.push(`${toolCalls} ${toolCalls === 1 ? 'tool call' : 'tool calls'}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function subagentsWorkflowPhaseAccessibleLabel(
  phaseTitle: string,
  runName: string,
): string {
  return `${phaseTitle} phase of ${runName}`;
}

export const SUBAGENTS_INSPECTOR_CHAT = 'Chat';
export const SUBAGENTS_INSPECTOR_RUN = 'Run';
export const SUBAGENTS_INSPECTOR_PHASES = 'Phases';
export const SUBAGENTS_INSPECTOR_USAGE = 'Usage';
export const SUBAGENTS_INSPECTOR_TIME = 'Time';

export const SUBAGENT_DETAILS_WORKFLOW = 'Workflow';
export const SUBAGENT_WORKFLOW_RUN = 'Run';
export const SUBAGENT_WORKFLOW_STATUS = 'Status';
export const SUBAGENT_WORKFLOW_POSITION = 'Position';
export const SUBAGENT_WORKFLOW_USAGE = 'Usage';

export const SUBAGENT_BANNER_LINEAGE_LABEL = 'Lineage';

export const SUBAGENT_BANNER_SHOW_DETAILS_LABEL = 'Show details';
export const SUBAGENT_BANNER_HIDE_DETAILS_LABEL = 'Hide details';

export const SUBAGENT_DETAILS_SETUP = 'Setup';
export const SUBAGENT_DETAILS_COST = 'Cost';
export const SUBAGENT_DETAILS_LINEAGE = 'Lineage';
export const SUBAGENT_DETAILS_WORKTREE = 'Worktree';

export const SUBAGENT_SETUP_TYPE = 'Type';
export const SUBAGENT_SETUP_MODEL = 'Model';
export const SUBAGENT_SETUP_HARNESS = 'Harness';
export const SUBAGENT_SETUP_THINKING = 'Thinking';
export const SUBAGENT_SETUP_RUNS = 'Runs';
export const SUBAGENT_SETUP_WORKSPACE = 'Workspace';
export const SUBAGENT_SETUP_PERMISSIONS = 'Permissions';
export const SUBAGENT_SETUP_SUBAGENTS = 'Subagents';
export const SUBAGENT_SETUP_USAGE = 'Usage';
export const SUBAGENT_SETUP_ERROR = 'Error';

export const SUBAGENT_PERMISSIONS_READ_ONLY = 'Read and search';
export const SUBAGENT_PERMISSIONS_APPROVALS_NOTE = 'Parent approvals apply.';

export function subagentPermissionsEditsLabel(count: number): string {
  return `Read/search and edits within ${count} ${count === 1 ? 'path' : 'paths'}`;
}

export function subagentShowMorePathsLabel(remaining: number): string {
  return `Show more (${remaining})`;
}

export function subagentShowMorePathsAccessibleLabel(
  remaining: number,
): string {
  return `Show more paths (${remaining} remaining)`;
}

export const SUBAGENT_SHOW_FEWER_PATHS_LABEL = 'Show fewer paths';
export const SUBAGENT_SHOW_FULL_ERROR_LABEL = 'Show full error';
export const SUBAGENT_SHOW_LESS_ERROR_LABEL = 'Show less of the error';
export const SUBAGENT_SHOW_MORE_LABEL = 'Show more';
export const SUBAGENT_SHOW_LESS_LABEL = 'Show less';

export function subagentRunsLabel(
  executionMode: 'foreground' | 'background' | undefined,
  runCount: number,
): string {
  const mode =
    executionMode === 'background'
      ? 'Background'
      : executionMode === 'foreground'
        ? 'Foreground'
        : null;
  const runs = `${runCount} ${runCount === 1 ? 'run' : 'runs'}`;
  return mode ? `${mode} · ${runs}` : runs;
}

export function subagentStartedCountLabel(count: number): string {
  return count > 0 ? `Started ${count}` : 'Started none';
}

export const SUBAGENT_LINEAGE_ALONGSIDE = 'Alongside';

export const SUBAGENT_WORKTREE_CHECKOUT = 'Checkout';
export const SUBAGENT_WORKTREE_STARTED_FROM = 'Started from';
export const SUBAGENT_WORKTREE_CHANGES = 'Changes';
export const SUBAGENT_WORKTREE_HISTORY = 'History';
export const SUBAGENT_WORKTREE_APPLIED = 'Applied';

const checkoutLabels: Readonly<
  Record<'retained' | 'discarded' | 'missing', string>
> = {
  retained: 'Isolated · kept',
  discarded: 'Isolated · discarded',
  missing: 'Isolated · missing',
};

export function subagentCheckoutLabel(
  checkout: 'retained' | 'discarded' | 'missing',
): string {
  return checkoutLabels[checkout];
}

const applyLabels: Readonly<
  Record<'not_applied' | 'applied' | 'apply_failed' | 'discarded', string>
> = {
  not_applied: 'Not applied',
  applied: 'Applied',
  apply_failed: "Couldn't apply",
  discarded: 'Discarded',
};

export function subagentApplyStateLabel(
  state: 'not_applied' | 'applied' | 'apply_failed' | 'discarded',
): string {
  return applyLabels[state];
}

export function subagentStartingBranchLabel(branch: string): string {
  return `on ${branch}`;
}

export function subagentHistoryLabel(
  commits: number,
  untracked: number,
): string {
  return `${commits} ${commits === 1 ? 'commit' : 'commits'}, ${untracked} untracked ${untracked === 1 ? 'file' : 'files'}`;
}

export function subagentTopFilesShownLabel(shown: number): string {
  return `Showing ${shown} ${shown === 1 ? 'file' : 'files'}`;
}

export const SUBAGENT_WORKTREE_NO_UNCOMMITTED_NOTE =
  'Started without your uncommitted changes.';

export const SUBAGENT_WORKTREE_LOADING_LABEL = 'Loading worktree…';
export const SUBAGENT_WORKTREE_FAILED_LABEL = "Couldn't read the worktree.";
export const SUBAGENT_WORKTREE_UNAVAILABLE_LABEL =
  "Worktree details aren't available here";

export const SUBAGENT_SHOW_CHANGES_LABEL = 'Show changes';

export function subagentTaskFromLabel(sender: string): string {
  return `Task from ${sender}`;
}

export function subagentFollowUpFromLabel(sender: string): string {
  return `Follow-up from ${sender}`;
}

export function subagentSteeringRequestFromLabel(sender: string): string {
  return `Steering request from ${sender}`;
}

export const SUBAGENT_STEERING_REQUEST_LABEL = 'Steering request';

export const SUBAGENT_HIDDEN_INSTRUCTIONS_LABEL = 'Hidden system instructions';

export function subagentsToggleRowLabel(collapsed: boolean): string {
  return collapsed ? 'Expand' : 'Collapse';
}

export const SUBAGENT_LOAD_OLDER_LABEL = 'Show earlier messages';

export function subagentRunDividerLabel(runGeneration: number): string {
  return `Run ${runGeneration}`;
}

export const SUBAGENT_COMPOSER_TO_LABEL = 'To';

export const SUBAGENT_COMPOSER_TO_MENU_LABEL = 'Send to';

export function subagentRecipientRelationLabel(
  recipient: Pick<SubagentRecipient, 'kind' | 'levelsUp' | 'canMessage'>,
): string {
  if (recipient.kind === 'self')
    return recipient.canMessage
      ? 'This subagent'
      : 'This subagent · interrupt only';
  if (recipient.kind === 'root')
    return recipient.levelsUp <= 1 ? 'Parent · root chat' : 'Root chat';
  return recipient.levelsUp === 1
    ? 'Parent'
    : `${recipient.levelsUp} levels up`;
}

export function subagentRootChatStateLabel(busy: boolean): string {
  return busy ? 'Working' : 'Idle';
}

export function subagentComposerPlaceholder(
  recipient: Pick<SubagentRecipient, 'kind' | 'title' | 'canMessage'>,
  busy: boolean,
): string {
  if (!recipient.canMessage) return SUBAGENT_COMPOSER_NATIVE_NOTICE;
  if (recipient.kind === 'self')
    return busy
      ? 'Message this subagent'
      : 'Message this subagent to start a new run';
  if (recipient.kind === 'root') return 'Ask the root chat about this subagent';
  return `Ask ${recipient.title} about this subagent`;
}

export const SUBAGENT_COMPOSER_NATIVE_NOTICE =
  "This subagent can't take messages. To ask about it, send to its parent.";

export const SUBAGENT_COMPOSER_READ_ONLY_NOTICE =
  "Messaging subagents isn't available here";

export const SUBAGENT_COMPOSER_SEND_LABEL = 'Send';
export const SUBAGENT_COMPOSER_SEND_ACCESSIBLE_LABEL = 'Send message';

export function subagentComposerSendAndOpenLabel(title: string): string {
  return `Send and open ${title}`;
}

export const SUBAGENT_COMPOSER_INTERRUPT_LABEL = 'Interrupt this subagent';

export const SUBAGENT_COMPOSER_INTERRUPT_UNAVAILABLE_LABEL =
  "Interrupting this subagent isn't available here";

export const SUBAGENT_QUEUE_RETRY_LABEL = 'Try again';
export const SUBAGENT_QUEUE_SEND_FAILED_LABEL = "Couldn't send the message.";
export const SUBAGENT_QUEUE_HELD_BY_STOP_LABEL =
  'Not sent, because you pressed Stop.';
export const SUBAGENT_SEND_FAILED_LABEL = "Couldn't send the message.";
export const SUBAGENT_INTERRUPT_FAILED_LABEL =
  "Couldn't interrupt the subagent.";

export function subagentFailureWithReason(
  prefix: string,
  reason: string | undefined,
): string {
  const trimmed = reason?.trim();
  return trimmed ? `${prefix} ${trimmed}` : prefix;
}

export const SUBAGENT_REFERENCE_PREFIX = 'About';
