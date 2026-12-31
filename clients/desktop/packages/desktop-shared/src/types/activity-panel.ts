import type { ShareOperationResult } from '@canopy/protocol/sharing';
import type {
  CreateTrackedPlanRequest,
  DeleteTrackedPlanRequest,
  DetectedPlanEntry,
  DetectedPlansScanRequest,
  DetectedPlansScanResponse,
  DetectedPlansListRequest,
  DetectedPlanUpdateRequest,
  DetectedPlansUpdatedEvent,
  GenerateTrackedPlanDiagramsRequest,
  ImportTrackedPlanRequest,
  ImportTrackedPlanResponse,
  RefreshTrackedPlanCommentsRequest,
  TrackedPlanFileVisibilityRequest,
  SaveTrackedPlanCommentsRequest,
  ShareTrackedPlanRequest,
  TrackedPlanData,
  TrackedPlanListWithSkippedResult,
  TrackedPlanGetRequest,
  TrackedPlanListRequest,
  UnshareTrackedPlanRequest,
  UpdateTrackedPlanRequest,
  WorktreeSummaryData,
} from '../types';

export const WORKTREE_SUMMARY_BATCH_SIZE_LIMIT = 500;

import type {
  ChangedFileStatus,
  ChangedFileInfo,
} from '@canopy/execution-engine/types/changed-files';
export type { TurnDiffData } from '@canopy/agent-transcript/chat-state/activity-panel';
export type {
  ChangedFileStatus,
  ChangedFileInfo,
  TurnDiffTreeRef,
} from '@canopy/execution-engine/types/changed-files';

export interface TurnFileDiffRequest {
  projectId: string;
  worktreeId: string;
  filePath: string;
  startTree: string;
  endTree: string;
  repoId?: string;
}

export interface TurnFileDiffResponse {
  oldValue: string;
  newValue: string;
  filePath: string;
  truncated: boolean;
  binary: boolean;
  imagePreview?: FileDiffImagePreview;
}

export interface FileDiffImagePreview {
  oldDataUrl?: string;
  newDataUrl?: string;
}

export type BackgroundProcessStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped';

export type BackgroundProcessKind = 'agent' | 'bash' | 'task' | 'workflow';

export interface BackgroundProcess {
  id: string;
  stoppedByRead?: true;
  createdByRead?: true;
  transcriptStarted?: true;
  chatId: string;
  toolUseId: string;
  taskId?: string;
  outputTaskId?: string;
  toolName: string;
  kind: BackgroundProcessKind;
  description: string;
  advisorDescription?: string;
  command?: string;
  prompt?: string;
  status: BackgroundProcessStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  summary?: string;
  lastDescription?: string;
  outputFile?: string;
  outputLines: string[];
  canStop: boolean;
  runId?: string;
  transcriptDir?: string;
  scriptFile?: string;
}

export interface WorkflowPhaseInfo {
  title: string;
  detail?: string;
}

export interface WorkflowAgentProgress {
  index: number;
  label: string;
  phaseIndex: number;
  phaseTitle: string;
  agentId: string;
  agentType: string;
  model?: string;
  state: string;
  lastToolName?: string;
  lastToolSummary?: string;
  promptPreview?: string;
  resultPreview?: string;
  tokens?: number;
  toolCalls?: number;
  durationMs?: number;
  startedAt?: number;
  settledAt?: number;
  error?: string;
}

export interface WorkflowRunState {
  runId: string;
  taskId?: string;
  status: string;
  workflowName?: string;
  summary?: string;
  durationMs?: number;
  agentCount?: number;
  totalTokens?: number;
  totalToolCalls?: number;
  phases: WorkflowPhaseInfo[];
  agents: WorkflowAgentProgress[];
  result?: string;
  startedAt?: number;
  lastActivityAt?: number;
}

export interface ActivityReadWorkflowRunRequest {
  transcriptDir: string;
  runId: string;
}

export interface ActivityReadChatWorkflowRunRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  runId: string;
}

export interface ActivityReadChatWorkflowAgentTranscriptRequest extends ActivityReadChatWorkflowRunRequest {
  agentId: string;
}

export interface ActivityReadWorkflowAgentTranscriptRequest {
  transcriptDir: string;
  agentId: string;
}

