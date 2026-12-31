import type {
  RemoteControlRepositoryIdentity,
  RemoteControlStateSnapshotPayload,
} from '@canopy/protocol/remote-control/shell';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ToolError } from '../../tool-errors';

export type AgentReadResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ToolError };
export type ReadSource = {
  fromCache: boolean;
  observedAt: string | null;
  repliedAt?: string;
};
export type AgentProject = {
  localWorkspaceId: string;
  name: string;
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
  localWorkEntryId?: string;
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
export type TaskScope = Pick<
  AgentTask,
  'kind' | 'localWorkspaceId' | 'localWorktreeId'
>;
export type TaskReadInput = CachedReadInput & {
  localChatId: string;
  scope?: TaskScope;
};
export type HistoryReadInput = TaskReadInput & {
  beforeSequence?: number;
  limit?: number;
};
export type ProjectList = ReadSource & { projects: readonly AgentProject[] };
export type ProjectRead = ReadSource & { project: AgentProject | null };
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
  agentConnectionId: string;
  scope: LiveReadScope;
  localWorkspaceId?: string;
  localWorktreeId?: string;
  localChatId?: string;
  deadline: Date;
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
