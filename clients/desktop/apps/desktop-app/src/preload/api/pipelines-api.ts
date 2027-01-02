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
  };
}
