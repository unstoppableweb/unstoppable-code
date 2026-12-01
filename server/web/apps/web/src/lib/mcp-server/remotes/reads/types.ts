import type {
  RemoteControlRepositoryIdentity,
  RemoteControlStateSnapshotPayload,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ToolError } from '../../tool-errors';

/** Agent read service boundary. IDs are host-local; callers map external UUIDs.
 * Errors use the existing MCP ToolError envelope, never thrown for expected failures.
 * observedAt is source observation time only, never database/heartbeat/reply time.
 */
export type AgentReadResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ToolError };
export type ReadSource = {
  fromCache: boolean;
  observedAt: string | null;
  /**
   * When the computer answered a live read. Present on live reads, which a
   * hosted direct session makes (CAN-5985); cached reads have none.
   */
  repliedAt?: string;
};
export type AgentProject = {
  localWorkspaceId: string;
  name: string;
  /** From the desktop workspace type; absent or null when unknown. */
  kind?: 'repository' | 'no_repository' | null;
  repositoryIdentity?: RemoteControlRepositoryIdentity;
  status: string | null;
  ownerOrganizationId: string | null;
  observedAt: string | null;
};
export type AgentTask = {
  localChatId: string;
  localWorkspaceId: string | null;
  localWorktreeId: string | null;
  kind: 'worktree' | 'standalone';
  /**
   * The work entry a standalone chat runs in. Desktop chat commands address a
   * standalone chat as its project and this id; never returned to agents.
   */
  localWorkEntryId?: string;
  /** The branch checked out in a worktree task's worktree, when known. */
  localBranch?: string;
  title: string;
  statusInputs: Readonly<Record<string, unknown>>;
  pendingQuestion: Readonly<Record<string, unknown>> | null;
  lastTurn: Readonly<Record<string, unknown>> | null;
  observedAt: string | null;
};
export type AgentMessage = {
  localMessageId: string;
  turnId: string | null;
  role: string;
  text: string;
  createdAt: string | null;
  /** Trusted external-agent sender attribution, when recorded on the message. */
  agentSent?: AgentSentInfo;
  toolCalls: readonly Readonly<Record<string, unknown>>[];
};
export type CachedReadInput = { sessionId: number };
export type ProjectReadInput = CachedReadInput & { localWorkspaceId: string };
export type PullRequestReadInput = CachedReadInput & {
  localWorkspaceId: string;
  localWorktreeId: string;
};
export type CachedPullRequestRead = {
  pullRequest: Readonly<Record<string, unknown>> | null;
  fromCache: true;
  observedAt: string | null;
};
export type TasksReadInput = CachedReadInput & { localWorkspaceId?: string };
/** The scope that makes a host-local chat id unique; ids repeat across scopes. */
export type TaskScope = Pick<
  AgentTask,
  'kind' | 'localWorkspaceId' | 'localWorktreeId'
>;
export type TaskReadInput = CachedReadInput & {
  localChatId: string;
  /** Matches only the task in this scope; without it a repeated id is ambiguous. */
  scope?: TaskScope;
};
export type HistoryReadInput = TaskReadInput & {
  /** Exclusive history cursor from a prior page; omitted means recent head. */
  beforeSequence?: number;
  /** Clamped to 1..100 (default 50). */
  limit?: number;
};
export type ProjectList = ReadSource & { projects: readonly AgentProject[] };
export type ProjectRead = ReadSource & { project: AgentProject | null };
/** A task container is distinct from its chat rows; empty worktrees still exist. */
export type AgentTaskEntity = {
  kind: 'worktree' | 'work_entry';
  localWorkspaceId: string;
  localTaskId: string;
  title: string;
  sourcePayload: Readonly<Record<string, unknown>>;
  observedAt: string | null;
};
export type TaskList = ReadSource & {
  tasks: readonly AgentTask[];
  taskEntities?: readonly AgentTaskEntity[];
};
export type TaskRead = ReadSource & { task: AgentTask | null };
export type HistoryPage = ReadSource & {
  messages: readonly AgentMessage[];
  nextBeforeSequence: number | null;
  hasMore: boolean;
};
export type LiveReadScope =
  | 'overview'
  | 'workspace'
  | 'worktree_chat_summaries'
  | 'pr'
  | 'hooks'
  | 'chat'
  | 'standalone_chat';
export type LiveReadInput = {
  sessionId: number;
  /** AgentConnection.externalId UUID (the quota service resolves the internal FK). */
  agentConnectionId: string;
  scope: LiveReadScope;
  localWorkspaceId?: string;
  localWorktreeId?: string;
  localChatId?: string;
  /** Absolute caller deadline, capped by the service at 25 seconds. */
  deadline: Date;
  /** Persisted connection policy limit, 1..6; default 6. */
  liveReadsPerMinute?: number;
};
export type LiveReadHandle = ReadSource & {
  fromCache: false;
  observedAt: string;
  scope: LiveReadScope;
  snapshot: Readonly<RemoteControlStateSnapshotPayload>;
  generatedAt: string;
  repliedAt: string;
  commandId: string;
};
export interface RemoteControlAgentReadService {
  listProjects(input: CachedReadInput): Promise<AgentReadResult<ProjectList>>;
  getProject(input: ProjectReadInput): Promise<AgentReadResult<ProjectRead>>;
  listTasks(input: TasksReadInput): Promise<AgentReadResult<TaskList>>;
  getTask(input: TaskReadInput): Promise<AgentReadResult<TaskRead>>;
  getHistory(input: HistoryReadInput): Promise<AgentReadResult<HistoryPage>>;
  refresh(input: LiveReadInput): Promise<AgentReadResult<LiveReadHandle>>;
}
