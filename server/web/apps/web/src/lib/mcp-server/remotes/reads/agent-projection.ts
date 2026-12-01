import {
  parseRemoteControlRepositoryIdentity,
  type RemoteControlSessionShellState,
} from '@canopy/protocol/remote-control/shell';
import { projectKind } from './project-kind';
import type { AgentProject, AgentTask } from './types';

/**
 * Pure projections from a computer's shell state to the agent read shapes,
 * shared by every remote read source.
 */

type WorkspaceProjection = RemoteControlSessionShellState['workspaces'][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(payload: unknown, key: string): string | null {
  if (!isRecord(payload)) return null;
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function sourceTimestamp(payload: unknown): string | null {
  const value =
    readString(payload, 'observedAt') ?? readString(payload, 'generatedAt');
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function ownerOrganizationId(workspace: WorkspaceProjection): string | null {
  const owner = workspace.owner;
  if (!isRecord(owner) || owner.type !== 'organization') return null;
  const organizationId = owner.organizationId;
  return typeof organizationId === 'string' ? organizationId : null;
}

/** Pure projection shared by cached and future immutable live-snapshot reads. */
export function projectRemoteControlAgentProject(
  workspace: WorkspaceProjection,
  sourcePayload: unknown,
): AgentProject {
  const repositoryIdentity = parseRemoteControlRepositoryIdentity(
    isRecord(sourcePayload) ? sourcePayload.repositoryIdentity : undefined,
  );
  return {
    localWorkspaceId: workspace.localId,
    name: workspace.name,
    kind: projectKind(readString(sourcePayload, 'type') ?? workspace.type),
    ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
    status: readString(sourcePayload, 'status'),
    ownerOrganizationId: ownerOrganizationId(workspace),
    observedAt: sourceTimestamp(sourcePayload),
  };
}

function recordFromArray(
  value: unknown,
): Readonly<Record<string, unknown>> | null {
  if (!Array.isArray(value)) return null;
  for (const entry of value) {
    if (isRecord(entry) && entry['answered'] !== true) return entry;
  }
  return null;
}

function statusInputs(
  sourcePayload: unknown,
): Readonly<Record<string, unknown>> {
  if (!isRecord(sourcePayload)) return {};
  const result: Record<string, unknown> = {};
  for (const key of [
    'active',
    'awaitingApproval',
    'scheduledMessages',
    'turnPhase',
    'backgroundDelegations',
    'backgroundTasks',
    'planReview',
    'pendingQuestions',
    'pendingQuestion',
    'steeringCapabilities',
    'model',
    'modelId',
    'modelLabel',
    'modelSelectionMode',
    'providerType',
    'auto',
    'speed',
    'planMode',
    'thinkingLevel',
    'fastMode',
    'knowledge',
    'plugins',
    'pluginSelectionsDetail',
    'pluginSelections',
    'settings',
    'lifecycle',
    'createdAt',
    'updatedAt',
    'workEntryId',
    'workEntryTitle',
    'workEntryCreatedAt',
    'workEntryLastTouchedAt',
    'workEntryLastMessageAt',
    'sidebarItemGroupName',
    'sidebarItemGroupColor',
    'group',
    'archived',
    'busy',
    'hasActiveChat',
    'hasUnread',
    'inputDelivery',
    'isRunningRun',
    'isStreaming',
    'messageCount',
    'queuedMessages',
    'status',
    'workEntryStatus',
    'streamingStatus',
    'turnActive',
    'turnElapsedMs',
    'turnTimerStatus',
    'lastMessageAt',
    'usageLimit',
  ]) {
    const value = sourcePayload[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function lastTurn(
  sourcePayload: unknown,
): Readonly<Record<string, unknown>> | null {
  if (!isRecord(sourcePayload)) return null;
  if (isRecord(sourcePayload['lastTurn'])) return sourcePayload['lastTurn'];

  const groups = sourcePayload['chatTurnGroups'];
  const latestGroup =
    Array.isArray(groups) && groups.length > 0
      ? groups[groups.length - 1]
      : undefined;
  const result: Record<string, unknown> = isRecord(latestGroup)
    ? { ...latestGroup }
    : {};
  for (const key of ['turnElapsedMs', 'turnTimerStatus', 'lastMessageAt']) {
    const value = sourcePayload[key];
    if (value !== undefined) result[key] = value;
  }
  // The desktop's record of how its latest turn ended, unless a turn runs
  // now. Later groups can be async answers or folded steering in that same
  // turn, so the record, not the newest group, names the turn.
  const end = sourcePayload['lastTurnEnd'];
  if (
    isRecord(end) &&
    typeof end.userMessageId === 'string' &&
    sourcePayload['turnActive'] !== true
  ) {
    const outcome = end.outcome === 'completed' ? 'complete' : end.outcome;
    Object.assign(result, {
      userMessageId: end.userMessageId,
      status: outcome,
      outcome,
      endedAt: end.endedAt,
    });
  }
  return Object.keys(result).length > 0 ? result : null;
}

/** Pure projection shared by cached and future immutable live-snapshot reads. */
export function projectRemoteControlAgentTask(input: {
  localChatId: string;
  localWorkspaceId: string | null;
  localWorktreeId: string | null;
  localWorkEntryId?: string | null;
  localBranch?: string | null;
  kind: AgentTask['kind'];
  title: string;
  sourcePayload: unknown;
  pendingQuestions?: unknown;
}): AgentTask {
  const pendingQuestion = isRecord(input.sourcePayload)
    ? (recordFromArray(input.sourcePayload['pendingQuestions']) ??
      recordFromArray(input.pendingQuestions) ??
      (isRecord(input.sourcePayload['pendingQuestion'])
        ? input.sourcePayload['pendingQuestion']
        : null))
    : recordFromArray(input.pendingQuestions);
  return {
    localChatId: input.localChatId,
    localWorkspaceId: input.localWorkspaceId,
    localWorktreeId: input.localWorktreeId,
    ...(input.localWorkEntryId
      ? { localWorkEntryId: input.localWorkEntryId }
      : {}),
    ...(input.localBranch ? { localBranch: input.localBranch } : {}),
    kind: input.kind,
    title: input.title,
    statusInputs: statusInputs(input.sourcePayload),
    pendingQuestion,
    lastTurn: lastTurn(input.sourcePayload),
    observedAt: sourceTimestamp(input.sourcePayload),
  };
}
