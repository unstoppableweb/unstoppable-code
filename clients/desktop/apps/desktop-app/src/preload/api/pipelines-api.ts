import type { CuratedPipelineDetail } from '@canopy/protocol/pipeline-catalog';
import type {
  ImportCuratedPipelineRequest,
  ListCuratedPipelinesRequest,
  ListCuratedPipelinesResult,
} from '@canopy/desktop-shared/types/curated-pipelines';
import { ipcRenderer } from '../ipc-router';
import type {
  CloudPipelineRunStartResult,
  PipelineCloudRunsAvailability,
  PipelineRunLocationRequest,
} from '@canopy/desktop-shared/types/pipeline-cloud-runs';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import type { WorkflowHistoryView } from '@canopy/protocol/pipelines';
import type {
  PipelineDeleteOptions,
  PipelineEditorSaveInput,
} from '@canopy/desktop-shared/types';
import type {
  ApprovePipelineBrowserStepsRequest,
  ApprovePipelineForSchedulesRequest,
  ApprovePipelineForSchedulesResult,
  PipelineAdvisorEvent,
  PipelineAdvisorReport,
  PipelineAdvisorSnapshot,
  PipelineData,
  PipelineExecutionStartResult,
  PipelineInfo,
  PipelineLookupRequest,
  PipelinePackageAnalysisSummary,
  PipelinePackageAnalyzeRequest,
  PipelinePackageCancelAnalysisRequest,
  PipelinePackageCreateSharedRequest,
  PipelinePackageInstallRecordV1,
  PipelinePackageInstallRequest,
  PipelinePackageInstallResult,
  PipelinePackageProgressEvent,
  PipelinePackageReadiness,
  PipelinePackageReadinessRequest,
  CancelMatrixVariantRequest,
  IPCResult,
  IPCResultWithOutcome,
  ListPipelineCapabilityRefsRequest,
  ListPipelineCapabilityRefsResponse,
  ListSharedOrganizationsRequest,
  ListSharedOrganizationsResponse,
  ListSharedPipelinesRequest,
  ListSharedPipelinesResponse,
  ListSharedTeamsRequest,
  ListSharedTeamsResponse,
  LoadModelAliasPreferencesRequest,
  LoadModelAliasPreferencesResponse,
  ResolvePluginCollectionsRequest,
  ResolvePluginCollectionsResponse,
  RetryMatrixJobRequest,
  SaveModelAliasPreferencesRequest,
  SaveModelAliasPreferencesResponse,
  SavePluginCollectionPreferencesRequest,
  SavePluginCollectionPreferencesResponse,
  SharedPipelineDeleteRequest,
  SharedPipelineDetail,
  SharedPipelineGetRequest,
  SharedPipelinePublicShareInfo,
  SharedPipelineSaveImpact,
  SharedPipelineWriteRequest,
} from '@canopy/execution-engine/types/pipeline';
import type {
  ExecutionEvent,
  ExecutePipelineRequestOptions,
  ExecutionOptions,
  ExecutionState,
  ExecutionSummary,
  PipelineQueueEvent,
  QueuedPipelineExecutionEntry,
  StepLogLocator,
  StepLogReadOptions,
  StepLogReadResult,
  StepOutputEvent,
} from '@canopy/execution-engine/node/pipelines/executor/types';

type ResumePipelineOptions = Partial<
  Pick<
    ExecutionOptions,
    | 'cwd'
    | 'env'
    | 'inputs'
    | 'repoPath'
    | 'inputAnswers'
    | 'pauseResponses'
    | 'statusReasonIds'
  >
>;

type PipelineExecutionReplayResult = IPCResult<ExecutionState> &
  Pick<Extract<PipelineExecutionStartResult, { success: false }>, 'errorCode'>;