export interface ActivityReadWorkflowAgentTranscriptResponse {
  lines: string[];
  truncated?: boolean;
  tooLarge?: true;
  initialPrompt?: string;
}

export interface ActivityChangedFilesResponse {
  uncommitted: ChangedFileInfo[];
  committed: ChangedFileInfo[];
}

export interface ActivityRevertFileRequest {
  projectId: string;
  worktreeId: string;
  filePath: string;
  status: ChangedFileStatus;
  previousPath?: string;
  repoId?: string;
}

export interface ActivityChangedFilesRequest {
  projectId: string;
  worktreeId: string;
}

export interface ActivityStopBgProcessRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  taskId: string;
}

export type ActivityStopBgProcessOutcome =
  | 'stopped'
  | 'already-finished'
  | 'session-ended';

export interface ActivityStartOutputPollingRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  taskId: string;
  outputFile: string;
}

export interface ActivityStopOutputPollingRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  taskId: string;
}

export interface ActivityBgProcessOutputEvent {
  projectId: string;
  worktreeId: string;
  chatId: string;
  taskId: string;
  outputFile: string;
  lines: string[];
}

export interface ActivityLiveBgTasksRequest {
  projectId: string;
  worktreeId: string;
}

export interface ActivityLiveBgTask {
  taskId: string;
  toolUseId?: string;
  description?: string;
  taskType?: string;
  workflowName?: string;
  spawnDepth?: number;
  isBackgrounded?: boolean;
  status?: 'pending' | 'running' | 'paused';
  phase?: string;
  summary?: string;
  usage?: {
    totalTokens?: number;
    toolUses?: number;
    durationMs?: number;
  };
  stoppable?: false;
  runId?: string;
}

export interface ActivityLiveBgTasksChatState {
  sessionActive: boolean;
  liveTasks: ActivityLiveBgTask[];
}

export interface ActivityLiveBgTasksResponse {
  chats: Record<string, ActivityLiveBgTasksChatState>;
}

export interface ActivityLiveBgTasksChangedEvent extends ActivityLiveBgTasksChatState {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface ActivityReadFullOutputRequest {
  outputFile: string;
}

export interface ActivityReadFullOutputResponse {
  lines: string[];
  truncated: boolean;
}

export interface ActivityReadTaskOutputRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  taskId: string;
  fromOffset?: number;
  generation?: string;
}

export type ActivityReadTaskOutputResponse =
  | {
      status: 'ok';
      lines: string[];
      nextOffset: number;
      reset: boolean;
      truncated: boolean;
      done: boolean;
      generation?: string;
    }
  | { status: 'not_found' };

export interface WorktreeSummaryLoadRequest {
  projectId: string;
  worktreeId: string;
}

export interface WorktreeSummaryLoadBatchRequest {
  worktrees: WorktreeSummaryLoadRequest[];
}

export type WorktreeSummaryLoadBatchResponse = Record<
  string,
  WorktreeSummaryData | null
>;

export interface WorktreeSummaryRefreshRequest {
  projectId: string;
  worktreeId: string;
}

export interface WorktreeSummaryUpdatedEvent {
  projectId: string;
  worktreeId: string;
  summary: WorktreeSummaryData;
}

export interface WorktreeSummaryGeneratingEvent {
  projectId: string;
  worktreeId: string;
  generating: boolean;
}

export type TrackedPlansUpdatedEvent =
  | {
      projectId: string;
      worktreeId: string;
      plan: TrackedPlanData;
      change?: 'upsert';
    }
  | {
      projectId: string;
      worktreeId: string;
      planId: string;
      plan?: TrackedPlanData;
      change: 'remove';
    };

export type FileDiffSource = 'uncommitted' | 'committed' | 'combined';

export interface ActivityFileDiffRequest {
  projectId: string;
  worktreeId: string;
  filePath: string;
  source: FileDiffSource;
  repoId?: string;
}

export interface ActivityFileDiffResponse {
  oldValue: string;
  newValue: string;
  filePath: string;
  source: FileDiffSource;
  truncated: boolean;
  binary: boolean;
  imagePreview?: FileDiffImagePreview;
}

