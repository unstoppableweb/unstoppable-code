import type {
  ProjectChatRow,
  ProjectType,
  ProjectsListTaskChatsAction,
} from '@canopy/desktop-shared/lib/project-discovery';
import type {
  ChatStateSnapshot,
  CoworkWorkEntryData,
  PersistedChatTab,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/desktop-shared/types';
import type { BotChatRow } from '@canopy/desktop-shared/lib/bot-discovery';
import type { CoreChatTabFacts } from '@canopy/protocol/canopy-core';
import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import {
  isModelHarness,
  type ModelHarness,
} from '@canopy/execution-engine/model-harnesses';
import { projectChatTabFacts } from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import type { ProjectDiscoveryCaller } from './index';
import { DiscoveryError } from './errors';
import { requireAuthorizedProject } from './owner-policy';
import { readProjectEntries, readProjectWorktrees } from './sources';
import {
  projectRuntimeEvidence,
  readTasksChatRows,
  type ProjectedRuntimeEvidence,
  type TaskChatRowSource,
} from './runtime-state';

export async function listChatRows(
  action: ProjectsListTaskChatsAction,
  caller: ProjectDiscoveryCaller,
): Promise<ProjectChatRow[]> {
  const project = await requireAuthorizedProject(action.projectId, caller);
  const projectType: ProjectType = project.type;
  assertSupportedFilters(action);
  if (project.readiness === 'unavailable')
    throw new DiscoveryError(
      'execution_failed',
      'Project inventory could not be read.',
    );

  const taskIds = await listDiscoverableTaskIds(project.projectId, projectType);
  const selectedTaskIds = action.taskId
    ? taskIds.filter((taskId) => taskId === action.taskId)
    : taskIds;
  if (action.taskId && selectedTaskIds.length === 0)
    throw new DiscoveryError('not_found', 'Task was not found.');
  // CAN-10126: read through the dispatcher's route, so the listing works
  // where the daemon agent host serves chat state.
  const tasks = await readTasksChatRows(project.projectId, selectedTaskIds);
  return selectedTaskIds.flatMap((taskId, index) =>
    (tasks[index] ?? [])
      .map((source) =>
        chatRow(
          project.projectId,
          taskId,
          coreRowFacts(source),
          source.runtime,
        ),
      )
      .filter((row) => matchesChatFilters(action, row)),
  );
}

/**
 * CAN-10128: one chat's public row and turn outcomes, through the same
 * route-following read, deadline and row builder as {@link listChatRows}.
 * `undefined` when the task has no such chat tab. A chat tab without turn
 * outcomes comes from a host older than this read and is unreadable.
 */
export async function readTaskChatRow(
  projectId: string,
  taskId: string,
  chatId: string,
): Promise<ChatRowRead | undefined> {
  const [sources] = await readTasksChatRows(projectId, [taskId]);
  const source = sources?.find(({ tab }) => tab.chatId === chatId);
  if (!source) return undefined;
  const { turnOutcomes } = source.tab.facts;
  if (!turnOutcomes)
    throw new DiscoveryError(
      'execution_failed',
      'Chat state could not be read.',
    );
  return {
    row: chatRow(projectId, taskId, coreRowFacts(source), source.runtime),
    turnOutcomes,
  };
}

/** CAN-10128: what a transcript read needs from a chat's stored state. */
export type ChatRowRead = {
  row: ProjectChatRow;
  turnOutcomes: NonNullable<CoreChatTabFacts['turnOutcomes']>;
};

function assertSupportedFilters(action: ProjectsListTaskChatsAction): void {
  if (action.retentionStates.includes('archived'))
    throw new DiscoveryError(
      'unsupported_filter',
      'Archived chat listing is not supported.',
    );
}

/** The discoverable tasks of an authorized project (no home or hidden rows). */
export async function listDiscoverableTaskIds(
  projectId: string,
  projectType: ProjectType,
): Promise<string[]> {
  return projectType === 'cowork'
    ? (await readProjectEntries(projectId)).entries
        .filter(isDiscoverableWorkEntry)
        .map((entry) => entry.id)
    : (await readProjectWorktrees(projectId))
        .filter(isDiscoverableWorktree)
        .map((worktree) => worktree.uuid);
}

/**
 * CAN-10126: what a chat row reads about one chat tab, from either the core
 * snapshot or the legacy tab, through the same fact projection the hosts use.
 */
type ChatRowFacts = {
  chatId: string;
  title: string;
  createdAt: string | undefined;
  providerType: AgentProviderType | null | undefined;
  executionHarness: ModelHarness | null | undefined;
  model: string | null | undefined;
  readOnly: boolean;
  facts: CoreChatTabFacts;
};

function coreRowFacts({ tab }: TaskChatRowSource): ChatRowFacts {
  return {
    chatId: tab.chatId,
    title: tab.settings.customTitle ?? tab.storedTitle,
    createdAt: tab.createdAt,
    providerType: agentProvider(tab.settings.providerId),
    executionHarness: isModelHarness(tab.settings.executionHarness)
      ? tab.settings.executionHarness
      : undefined,
    model: tab.settings.model,
    readOnly: tab.readOnly === true,
    facts: tab.facts,
  };
}

/** Every provider a chat tab can name; the record keeps the list exhaustive. */
const AGENT_PROVIDERS: Record<AgentProviderType, true> = {
  claude: true,
  codex: true,
  ollama: true,
  cursor: true,
  opencode: true,
  copilot: true,
  antigravity: true,
};

function isAgentProvider(value: string): value is AgentProviderType {
  return Object.prototype.hasOwnProperty.call(AGENT_PROVIDERS, value);
}

function agentProvider(value: string | null): AgentProviderType | undefined {
  return value !== null && isAgentProvider(value) ? value : undefined;
}

/** The public row for one chat tab in a legacy task snapshot (chat targets). */
export function projectChatRow(
  projectId: string,
  taskId: string,
  tab: PersistedChatTab,
  snapshot: ChatStateSnapshot,
): ProjectChatRow {
  return chatRow(
    projectId,
    taskId,
    {
      chatId: tab.id,
      title: tab.customTitle ?? tab.title,
      createdAt: tab.createdAt,
      providerType: tab.providerType,
      executionHarness: tab.executionHarness,
      model: tab.model,
      readOnly: tab.readOnly === true,
      facts: projectChatTabFacts(tab),
    },
    projectRuntimeEvidence(snapshot, tab.id),
  );
}

/** The one builder of a public chat row. */
function chatRow(
  projectId: string,
  taskId: string,
  tab: ChatRowFacts,
  runtime: ProjectedRuntimeEvidence,
): ProjectChatRow {
  const { description, hasPluginSelections, staleSession } = tab.facts;
  const expired = staleSession !== undefined;
  const readOnly = tab.readOnly || expired;
  const canSteerQueuedMessage =
    runtime.queuedMessageCount > 0 && runtime.canSteerQueuedMessage;
  const droppedTextLength = staleSession?.droppedMessageLength ?? 0;
  const droppedFileReferenceCount =
    staleSession?.droppedFileReferenceCount ?? 0;
  return {
    projectId,
    taskId,
    chatId: tab.chatId,
    title: tab.title,
    ...(description ? { description } : {}),
    ...(tab.createdAt ? { createdAt: tab.createdAt } : {}),
    ...(runtime.lastActivityAt
      ? { lastActivityAt: runtime.lastActivityAt }
      : {}),
    retentionState: 'retained',
    runtimeState: runtime.runtimeState,
    runtimeObservedAt: runtime.runtimeObservedAt,
    queuedMessageCount: runtime.queuedMessageCount,
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(tab.executionHarness ? { executionHarness: tab.executionHarness } : {}),
    ...(tab.model ? { model: tab.model } : {}),
    ...(hasPluginSelections === undefined ? {} : { hasPluginSelections }),
    session: {
      state: expired
        ? 'expired'
        : runtime.runtimeState === 'error'
          ? 'error'
          : runtime.runtimeState === 'running' ||
              runtime.runtimeState === 'queued'
            ? 'active'
            : 'idle',
      expired,
      readOnly,
      // The hand-off action accepts expired sessions, as the dispatcher reports.
      canHandOff: expired,
      undeliveredMessagePresent:
        droppedTextLength > 0 || droppedFileReferenceCount > 0,
      undeliveredMessageLength: droppedTextLength,
      undeliveredFileReferenceCount: droppedFileReferenceCount,
      ...(staleSession?.droppedInputMode
        ? { undeliveredInputMode: staleSession.droppedInputMode }
        : {}),
    },
    capabilities: {
      canRead: true,
      canSend: !readOnly,
      canWatch: true,
      canSteerQueuedMessage,
      ...(!canSteerQueuedMessage
        ? {
            unavailableReason:
              runtime.queuedMessageCount === 0
                ? 'no_queued_message'
                : 'steering_capability_unavailable',
          }
        : {}),
    },
  };
}

export function matchesChatFilters(
  action: Omit<ProjectsListTaskChatsAction, 'type' | 'projectId'>,
  row: ProjectChatRow | BotChatRow,
): boolean {
  if (
    action.query !== undefined &&
    ![
      'projectId' in row ? row.projectId : row.botId,
      row.taskId,
      row.chatId,
      row.title,
      row.description,
      row.providerType,
      row.model,
      row.executionHarness,
    ].some((value) =>
      value?.toLowerCase().includes(action.query?.toLowerCase() ?? ''),
    )
  )
    return false;
  if (
    action.name !== undefined &&
    row.title.toLowerCase() !== action.name.toLowerCase()
  )
    return false;
  if (action.runtimeStates && !action.runtimeStates.includes(row.runtimeState))
    return false;
  if (
    action.providerTypes &&
    (!row.providerType || !action.providerTypes.includes(row.providerType))
  )
    return false;
  if (
    action.executionHarnesses &&
    (!row.executionHarness ||
      !action.executionHarnesses.includes(row.executionHarness))
  )
    return false;
  if (action.hasQueuedMessages !== undefined) {
    const hasQueuedMessages =
      row.queuedMessageCount === null ? null : row.queuedMessageCount > 0;
    if (
      hasQueuedMessages === null ||
      hasQueuedMessages !== action.hasQueuedMessages
    )
      return false;
  }
  return true;
}

export function isDiscoverableWorktree(worktree: WorktreeData): boolean {
  return worktree.hidden !== true && worktree.uuid !== COWORK_HOME_WORKTREE_ID;
}

export function isDiscoverableWorkEntry(entry: CoworkWorkEntryData): boolean {
  return entry.id !== COWORK_HOME_WORKTREE_ID;
}