export interface PipelinesAPI {
  listCurated(
    request?: ListCuratedPipelinesRequest,
  ): Promise<IPCResult<ListCuratedPipelinesResult>>;
  getCurated(key: string): Promise<IPCResult<CuratedPipelineDetail>>;
  importCurated(
    request: ImportCuratedPipelineRequest,
  ): Promise<IPCResult<PipelineInfo>>;
  list(): Promise<IPCResult<PipelineInfo[]>>;
  discoverProject(cwd: string): Promise<IPCResult<PipelineInfo[]>>;
  get(request: PipelineLookupRequest): Promise<IPCResult<PipelineData>>;
  history(pipelineId: string): Promise<IPCResult<WorkflowHistoryView | null>>;
  save(
    input: PipelineEditorSaveInput,
  ): Promise<IPCResultWithOutcome<PipelineInfo>>;
  approveBrowserSteps(
    request: ApprovePipelineBrowserStepsRequest,
  ): Promise<IPCResult>;
  approveForSchedules(
    request: ApprovePipelineForSchedulesRequest,
  ): Promise<ApprovePipelineForSchedulesResult>;
  delete(
    id: string,
    options?: PipelineDeleteOptions,
  ): Promise<IPCResultWithOutcome>;
  duplicate(
    request: PipelineLookupRequest,
  ): Promise<IPCResultWithOutcome<PipelineInfo>>;
  execute(
    pipeline: PipelineData['content'],
    options: ExecutePipelineRequestOptions &
      PipelineRunLocationRequest & { targetId: string },
  ): Promise<CloudPipelineRunStartResult>;
  execute(
    pipeline: PipelineData['content'],
    options: ExecutePipelineRequestOptions & { targetId?: undefined },
  ): Promise<PipelineExecutionStartResult>;
  cloudRunsAvailability(): Promise<PipelineCloudRunsAvailability>;
  resume(
    executionId: string,
    options: ResumePipelineOptions,
  ): Promise<PipelineExecutionReplayResult>;
  resumeAutomation(
    executionId: string,
    options: ResumePipelineOptions,
  ): Promise<PipelineExecutionReplayResult>;
  retryExecution(executionId: string): Promise<PipelineExecutionReplayResult>;
  rerunExecution(executionId: string): Promise<PipelineExecutionReplayResult>;
  cancelExecution(executionId: string): Promise<IPCResult<ExecutionState>>;
  retryMatrixJob(request: RetryMatrixJobRequest): Promise<ExecutionState>;
  cancelMatrixVariant(
    request: CancelMatrixVariantRequest,
  ): Promise<ExecutionState>;
  cancelQueuedExecution(queueId: string): Promise<IPCResult>;
  getExecution(executionId: string): Promise<IPCResult<ExecutionState | null>>;
  listExecutions(): Promise<IPCResult<ExecutionSummary[]>>;
  listQueuedExecutions(): Promise<IPCResult<QueuedPipelineExecutionEntry[]>>;
  setExecutionHidden(
    executionId: string,
    hidden: boolean,
  ): Promise<IPCResult<ExecutionState>>;
  readStepLog(
    locator: StepLogLocator,
    options?: StepLogReadOptions,
  ): Promise<IPCResult<StepLogReadResult>>;
  readReportFile(
    executionId: string,
    kind: 'text' | 'json',
  ): Promise<IPCResult<{ content: string; filePath: string }>>;
  resolvePluginCollections(
    request: ResolvePluginCollectionsRequest,
  ): Promise<IPCResult<ResolvePluginCollectionsResponse>>;
  listCapabilityRefs(
    request?: ListPipelineCapabilityRefsRequest,
  ): Promise<IPCResult<ListPipelineCapabilityRefsResponse>>;
  savePluginCollectionPreferences(
    request: SavePluginCollectionPreferencesRequest,
  ): Promise<IPCResult<SavePluginCollectionPreferencesResponse>>;
  loadModelAliasPreferences(
    request: LoadModelAliasPreferencesRequest,
  ): Promise<IPCResult<LoadModelAliasPreferencesResponse>>;
  saveModelAliasPreferences(
    request: SaveModelAliasPreferencesRequest,
  ): Promise<IPCResult<SaveModelAliasPreferencesResponse>>;
  listShared(
    request: ListSharedPipelinesRequest,
  ): Promise<IPCResult<ListSharedPipelinesResponse>>;
  getShared(
    request: SharedPipelineGetRequest,
  ): Promise<IPCResult<SharedPipelineDetail>>;
  createShared(
    request: SharedPipelineWriteRequest,
  ): Promise<IPCResult<SharedPipelineDetail>>;
  analyzePackage(
    request: PipelinePackageAnalyzeRequest,
  ): Promise<IPCResult<PipelinePackageAnalysisSummary>>;
  cancelPackageAnalysis(
    request: PipelinePackageCancelAnalysisRequest,
  ): Promise<IPCResult>;
  createSharedPackaged(
    request: PipelinePackageCreateSharedRequest,
  ): Promise<IPCResult<SharedPipelineDetail>>;
  onPackageProgress(
    callback: (event: PipelinePackageProgressEvent) => void,
  ): () => void;
  getPackageReadiness(
    request: PipelinePackageReadinessRequest,
  ): Promise<IPCResult<PipelinePackageReadiness>>;
  listPackageInstalls(): Promise<IPCResult<PipelinePackageInstallRecordV1[]>>;
  installPackageShare(
    request: PipelinePackageInstallRequest,
  ): Promise<IPCResult<PipelinePackageInstallResult>>;
  getSharedUpdateImpact(
    remoteId: string,
  ): Promise<IPCResult<SharedPipelineSaveImpact>>;
  updateShared(
    request: SharedPipelineWriteRequest & { remoteId: string },
  ): Promise<IPCResult<SharedPipelineDetail>>;
  deleteShared(request: SharedPipelineDeleteRequest): Promise<IPCResult>;
  publishPublicShare(
    remoteId: string,
  ): Promise<IPCResult<SharedPipelinePublicShareInfo>>;
  revokePublicShare(remoteId: string): Promise<IPCResult>;
  listSharedOrganizations(
    request: ListSharedOrganizationsRequest,
  ): Promise<IPCResult<ListSharedOrganizationsResponse>>;
  listSharedTeams(
    request: ListSharedTeamsRequest,
  ): Promise<IPCResult<ListSharedTeamsResponse>>;
  onExecutionEvent(callback: (event: ExecutionEvent) => void): () => void;
  onStepOutput(callback: (event: StepOutputEvent) => void): () => void;
  onQueueEvent(callback: (event: PipelineQueueEvent) => void): () => void;
  getAdvisorSnapshot(
    executionId: string,
  ): Promise<IPCResult<PipelineAdvisorSnapshot | null>>;
  runAdvisor(executionId: string): Promise<IPCResult<PipelineAdvisorSnapshot>>;
  listAdvisorSnapshots(
    executionIds?: string[],
  ): Promise<IPCResult<PipelineAdvisorSnapshot[]>>;
  onAdvisorEvent(callback: (event: PipelineAdvisorEvent) => void): () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const PACKAGE_PROGRESS_STAGES: readonly string[] = [
  'Preparing package…',
  'Uploading dependencies…',
  'Publishing pipeline…',
  'Preparing files…',
  'Uploading files…',
  'Finishing upload…',
  'Retrying upload…',
];

function isPipelinePackageProgressEvent(
  value: unknown,
): value is PipelinePackageProgressEvent {
  if (!isRecord(value)) return false;
  if (typeof value.stage !== 'string') return false;
  if (!PACKAGE_PROGRESS_STAGES.includes(value.stage)) return false;
  if (value.completed !== undefined && typeof value.completed !== 'number')
    return false;
  if (value.total !== undefined && typeof value.total !== 'number')
    return false;
  return true;
}

function isQueuedPipelineExecutionEntry(
  value: unknown,
): value is QueuedPipelineExecutionEntry {
  if (!isRecord(value)) {
    return false;
  }

  const triggerSource = value.trigger_source;
  return (
    typeof value.queueId === 'string' &&
    typeof value.projectId === 'string' &&
    typeof value.worktreeId === 'string' &&
    typeof value.pipelineId === 'string' &&
    typeof value.pipelineName === 'string' &&
    value.reason === 'pipeline-concurrency' &&
    typeof value.reasonLabel === 'string' &&
    typeof value.enqueuedAt === 'string' &&
    (triggerSource === undefined || isRecord(triggerSource))
  );
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string' && entry.length > 0)
  );
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isExecutionStatus(value: unknown): value is ExecutionState['status'] {
  return (
    value === 'pending' ||
    value === 'running' ||
    value === 'paused' ||
    value === 'success' ||
    value === 'failure' ||
    value === 'cancelled'
  );
}

function isPipelineAdvisorTurnKind(
  value: unknown,
): value is PipelineAdvisorReport['kind'] {
  return value === 'initial' || value === 'periodic' || value === 'final';
}

function isPipelineAdvisorHealthStatus(
  value: unknown,
): value is PipelineAdvisorReport['health']['status'] {
  return (
    value === 'healthy' ||
    value === 'watch' ||
    value === 'degraded' ||
    value === 'blocked' ||
    value === 'complete' ||
    value === 'unknown'
  );
}

function isPipelineAdvisorSeverity(
  value: unknown,
): value is PipelineAdvisorReport['inefficiencies'][number]['severity'] {
  return value === 'info' || value === 'warning' || value === 'critical';
}

function isPipelineAdvisorEta(
  value: unknown,
): value is PipelineAdvisorReport['eta'] {
  if (!isRecord(value)) {
    return false;
  }

  if (
    value.status !== 'available' &&
    value.status !== 'unknown' &&
    value.status !== 'complete'
  ) {
    return false;
  }

  if (
    value.confidence !== 'low' &&
    value.confidence !== 'medium' &&
    value.confidence !== 'high'
  ) {
    return false;
  }

  return (
    typeof value.rationale === 'string' &&
    isOptionalString(value.expectedCompletionAt) &&
    (value.remainingSeconds === undefined ||
      isFiniteNumber(value.remainingSeconds))
  );
}

function isPipelineAdvisorInefficiency(
  value: unknown,
): value is PipelineAdvisorReport['inefficiencies'][number] {
  if (!isRecord(value)) {
    return false;
  }

  return (
    isPipelineAdvisorSeverity(value.severity) &&
    typeof value.title === 'string' &&
    typeof value.evidence === 'string' &&
    isOptionalString(value.recommendation) &&
    isOptionalString(value.relatedJobId) &&
    isOptionalString(value.relatedStepId)
  );
}

function isPipelineAdvisorReport(
  value: unknown,
): value is PipelineAdvisorReport {
  if (!isRecord(value) || !isRecord(value.health)) {
    return false;
  }

  return (
    value.version === 1 &&
    typeof value.reportId === 'string' &&
    value.reportId.length > 0 &&
    typeof value.executionId === 'string' &&
    value.executionId.length > 0 &&
    isPipelineAdvisorTurnKind(value.kind) &&
    typeof value.generatedAt === 'string' &&
    isExecutionStatus(value.pipelineStatus) &&
    isPipelineAdvisorHealthStatus(value.health.status) &&
    isFiniteNumber(value.health.score) &&
    typeof value.health.summary === 'string' &&
    isStringArray(value.health.evidence) &&
    isStringArray(value.health.blockers) &&
    isPipelineAdvisorEta(value.eta) &&
    Array.isArray(value.inefficiencies) &&
    value.inefficiencies.every(isPipelineAdvisorInefficiency) &&
    typeof value.summary === 'string' &&
    isStringArray(value.recommendations)
  );
}

function isPipelineAdvisorLastError(
  value: unknown,
): value is NonNullable<PipelineAdvisorSnapshot['lastError']> {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.message === 'string' &&
    typeof value.at === 'string' &&
    typeof value.retryable === 'boolean' &&
    isFiniteNumber(value.consecutiveFailures)
  );
}