export interface ActivityPanelApi {
  getChangedFiles(
    request: ActivityChangedFilesRequest,
  ): Promise<ActivityChangedFilesResponse>;
  revertFile(request: ActivityRevertFileRequest): Promise<void>;
  loadWorktreeSummary(
    request: WorktreeSummaryLoadRequest,
  ): Promise<WorktreeSummaryData | null>;
  loadWorktreeSummaries(
    request: WorktreeSummaryLoadBatchRequest,
  ): Promise<WorktreeSummaryLoadBatchResponse>;
  refreshWorktreeSummary(request: WorktreeSummaryRefreshRequest): Promise<void>;
  stopBgProcess(
    request: ActivityStopBgProcessRequest,
  ): Promise<ActivityStopBgProcessOutcome>;
  startOutputPolling(request: ActivityStartOutputPollingRequest): Promise<void>;
  stopOutputPolling(request: ActivityStopOutputPollingRequest): Promise<void>;
  readFullOutput(
    request: ActivityReadFullOutputRequest,
  ): Promise<ActivityReadFullOutputResponse>;
  readTaskOutput(
    request: ActivityReadTaskOutputRequest,
  ): Promise<ActivityReadTaskOutputResponse>;
  listLiveBgTasks(
    request: ActivityLiveBgTasksRequest,
  ): Promise<ActivityLiveBgTasksResponse>;
  onLiveBgTasksChanged(
    cb: (event: ActivityLiveBgTasksChangedEvent) => void,
  ): () => void;
  readWorkflowRun(
    request: ActivityReadWorkflowRunRequest,
  ): Promise<WorkflowRunState | null>;
  readWorkflowAgentTranscript(
    request: ActivityReadWorkflowAgentTranscriptRequest,
  ): Promise<ActivityReadWorkflowAgentTranscriptResponse>;
  getFileDiff(
    request: ActivityFileDiffRequest,
  ): Promise<ActivityFileDiffResponse>;
  getTurnFileDiff(request: TurnFileDiffRequest): Promise<TurnFileDiffResponse>;
  plans: {
    list(request: TrackedPlanListRequest): Promise<TrackedPlanData[]>;
    listWithSkipped(
      request: TrackedPlanListRequest,
    ): Promise<TrackedPlanListWithSkippedResult>;
    get(request: TrackedPlanGetRequest): Promise<TrackedPlanData | null>;
    create(request: CreateTrackedPlanRequest): Promise<TrackedPlanData>;
    update(request: UpdateTrackedPlanRequest): Promise<TrackedPlanData | null>;
    delete(request: DeleteTrackedPlanRequest): Promise<void>;
    saveComments(
      request: SaveTrackedPlanCommentsRequest,
    ): Promise<TrackedPlanData | null>;
    generateDiagrams(
      request: GenerateTrackedPlanDiagramsRequest,
    ): Promise<void>;
    share(
      request: ShareTrackedPlanRequest,
    ): Promise<ShareOperationResult<TrackedPlanData | null>>;
    unshare(
      request: UnshareTrackedPlanRequest,
    ): Promise<ShareOperationResult<TrackedPlanData | null>>;
    import(
      request: ImportTrackedPlanRequest,
    ): Promise<ImportTrackedPlanResponse>;
    refreshComments(
      request: RefreshTrackedPlanCommentsRequest,
    ): Promise<TrackedPlanData | null>;
    setFileVisibility(request: TrackedPlanFileVisibilityRequest): Promise<void>;
  };
  onBgProcessOutput(
    cb: (event: ActivityBgProcessOutputEvent) => void,
  ): () => void;
  onWorktreeSummaryUpdated(
    cb: (event: WorktreeSummaryUpdatedEvent) => void,
  ): () => void;
  onWorktreeSummaryGenerating(
    cb: (event: WorktreeSummaryGeneratingEvent) => void,
  ): () => void;
  onTrackedPlansUpdated(
    cb: (event: TrackedPlansUpdatedEvent) => void,
  ): () => void;
  detectedPlans: {
    scan(request: DetectedPlansScanRequest): Promise<DetectedPlansScanResponse>;
    list(request: DetectedPlansListRequest): Promise<DetectedPlanEntry[]>;
    update(request: DetectedPlanUpdateRequest): Promise<DetectedPlanEntry[]>;
  };
  onDetectedPlansUpdated(
    callback: (event: DetectedPlansUpdatedEvent) => void,
  ): () => void;
}
