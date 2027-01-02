import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { PAIRED_TRACKED_PLAN_REFUSAL } from '@canopy/desktop-shared/lib/app-advisor-tracked-plan-results';
import { backgroundTurnNeedsPersonResponse } from '../app-advisor/presentation-held-back';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import {
  deriveWorkflowTarget,
  workflowTargetsBot,
  type WorkflowTarget,
} from '@canopy/pipeline-interop/workflow-target';
import { WORKFLOW_BOT_FILTER_UNCLASSIFIED_WARNING } from '@canopy/desktop-shared/lib/workflow-target';
import { CanopyClientError } from '@canopy/core-client';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { portablePipelineTriggerTypes } from '@canopy/protocol/pipelines';
import {
  callerProvenanceChatReadDecider,
  withReadableMakerChats,
  withWorkflowMakers,
} from '../pipelines/workflow-provenance-reads';
import { browserHandoffs } from '../browser/browser-handoffs';
import { refuseBackgroundSignIn } from '../bots/bot-sign-in-needed';
import {
  BROWSER_PAGE_READ_LIMITS,
  browserReadElementsRequestFields,
  isRemotePreviewBrowserScope,
  type BrowserReadElementsResponse,
  type BrowserSavePdfRequest,
  type BrowserTransferStatus,
} from '@canopy/execution-engine/types/browser';
import type { BrowserPostDispatchUnknown } from '@canopy/desktop-shared/types';
import type { CustomSkillActionFile } from '@canopy/desktop-shared/lib/custom-skill-action-files';
import { openShareDialog } from './sharing-runtime';
import { filterProjectPipelineContexts } from '../pipelines/pipeline-install-context';
import { BrowserProfileError } from '@canopy/desktop-shared/browser-profile-error';
import {
  browserReadTargetFailure,
  decodeBrowserReadTargetError,
} from '@canopy/desktop-shared/browser/read-target-error';
import type { BrowserMaintenanceOperation } from '@canopy/protocol/browser-profiles';
import {
  browserTaskScopeTuple,
  type AgentBrowserProfileSelection,
  type BrowserProfileSelection,
} from '@canopy/protocol/browser-profiles';
import {
  getBrowserProfileService,
  requestMatchesBinding,
} from '../browser/browser-profile-service';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { BRAND } from '@canopy/brand/current';
import {
  BROWSER_ACTION_ROW_LIMIT,
  truncateBrowserConsoleEntry,
  truncateBrowserNetworkEntry,
} from '@canopy/desktop-shared/browser-truncation';
import { scopeAgentActionCatalog } from '@canopy/agent-actions';
import { actionCatalog } from '../app-advisor/action-catalog-lazy';
import type {
  SearchAppAdvisorActionsInput,
  SearchAppAdvisorActionsResult,
} from '@canopy/desktop-shared/lib/app-advisor-actions';
import {
  buildPipelineRunArtifactReceipt,
  agentArtifactsForActionResult,
  withAgentArtifacts,
} from '@canopy/desktop-shared/lib/agent-artifacts';
import type { BrowserDispatchAction } from '@canopy/agent-actions/families/browser/index';
import { buildBrowserAutomationCommand } from '@canopy/agent-actions/families/browser/command';
import {
  FILE_CHOOSER_NOT_PENDING,
  fileChooserDialogAnswer,
  PRINT_REQUEST_NOT_PENDING,
  printRequestDialogAnswer,
  AUTH_REQUEST_NOT_PENDING,
  authRequestDialogAnswer,
} from '@canopy/desktop-shared/lib/browser-pending-surfaces';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type {
  AppLinkBrowserEvent,
  AppAdvisorAction,
  AppAdvisorActionError,
  AppAdvisorActionResponse,
  AppAdvisorJson,
  AutomationCreateRequest,
  AutomationUpdateRequest,
  BrowserConsoleEntry,
  BrowserElementSnapshot,
  BrowserEvent,
  BrowserInputSnapshotResponse,
  BrowserJavaScriptDialog,
  BrowserJavaScriptDialogResponse,
  BrowserKeyModifier,
  BrowserLoadState,
  BrowserMouseButton,
  BrowserScreenshotResponse,
  BrowserSessionSnapshot,
  BrowserWaitForState,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  getTriggerInputDefs,
  getTriggerTypes,
  type ExecutionState,
  type Pipeline,
  type PipelineData,
  type PipelineInfo,
  type PipelineExecutionInitiator,
  type PipelineInputDef,
  type PipelinePreferenceLocator,
  type PipelineTriggerType,
} from '@canopy/execution-engine/types/pipeline';
import {
  renderedInputPicker,
  withInferredInputPickers,
} from '@canopy/execution-engine/pipelines/input-pickers';
import { normalizePipeline } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import type { NormalizedPipeline } from '@canopy/execution-engine/pipelines/types';
import { getDefaultShellTypeForCurrentProcess } from '@canopy/execution-engine/node/pipelines/default-shell';
import type {
  PipelineExecutionScope,
  WorkflowCreatedByFilter,
} from '@canopy/protocol/pipelines';
import {
  DEFAULT_PIPELINE_SCOPES,
  executionContextSatisfies,
} from '@canopy/execution-engine/pipelines/scope';
import {
  listDesktopPipelines,
  PIPELINE_DEFINITION_AGENT_CALLER,
  pipelineWriteErrorMessage,
  readDesktopPipeline,
} from '../canopy-runtime/pipeline-definition-dispatch';
import type { AgentPlace } from '../canopy-runtime/agent-place';
import {
  noteTurnContinuesRun,
  originOfRun,
  REMOTE_BROWSER_REFUSED,
} from '../pipelines/browser-step-remote-runs';
import { resumePipelineExecutionFromMain } from '../pipelines/pipeline-resume-service';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import {
  discoverProjectPipelines,
  loadProjectPipelineWithinBounds,
} from '../pipelines/project-pipeline-discovery';
import {
  listExecutionSummaries,
  loadExecutionState,
  relativeToExecutionsDir,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type {
  ExecutionEvent,
  ExecutionRuntime as PipelineExecutionRuntime,
  StepOutputEvent,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { isPathInside } from '../lib/path-safety';
import {
  clampLimit,
  fuzzyMatch,
  getPipelineRun,
  listPipelineRuns,
  loadPipelineRun,
  pipelineRunBelongsTo,
  pipelineRunDetails,
  toAgentJson as toAppAdvisorJson,
  type PipelineRunScope,
  type PipelineRunSource,
} from '@canopy/execution-engine/node/canopy-tools/pipeline-runs';
import {
  getExecutionPlanPath,
  resolveAllowedPath,
} from '@canopy/execution-engine/node/pipelines/execution-artifacts';
import { readExecutionArtifact } from './execution-artifacts';
import { readPreferencesFile } from '../lib/preferences-store';
import { readWorkspaceWorktrees } from '../lib/workspace-persistence';
import type { BrowserWindow } from 'electron';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
import { getBrowserService } from '../browser/browser-service-registry';
import { BrowserScreenshotUnavailableError } from '../browser/browser-screenshot-error';
import {
  isFileBrowserUrl,
  isSafeExternalBrowserUrl,
  normalizeBrowserUrlInput,
} from '../browser/browser-url-policy';
import {
  importedPlanResult,
  importTrackedPlanFromPath,
} from '../lib/plan-import';
import { sendToWindow, type SendableBrowserWindow } from '../lib/window-send';
import {
  changeListedHookPause,
  getWorktreePausedHookKeys,
  listHooks,
} from '../services/hooks-service';
import { RemoteControlServiceError } from '../services/remote-control-service-error';
import type { WorktreeChatCoreWrites } from './worktree-chat-core-writes';
import { isRecord } from '../lib/type-guards';
import {
  W5CommitLogError,
  W5CommitRefusedError,
} from '@canopy/desktop-shared/node/w5-commit-log/errors';
import {
  agentResourceActionFailure,
  dispatchAgentResourceAction,
  isAgentResourceAction,
  loadAgentPipelineById,
  withAgentPipelineTelemetry,
  type AgentScheduleChangeContext,
} from './resource-actions';
import type { WorktreeScriptAction } from './worktree-script-actions';
import type { ScopedSidebarItemGroupAction } from './sidebar-item-group-actions';
import { readTurnOrigin } from '../remote-control/host/remote-turn';

const WORKTREE_ONLY_ACTION_TYPES = new Set([
  'worktree.get_settings',
  'worktree.list_scripts',
  'worktree.run_script',
  'tracked-plan.import',
  'hook.pause',
  'hook.resume',
]);

const EXPECTED_SHARED_PIPELINE_UNAVAILABLE_CODES = new Set([
  'cloud-not-configured',
  'missing-api-key',
  'unsupported-capability',
]);

export const DESKTOP_LEGACY_ACTION_TYPES = [
  'sidebar.item_groups.list',
  'sidebar.item_groups.list_items',
  'sidebar.item_groups.set_item',
  'sidebar.item_groups.update',
  'sharing.open_dialog',
  'skills.list',
  'skills.read',
  'skills.read_file',
  'skills.create_custom',
  'skills.update_custom',
  'skills.delete_custom',
  'skills.list_shared',
  'skills.read_shared',
  'skills.share_custom',
  'skills.import_shared',
  'skills.update_shared',
  'skills.delete_shared',
  'pipeline.list',
  'pipeline.get',
  'pipeline.create',
  'pipeline.update',
  'pipeline.delete',
  'pipeline.duplicate',
  'pipeline.share',
  'pipeline.update_shared',
  'pipeline.delete_shared',
  'pipeline.set_enabled',
  'worktree.get_settings',
  'worktree.list_scripts',
  'worktree.run_script',
  'tracked-plan.import',
  'hook.pause',
  'hook.resume',
  'automation.list',
  'automation.get',
  'automation.create',
  'automation.update',
  'automation.disable',
  'automation.delete',
  'automation.run_now',
] as const;

const DESKTOP_LEGACY_ACTION_TYPE_SET: ReadonlySet<string> = new Set(
  DESKTOP_LEGACY_ACTION_TYPES,
);

const PIPELINE_LIST_DEFAULT_LIMIT = 20;
const PIPELINE_LIST_MAX_LIMIT = 100;

type ScopedAction =
  | ScopedSidebarItemGroupAction
  | Extract<AppAdvisorAction, { type: 'sharing.open_dialog' }>
  | {
      type: 'skills.list';
      query?: string;
      customOnly?: boolean;
      limit?: number;
    }
  | { type: 'skills.read'; sourceId: string; skillName: string }
  | {
      type: 'skills.read_file';
      sourceId: string;
      skillName: string;
      filePath: string;
    }
  | {
      type: 'skills.create_custom';
      name: string;
      description: string;
      body: string;
      extraMetadata?: Record<string, string>;
      files?: CustomSkillActionFile[];
    }
  | {
      type: 'skills.update_custom';
      originalName: string;
      name?: string;
      description?: string;
      body?: string;
      extraMetadata?: Record<string, string>;
      files?: CustomSkillActionFile[];
      removeFiles?: string[];
    }
  | { type: 'skills.delete_custom'; name: string }
  | {
      type: 'skills.list_shared';
      query?: string;
      limit?: number;
      cursor?: string;
      createdBy?: 'me' | 'anyone';
    }
  | { type: 'skills.read_shared'; skillId: string }
  | {
      type: 'skills.share_custom';
      name: string;
      shareScope: 'team' | 'organization';
      teamId?: string;
      organizationId?: string;
    }
  | { type: 'skills.import_shared'; skillId: string }
  | { type: 'skills.update_shared'; skillId: string; name: string }
  | { type: 'skills.delete_shared'; skillId: string }
  | {
      type: 'pipeline.list';
      targetBotId?: string;
      createdBy?: WorkflowCreatedByFilter;
      query?: string;
      runModes?: PipelineTriggerType[];
      includeDisabled?: boolean;
      limit?: number;
    }
  | { type: 'pipeline.get'; pipelineId: string; includeYaml?: boolean }
  | {
      type: 'pipeline.create';
      rawYaml?: string;
      yamlFilePath?: string;
      name?: string;
      description?: string;
      icon?: string;
    }
  | {
      type: 'pipeline.update';
      pipelineId: string;
      rawYaml?: string;
      yamlFilePath?: string;
      name?: string;
      description?: string;
      icon?: string;
    }
  | { type: 'pipeline.delete'; pipelineId: string }
  | { type: 'pipeline.duplicate'; pipelineId: string }
  | {
      type: 'pipeline.share';
      pipelineId: string;
      shareScope: 'team' | 'organization';
      teamId?: string;
      organizationId?: string;
      deleteLocal?: boolean;
    }
  | {
      type: 'pipeline.update_shared';
      pipelineId?: string;
      remoteId?: string;
      rawYaml?: string;
      name?: string;
      description?: string;
      icon?: string;
    }
  | {
      type: 'pipeline.delete_shared';
      pipelineId?: string;
      remoteId?: string;
    }
  | { type: 'pipeline.set_enabled'; pipelineId: string; enabled: boolean }
  | {
      type: 'pipeline.execution_list_for_worktree' | 'pipeline.execution_list';
      query?: string;
      pipelineId?: string;
      status?: ExecutionState['status'];
      limit?: number;
    }
  | {
      type: 'pipeline.execution_get';
      executionId: string;
      includeReport?: boolean;
      includePlan?: boolean;
      maxChars?: number;
    }
  | { type: 'pipeline.execution_cancel'; executionId: string }
  | {
      type: 'pipeline.execution_resume';
      executionId: string;
      statusReasonIds?: string[];
      pauseResponses?: Array<{
        checkpointId: string;
        jobId: string;
        stepId: string;
        answers?: Record<string, string | number | boolean>;
      }>;
    }
  | {
      type: 'pipeline.execution_retry_matrix_job';
      executionId: string;
      jobId: string;
      mode: 'all' | 'failed' | 'variants' | 'expansion';
      variantJobIds?: string[];
    }
  | {
      type: 'pipeline.execution_cancel_matrix_variant';
      executionId: string;
      jobId: string;
      variantJobId: string;
    }
  | { type: 'pipeline.execution_retry'; executionId: string }
  | {
      type: 'pipeline.execution_chain';
      executionId: string;
      pipelineId: string;
      inputs?: Record<string, string>;
      repoId?: string;
    }
  | { type: 'worktree.get_settings' }
  | WorktreeScriptAction
  | { type: 'tracked-plan.import'; filePath: string; repoId: string }
  | { type: 'hook.pause'; hookKey?: string; all?: boolean }
  | { type: 'hook.resume'; hookKey?: string; all?: boolean }
  | {
      type: 'browser.profile.preview_clear';
      profileId: string;
      storageGeneration: number;
      metadataRevision: number;
      operation: BrowserMaintenanceOperation;
    }
  | { type: 'browser.profile.clear'; operationId: string; token: string }
  | { type: 'browser.profile.job_get'; jobId: string }
  | { type: 'browser.profile.job_cancel'; jobId: string }
  | { type: 'browser.profile.list'; offset?: number }
  | { type: 'browser.profile.get'; profileId: string }
  | {
      type: 'browser.profile.switch';
      operationId: string;
      browserId: string;
      expectedRuntimeGeneration: number;
      selection: BrowserProfileSelection | { kind: 'bot' };
      mode: 'replace' | 'new-tab';
    }
  | { type: 'browser.list' }
  | {
      type: 'browser.open';
      handoff?: boolean;
      url?: string;
      browserId?: string;
      expectedRuntimeGeneration?: number;
      selection?: AgentBrowserProfileSelection;
    }
  | {
      type: 'browser.navigate';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      url: string;
    }
  | { type: 'browser.back'; browserId?: string }
  | { type: 'browser.forward'; browserId?: string }
  | { type: 'browser.reload'; browserId?: string }
  | { type: 'browser.stop'; browserId?: string }
  | { type: 'browser.get_dialog'; browserId?: string }
  | {
      type: 'browser.handle_dialog';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      dialogId: string;
      accept: boolean;
      promptText?: string;
    }
  | {
      type: 'browser.click';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      ref?: string;
      locator?: string;
      frame?: string;
      x?: number;
      y?: number;
      button?: BrowserMouseButton;
      clickCount?: number;
      modifiers?: BrowserKeyModifier[];
      position?: { x: number; y: number };
      force?: boolean;
      dialogResponse?: BrowserJavaScriptDialogResponse;
      actionId?: string;
      timeoutMs?: number;
    }
  | {
      type: 'browser.fill';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      ref?: string;
      locator?: string;
      frame?: string;
      text: string;
      actionId?: string;
      timeoutMs?: number;
    }
  | {
      type: 'browser.press';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      key: string;
      ref?: string;
      locator?: string;
      frame?: string;
      dialogResponse?: BrowserJavaScriptDialogResponse;
      actionId?: string;
      timeoutMs?: number;
    }
  | Extract<
      AppAdvisorAction,
      {
        type:
          | 'browser.hover'
          | 'browser.scroll'
          | 'browser.drag'
          | 'browser.set_checked'
          | 'browser.select_option'
          | 'browser.type'
          | 'browser.upload_files'
          | 'browser.request_files'
          | 'browser.drop_files';
      }
    >
  | {
      type: 'browser.focus';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      ref?: string;
      locator?: string;
      frame?: string;
      actionId?: string;
      timeoutMs?: number;
    }
  | {
      type: 'browser.wait_for';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      locator?: string;
      frame?: string;
      text?: string;
      state?: BrowserWaitForState;
      url?: string;
      loadState?: BrowserLoadState;
      download?: { downloadId?: string };
      actionId?: string;
      timeoutMs?: number;
    }
  | {
      type: 'browser.screenshot';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      saveToAttachments?: boolean;
    }
  | {
      type: 'browser.input_snapshot';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      frame?: string;
      inputType?: string;
      role?: string;
      name?: string;
      offset?: number;
      limit?: number;
    }
  | {
      type: 'browser.inspect';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      ref?: string;
      locator?: string;
      frame?: string;
      x?: number;
      y?: number;
    }
  | {
      type: 'browser.read_elements';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      locator: string;
      frame?: string;
      attributes?: string[];
      fields?: Record<
        string,
        string | { locator: string; attributes?: string[] }
      >;
      offset?: number;
      limit?: number;
    }
  | {
      type: 'browser.get_console';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      level?: BrowserConsoleEntry['level'];
      limit?: number;
    }
  | {
      type: 'browser.get_network';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      failed?: boolean;
      status?: number;
      urlContains?: string;
      limit?: number;
    }
  | {
      type: 'browser.list_transfers';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      kind?: 'download' | 'copy' | 'upload';
      status?: BrowserTransferStatus;
      offset?: number;
      limit?: number;
    }
  | {
      type: 'browser.cancel_transfer';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      transferId: string;
    }
  | {
      type: 'browser.save_download';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      downloadId: string;
      path: string;
      overwrite?: boolean;
      actionId?: string;
      timeoutMs?: number;
    }
  | ({
      type: 'browser.save_pdf';
      browserId?: string;
      expectedRuntimeGeneration?: number;
    } & Omit<BrowserSavePdfRequest, 'browserId' | 'expectedRuntimeGeneration'>)
  | { type: 'browser.start_recording'; browserId?: string }
  | {
      type: 'browser.stop_recording';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      saveToAttachments?: boolean;
    }
  | {
      type: 'browser.open_external';
      browserId?: string;
      expectedRuntimeGeneration?: number;
      url?: string;
    }
  | { type: 'automation.list'; includeRuns?: boolean }
  | { type: 'automation.get'; id: string }
  | {
      type: 'automation.create';
      input: AutomationCreateRequest;
      watchers?: AutomationInlineWatcher[];
    }
  | {
      type: 'automation.update';
      id: string;
      patch: Omit<AutomationUpdateRequest, 'id'>;
    }
  | { type: 'automation.disable'; id: string }
  | { type: 'automation.delete'; id: string }
  | {
      type: 'automation.run_now';
      id: string;
      watchers?: AutomationInlineWatcher[];
    };

export interface AutomationInlineWatcher {
  label?: string;
  followUpInstruction?: string;
  allowDuplicate?: boolean;
}

export function initiatorForWorktreeRuntime(
  runtime: Pick<WorktreeActionRuntime, 'projectId' | 'worktreeId' | 'chatId'>,
): PipelineExecutionInitiator {
  const chat = {
    projectId: runtime.projectId,
    worktreeId: runtime.worktreeId,
    chatId: runtime.chatId,
  };
  return isBotProjectId(runtime.projectId)
    ? { kind: 'app_advisor', chat }
    : { kind: 'agent', chat };
}

export interface WorktreeActionRuntime {
  presentationOrigin?: {
    projectId: string;
    worktreeId: string;
    chatTabId: string;
  };
  mayOpenExternal?: () => boolean;
  projectId: string;
  worktreeId: string;
  chatId: string;
  approvalChat?: { projectId: string; worktreeId: string; chatId: string };
  scheduleChange?: AgentScheduleChangeContext;
  cwd: string;
  repoId?: string;
  executionScope?: 'worktree' | 'directory';
  allowedActionTypes?: readonly string[];
  pipelineExecutionId?: string;
  reviewSecretValues?: readonly string[];
  automationRun?: { readonly automationId: string };
  pipelineInitiationSource?: 'automation' | 'portal';
  planInitiationSource?: 'app_advisor';
  portalCommandId?: string;
  getWindow: () => BrowserWindow | null;
  interfacePort: AgentInterfacePort;
  browserTargetId?: string;
  getSendableWindow?: () => SendableBrowserWindow | null;
  signal?: AbortSignal;
  onPipelineEvent?: (event: ExecutionEvent) => void;
  onPipelineStepOutput?: (event: StepOutputEvent) => void;
  authorizeScriptCommand?: (command: string) => Promise<boolean>;
  coreWrites?: WorktreeChatCoreWrites;
}

export function runtimeExecutionScope(
  runtime: WorktreeActionRuntime,
): 'worktree' | 'directory' {
  return runtime.executionScope ?? 'worktree';
}

export interface DispatchWorktreeActionInput {
  action: ScopedAction;
}

function jsonSafe(value: unknown): AppAdvisorJson {
  return value as AppAdvisorJson;
}

function error(
  code: AppAdvisorActionError['code'],
  message: string,
  details?: AppAdvisorActionError['details'],
): AppAdvisorActionResponse {
  return {
    requestId: '',
    ok: false,
    error: { code, message, ...(details ? { details } : {}) },
  };
}

function ok(result?: AppAdvisorJson): AppAdvisorActionResponse {
  return { requestId: '', ok: true, ...(result ? { result } : {}) };
}

async function createWorktreeExecutionRuntime(): Promise<PipelineExecutionRuntime> {
  const { createElectronExecutionRuntime } =
    await import('../pipelines/execution-runtime');
  return createElectronExecutionRuntime();
}

interface PipelineRunModeRow {
  mode: PipelineTriggerType;
  inputCount: number | null;
}

function pipelineRunModes(pipeline: PipelineData): PipelineRunModeRow[] {
  return portablePipelineTriggerTypes(getTriggerTypes(pipeline.content.on)).map(
    (mode) => ({
      mode,
      inputCount: Object.keys(
        getTriggerInputDefs(pipeline.content.on, mode) ?? {},
      ).length,
    }),
  );
}

function pipelineInputDetails(
  inputDefs: Record<string, PipelineInputDef>,
  validated: Record<string, PipelineInputDef> | undefined,
): AppAdvisorJson {
  return Object.entries(inputDefs).map(([name, input]) => {
    const definition = validated?.[name];
    const picker = definition && renderedInputPicker(definition);
    return {
      name,
      type: input.type ?? 'string',
      required: input.required === true,
      description: input.description ?? '',
      default: input.default ?? null,
      options: input.options ?? null,
      min: input.min ?? null,
      max: input.max ?? null,
      ...(picker ? { picker } : {}),
    };
  });
}

function validatedPipelineInputs(
  pipeline: Pipeline,
): NormalizedPipeline['trigger_inputs'] {
  try {
    return normalizePipeline(pipeline, {
      defaultShell: getDefaultShellTypeForCurrentProcess(),
    }).trigger_inputs;
  } catch {
    return undefined;
  }
}

interface PipelineListRow {
  target?: WorkflowTarget;
  id: string;
  name: string;
  description: string;
  source: string;
  readonly: boolean;
  scopes: PipelineExecutionScope[];
  filename: string;
  filePath: string;
  runModes: PipelineRunModeRow[];
}

function pipelineListRow(
  pipeline: PipelineData,
  projectId: string,
): PipelineListRow {
  return {
    id: pipeline.info.id,
    name: pipeline.info.name,
    description: pipeline.info.description,
    source: pipeline.info.source,
    readonly: pipeline.info.readonly,
    scopes: pipeline.info.scopes ?? ['directory'],
    filename: pipeline.info.filename,
    filePath: pipeline.info.filePath ?? '',
    runModes: pipelineRunModes(pipeline),
    target: deriveWorkflowTarget(
      pipeline.content,
      pipeline.info.source === 'project' ? { projectId } : {},
    ),
  };
}

async function loadPipelineForAction(
  pipelineId: string,
  runtime: WorktreeActionRuntime,
  cwd = runtime.cwd,
): Promise<
  { pipeline: PipelineData | null } | { response: AppAdvisorActionResponse }
> {
  try {
    return {
      pipeline: await loadAgentPipelineById(pipelineId, runtime, cwd),
    };
  } catch (cause) {
    return { response: agentResourceActionFailure(cause) };
  }
}

function sourceWarning(
  source: 'curated' | 'shared',
  cause: unknown,
): string | undefined {
  if (
    cause instanceof CanopyCloudClientError &&
    EXPECTED_SHARED_PIPELINE_UNAVAILABLE_CODES.has(cause.code)
  )
    return undefined;
  return cause instanceof Error
    ? cause.message
    : `Unavailable workflow source: ${source}`;
}

function agentPlace(runtime: WorktreeActionRuntime): AgentPlace {
  return { workspaceId: runtime.projectId, worktreeId: runtime.worktreeId };
}

async function loadPipelineRows(
  runtime: WorktreeActionRuntime,
  sharedQuery?: string,
): Promise<{
  rows: PipelineListRow[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  let listed: PipelineInfo[] = [];
  try {
    const listing = await listDesktopPipelines(
      {
        sources: ['bundled', 'user', 'curated', 'shared'],
        ...(sharedQuery?.trim() ? { query: sharedQuery } : {}),
      },
      PIPELINE_DEFINITION_AGENT_CALLER,
      agentPlace(runtime),
    );
    listed = listing.rows;
    for (const source of listing.unavailableSources) {
      if (source !== 'curated' && source !== 'shared') continue;
      const warning = sourceWarning(source, listing.sourceFailures[source]);
      if (warning !== undefined) warnings.push(warning);
    }
  } catch (cause) {
    warnings.push(
      pipelineWriteErrorMessage(cause) || 'The workflows could not be listed.',
    );
  }
  const projectInfos = await filterProjectPipelineContexts(
    await discoverProjectPipelines(runtime.cwd).catch(() => []),
    runtime.cwd,
    runtime.projectId,
  );
  const catalogRow = (info: PipelineInfo): PipelineListRow => ({
    id: info.id,
    name: info.name,
    description: info.description,
    source: info.source,
    readonly: info.readonly,
    scopes: info.scopes ?? [...DEFAULT_PIPELINE_SCOPES],
    filename: info.filename,
    filePath: '',
    runModes: portablePipelineTriggerTypes(info.triggerTypes ?? []).map(
      (mode) => ({ mode, inputCount: null }),
    ),
  });
  const hydrated = await Promise.all([
    ...listed
      .filter((info) => info.source === 'bundled' || info.source === 'user')
      .map((info) =>
        readDesktopPipeline(
          info.id,
          {},
          PIPELINE_DEFINITION_AGENT_CALLER,
          agentPlace(runtime),
        ).catch((): null => null),
      ),
    ...projectInfos.map((info) =>
      info.filePath
        ? loadProjectPipelineWithinBounds(runtime.cwd, info.filePath).then(
            (content) => ({ info, content }),
            (error: unknown): null => {
              if (
                error instanceof Error &&
                error.name === 'ProjectPipelineFileRefusal'
              )
                return null;
              throw error;
            },
          )
        : null,
    ),
  ]);
  return {
    rows: [
      ...hydrated.flatMap((pipeline) =>
        pipeline ? [pipelineListRow(pipeline, runtime.projectId)] : [],
      ),
      ...listed.filter((info) => info.source === 'shared').map(catalogRow),
      ...listed.filter((info) => info.source === 'curated').map(catalogRow),
    ],
    warnings,
  };
}

export function pipelineSourceExecutionOptions(pipeline: PipelineData): {
  sharedPipeline?: { serverId: string; remoteId: string };
  pipelinePreferenceLocator?: PipelinePreferenceLocator;
} {
  if (pipeline.info.source === 'curated') {
    return {
      pipelinePreferenceLocator: {
        type: 'stored',
        source: 'curated',
        value: pipeline.info.id,
        ...(pipeline.info.curatedContentHash
          ? { contentHash: pipeline.info.curatedContentHash }
          : {}),
      },
    };
  }
  if (pipeline.info.source === 'bundled' || pipeline.info.source === 'user') {
    return {
      pipelinePreferenceLocator: {
        type: 'stored',
        source: pipeline.info.source,
        value: pipeline.info.id,
      },
    };
  }
  if (
    pipeline.info.source !== 'shared' ||
    !pipeline.info.serverId ||
    !pipeline.info.remoteId
  ) {
    return {};
  }
  return {
    sharedPipeline: {
      serverId: pipeline.info.serverId,
      remoteId: pipeline.info.remoteId,
    },
  };
}

function scopeActionCatalog(
  result: SearchAppAdvisorActionsResult,
  limit: number | undefined,
  executionScope: 'worktree' | 'directory',
): SearchAppAdvisorActionsResult {
  const actions = result.actions
    .filter((action) => DESKTOP_LEGACY_ACTION_TYPE_SET.has(action.type))
    .filter(
      (action) =>
        executionScope !== 'directory' ||
        !WORKTREE_ONLY_ACTION_TYPES.has(action.type),
    )
    .map((action) =>
      action.type === 'worktree.get_settings'
        ? {
            ...action,
            summary:
              'Inspect the intended base branch, configured hooks, pausedHookKeys, and per-hook paused status for a Code entry (worktree).',
            notes: [
              'This scoped action returns projectId, worktreeId, trackedBaseBranch and trackedRepoBaseBranches for the intended comparison base, pausedHookKeys, and hooks; it does not return Orchestrator UI effective overrides.',
            ],
          }
        : action,
    );
  return scopeAgentActionCatalog(
    { ...result, actions },
    {
      hiddenFields: ['projectId', 'worktreeId'],
      scopeSummary:
        executionScope === 'directory'
          ? `Current cowork project scope is applied by ${BRAND.displayName}.`
          : `Current worktree scope is applied by ${BRAND.displayName}.`,
      scopeNote:
        executionScope === 'directory'
          ? 'Do not provide projectId or worktreeId; this cowork project chat supplies its project scope server-side.'
          : 'Do not provide projectId or worktreeId; this worktree chat supplies them server-side.',
      limit,
      categories: [
        'sidebar',
        'skills',
        'sharing',
        'pipeline',
        'worktree',
        'tracked-plan',
        'hook',
        'browser',
        'automations',
      ],
      refineAction: (action) =>
        action.type.startsWith('sidebar.item_groups.')
          ? {
              hiddenFields: ['scope', 'itemId'],
              trailingNotes: [
                'Do not supply scope or itemId. The current project and sidebar item are supplied by this chat; groupId:null ungroups only the current item.',
              ],
            }
          : undefined,
    },
  );
}

function availableWorktreeActionTypes(
  executionScope: 'worktree' | 'directory',
  allowedActionTypes: readonly string[] | undefined,
): Set<string> {
  return new Set(
    DESKTOP_LEGACY_ACTION_TYPES.filter(
      (type) =>
        (executionScope !== 'directory' ||
          !WORKTREE_ONLY_ACTION_TYPES.has(type)) &&
        (allowedActionTypes === undefined || allowedActionTypes.includes(type)),
    ),
  );
}

function availableWorktreeActionCategories(
  executionScope: 'worktree' | 'directory',
  availableTypes: ReadonlySet<string>,
  restricted: boolean,
): string[] {
  const categories =
    executionScope === 'directory'
      ? ['sidebar', 'skills', 'sharing', 'pipeline', 'browser', 'automations']
      : [
          'sidebar',
          'skills',
          'sharing',
          'pipeline',
          'worktree',
          'tracked-plan',
          'hook',
          'browser',
          'automations',
        ];
  if (!restricted) return categories;
  const availableCategories = new Set(
    actionCatalog()
      .APP_ADVISOR_ACTION_CATALOG.filter((entry) =>
        availableTypes.has(entry.type),
      )
      .map((entry) => entry.category),
  );
  return categories.filter((category) => availableCategories.has(category));
}

export function searchWorktreeActions(
  input: SearchAppAdvisorActionsInput = {},
  options: {
    executionScope?: 'worktree' | 'directory';
    allowedActionTypes?: readonly string[];
  } = {},
): SearchAppAdvisorActionsResult {
  const executionScope = options.executionScope ?? 'worktree';
  const availableTypes = availableWorktreeActionTypes(
    executionScope,
    options.allowedActionTypes,
  );
  const categories = availableWorktreeActionCategories(
    executionScope,
    availableTypes,
    options.allowedActionTypes !== undefined,
  );
  const actionType = input.actionType?.trim();
  if (actionType && !availableTypes.has(actionType)) {
    return {
      query: input.query ?? '',
      ...(input.category ? { category: input.category } : {}),
      actionType,
      totalMatches: 0,
      returned: 0,
      categories,
      actions: [],
    };
  }

  const catalog = scopeActionCatalog(
    actionCatalog().searchAppAdvisorActions({
      ...input,
      ...(input.category ? { category: input.category } : {}),
      limit: 50,
      allowedActionTypes: Array.from(availableTypes),
    }),
    input.limit,
    executionScope,
  );
  return { ...catalog, categories };
}

function rejectUnavailableWorktreeAction(
  actionType: string,
  runtime: Pick<WorktreeActionRuntime, 'allowedActionTypes'>,
): AppAdvisorActionResponse | null {
  const allowed = runtime.allowedActionTypes;
  if (allowed === undefined || allowed.includes(actionType)) return null;
  return error(
    'unsupported_action',
    allowed.length > 0
      ? `${actionType} is not available here. Available actions: ${allowed.join(', ')}.`
      : `${actionType} is not available here.`,
  );
}

function pipelineRunScope(runtime: WorktreeActionRuntime): PipelineRunScope {
  const { projectId, worktreeId, chatId, cwd } = runtime;
  return {
    projectId,
    worktreeId,
    chatId,
    cwd,
    executionScope: runtimeExecutionScope(runtime),
  };
}

async function executionPathBelongsToRuntime(
  resolvedPath: string,
  executionsDir: string,
  runtime: WorktreeActionRuntime,
): Promise<boolean> {
  const relative = relativeToExecutionsDir(executionsDir, resolvedPath);
  if (relative === null) return false;
  const [executionId] = relative.split(path.sep);
  if (!executionId || executionId === '..' || executionId.includes(path.sep)) {
    return false;
  }
  const state = await loadExecutionState(executionId, executionsDir);
  return (
    state !== null && pipelineRunBelongsTo(state, pipelineRunScope(runtime))
  );
}

export async function resolveScopedEventPath(
  filePath: string | undefined,
  cwd: string,
  executionsDir: string,
  runtime: WorktreeActionRuntime,
): Promise<string | null> {
  if (!filePath?.trim()) return null;
  const resolvedPath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(cwd, filePath);
  if (isPathInside(cwd, resolvedPath)) return resolvedPath;
  if (
    await executionPathBelongsToRuntime(resolvedPath, executionsDir, runtime)
  ) {
    return resolvedPath;
  }
  return null;
}

async function pipelineRunSource(): Promise<PipelineRunSource> {
  const { executionsDir } = await createWorktreeExecutionRuntime();
  return {
    list: () => listExecutionSummaries(executionsDir),
    load: (executionId) => loadExecutionState(executionId, executionsDir),
    readArtifact: (state, kind) => readExecutionArtifact(state, { kind }),
  };
}

async function loadScopedExecution(
  executionId: string,
  runtime: WorktreeActionRuntime,
): ReturnType<typeof loadPipelineRun> {
  const { load } = await pipelineRunSource();
  return loadPipelineRun(executionId, pipelineRunScope(runtime), load);
}

export function pipelineExecutionArtifact(
  operation: string,
  state: ExecutionState,
  runtime: WorktreeActionRuntime,
  repoId?: string,
): ReturnType<typeof buildPipelineRunArtifactReceipt> {
  const initialStatus =
    state.status === 'paused' || state.status === 'running'
      ? state.status
      : 'pending';
  return buildPipelineRunArtifactReceipt({
    operation,
    executionId: state.id,
    pipelineId: state.pipeline_id,
    pipelineName: state.pipeline_snapshot.name,
    initialStatus,
    queuedAt: state.started_at,
    ...(state.status === 'running' ? { startedAt: state.started_at } : {}),
    projectId: state.project_id ?? runtime.projectId,
    worktreeId: state.worktree_id ?? runtime.worktreeId,
    ...(repoId ? { repoId } : {}),
    navigationTarget: {
      kind: 'pipeline_execution',
      executionId: state.id,
      projectId: state.project_id ?? runtime.projectId,
      worktreeId: state.worktree_id ?? runtime.worktreeId,
    },
  });
}

function replayedExecutionArtifacts(
  operation: string,
  state: ExecutionState,
  runtime: WorktreeActionRuntime,
  repoId?: string,
): ReturnType<typeof pipelineExecutionArtifact>[] {
  return (state.scope ?? state.target?.scope) === 'global'
    ? []
    : [pipelineExecutionArtifact(operation, state, runtime, repoId)];
}

function hookPauseStorageRefusal(
  cause: unknown,
): AppAdvisorActionResponse | undefined {
  if (cause instanceof W5CommitRefusedError) {
    if (cause.reason === 'in-progress')
      return retryableError(
        'in_progress',
        'Another change to this worktree list is still saving. Try again in a moment.',
      );
    if (
      cause.reason === 'unapplied-change' ||
      cause.reason === 'recovery-required'
    ) {
      const commitId = cause.details.commitId;
      return error(
        'execution_failed',
        `Hook pauses can't be saved: an earlier change to this project's worktree list${typeof commitId === 'number' ? ` (commit ${commitId})` : ''} has not finished saving and needs workspace recovery.`,
      );
    }
    return retryableError('execution_failed', cause.message);
  }
  if (cause instanceof W5CommitLogError)
    return retryableError(
      'execution_failed',
      "The project's records are unavailable. Try again in a moment.",
    );
  return undefined;
}

function hookPauseOperationRefusal(
  cause: unknown,
): AppAdvisorActionResponse | undefined {
  const payload =
    cause instanceof CanopyOperationError || cause instanceof CanopyClientError
      ? cause.payload
      : undefined;
  if (!payload) return undefined;
  const { code, message, retry, details } = payload;
  const commitId = isRecord(details) ? details.commitId : undefined;
  switch (code) {
    case 'core.hookConfig.idempotencyKeyReused':
    case 'core.worktree.idempotencyKeyReused':
      return {
        requestId: '',
        ok: false,
        error: {
          code: 'idempotency_conflict',
          message:
            "This tool call was already used for a different hook change, or this worktree's hooks changed since it was first sent. Check the hooks, then send the action again as a new tool call.",
          retryable: false,
        },
      };
    case 'core.hookConfig.notFound':
    case 'core.worktree.notFound':
      return error('not_found', message);
    case 'core.hookConfig.readOnly':
    case 'core.worktree.readOnly':
      return error('read_only_source', message);
    case 'core.hookConfig.requestInProgress':
    case 'core.worktree.requestInProgress':
      return retryableError(
        'in_progress',
        'Another change to this worktree list is still saving. Try again in a moment.',
      );
    case 'core.hookConfig.recoveryRequired':
    case 'core.worktree.recoveryRequired':
      return error(
        'execution_failed',
        `Hook pauses can't be saved: an earlier change to this project's worktree list${typeof commitId === 'number' ? ` (commit ${commitId})` : ''} has not finished saving and needs workspace recovery.`,
      );
    case 'core.hookConfig.outcomeExpired':
    case 'core.worktree.outcomeExpired':
      return error(
        'execution_failed',
        'This hook change was already made and its result has expired. Check the hooks before trying again.',
      );
    default:
      return retry.kind === 'never'
        ? error('execution_failed', message)
        : retryableError('execution_failed', message);
  }
}

function retryableError(
  code: AppAdvisorActionError['code'],
  message: string,
): AppAdvisorActionResponse {
  return {
    requestId: '',
    ok: false,
    error: { code, message, retryable: true },
  };
}

async function setHookPaused(
  action: Extract<ScopedAction, { type: 'hook.pause' | 'hook.resume' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  if (action.all !== true && !action.hookKey) {
    return error('invalid_payload', 'Provide hookKey or set all: true.');
  }
  const hooks = await listHooks({
    projectId: runtime.projectId,
    worktreeId: runtime.worktreeId,
  });
  if (hooks.length === 0 && action.all === true) {
    return ok(
      toAppAdvisorJson({
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        pausedHookKeys: [],
        changed: false,
        hooks: [],
      }),
    );
  }
  const knownHookKeys = new Set(hooks.map((hook) => hook.hookKey));
  if (action.hookKey && !knownHookKeys.has(action.hookKey)) {
    return error('not_found', `Hook ${action.hookKey} was not found.`);
  }
  const kind: 'pause' | 'resume' =
    action.type === 'hook.pause' ? 'pause' : 'resume';
  const selection: { kind: 'hook'; hookKey: string } | { kind: 'all' } =
    action.all === true
      ? { kind: 'all' }
      : { kind: 'hook', hookKey: action.hookKey ?? '' };
  let pausedHookKeys: string[];
  let worktree: WorktreeData | undefined;
  let changed = true;
  if (runtime.coreWrites) {
    try {
      ({ pausedHookKeys, changed } = await runtime.coreWrites.setHooksPaused({
        workspaceId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        kind,
        selection,
      }));
    } catch (cause) {
      const refused = hookPauseOperationRefusal(cause);
      if (refused) return refused;
      throw cause;
    }
    if (changed)
      worktree = (await readWorkspaceWorktrees(runtime.projectId)).find((row) =>
        isSavedReferenceOfWorktreeRow(row, runtime.worktreeId),
      );
  } else {
    try {
      ({ pausedHookKeys } = await changeListedHookPause({
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        kind,
        selection:
          selection.kind === 'all'
            ? { all: true }
            : { hookKey: selection.hookKey },
        source: 'app_advisor',
      }));
      worktree = (await readWorkspaceWorktrees(runtime.projectId)).find((row) =>
        isSavedReferenceOfWorktreeRow(row, runtime.worktreeId),
      );
    } catch (cause) {
      if (
        cause instanceof RemoteControlServiceError &&
        cause.code === 'not_found'
      ) {
        return error('not_found', cause.message);
      }
      const refused =
        hookPauseOperationRefusal(cause) ?? hookPauseStorageRefusal(cause);
      if (refused) return refused;
      throw cause;
    }
  }
  if (changed) {
    runtime.interfacePort.publishHookPauseChanged(runtime.projectId, worktree);
  }
  const answeredPaused = new Set(pausedHookKeys);
  const refreshedHooks = await listHooks({
    projectId: runtime.projectId,
    worktreeId: runtime.worktreeId,
  });
  return ok(
    toAppAdvisorJson({
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      pausedHookKeys,
      hooks: refreshedHooks.map((hook) => ({
        ...hook,
        paused: answeredPaused.has(hook.hookKey),
      })),
    }),
  );
}

async function getWorktreeSettings(
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  try {
    const [pausedHookKeys, hooks, worktrees] = await Promise.all([
      getWorktreePausedHookKeys({
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
      }),
      listHooks({
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
      }),
      readWorkspaceWorktrees(runtime.projectId),
    ]);
    const worktree = worktrees.find(
      (candidate) => candidate.uuid === runtime.worktreeId,
    );
    if (!worktree) {
      throw new RemoteControlServiceError(
        'not_found',
        `Worktree ${runtime.worktreeId} not found in project ${runtime.projectId}`,
      );
    }
    return ok(
      toAppAdvisorJson({
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        trackedBaseBranch: worktree.trackedBaseBranch ?? null,
        trackedRepoBaseBranches: worktree.trackedRepoBaseBranches ?? {},
        pausedHookKeys,
        hooks,
      }),
    );
  } catch (cause) {
    if (
      cause instanceof RemoteControlServiceError &&
      cause.code === 'not_found'
    ) {
      return error('not_found', cause.message);
    }
    throw cause;
  }
}

async function listPipelines(
  action: Extract<ScopedAction, { type: 'pipeline.list' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const { rows, warnings } = await loadPipelineRows(runtime, action.query);
  let disabledPipelineIds: string[] = [];
  try {
    disabledPipelineIds = (await readPreferencesFile()).disabledPipelineIds;
  } catch (cause) {
    warnings.push(cause instanceof Error ? cause.message : String(cause));
  }
  const disabledIds = new Set(disabledPipelineIds);
  const requestedModes = new Set(action.runModes ?? []);
  const executionScope = runtimeExecutionScope(runtime);
  const candidates = rows
    .map((row) => ({ ...row, enabled: !disabledIds.has(row.id) }))
    .filter((row) => action.includeDisabled === true || row.enabled)
    .filter((row) => {
      return (
        executionContextSatisfies(row.scopes, executionScope) ||
        (row.source !== 'project' &&
          executionContextSatisfies(row.scopes, 'global'))
      );
    })
    .filter((row) => {
      return fuzzyMatch(action.query, [row.id, row.name, row.description]);
    })
    .filter((row) => {
      if (requestedModes.size === 0) return true;
      return row.runModes.some((mode) => requestedModes.has(mode.mode));
    });
  if (
    action.targetBotId !== undefined &&
    candidates.some((row) => row.target === undefined)
  ) {
    warnings.push(WORKFLOW_BOT_FILTER_UNCLASSIFIED_WARNING);
  }
  const filtered = (
    await withReadableMakerChats(
      await withWorkflowMakers(
        candidates.filter(
          (row) =>
            action.targetBotId === undefined ||
            workflowTargetsBot(row.target, action.targetBotId),
        ),
        action.createdBy,
        {
          projectId: runtime.projectId,
          worktreeId: runtime.worktreeId,
          chatId: runtime.chatId,
        },
      ),
      callerProvenanceChatReadDecider(runtime),
    )
  ).sort((left, right) => left.name.localeCompare(right.name));
  const limit = clampLimit(
    action.limit,
    PIPELINE_LIST_DEFAULT_LIMIT,
    PIPELINE_LIST_MAX_LIMIT,
  );
  return ok({
    scope: {
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      cwd: runtime.cwd,
    },
    filters: {
      query: action.query ?? '',
      ...(action.targetBotId === undefined
        ? {}
        : { targetBotId: action.targetBotId }),
      ...(action.createdBy === undefined
        ? {}
        : { createdBy: action.createdBy }),
      runModes: action.runModes ?? [],
      includeDisabled: action.includeDisabled === true,
      limit,
    },
    totalMatches: filtered.length,
    returned: Math.min(filtered.length, limit),
    pipelines: filtered.slice(0, limit),
    warnings: warnings.filter(Boolean),
  } as unknown as AppAdvisorJson);
}

async function getPipeline(
  action: Extract<ScopedAction, { type: 'pipeline.get' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const loaded = await loadPipelineForAction(action.pipelineId, runtime);
  if ('response' in loaded) return loaded.response;
  const pipeline = loaded.pipeline;
  if (!pipeline) {
    return error('not_found', `Pipeline ${action.pipelineId} was not found.`);
  }
  const modes = portablePipelineTriggerTypes(
    getTriggerTypes(pipeline.content.on),
  ).map((mode) => ({
    mode,
    inputs: getTriggerInputDefs(pipeline.content.on, mode) ?? {},
  }));
  const validatedInputs = modes.some(({ inputs }) => Object.keys(inputs).length)
    ? validatedPipelineInputs(pipeline.content)
    : undefined;
  const result = {
    pipeline: pipelineListRow(pipeline, runtime.projectId),
    version: pipeline.content.version ?? '',
    icon: pipeline.content.icon ?? '',
    env: jsonSafe(pipeline.content.env ?? {}),
    defaults: jsonSafe(pipeline.content.defaults ?? {}),
    jobCount: Object.keys(pipeline.content.jobs).length,
    stepCount: Object.values(pipeline.content.jobs).reduce(
      (total, job) => total + job.steps.length,
      0,
    ),
    runModes: modes.map(({ mode, inputs }) => {
      const validated = validatedInputs?.[mode];
      return {
        mode,
        inputs: pipelineInputDetails(
          inputs,
          validated &&
            withInferredInputPickers(validated, pipeline.content, inputs),
        ),
      };
    }),
    ...(action.includeYaml
      ? {
          yamlDefinition: yaml.dump(
            { pipeline: pipeline.content },
            { lineWidth: 120, noRefs: true },
          ),
        }
      : {}),
  };
  const receipts = agentArtifactsForActionResult(
    { ...action, projectId: runtime.projectId, worktreeId: runtime.worktreeId },
    result,
  );
  const response = withAgentArtifacts(
    { requestId: '', ok: true as const, result },
    receipts,
  );
  return { ...response, result: toAppAdvisorJson(response.result) };
}

export async function listExecutions(
  action: Extract<
    ScopedAction,
    { type: 'pipeline.execution_list' | 'pipeline.execution_list_for_worktree' }
  >,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  return listPipelineRuns(
    action,
    pipelineRunScope(runtime),
    await pipelineRunSource(),
    (error) => {
      reportMainAppError(error, { source: 'agent_action' });
    },
  );
}

async function getExecution(
  action: Extract<ScopedAction, { type: 'pipeline.execution_get' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  return getPipelineRun(
    action,
    pipelineRunScope(runtime),
    await pipelineRunSource(),
  );
}

async function cancelExecution(
  action: Extract<ScopedAction, { type: 'pipeline.execution_cancel' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const loaded = await loadScopedExecution(action.executionId, runtime);
  if ('response' in loaded) return loaded.response;
  const { cancelPipelineExecutionFromMain } =
    await import('../pipelines/pipeline-handlers');
  const state = await cancelPipelineExecutionFromMain({
    executionId: action.executionId,
    getWindow: runtime.getWindow,
  });
  return ok({ execution: pipelineRunDetails(state) });
}

function turnChatOf(
  runtime: WorktreeActionRuntime,
): NonNullable<WorktreeActionRuntime['approvalChat']> {
  return (
    runtime.approvalChat ?? {
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      chatId: runtime.chatId,
    }
  );
}

export async function resumeExecution(
  action: Extract<ScopedAction, { type: 'pipeline.execution_resume' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const loaded = await loadScopedExecution(action.executionId, runtime);
  if ('response' in loaded) return loaded.response;
  await noteTurnContinuesRun(action.executionId, turnChatOf(runtime));
  const result = await resumePipelineExecutionFromMain({
    executionId: action.executionId,
    ...(action.statusReasonIds
      ? { statusReasonIds: action.statusReasonIds }
      : {}),
    ...(action.pauseResponses
      ? {
          pauseResponses: action.pauseResponses.map((response) => ({
            checkpoint_id: response.checkpointId,
            job_id: response.jobId,
            step_id: response.stepId,
            ...(response.answers ? { answers: response.answers } : {}),
          })),
        }
      : {}),
    initiationSource: runtime.pipelineInitiationSource ?? 'automation',
    persistInitiationSource: true,
    ...(runtime.portalCommandId
      ? { portalCommandId: runtime.portalCommandId }
      : {}),
    getWindow: runtime.getWindow,
    onEvent: runtime.onPipelineEvent,
    onStepOutput: runtime.onPipelineStepOutput,
  });
  const response = {
    requestId: '',
    ok: true as const,
    result: { execution: pipelineRunDetails(result.state) },
  };
  const receiptResponse = withAgentArtifacts(
    response,
    replayedExecutionArtifacts(action.type, result.state, runtime),
  );
  return {
    ...receiptResponse,
    result: toAppAdvisorJson(receiptResponse.result),
  };
}

export async function retryExecution(
  action: Extract<ScopedAction, { type: 'pipeline.execution_retry' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const loaded = await loadScopedExecution(action.executionId, runtime);
  if ('response' in loaded) return loaded.response;
  await noteTurnContinuesRun(action.executionId, turnChatOf(runtime));
  const { retryPipelineExecutionFromMain } =
    await import('../pipelines/pipeline-handlers');
  const result = await retryPipelineExecutionFromMain({
    executionId: action.executionId,
    ...(runtime.portalCommandId
      ? { portalCommandId: runtime.portalCommandId }
      : {}),
    getWindow: runtime.getWindow,
    onEvent: runtime.onPipelineEvent,
    onStepOutput: runtime.onPipelineStepOutput,
  });
  if (!result.success) {
    return error('execution_failed', result.error);
  }
  const response = {
    requestId: '',
    ok: true as const,
    result: { execution: pipelineRunDetails(result.data) },
  };
  const receiptResponse = withAgentArtifacts(
    response,
    replayedExecutionArtifacts(action.type, result.data, runtime),
  );
  return {
    ...receiptResponse,
    result: toAppAdvisorJson(receiptResponse.result),
  };
}

async function retryMatrixJob(
  action: Extract<
    ScopedAction,
    { type: 'pipeline.execution_retry_matrix_job' }
  >,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const loaded = await loadScopedExecution(action.executionId, runtime);
  if ('response' in loaded) return loaded.response;
  await noteTurnContinuesRun(action.executionId, turnChatOf(runtime));
  const { retryMatrixJobFromMain } =
    await import('../pipelines/pipeline-handlers');
  const state = await retryMatrixJobFromMain({
    request: {
      executionId: action.executionId,
      jobId: action.jobId,
      mode: action.mode,
      ...(action.variantJobIds ? { variantJobIds: action.variantJobIds } : {}),
    },
    getWindow: runtime.getWindow,
  });
  return ok({ execution: pipelineRunDetails(state) });
}

async function cancelMatrixVariant(
  action: Extract<
    ScopedAction,
    { type: 'pipeline.execution_cancel_matrix_variant' }
  >,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const loaded = await loadScopedExecution(action.executionId, runtime);
  if ('response' in loaded) return loaded.response;
  const { cancelMatrixVariantFromMain } =
    await import('../pipelines/pipeline-handlers');
  const state = await cancelMatrixVariantFromMain({
    request: {
      executionId: action.executionId,
      jobId: action.jobId,
      variantJobId: action.variantJobId,
    },
    turnChat: turnChatOf(runtime),
    getWindow: runtime.getWindow,
  });
  return ok({ execution: pipelineRunDetails(state) });
}

async function chainExecution(
  action: Extract<ScopedAction, { type: 'pipeline.execution_chain' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const loaded = await loadScopedExecution(action.executionId, runtime);
  if ('response' in loaded) return loaded.response;
  const planPath = getExecutionPlanPath(loaded.state);
  if (!planPath) {
    return error(
      'not_found',
      'This pipeline execution does not have a saved plan file.',
    );
  }
  const executionRuntime = await createWorktreeExecutionRuntime();
  const safePlanPath = resolveAllowedPath(planPath, loaded.state.cwd, [
    executionRuntime.executionsDir,
    loaded.state.cwd,
  ]);
  if (!safePlanPath) {
    return error(
      'not_found',
      'This pipeline execution does not have a safe saved plan file.',
    );
  }
  const cwd =
    action.repoId && runtimeExecutionScope(runtime) === 'worktree'
      ? resolveWorktreeCwd(runtime.projectId, runtime.worktreeId, action.repoId)
      : loaded.state.cwd;
  const pipelineLookup = await loadPipelineForAction(
    action.pipelineId,
    runtime,
    cwd,
  );
  if ('response' in pipelineLookup) return pipelineLookup.response;
  const pipeline = pipelineLookup.pipeline;
  if (!pipeline) {
    return error('not_found', `Pipeline ${action.pipelineId} was not found.`);
  }
  const executionScope = runtimeExecutionScope(runtime);
  const declaredScopes = pipeline.info.scopes ?? DEFAULT_PIPELINE_SCOPES;
  if (!executionContextSatisfies(declaredScopes, executionScope)) {
    return error(
      'invalid_target',
      `Pipeline ${action.pipelineId} declares scopes [${declaredScopes.join(
        ', ',
      )}] and cannot run in this workspace folder (directory scope). Use pipeline.list to find runnable pipelines.`,
    );
  }
  if (!getTriggerTypes(pipeline.content.on).includes('plan_ready')) {
    return error(
      'invalid_target',
      `Pipeline ${action.pipelineId} does not support plan_ready.`,
    );
  }
  const { startPipelineExecutionFromMain } =
    await import('../pipelines/pipeline-handlers');
  const result = await startPipelineExecutionFromMain({
    pipeline: pipeline.content,
    getWindow: runtime.getWindow,
    options: {
      cwd,
      pipelineId: pipeline.info.id,
      pipelineFilePath:
        pipeline.info.source === 'project' ? pipeline.info.filePath : undefined,
      repoPath: pipeline.info.source === 'project' ? cwd : undefined,
      ...pipelineSourceExecutionOptions(pipeline),
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      ...(executionScope === 'directory'
        ? {
            scope: 'directory' as const,
            target: { scope: 'directory' as const, path: cwd },
          }
        : {
            scope: 'worktree' as const,
            target: {
              scope: 'worktree' as const,
              workspace_id: runtime.projectId,
              worktree_id: runtime.worktreeId,
              path: cwd,
              created: false,
            },
          }),
      initiationSource: 'app_advisor',
      initiator: initiatorForWorktreeRuntime(runtime),
      turnOrigin: await originOfRun(action.executionId),
      eventName: 'plan_ready',
      eventData: {
        plan_ready: {
          plan_path: safePlanPath,
          ...(loaded.state.planId ? { planId: loaded.state.planId } : {}),
        },
      },
      ...(action.inputs && Object.keys(action.inputs).length > 0
        ? { inputs: action.inputs }
        : {}),
    },
  });
  if (!result.success) {
    return error('execution_failed', result.error);
  }
  const response = {
    requestId: '',
    ok: true as const,
    result: { execution: pipelineRunDetails(result.data) },
  };
  const receiptResponse = withAgentArtifacts(
    response,
    replayedExecutionArtifacts(
      action.type,
      result.data,
      runtime,
      action.repoId,
    ),
  );
  return {
    ...receiptResponse,
    result: toAppAdvisorJson(receiptResponse.result),
  };
}

function getRequiredBrowserService(): NonNullable<
  ReturnType<typeof getBrowserService>
> {
  const service = getBrowserService();
  if (!service) {
    throw new Error('Browser service is not available.');
  }
  return service;
}

const AGENTS_REFUSED_PREVIEW =
  "Agents can't use a paired computer's preview tabs.";

const BOT_BROWSER_BELONGS_TO_BOT =
  "Only a Bot's own chats can use its browser.";

function crossesBotBrowserBoundary(runtime: WorktreeActionRuntime): boolean {
  const caller =
    runtime.approvalChat?.projectId ??
    runtime.presentationOrigin?.projectId ??
    runtime.projectId;
  return isBotProjectId(runtime.projectId) && caller !== runtime.projectId;
}

function browserNotFound(): AppAdvisorActionResponse {
  return error(
    'not_found',
    'No in-app browser is available for this worktree.',
  );
}

async function resolveBrowserId(
  actionBrowserId: string | undefined,
  runtime: WorktreeActionRuntime,
): Promise<string | null> {
  if (runtime.browserTargetId) return runtime.browserTargetId;
  const service = getRequiredBrowserService();
  const browsers = service.listWorktreeBrowsers(
    runtime.projectId,
    runtime.worktreeId,
  );
  let browser: BrowserSessionSnapshot | undefined;
  if (actionBrowserId) {
    browser = browsers.find((entry) => entry.id === actionBrowserId);
  } else {
    const activeBrowserId = service.resolveActiveBrowserId(
      runtime.projectId,
      runtime.worktreeId,
    );
    browser = activeBrowserId
      ? browsers.find((entry) => entry.id === activeBrowserId)
      : undefined;
  }
  if (!browser) return null;
  await service.create(
    {
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      browserId: browser.id,
      ...(browser.url ? { url: browser.url } : {}),
      ...(browser.themeMode ? { themeMode: browser.themeMode } : {}),
    },
    'user',
    undefined,
    backgroundExternalOpenHold(runtime),
  );
  holdBackgroundExternalOpens(service, browser.id, runtime);
  return browser.id;
}

function getScopedBrowserSnapshot(
  service: ReturnType<typeof getRequiredBrowserService>,
  runtime: WorktreeActionRuntime,
  browserId: string,
): BrowserSessionSnapshot | null {
  return (
    service
      .listWorktreeBrowsers(runtime.projectId, runtime.worktreeId)
      .find((browser) => browser.id === browserId) ?? null
  );
}

function screenshotForActionResult(
  screenshot: BrowserScreenshotResponse,
): BrowserScreenshotResponse {
  const withoutDataUrl = { ...screenshot };
  delete withoutDataUrl.dataUrl;
  return withoutDataUrl;
}

function elementForActionResult(
  element: BrowserElementSnapshot,
): AppAdvisorJson {
  const maxHtmlChars = 2_000;
  const attributes = element.attributes ?? {};
  const locatorCandidates = element.locatorCandidates ?? [];
  const outerHtml = element.outerHtml ?? '';
  const attributeEntries = Object.entries(attributes);
  return toAppAdvisorJson({
    ...element,
    attributes: Object.fromEntries(attributeEntries.slice(0, 30)),
    locatorCandidates: locatorCandidates.slice(0, 5),
    outerHtml: outerHtml.slice(0, maxHtmlChars),
    truncation: {
      outerHtml: outerHtml.length > maxHtmlChars,
      attributes: attributeEntries.length > 30,
      locatorCandidates: locatorCandidates.length > 5,
    },
  });
}

function browserList(runtime: WorktreeActionRuntime): AppAdvisorActionResponse {
  const service = getRequiredBrowserService();
  return ok({
    browsers: service.listWorktreeBrowsers(
      runtime.projectId,
      runtime.worktreeId,
    ),
    activeBrowserId: service.resolveActiveBrowserId(
      runtime.projectId,
      runtime.worktreeId,
    ),
  } as unknown as AppAdvisorJson);
}

async function browserOpen(
  action: Extract<ScopedAction, { type: 'browser.open' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const service = getRequiredBrowserService();
  const origin = runtime.presentationOrigin ?? {
    projectId: runtime.projectId,
    worktreeId: runtime.worktreeId,
    chatTabId: runtime.chatId,
  };
  const admission = browserHandoffs.captureAdmission(
    runtime.projectId,
    runtime.worktreeId,
    origin,
  );
  const browsers = service.listWorktreeBrowsers(
    runtime.projectId,
    runtime.worktreeId,
  );
  const browserId = action.browserId;
  if (browserId && !browsers.some((browser) => browser.id === browserId)) {
    return browserNotFound();
  }
  const selection = action.selection
    ? await resolveAgentProfileSelection(action.selection)
    : undefined;
  runtime.signal?.throwIfAborted();
  const requestedUrl = action.url
    ? normalizeBrowserUrlInput(action.url)
    : undefined;
  if (requestedUrl) {
    if (
      requestedUrl !== 'about:blank' &&
      !service.isUrlAllowedInApp(requestedUrl)
    ) {
      if (
        isFileBrowserUrl(requestedUrl) ||
        !isSafeExternalBrowserUrl(requestedUrl)
      ) {
        return error(
          'invalid_target',
          'Enter an http or https URL, or the full path to a local file.',
        );
      }
      if (action.handoff)
        return error(
          'invalid_target',
          'A browser handoff requires an in-app browser URL.',
        );
      if (runtime.mayOpenExternal?.() === false)
        return backgroundTurnNeedsPersonResponse('');
      await service.openExternal(requestedUrl);
      sendToWindow(runtime.getWindow(), IPC_CHANNELS.browserEvent, {
        type: 'app-link-local-only-conflict',
        url: requestedUrl,
      } satisfies AppLinkBrowserEvent);
      return ok({
        browser: browserId
          ? (browsers.find((browser) => browser.id === browserId) ??
            getScopedBrowserSnapshot(service, runtime, browserId))
          : null,
        openedUrl: requestedUrl,
      } as unknown as AppAdvisorJson);
    }
  } else if (action.url) {
    return error(
      'invalid_target',
      'Enter an http or https URL, or the full path to a local file.',
    );
  }
  if (action.handoff && runtime.mayOpenExternal?.() === false)
    return refuseBackgroundSignIn(
      {
        projectId: origin.projectId,
        worktreeId: origin.worktreeId,
        chatId: origin.chatTabId,
      },
      requestedUrl ??
        (browserId
          ? getScopedBrowserSnapshot(service, runtime, browserId)?.url
          : undefined),
    );
  const pending = browserHandoffs.snapshot(
    runtime.projectId,
    runtime.worktreeId,
  ).handoff;
  if (
    action.handoff &&
    browserId &&
    pending?.browserId === browserId &&
    pending.origin.projectId === origin.projectId &&
    pending.origin.worktreeId === origin.worktreeId &&
    pending.origin.chatTabId === origin.chatTabId
  ) {
    const browser = getScopedBrowserSnapshot(service, runtime, browserId);
    if (!browser) return browserNotFound();
    if (
      selection &&
      !(await requestMatchesBinding(
        getBrowserProfileService(),
        runtime.projectId,
        selection,
        browser.profile?.selection,
        browser.profile?.resolvedProfileId,
      ))
    )
      throw new BrowserProfileError(
        'invalid_request',
        'Use profile switching to change an existing tab.',
      );
    if (pending.runtimeGeneration === browser.profile?.runtimeGeneration) {
      return ok(
        toAppAdvisorJson({ browser, handoff: pending, attention: 'pending' }),
      );
    }
  }
  const createdNewSession = !browserId;
  const targetBrowserId = browserId ? browserId : randomUUID();
  if (createdNewSession) {
    sendToWindow(runtime.getWindow(), IPC_CHANNELS.browserEvent, {
      type: 'open-pending',
      ...(pending && !action.handoff
        ? { presentation: 'background' as const }
        : {}),
      browserId: targetBrowserId,
      projectId: runtime.projectId,
      worktreeId: runtime.worktreeId,
      ...(requestedUrl && requestedUrl !== 'about:blank'
        ? { url: requestedUrl }
        : {}),
      originChatTabId: runtime.chatId,
    } satisfies BrowserEvent);
  }
  let browser: BrowserSessionSnapshot;
  let created = false;
  try {
    browser = await service.create(
      {
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        ...(requestedUrl ? { url: requestedUrl } : {}),
        ...(selection ? { selection } : {}),
        browserId: targetBrowserId,
      },
      'agent',
      undefined,
      backgroundExternalOpenHold(runtime),
    );
    created = true;
    holdBackgroundExternalOpens(service, browser.id, runtime);
    if (
      action.handoff ||
      !browserHandoffs.snapshot(runtime.projectId, runtime.worktreeId).handoff
    ) {
      await service.setActiveBrowser(
        runtime.projectId,
        runtime.worktreeId,
        browser.id,
      );
    }
    if (action.handoff) {
      const handoff = service.requestHandoff(
        browser,
        origin,
        runtime.getWindow(),
        createdNewSession,
        admission,
      );
      return ok(toAppAdvisorJson({ browser, handoff, attention: 'pending' }));
    }
  } catch (cause) {
    if (createdNewSession) {
      if (created)
        await service.destroy(targetBrowserId).catch(() => undefined);
      sendToWindow(runtime.getWindow(), IPC_CHANNELS.browserEvent, {
        type: 'destroyed',
        browserId: targetBrowserId,
      } satisfies BrowserEvent);
    }
    throw cause;
  }
  sendToWindow(runtime.getWindow(), IPC_CHANNELS.browserEvent, {
    type: 'open-requested',
    ...(browserHandoffs.snapshot(runtime.projectId, runtime.worktreeId).handoff
      ? { presentation: 'background' as const }
      : {}),
    browserId: browser.id,
    snapshot: browser,
    originChatTabId: runtime.chatId,
    createdNewSession,
  } satisfies BrowserEvent);
  browser = await service.waitForInitialLoad(browser.id);
  return ok({ browser } as unknown as AppAdvisorJson);
}

async function browserNavigate(
  action: Extract<ScopedAction, { type: 'browser.navigate' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  try {
    const browser = await getRequiredBrowserService().navigate({
      browserId,
      url: action.url,
    });
    return ok({ browser } as unknown as AppAdvisorJson);
  } catch (error_) {
    return error(
      'invalid_target',
      error_ instanceof Error ? error_.message : String(error_),
    );
  }
}

async function browserSimpleNavigation(
  action: Extract<
    ScopedAction,
    {
      type:
        | 'browser.back'
        | 'browser.forward'
        | 'browser.reload'
        | 'browser.stop';
    }
  >,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  const browser =
    action.type === 'browser.back'
      ? await service.back(browserId)
      : action.type === 'browser.forward'
        ? await service.forward(browserId)
        : action.type === 'browser.reload'
          ? await service.reload(browserId)
          : await service.stop(browserId);
  return ok({ browser } as unknown as AppAdvisorJson);
}

function projectBrowserAutomationResult(
  result: AppAdvisorActionResponse | BrowserPostDispatchUnknown,
): AppAdvisorActionResponse {
  return 'kind' in result
    ? ok(
        toAppAdvisorJson({
          ok: true,
          completed: false,
          receipt: result.receipt,
          ...('repeated' in result && result.repeated === true
            ? { repeated: true }
            : {}),
          ...('dialog' in result && result.dialog
            ? { dialog: result.dialog }
            : {}),
          ...('handledDialog' in result && result.handledDialog
            ? { handledDialog: result.handledDialog }
            : {}),
        }),
      )
    : result;
}

async function browserAutomationAction(
  action: Extract<
    ScopedAction,
    {
      type:
        | 'browser.click'
        | 'browser.fill'
        | 'browser.press'
        | 'browser.focus'
        | 'browser.wait_for'
        | 'browser.hover'
        | 'browser.scroll'
        | 'browser.drag'
        | 'browser.set_checked'
        | 'browser.select_option'
        | 'browser.type'
        | 'browser.upload_files'
        | 'browser.request_files'
        | 'browser.drop_files';
    }
  >,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse | BrowserPostDispatchUnknown> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const command = buildBrowserAutomationCommand(action);
  const service = getRequiredBrowserService();
  const approvalChat =
    action.type === 'browser.upload_files' ||
    action.type === 'browser.request_files' ||
    action.type === 'browser.drop_files'
      ? approvalChatOf(runtime)
      : undefined;
  const request = {
    browserId,
    command,
    ...(approvalChat ? { approvalChat } : {}),
  };
  const response = runtime.signal
    ? await service.automation(request, runtime.signal)
    : await service.automation(request);
  if ('kind' in response) return response;
  if (!response.ok) {
    return error(
      response.error?.code ?? 'execution_failed',
      response.error?.message ?? 'Browser automation failed.',
      response.error?.details,
    );
  }
  return ok(
    toAppAdvisorJson({
      browser:
        response.browser ??
        getScopedBrowserSnapshot(service, runtime, browserId),
      completed: response.completed ?? true,
      ...(response.handledDialog
        ? { handledDialog: response.handledDialog }
        : {}),
      ...(response.dialog ? { dialog: response.dialog } : {}),
      ...(response.receipt ? { receipt: response.receipt } : {}),
      ...(response.waitFor ? { waitFor: response.waitFor } : {}),
      ...(response.repeated ? { repeated: response.repeated } : {}),
    }),
  );
}

function dialogForActionResult(
  dialog: BrowserJavaScriptDialog | null,
): BrowserJavaScriptDialog | null {
  return dialog
    ? {
        ...dialog,
        message: dialog.message.slice(0, 10_000),
        ...(dialog.defaultPrompt !== undefined
          ? { defaultPrompt: dialog.defaultPrompt.slice(0, 10_000) }
          : {}),
      }
    : null;
}

async function browserGetDialogAction(
  action: Extract<ScopedAction, { type: 'browser.get_dialog' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  return ok(
    toAppAdvisorJson({
      browser: getScopedBrowserSnapshot(service, runtime, browserId),
      dialog: dialogForActionResult(service.getDialog(browserId)),
      fileChooser: service.getFileChooser(browserId),
      printRequest: service.getPrintRequest(browserId),
      auth: service.getAuthRequest(browserId),
    }),
  );
}

async function browserHandleDialogAction(
  action: Extract<ScopedAction, { type: 'browser.handle_dialog' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  const chooser = fileChooserDialogAnswer(action.dialogId, action.accept);
  if (chooser.kind === 'refuse')
    return error('invalid_target', chooser.error.message, {
      error: chooser.error,
    });
  if (chooser.kind === 'dismiss') {
    const answered = await service.answerFileChooser({
      browserId,
      chooserId: chooser.chooserId,
      answer: 'dismiss',
    });
    return answered.ok
      ? ok(
          toAppAdvisorJson({
            browser: getScopedBrowserSnapshot(service, runtime, browserId),
            handled: { fileChooserId: chooser.chooserId, accept: false },
          }),
        )
      : error('invalid_target', FILE_CHOOSER_NOT_PENDING);
  }
  const auth = authRequestDialogAnswer(action.dialogId, action.accept);
  if (auth.kind === 'refuse')
    return error('invalid_target', auth.error.message, { error: auth.error });
  if (auth.kind === 'cancel')
    return service.answerAuthRequest({
      browserId,
      authRequestId: auth.authRequestId,
      answer: 'cancel',
    }).ok
      ? ok(
          toAppAdvisorJson({
            browser: getScopedBrowserSnapshot(service, runtime, browserId),
            handled: { authRequestId: auth.authRequestId, accept: false },
          }),
        )
      : error('invalid_target', AUTH_REQUEST_NOT_PENDING);
  const print = printRequestDialogAnswer(action.dialogId, action.accept);
  if (print.kind === 'answer') {
    const answered = await service.answerPrintRequest({
      browserId,
      printRequestId: print.printRequestId,
      answer: print.answer,
    });
    if (answered.ok)
      return ok(
        toAppAdvisorJson({
          browser: getScopedBrowserSnapshot(service, runtime, browserId),
          handled: {
            printRequestId: print.printRequestId,
            accept: action.accept,
            ...(answered.transfer ? { transfer: answered.transfer } : {}),
          },
        }),
      );
    return answered.error?.code === 'not_found'
      ? error('invalid_target', PRINT_REQUEST_NOT_PENDING)
      : error(
          'execution_failed',
          answered.error?.message ?? "The PDF couldn't be saved.",
        );
  }
  try {
    const handled = await service.handleDialog({
      browserId,
      dialogId: action.dialogId,
      accept: action.accept,
      ...(action.promptText !== undefined
        ? { promptText: action.promptText }
        : {}),
    });
    return ok(
      toAppAdvisorJson({
        browser: getScopedBrowserSnapshot(service, runtime, browserId),
        handled: {
          ...handled,
          dialog: dialogForActionResult(handled.dialog),
        },
      }),
    );
  } catch (error_) {
    return error(
      'invalid_target',
      error_ instanceof Error ? error_.message : String(error_),
    );
  }
}

async function browserScreenshotAction(
  action: Extract<ScopedAction, { type: 'browser.screenshot' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  let screenshot: BrowserScreenshotResponse;
  try {
    screenshot = await service.screenshot({
      browserId,
      saveToAttachments: action.saveToAttachments ?? true,
    });
  } catch (failure) {
    if (failure instanceof BrowserScreenshotUnavailableError)
      return retryableError('execution_failed', failure.message);
    throw failure;
  }
  return {
    ...ok({
      browser: getScopedBrowserSnapshot(service, runtime, browserId),
      screenshot: screenshotForActionResult(screenshot),
    } as unknown as AppAdvisorJson),
    ...(screenshot.dataUrl ? { toolImageDataUrl: screenshot.dataUrl } : {}),
  };
}

async function browserInspectAction(
  action: Extract<ScopedAction, { type: 'browser.inspect' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  let element: BrowserElementSnapshot;
  try {
    element = await service.inspect({
      browserId,
      ref: action.ref,
      locator: action.locator,
      ...(action.frame === undefined ? {} : { frame: action.frame }),
      x: action.x,
      y: action.y,
    });
  } catch (failure) {
    return readTargetFailure(failure);
  }
  return ok({
    browser: getScopedBrowserSnapshot(service, runtime, browserId),
    element: elementForActionResult(element),
  } as unknown as AppAdvisorJson);
}

async function browserReadElementsAction(
  action: Extract<ScopedAction, { type: 'browser.read_elements' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  const fields = browserReadElementsRequestFields(action.fields);
  let readElements: BrowserReadElementsResponse;
  try {
    readElements = await service.readElements({
      browserId,
      locator: action.locator,
      ...(action.frame === undefined ? {} : { frame: action.frame }),
      ...(action.attributes === undefined
        ? {}
        : { attributes: action.attributes }),
      ...(fields === undefined ? {} : { fields }),
      offset: action.offset ?? 0,
      limit: clampLimit(
        action.limit,
        BROWSER_PAGE_READ_LIMITS.defaultItems,
        BROWSER_PAGE_READ_LIMITS.maxItems,
      ),
    });
  } catch (failure) {
    return readTargetFailure(failure);
  }
  return ok(toAppAdvisorJson({ readElements }));
}

async function browserInputSnapshotAction(
  action: Extract<ScopedAction, { type: 'browser.input_snapshot' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  let inputSnapshot: BrowserInputSnapshotResponse;
  try {
    inputSnapshot = await service.inputSnapshot({
      browserId,
      filter: {
        ...(action.frame === undefined ? {} : { frame: action.frame }),
        ...(action.inputType ? { inputType: action.inputType } : {}),
        ...(action.role ? { role: action.role } : {}),
        ...(action.name ? { name: action.name } : {}),
      },
      offset: action.offset ?? 0,
      limit: clampLimit(action.limit, 25, 100),
    });
  } catch (failure) {
    return readTargetFailure(failure);
  }
  return ok({ inputSnapshot } as unknown as AppAdvisorJson);
}

function readTargetFailure(failure: unknown): AppAdvisorActionResponse {
  const decoded = decodeBrowserReadTargetError(failure);
  if (!decoded) throw failure;
  const refusal = browserReadTargetFailure(decoded);
  return error(refusal.code, refusal.message, refusal.details);
}

async function browserConsoleAction(
  action: Extract<ScopedAction, { type: 'browser.get_console' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const limit = clampLimit(
    action.limit,
    BROWSER_ACTION_ROW_LIMIT,
    BROWSER_ACTION_ROW_LIMIT,
  );
  const service = getRequiredBrowserService();
  const entries = service
    .getConsole({ browserId, level: action.level, limit })
    .map(truncateBrowserConsoleEntry);
  return ok({
    browser: getScopedBrowserSnapshot(service, runtime, browserId),
    entries,
    returned: entries.length,
    limit,
  } as unknown as AppAdvisorJson);
}

async function browserNetworkAction(
  action: Extract<ScopedAction, { type: 'browser.get_network' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const limit = clampLimit(
    action.limit,
    BROWSER_ACTION_ROW_LIMIT,
    BROWSER_ACTION_ROW_LIMIT,
  );
  const service = getRequiredBrowserService();
  const entries = service
    .getNetwork({
      browserId,
      failed: action.failed,
      status: action.status,
      urlContains: action.urlContains,
      limit,
    })
    .map(truncateBrowserNetworkEntry);
  return ok({
    browser: getScopedBrowserSnapshot(service, runtime, browserId),
    entries,
    returned: entries.length,
    limit,
  } as unknown as AppAdvisorJson);
}

async function browserListTransfersAction(
  action: Extract<ScopedAction, { type: 'browser.list_transfers' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  const result = service.listTransfers({
    browserId,
    kind: action.kind,
    status: action.status,
    offset: action.offset ?? 0,
    limit: clampLimit(action.limit, 25, 100),
  });
  return ok(
    toAppAdvisorJson({
      browserId,
      ...result,
    }),
  );
}

async function browserCancelTransferAction(
  action: Extract<ScopedAction, { type: 'browser.cancel_transfer' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  const result = await service.cancelTransfer({
    browserId,
    transferId: action.transferId,
  });
  return ok(
    toAppAdvisorJson({
      browserId,
      ...result,
    }),
  );
}

function approvalChatOf(
  runtime: WorktreeActionRuntime,
): { projectId: string; worktreeId: string; chatId: string } | undefined {
  if (runtime.approvalChat) return runtime.approvalChat;
  return runtime.chatId
    ? {
        projectId: runtime.projectId,
        worktreeId: runtime.worktreeId,
        chatId: runtime.chatId,
      }
    : undefined;
}

async function browserSaveDownloadAction(
  action: Extract<ScopedAction, { type: 'browser.save_download' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  const result = await service.saveDownload(
    {
      browserId,
      downloadId: action.downloadId,
      path: action.path,
      ...(action.overwrite !== undefined
        ? { overwrite: action.overwrite }
        : {}),
      ...(action.timeoutMs !== undefined
        ? { timeoutMs: action.timeoutMs }
        : {}),
      ...(action.actionId !== undefined ? { actionId: action.actionId } : {}),
      ...(approvalChatOf(runtime)
        ? { approvalChat: approvalChatOf(runtime) }
        : {}),
    },
    runtime.signal ? { signal: runtime.signal } : {},
  );
  return ok(toAppAdvisorJson({ browserId, ...result }));
}

async function browserSavePdfAction(
  action: Extract<ScopedAction, { type: 'browser.save_pdf' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const result = await getRequiredBrowserService().savePdf({
    browserId,
    fileName: action.fileName,
    landscape: action.landscape,
    printBackground: action.printBackground,
    scale: action.scale,
    paperFormat: action.paperFormat,
    pageRanges: action.pageRanges,
    displayHeaderFooter: action.displayHeaderFooter,
    actionId: action.actionId,
    timeoutMs: action.timeoutMs,
  });
  return ok(toAppAdvisorJson({ browserId, ...result }));
}

async function browserRecordingAction(
  action: Extract<
    ScopedAction,
    { type: 'browser.start_recording' | 'browser.stop_recording' }
  >,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const browserId = await resolveBrowserId(action.browserId, runtime);
  if (!browserId) return browserNotFound();
  const service = getRequiredBrowserService();
  if (action.type === 'browser.start_recording') {
    const browser = await service.startRecording(browserId);
    return ok({ browser } as unknown as AppAdvisorJson);
  }
  const recording = await service.stopRecording(browserId);
  const browser = getScopedBrowserSnapshot(service, runtime, browserId);
  let attachmentPath: string | undefined;
  if (action.saveToAttachments) {
    if (!browser?.profile)
      throw new Error('The browser profile is unavailable.');
    attachmentPath = await service.saveRecordingArtifact(
      browserId,
      browser.profile.runtimeGeneration,
      recording.playwrightScript,
    );
  }
  return ok({
    browser,
    recording,
    ...(attachmentPath ? { attachmentPath } : {}),
  } as unknown as AppAdvisorJson);
}

function holdBackgroundExternalOpens(
  service: ReturnType<typeof getRequiredBrowserService>,
  browserId: string,
  runtime: WorktreeActionRuntime,
): void {
  const hold = backgroundExternalOpenHold(runtime);
  if (hold) service.holdExternalOpens(browserId, hold);
}

function backgroundExternalOpenHold(
  runtime: WorktreeActionRuntime,
): (() => boolean) | undefined {
  const mayOpenExternal = runtime.mayOpenExternal;
  return mayOpenExternal && !mayOpenExternal() ? mayOpenExternal : undefined;
}

async function browserOpenExternalAction(
  action: Extract<ScopedAction, { type: 'browser.open_external' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const service = getRequiredBrowserService();
  let url = action.url;
  let browser: BrowserSessionSnapshot | null = null;
  if (action.browserId || !url) {
    const browserId = await resolveBrowserId(action.browserId, runtime);
    if (!browserId) return browserNotFound();
    browser = getScopedBrowserSnapshot(service, runtime, browserId);
    url = url ?? browser?.url;
  }
  if (!url || isFileBrowserUrl(url) || !isSafeExternalBrowserUrl(url)) {
    return error('invalid_target', 'Enter an http or https URL.');
  }
  if (runtime.mayOpenExternal?.() === false)
    return backgroundTurnNeedsPersonResponse('');
  await service.openExternal(url);
  return ok({ browser, openedUrl: url } as unknown as AppAdvisorJson);
}

async function importTrackedPlanAction(
  action: Extract<ScopedAction, { type: 'tracked-plan.import' }>,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  if (isPairedComputerId(runtime.projectId))
    return { requestId: '', ok: false, error: PAIRED_TRACKED_PLAN_REFUSAL };
  if (!action.filePath.trim()) {
    return error('invalid_target', 'A non-empty filePath is required.');
  }
  const response = await importTrackedPlanFromPath({
    projectId: runtime.projectId,
    worktreeId: runtime.worktreeId,
    filePath: action.filePath,
    repoId: action.repoId,
    ...(runtime.planInitiationSource
      ? { initiationSource: runtime.planInitiationSource }
      : {}),
  });
  sendToWindow(runtime.getWindow(), IPC_CHANNELS.trackedPlansUpdated, {
    projectId: runtime.projectId,
    worktreeId: runtime.worktreeId,
    plan: response.plan,
  });
  return ok(importedPlanResult(response.plan, response.trackedPlanFilePath));
}

async function dispatchWorktreeScriptAction(
  action: WorktreeScriptAction,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const { listWorktreeScripts, runWorktreeScript } =
    await import('./worktree-script-actions');
  return action.type === 'worktree.list_scripts'
    ? listWorktreeScripts(runtime)
    : runWorktreeScript(action, runtime);
}

async function dispatchWorktreeActionInner(
  input: DispatchWorktreeActionInput,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const actionType = input.action.type;
  if (
    runtimeExecutionScope(runtime) === 'directory' &&
    WORKTREE_ONLY_ACTION_TYPES.has(input.action.type)
  ) {
    return error(
      'invalid_target',
      `${input.action.type} requires a git worktree and is not available in this project folder.`,
    );
  }
  if (input.action.type === 'pipeline.list') {
    const action = input.action;
    return withAgentPipelineTelemetry(
      { action: 'list', source: 'unknown' },
      () => listPipelines(action, runtime),
    );
  }
  if (input.action.type === 'pipeline.get') {
    const action = input.action;
    return withAgentPipelineTelemetry(
      { action: 'get', source: 'unknown', hasPipelineId: true },
      () => getPipeline(action, runtime),
    );
  }
  if (
    input.action.type === 'browser.profile.preview_clear' ||
    input.action.type === 'browser.profile.clear' ||
    input.action.type === 'browser.profile.job_get' ||
    input.action.type === 'browser.profile.job_cancel' ||
    input.action.type === 'browser.profile.list' ||
    input.action.type === 'browser.profile.get' ||
    input.action.type === 'browser.profile.switch'
  )
    return dispatchScopedBrowserAction(input, runtime);
  if (isAgentResourceAction(input.action)) {
    return dispatchAgentResourceAction(input.action, runtime);
  }
  switch (input.action.type) {
    case 'sidebar.item_groups.list':
    case 'sidebar.item_groups.list_items':
    case 'sidebar.item_groups.set_item':
    case 'sidebar.item_groups.update': {
      const { dispatchSidebarItemGroupAction } =
        await import('./sidebar-item-group-actions');
      return dispatchSidebarItemGroupAction(input.action, runtime);
    }
    case 'sharing.open_dialog':
      return openShareDialog(input.action, runtime);
    case 'pipeline.execution_list':
    case 'pipeline.execution_list_for_worktree':
      return listExecutions(input.action, runtime);
    case 'pipeline.execution_get':
      return getExecution(input.action, runtime);
    case 'pipeline.execution_cancel':
      return cancelExecution(input.action, runtime);
    case 'pipeline.execution_resume':
      return resumeExecution(input.action, runtime);
    case 'pipeline.execution_retry_matrix_job':
      return retryMatrixJob(input.action, runtime);
    case 'pipeline.execution_cancel_matrix_variant':
      return cancelMatrixVariant(input.action, runtime);
    case 'pipeline.execution_retry':
      return retryExecution(input.action, runtime);
    case 'pipeline.execution_chain':
      return chainExecution(input.action, runtime);
    case 'worktree.get_settings':
      return getWorktreeSettings(runtime);
    case 'worktree.list_scripts':
    case 'worktree.run_script':
      return dispatchWorktreeScriptAction(input.action, runtime);
    case 'tracked-plan.import':
      return importTrackedPlanAction(input.action, runtime);
    case 'hook.pause':
    case 'hook.resume':
      return setHookPaused(input.action, runtime);
    case 'browser.list':
      return browserList(runtime);
    case 'browser.open':
      return browserOpen(input.action, runtime);
    case 'browser.navigate':
      return browserNavigate(input.action, runtime);
    case 'browser.back':
    case 'browser.forward':
    case 'browser.reload':
    case 'browser.stop':
      return browserSimpleNavigation(input.action, runtime);
    case 'browser.get_dialog':
      return browserGetDialogAction(input.action, runtime);
    case 'browser.handle_dialog':
      return browserHandleDialogAction(input.action, runtime);
    case 'browser.click':
    case 'browser.fill':
    case 'browser.set_checked':
    case 'browser.select_option':
    case 'browser.type':
    case 'browser.upload_files':
    case 'browser.request_files':
    case 'browser.drop_files':
    case 'browser.press':
    case 'browser.hover':
    case 'browser.scroll':
    case 'browser.drag':
    case 'browser.focus':
    case 'browser.wait_for':
      return projectBrowserAutomationResult(
        await browserAutomationAction(input.action, runtime),
      );
    case 'browser.screenshot':
      return browserScreenshotAction(input.action, runtime);
    case 'browser.input_snapshot':
      return browserInputSnapshotAction(input.action, runtime);
    case 'browser.inspect':
      return browserInspectAction(input.action, runtime);
    case 'browser.read_elements':
      return browserReadElementsAction(input.action, runtime);
    case 'browser.get_console':
      return browserConsoleAction(input.action, runtime);
    case 'browser.get_network':
      return browserNetworkAction(input.action, runtime);
    case 'browser.list_transfers':
      return browserListTransfersAction(input.action, runtime);
    case 'browser.cancel_transfer':
      return browserCancelTransferAction(input.action, runtime);
    case 'browser.save_download':
      return browserSaveDownloadAction(input.action, runtime);
    case 'browser.save_pdf':
      return browserSavePdfAction(input.action, runtime);
    case 'browser.start_recording':
    case 'browser.stop_recording':
      return browserRecordingAction(input.action, runtime);
    case 'browser.open_external':
      return browserOpenExternalAction(input.action, runtime);
  }
  return error(
    'unsupported_action',
    `${actionType} is defined by the transport contract but its backend handler is unavailable.`,
  );
}

async function resolveAgentProfileSelection(
  selection: AgentBrowserProfileSelection,
): Promise<BrowserProfileSelection> {
  return getBrowserProfileService().resolveAgentSelection(selection);
}

async function runTargetedBrowserAction(
  input: DispatchWorktreeActionInput,
  action: ScopedAction,
  runtime: WorktreeActionRuntime,
  browserId: string,
  reopen = true,
): Promise<AppAdvisorActionResponse> {
  const service = getRequiredBrowserService();
  const result = await service.withRuntimeTarget(
    {
      browserId,
      expectedRuntimeGeneration:
        'expectedRuntimeGeneration' in action
          ? action.expectedRuntimeGeneration
          : undefined,
    },
    async () => {
      const live = service.hasLiveBrowser(browserId);
      if (!live && !reopen) return browserNotFound();
      if (action.type !== 'browser.open' && !live)
        await service.create(
          {
            projectId: runtime.projectId,
            worktreeId: runtime.worktreeId,
            browserId,
          },
          'user',
          undefined,
          backgroundExternalOpenHold(runtime),
        );
      holdBackgroundExternalOpens(service, browserId, runtime);
      if (
        action.type === 'browser.click' ||
        action.type === 'browser.fill' ||
        action.type === 'browser.set_checked' ||
        action.type === 'browser.select_option' ||
        action.type === 'browser.type' ||
        action.type === 'browser.upload_files' ||
        action.type === 'browser.request_files' ||
        action.type === 'browser.drop_files' ||
        action.type === 'browser.press' ||
        action.type === 'browser.hover' ||
        action.type === 'browser.scroll' ||
        action.type === 'browser.drag' ||
        action.type === 'browser.focus' ||
        action.type === 'browser.wait_for'
      )
        return browserAutomationAction(action, {
          ...runtime,
          browserTargetId: browserId,
        });
      return dispatchWorktreeActionInner(input, {
        ...runtime,
        browserTargetId: browserId,
      });
    },
    {
      dialog:
        action.type === 'browser.get_dialog' ||
        action.type === 'browser.handle_dialog',
      rehydrate: true,
    },
  );
  return projectBrowserAutomationResult(result);
}

export async function dispatchWorkflowBrowserAction(
  action: BrowserDispatchAction,
  runtime: WorktreeActionRuntime,
  browserId: string,
): Promise<AppAdvisorActionResponse> {
  runtime.signal?.throwIfAborted();
  if (getRequiredBrowserService().workflowTabSnapshot(browserId) === null)
    return browserNotFound();
  try {
    return await runTargetedBrowserAction(
      { action },
      action,
      runtime,
      browserId,
      false,
    );
  } catch (cause) {
    if (cause instanceof BrowserProfileError)
      return error(cause.code, cause.message);
    throw cause;
  }
}

export async function dispatchScopedBrowserAction(
  input: DispatchWorktreeActionInput,
  runtime: WorktreeActionRuntime,
  signal?: AbortSignal,
): Promise<AppAdvisorActionResponse> {
  signal?.throwIfAborted();
  const unavailable = rejectUnavailableWorktreeAction(
    input.action.type,
    runtime,
  );
  if (unavailable) return unavailable;
  if (isRemotePreviewBrowserScope(runtime.projectId))
    return error('not_found', AGENTS_REFUSED_PREVIEW);
  if (crossesBotBrowserBoundary(runtime))
    return error('not_found', BOT_BROWSER_BELONGS_TO_BOT);
  const turnChat = turnChatOf(runtime);
  const turnOrigin = input.action.type.startsWith('browser.profile.')
    ? 'local'
    : await readTurnOrigin(turnChat, signal);
  if (turnOrigin !== 'local') {
    signal?.throwIfAborted();
    return error(
      'surface_unavailable',
      turnOrigin === 'unknown'
        ? "Browser can't be used right now. Try again in a moment."
        : REMOTE_BROWSER_REFUSED,
    );
  }
  const scopedRuntime = signal ? { ...runtime, signal } : runtime;
  const action = input.action;
  const service = getRequiredBrowserService();
  try {
    if (
      action.type === 'browser.profile.preview_clear' ||
      action.type === 'browser.profile.clear' ||
      action.type === 'browser.profile.job_get' ||
      action.type === 'browser.profile.job_cancel'
    ) {
      const slot = await getBrowserProfileService().taskContext(
        runtime.projectId,
        runtime.worktreeId,
      );
      const actor = {
        kind: 'agent' as const,
        taskScope: slot.scope,
        taskIncarnationId: slot.incarnationId,
      };
      const data = service.profileData;
      await data.ensureReady();
      signal?.throwIfAborted();
      if (action.type === 'browser.profile.preview_clear')
        return ok(
          toAppAdvisorJson(
            await data.maintenance.preview(
              actor,
              action.profileId,
              action.storageGeneration,
              action.metadataRevision,
              action.operation,
            ),
          ),
        );
      if (action.type === 'browser.profile.clear') {
        const job = await data.maintenance.commit(
          actor,
          action.operationId,
          action.token,
        );
        if (signal?.aborted) {
          await data.jobs.cancel(job.jobId, actor);
          service.downloads.cancelJob(job.jobId);
          signal.throwIfAborted();
        }
        return ok(toAppAdvisorJson(job));
      }
      if (action.type === 'browser.profile.job_get')
        return ok(toAppAdvisorJson(await data.jobs.get(action.jobId, actor)));
      const job = await data.jobs.cancel(action.jobId, actor);
      service.downloads.cancelJob(job.jobId);
      return ok(toAppAdvisorJson(job));
    }
    if (
      action.type === 'browser.profile.list' ||
      action.type === 'browser.profile.get'
    ) {
      const authority = getBrowserProfileService();
      const slot = await authority.taskContext(
        runtime.projectId,
        runtime.worktreeId,
      );
      let botTabUnreadable = false;
      const botTab = await authority
        .botTabProfile(runtime.projectId, runtime.worktreeId)
        .catch((error: unknown) => {
          logMainProcessWarn(
            '[browser-profiles] Could not read the Bot browser profile for an agent',
            error,
          );
          botTabUnreadable = true;
          return null;
        });
      signal?.throwIfAborted();
      if (action.type === 'browser.profile.list') {
        const page = await authority.listProfiles(
          action.offset,
          slot.scope,
          botTab?.botOwn === true ? botTab.profileId : undefined,
        );
        return ok(
          toAppAdvisorJson(
            botTab !== null
              ? { ...page, botProfileId: botTab.profileId }
              : botTabUnreadable
                ? { ...page, botProfileUnreadable: true }
                : page,
          ),
        );
      }
      const profile = await authority.repository.get(action.profileId);
      if (
        !(botTab?.botOwn === true && profile.profileId === botTab.profileId) &&
        profile.owner.kind === 'task' &&
        (profile.owner.taskIncarnationId !== slot.incarnationId ||
          browserTaskScopeTuple(profile.owner.taskScope) !==
            browserTaskScopeTuple(slot.scope))
      )
        throw new BrowserProfileError(
          'scope_unresolved',
          'This profile belongs to another task.',
        );
      return ok(toAppAdvisorJson({ profile }));
    }
    await service.loadWorktreeState(runtime.projectId, runtime.worktreeId);
    signal?.throwIfAborted();
    if (
      action.type === 'browser.list' ||
      (action.type === 'browser.open' && !action.browserId) ||
      (action.type === 'browser.open_external' &&
        action.url &&
        !action.browserId)
    )
      return await dispatchWorktreeActionInner(input, scopedRuntime);
    const browserId =
      ('browserId' in action ? action.browserId : undefined) ??
      service.resolveActiveBrowserId(runtime.projectId, runtime.worktreeId);
    if (!browserId) return browserNotFound();
    const snapshot = service
      .listWorktreeBrowsers(runtime.projectId, runtime.worktreeId)
      .find((value) => value.id === browserId);
    if (!snapshot) return browserNotFound();
    if (action.type === 'browser.profile.switch') {
      if (action.selection.kind === 'bot' && !isBotProjectId(runtime.projectId))
        return error(
          'invalid_payload',
          'Only a Bot\'s chats have a Bot browser profile. Use {kind: "task"} or {kind: "named", profileId}.',
        );
      const result = await service.switchProfile(
        action,
        'agent',
        signal,
        backgroundExternalOpenHold(runtime),
      );
      if (result.status === 'complete' && action.mode === 'new-tab') {
        sendToWindow(runtime.getWindow(), IPC_CHANNELS.browserEvent, {
          type: 'open-requested',
          browserId: result.browser.id,
          snapshot: result.browser,
          originChatTabId: runtime.chatId,
          createdNewSession: true,
        } satisfies BrowserEvent);
      }
      return ok(toAppAdvisorJson(result));
    }
    return await runTargetedBrowserAction(
      input,
      action,
      scopedRuntime,
      snapshot.id,
    );
  } catch (cause) {
    if (cause instanceof BrowserProfileError)
      return error(cause.code, cause.message);
    throw cause;
  }
}

export async function dispatchWorktreeAction(
  input: DispatchWorktreeActionInput,
  runtime: WorktreeActionRuntime,
): Promise<AppAdvisorActionResponse> {
  const unavailable = rejectUnavailableWorktreeAction(
    input.action.type,
    runtime,
  );
  if (unavailable) return unavailable;
  const actionWindow = input.action.type.startsWith('browser.')
    ? runtime.getWindow()
    : null;
  const browserService = input.action.type.startsWith('browser.')
    ? getBrowserService()
    : null;
  const userInteractionGeneration =
    browserService?.getUserInteractionGeneration?.() ?? 0;
  const shouldRestoreRendererFocus =
    actionWindow !== null &&
    !actionWindow.isDestroyed() &&
    typeof actionWindow.webContents.isFocused === 'function' &&
    actionWindow.webContents.isFocused();
  try {
    return await (input.action.type.startsWith('browser.')
      ? dispatchScopedBrowserAction(input, runtime)
      : dispatchWorktreeActionInner(input, runtime));
  } finally {
    if (
      shouldRestoreRendererFocus &&
      userInteractionGeneration ===
        (browserService?.getUserInteractionGeneration?.() ?? 0) &&
      actionWindow !== null &&
      !actionWindow.isDestroyed() &&
      actionWindow.isFocused() &&
      !actionWindow.webContents.isFocused()
    ) {
      actionWindow.webContents.focus();
    }
  }
}