function isPipelineAdvisorSnapshot(
  value: unknown,
): value is PipelineAdvisorSnapshot {
  if (!isRecord(value)) {
    return false;
  }

  if (value.version !== 1) {
    return false;
  }

  if (
    typeof value.executionId !== 'string' ||
    value.executionId.length === 0 ||
    typeof value.executionDataDir !== 'string' ||
    typeof value.stateFilePath !== 'string' ||
    (value.provider !== 'claude' && value.provider !== 'codex') ||
    typeof value.model !== 'string' ||
    typeof value.thinkingLevel !== 'string' ||
    !isFiniteNumber(value.turnCount) ||
    !isFiniteNumber(value.backoffIndex) ||
    typeof value.lastUpdatedAt !== 'string'
  ) {
    return false;
  }

  const status = value.status;
  if (
    status !== 'starting' &&
    status !== 'running' &&
    status !== 'waiting' &&
    status !== 'failed' &&
    status !== 'completed' &&
    status !== 'cancelled'
  ) {
    return false;
  }

  if (
    value.sdkSessionId !== undefined &&
    typeof value.sdkSessionId !== 'string'
  ) {
    return false;
  }

  if (
    value.pipelineStartedAt !== undefined &&
    typeof value.pipelineStartedAt !== 'string'
  ) {
    return false;
  }

  if (
    value.nextUpdateAt !== undefined &&
    typeof value.nextUpdateAt !== 'string'
  ) {
    return false;
  }

  if (
    value.finalizedCompletedAt !== undefined &&
    typeof value.finalizedCompletedAt !== 'string'
  ) {
    return false;
  }

  if (
    !Array.isArray(value.reports) ||
    !value.reports.every(isPipelineAdvisorReport)
  ) {
    return false;
  }

  if (
    value.latestReport !== undefined &&
    !isPipelineAdvisorReport(value.latestReport)
  ) {
    return false;
  }

  if (
    value.lastError !== undefined &&
    !isPipelineAdvisorLastError(value.lastError)
  ) {
    return false;
  }

  return true;
}

function isPipelineAdvisorEvent(value: unknown): value is PipelineAdvisorEvent {
  if (!isRecord(value)) {
    return false;
  }

  if (
    typeof value.executionId !== 'string' ||
    value.executionId.length === 0 ||
    typeof value.timestamp !== 'string'
  ) {
    return false;
  }

  return isPipelineAdvisorSnapshot(value.snapshot);
}

function isPipelineQueueEvent(value: unknown): value is PipelineQueueEvent {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return false;
  }

  if (value.type === 'queued') {
    return isQueuedPipelineExecutionEntry(value.entry);
  }

  if (value.type === 'started' || value.type === 'cancelled') {
    return typeof value.queueId === 'string';
  }

  if (value.type === 'failed') {
    return (
      typeof value.queueId === 'string' &&
      isQueuedPipelineExecutionEntry(value.entry) &&
      typeof value.error === 'string'
    );
  }

  return false;
}

export function createPipelinesAPI(): PipelinesAPI {
  let executionListInFlight: Promise<IPCResult<ExecutionSummary[]>> | null =
    null;
  const listExecutions = (): Promise<IPCResult<ExecutionSummary[]>> => {
    if (executionListInFlight) {
      return executionListInFlight;
    }

    const request: Promise<IPCResult<ExecutionSummary[]>> = ipcRenderer
      .invoke(PIPELINE_CHANNELS.LIST_EXECUTIONS)
      .then(
        (
          result: IPCResult<ExecutionSummary[]>,
        ): IPCResult<ExecutionSummary[]> => result,
      );
    executionListInFlight = request;
    const clear = (): void => {
      if (executionListInFlight === request) {
        executionListInFlight = null;
      }
    };
    void request.then(clear, clear);
    return request;
  };

  return {
    list: () => ipcRenderer.invoke(PIPELINE_CHANNELS.LIST),
    listCurated: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.CURATED_LIST, request),
    getCurated: (key) => ipcRenderer.invoke(PIPELINE_CHANNELS.CURATED_GET, key),
    importCurated: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.CURATED_IMPORT, request),
    discoverProject: (cwd) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.DISCOVER_PROJECT, cwd),
    get: (request) => ipcRenderer.invoke(PIPELINE_CHANNELS.GET, request),
    history: (pipelineId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.HISTORY, pipelineId),
    save: (input) => ipcRenderer.invoke(PIPELINE_CHANNELS.SAVE, input),
    approveBrowserSteps: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.APPROVE_BROWSER_STEPS, request),
    approveForSchedules: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.APPROVE_FOR_SCHEDULES, request),
    delete: (id, options) =>
      options === undefined
        ? ipcRenderer.invoke(PIPELINE_CHANNELS.DELETE, id)
        : ipcRenderer.invoke(PIPELINE_CHANNELS.DELETE, id, options),
    duplicate: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.DUPLICATE, request),
    execute: (
      pipeline: PipelineData['content'],
      options: ExecutePipelineRequestOptions & PipelineRunLocationRequest,
    ) => ipcRenderer.invoke(PIPELINE_CHANNELS.EXECUTE, pipeline, options),
    cloudRunsAvailability: () =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.CLOUD_RUNS_AVAILABILITY),
    resume: (executionId, options) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.RESUME, executionId, options),
    resumeAutomation: (executionId, options) =>
      ipcRenderer.invoke(
        PIPELINE_CHANNELS.RESUME_AUTOMATION,
        executionId,
        options,
      ),
    retryExecution: (executionId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.RETRY_EXECUTION, executionId),
    rerunExecution: (executionId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.RERUN_EXECUTION, executionId),
    cancelExecution: (executionId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.CANCEL_EXECUTION, executionId),
    retryMatrixJob: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.RETRY_MATRIX_JOB, request),
    cancelMatrixVariant: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.CANCEL_MATRIX_VARIANT, request),
    cancelQueuedExecution: (queueId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.CANCEL_QUEUED_EXECUTION, queueId),
    getExecution: (executionId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.GET_EXECUTION, executionId),
    listExecutions,
    listQueuedExecutions: () =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.LIST_QUEUED_EXECUTIONS),
    setExecutionHidden: (executionId, hidden) =>
      ipcRenderer.invoke(
        PIPELINE_CHANNELS.SET_EXECUTION_HIDDEN,
        executionId,
        hidden,
      ),
    readStepLog: (locator, options) =>
      options === undefined
        ? ipcRenderer.invoke(PIPELINE_CHANNELS.READ_STEP_LOG, locator)
        : ipcRenderer.invoke(PIPELINE_CHANNELS.READ_STEP_LOG, locator, options),
    readReportFile: (executionId, kind) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.READ_REPORT_FILE, executionId, kind),
    resolvePluginCollections: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.RESOLVE_PLUGIN_COLLECTIONS, request),
    listCapabilityRefs: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.LIST_CAPABILITY_REFS, request),
    savePluginCollectionPreferences: (request) =>
      ipcRenderer.invoke(
        PIPELINE_CHANNELS.SAVE_PLUGIN_COLLECTION_PREFERENCES,
        request,
      ),
    loadModelAliasPreferences: (request) =>
      ipcRenderer.invoke(
        PIPELINE_CHANNELS.LOAD_MODEL_ALIAS_PREFERENCES,
        request,
      ),
    saveModelAliasPreferences: (request) =>
      ipcRenderer.invoke(
        PIPELINE_CHANNELS.SAVE_MODEL_ALIAS_PREFERENCES,
        request,
      ),
    listShared: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_LIST, request),
    getShared: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_GET, request),
    createShared: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_CREATE, request),
    analyzePackage: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.ANALYZE_PACKAGE, request),
    cancelPackageAnalysis: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.CANCEL_PACKAGE_ANALYSIS, request),
    createSharedPackaged: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_CREATE_PACKAGED, request),
    onPackageProgress: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        data: unknown,
      ): void => {
        if (isPipelinePackageProgressEvent(data)) callback(data);
      };
      ipcRenderer.on(PIPELINE_CHANNELS.PACKAGE_PROGRESS, handler);
      return () => {
        ipcRenderer.removeListener(PIPELINE_CHANNELS.PACKAGE_PROGRESS, handler);
      };
    },
    getPackageReadiness: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.PACKAGE_READINESS, request),
    listPackageInstalls: () =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.PACKAGE_INSTALLS_LIST),
    installPackageShare: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.INSTALL_PACKAGE_SHARE, request),
    getSharedUpdateImpact: (remoteId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_UPDATE_IMPACT, remoteId),
    updateShared: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_UPDATE, request),
    deleteShared: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_DELETE, request),
    publishPublicShare: (remoteId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_PUBLIC_PUBLISH, remoteId),
    revokePublicShare: (remoteId) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_PUBLIC_REVOKE, remoteId),
    listSharedOrganizations: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_ORGANIZATIONS_LIST, request),
    listSharedTeams: (request) =>
      ipcRenderer.invoke(PIPELINE_CHANNELS.SHARED_TEAMS_LIST, request),
    onExecutionEvent: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        data: unknown,
      ): void => callback(data as ExecutionEvent);
      ipcRenderer.on(PIPELINE_CHANNELS.EXECUTION_EVENT, handler);
      return () => {
        ipcRenderer.removeListener(PIPELINE_CHANNELS.EXECUTION_EVENT, handler);
      };
    },
    onStepOutput: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        data: unknown,
      ): void => callback(data as StepOutputEvent);
      ipcRenderer.on(PIPELINE_CHANNELS.STEP_OUTPUT_EVENT, handler);
      return () => {
        ipcRenderer.removeListener(
          PIPELINE_CHANNELS.STEP_OUTPUT_EVENT,
          handler,
        );
      };
    },
    onQueueEvent: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        data: unknown,
      ): void => {
        if (isPipelineQueueEvent(data)) {
          callback(data);
        }
      };
      ipcRenderer.on(PIPELINE_CHANNELS.PIPELINE_QUEUE_EVENT, handler);
      return () => {
        ipcRenderer.removeListener(
          PIPELINE_CHANNELS.PIPELINE_QUEUE_EVENT,
          handler,
        );
      };
    },
    getAdvisorSnapshot: (
      executionId,
    ): Promise<IPCResult<PipelineAdvisorSnapshot | null>> => {
      if (typeof executionId !== 'string' || executionId.length === 0) {
        return Promise.resolve({
          success: false,
          error: 'getAdvisorSnapshot requires a non-empty executionId string',
        });
      }
      return ipcRenderer.invoke(PIPELINE_CHANNELS.GET_ADVISOR, executionId);
    },
    runAdvisor: (executionId): Promise<IPCResult<PipelineAdvisorSnapshot>> => {
      if (typeof executionId !== 'string' || executionId.length === 0) {
        return Promise.resolve({
          success: false,
          error: 'runAdvisor requires a non-empty executionId string',
        });
      }
      return ipcRenderer.invoke(PIPELINE_CHANNELS.RUN_ADVISOR, executionId);
    },
    listAdvisorSnapshots: (
      executionIds,
    ): Promise<IPCResult<PipelineAdvisorSnapshot[]>> => {
      if (executionIds !== undefined && !isStringArray(executionIds)) {
        return Promise.resolve({
          success: false,
          error:
            'listAdvisorSnapshots executionIds must be an array of non-empty strings or undefined',
        });
      }
      return ipcRenderer.invoke(PIPELINE_CHANNELS.LIST_ADVISORS, executionIds);
    },
    onAdvisorEvent: (callback) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        data: unknown,
      ): void => {
        if (isPipelineAdvisorEvent(data)) {
          callback(data);
        }
      };
      ipcRenderer.on(PIPELINE_CHANNELS.ADVISOR_EVENT, handler);
      return () => {
        ipcRenderer.removeListener(PIPELINE_CHANNELS.ADVISOR_EVENT, handler);
      };
    },
  };
}
