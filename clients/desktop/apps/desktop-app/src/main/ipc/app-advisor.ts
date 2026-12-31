import { isReplayableAppAdvisorResponse } from '@canopy/desktop-shared/lib/app-advisor-replay';
import { isSidebarItemGroupId } from '@canopy/protocol/sidebar';
import type { BrowserWindow, WebContents } from 'electron';
import { randomUUID, createHash } from 'node:crypto';
import { validateQuestionControlAnswers } from '@canopy/protocol/remote-control/shell';
import { notifyBotWorkWritten } from '../bots/registry-change-events';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readNewBotSetupRequest } from '../bots/new-bot-setup-request';
import { BRAND } from '@canopy/brand/current';
import {
  APP_ADVISOR_WORKTREE_ID,
  IPC_CHANNELS,
  type AppNavigationRequest,
  type AppAdvisorWorkflowDraftRequest,
  type NewBotSetupRequest,
  type AgentArtifactNavigationResponse,
  type AppAdvisorAction,
  type AppAdvisorBrowserAction,
  type AppAdvisorClaudeMdLoadResponse,
  type AppAdvisorClaudeMdSaveRequest,
  type AppAdvisorClaudeMdSaveResponse,
  type AppAdvisorRendererToolCancellation,
  type AppAdvisorRendererToolRequest,
  type AppAdvisorRendererToolResponse,
  type AppAdvisorSettingsLoadResponse,
  type AppAdvisorSettingsPatchRequest,
  type AppAdvisorSettingsPatchResponse,
  type AppAdvisorSettingsSaveRequest,
  type AppAdvisorSettingsSaveResponse,
  type AppAdvisorSettingsViewResponse,
  type AppAdvisorUiStateEnvelope,
  type AppAdvisorWindowOpenRequest,
  type AppAdvisorWindowBatchRemovalDialog,
  type AppAdvisorDockResult,
  type AppAdvisorWindowCloseResult,
  type AppAdvisorWindowState,
  type AppAdvisorWindowUiState,
  type OpenTurnFileRequest,
  type ShowFilesRendererResult,
  type TaskCreator,
  getAppAdvisorRendererToolRequestOriginChatId,
  getRendererToolRequestScopeKey,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  isBotId,
  isBotProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  normalizeAgentArtifactNavigationError,
  normalizeAppNavigationRequest,
} from '@canopy/desktop-shared/lib/agent-artifacts';
import { OPENCODE_CONNECTION_TIMEOUT_MS } from '@canopy/desktop-shared/types/opencode-connection';
import { ASK_USER_TIMEOUT_MS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import {
  BROWSER_TYPING_BUDGET_MAX_MS,
  browserTypingBudgetMs,
} from '@canopy/agent-actions/families/browser/typing-budget';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/desktop-shared/lib/archive-retention';
import { cancelBrowserAutomation } from '../browser/automation-cancellation';
import {
  focusWindow,
  presentWhenForegroundAllowed,
} from '../lib/main-window-focus';
import { openExternalGuarded } from '../lib/open-external';
import { sendToWindowDetailed } from '../lib/window-send';
import { sendToWebContents } from '../lib/web-contents-send';
import {
  validateAgentModelId,
  validateId,
  validateOptionalRepoId,
} from '../lib/validation';
import { validatePipelineRuntimeIdentifier } from '@canopy/execution-engine/pipelines/normalize-pipeline';
import {
  isAppAdvisorBrowserAction,
  targetsAppAdvisorSurface,
} from '@canopy/desktop-shared/remote-control/surfaces';
import { registerIpcHandler } from './register';
import {
  appAdvisorDockOnlyCloseRefusal,
  isAppAdvisorDockOnlyClose,
} from '../app-advisor/floating-layout';
import {
  clearLatestAppAdvisorWindowSelection,
  getLatestAppAdvisorWindowUiState,
  setLatestAppAdvisorWindowUiState,
} from '../app-advisor/window-ui-state';
import { isRecord } from '../lib/type-guards';
import { creatingBot } from '../lib/creating-bot';
import { holdRelayedLinkPrompt } from '../app-advisor/held-link-prompt';
import {
  endRelayedMerge,
  noteRelayedMerge,
} from '../app-advisor/relayed-merges';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import type {
  InterfaceToolOutcome,
  InterfaceToolPayload,
} from '@canopy/core-runtime/node/client';
import {
  getSessionInterfaceToolRegistry,
  interfaceToolAudienceOf,
} from '@canopy/desktop-shared/node/agent/interface-tool-binding';

export { getLatestAppAdvisorWindowUiState } from '../app-advisor/window-ui-state';

const TOOL_REQUEST_TIMEOUT_MS = 30_000;
const ASK_USER_REQUEST_TIMEOUT_MS = ASK_USER_TIMEOUT_MS;
const BROWSER_ACTION_TIMEOUT_DEFAULT_MS = 5_000;
const BROWSER_WAIT_FOR_TIMEOUT_DEFAULT_MS = 10_000;
const BROWSER_ACTION_TIMEOUT_MAX_MS = 60_000;
const BROWSER_WAIT_FOR_TIMEOUT_MAX_MS = 120_000;
const BROWSER_BRIDGE_TIMEOUT_PADDING_MS = 15_000;
const COMPLETED_RESPONSE_CACHE_LIMIT = 100;

export type ResumeBotWork = () => Promise<(() => Promise<void>) | null>;

type PendingRequest = {
  resumeWork?: ResumeBotWork;
  answering?: boolean;
  request: AppAdvisorRendererToolRequest;
  resolve: (response: AppAdvisorRendererToolResponse) => void;
  timer: ReturnType<typeof setTimeout> | null;
  target: BrowserWindow | null;
  surfaces: AppAdvisorRendererToolSurfaces;
  routeKey: string | null;
};

export interface RemoteAppAdvisorWindowHost extends AppAdvisorRendererToolSurfaces {
  readonly routeKey: string;
  focusMainWindow: () => Promise<void>;
  closeAppAdvisorWindow: () => Promise<AppAdvisorWindowState>;
  toggleAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  getAppAdvisorWindowState: () => AppAdvisorWindowState;
  markAppAdvisorWindowRendererReady: () => AppAdvisorWindowState;
  reportAppAdvisorWindowUiState: (state: AppAdvisorWindowUiState) => void;
}

let remoteWindowHostForSender:
  | ((sender: WebContents) => RemoteAppAdvisorWindowHost | null)
  | null = null;
let rendererToolRouter:
  | ((
      request: AppAdvisorRendererToolRequest,
    ) => RemoteAppAdvisorWindowHost | null)
  | null = null;

export function setRemoteAppAdvisorWindowHostResolver(
  resolver: ((sender: WebContents) => RemoteAppAdvisorWindowHost | null) | null,
): void {
  remoteWindowHostForSender = resolver;
}

export function setRendererToolSurfaceRouter(
  router:
    | ((
        request: AppAdvisorRendererToolRequest,
      ) => RemoteAppAdvisorWindowHost | null)
    | null,
): void {
  rendererToolRouter = router;
}

export function routeRendererToolRequest(
  request: AppAdvisorRendererToolRequest,
): RemoteAppAdvisorWindowHost | null {
  return rendererToolRouter?.(request) ?? null;
}

function isRendererToolResponse(
  reply: InterfaceToolPayload,
): reply is InterfaceToolPayload & AppAdvisorRendererToolResponse {
  const { error } = reply;
  return (
    typeof reply.requestId === 'string' &&
    typeof reply.ok === 'boolean' &&
    (error === undefined ||
      (typeof error === 'object' && error !== null && !Array.isArray(error)))
  );
}

export function interfaceToolOutcomeToRendererResponse(
  outcome: InterfaceToolOutcome,
  request: AppAdvisorRendererToolRequest,
): AppAdvisorRendererToolResponse {
  const invalid: AppAdvisorRendererToolResponse = {
    requestId: request.requestId,
    ok: false,
    error: {
      code: 'execution_failed',
      message: 'The window returned an invalid result.',
      retryable: false,
    },
  };
  if (outcome.ok)
    return isRendererToolResponse(outcome.reply)
      ? { ...outcome.reply, requestId: request.requestId }
      : invalid;
  switch (outcome.error.kind) {
    case 'capability_unavailable':
    case 'unavailable':
    case 'resource_exhausted':
      return surfaceUnavailableResponse(request);
    case 'deadline_exceeded':
      return timeoutResponse(request.requestId);
    case 'cancelled':
      return cancelledResponse(request.requestId);
    default:
      return invalid;
  }
}

let interfaceToolReplyHandler:
  | ((
      senderWebContentsId: number,
      response: unknown,
    ) => 'claimed' | 'not_claimed')
  | null = null;
export function setInterfaceToolReplyHandler(
  handler: typeof interfaceToolReplyHandler,
): void {
  interfaceToolReplyHandler = handler;
}
export function sendInterfaceToolRequest(
  webContents: WebContents,
  request: AppAdvisorRendererToolRequest,
): boolean {
  if (webContents.isDestroyed()) return false;
  sendToWebContents(webContents, IPC_CHANNELS.appAdvisorToolRequest, request);
  return true;
}
export function sendInterfaceToolCancellation(
  webContents: WebContents,
  cancellation: AppAdvisorRendererToolCancellation,
): boolean {
  if (webContents.isDestroyed()) return false;
  sendToWebContents(
    webContents,
    IPC_CHANNELS.appAdvisorToolRequestCancelled,
    cancellation,
  );
  return true;
}

type TimedOutRequest = {
  waiters: Set<(response: AppAdvisorRendererToolResponse) => void>;
  release: () => void;
  workflowTabCreation: boolean;
  onLateResponse?: (response: AppAdvisorRendererToolResponse) => Promise<void>;
  senderId?: number;
  request?: AppAdvisorRendererToolRequest;
};

const TIMED_OUT_FENCE_MS = 10 * 60_000;
const CREATE_ONLY_CANCEL_WAIT_MS = 2_000;

const pending = new Map<string, PendingRequest>();
const timedOut = new Map<string, TimedOutRequest>();
const completed = new Map<string, AppAdvisorRendererToolResponse>();
const verifiedWorkflowTabReplies = new Map<
  string,
  AppAdvisorRendererToolResponse
>();

export function readCompletedAppAdvisorRendererTool(
  requestId: string,
  originChatId: string,
): AppAdvisorRendererToolResponse | undefined {
  const key = getRendererToolRequestScopeKey(requestId, originChatId);
  return verifiedWorkflowTabReplies.get(key);
}

function isWorkflowTabCreation(
  request: AppAdvisorRendererToolRequest | undefined,
): boolean {
  return (
    request?.kind === 'dispatch_action' &&
    request.action.type === 'pipeline-assistant-chat.create_tab'
  );
}

function requestKey(request: AppAdvisorRendererToolRequest): string {
  return getRendererToolRequestScopeKey(
    request.requestId,
    getAppAdvisorRendererToolRequestOriginChatId(request),
  );
}

function responseKey(response: AppAdvisorRendererToolResponse): string {
  return getRendererToolRequestScopeKey(
    response.requestId,
    response.originChatId,
  );
}

function relayedRequest(
  reference: unknown,
  senderId: number,
): AppAdvisorRendererToolRequest | undefined {
  if (
    !isRecord(reference) ||
    typeof reference.requestId !== 'string' ||
    typeof reference.originChatId !== 'string'
  )
    return undefined;
  const key = getRendererToolRequestScopeKey(
    reference.requestId,
    reference.originChatId,
  );
  const active = pending.get(key);
  const fence = active ? undefined : timedOut.get(key);
  const request = active ? active.request : fence?.request;
  const target = active?.target;
  const deliveredTo = active
    ? target && !target.isDestroyed()
      ? target.webContents.id
      : undefined
    : fence?.senderId;
  return deliveredTo === senderId ? request : undefined;
}

export function relayedActionIsBackground(
  reference: unknown,
  senderId: number,
): boolean {
  const request = relayedRequest(reference, senderId);
  return (
    request?.kind === 'dispatch_action' && request.presentation === 'background'
  );
}

const BOT_ATTRIBUTED_RELAY_ACTIONS: ReadonlySet<string> = new Set([
  'worktree.create_from_link',
  'worktree.create_from',
]);
const creatorClaimedRelays = new WeakSet<AppAdvisorRendererToolRequest>();

export function relayedActionCreator(
  reference: unknown,
  senderId: number,
): { createdBy: TaskCreator; botHoldable: true } | undefined {
  const request = relayedRequest(reference, senderId);
  if (
    request?.kind !== 'dispatch_action' ||
    !BOT_ATTRIBUTED_RELAY_ACTIONS.has(request.action.type) ||
    creatorClaimedRelays.has(request)
  )
    return undefined;
  creatorClaimedRelays.add(request);
  const createdBy = creatingBot(request.originProjectId);
  if (!createdBy) return undefined;
  return { createdBy, botHoldable: true };
}

let latestUiState: AppAdvisorUiStateEnvelope | null = null;

export interface AppAdvisorWorkspaceOperations {
  settingsLoad(): Promise<AppAdvisorSettingsLoadResponse>;
  settingsSave(
    settings: AppAdvisorSettingsSaveRequest,
  ): Promise<AppAdvisorSettingsSaveResponse>;
  loadClaudeMd(): Promise<AppAdvisorClaudeMdLoadResponse>;
  saveClaudeMd(
    request: AppAdvisorClaudeMdSaveRequest,
  ): Promise<AppAdvisorClaudeMdSaveResponse>;
}

export interface AppAdvisorRendererToolSurfaces {
  getMainWindow: () => BrowserWindow | null;
  getAppAdvisorWindow: () => BrowserWindow | null;
  openAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  ensureAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
}

export interface AppAdvisorWindowAccessors extends AppAdvisorRendererToolSurfaces {
  openAppAdvisorWorkflowDraft: (
    sender: WebContents,
    botId: BotId,
  ) => Promise<void>;
  openNewBotSetup: (
    sender: WebContents,
    request: NewBotSetupRequest,
  ) => Promise<void>;
  closeAppAdvisorWindow: (
    options?: unknown,
  ) => Promise<AppAdvisorWindowCloseResult>;
  toggleAppAdvisorWindow: (
    request?: AppAdvisorWindowOpenRequest,
  ) => Promise<AppAdvisorWindowState>;
  getAppAdvisorWindowState: () => AppAdvisorWindowState;
  markAppAdvisorWindowRendererReady: (
    sender?: WebContents,
  ) => AppAdvisorWindowState;
  setAppAdvisorFloatingSize: (size: unknown) => AppAdvisorWindowState;
  setAppAdvisorDock: (
    sender: WebContents,
    request: unknown,
  ) => Promise<AppAdvisorDockResult>;
  openAgentArtifact?: (
    request: AppNavigationRequest,
  ) => Promise<AgentArtifactNavigationResponse>;
}

type InAppArtifactNavigationRequest = Exclude<
  AppNavigationRequest,
  { kind: 'github_workflow_run' | 'external_url' }
>;

function artifactNavigationActions(
  request: InAppArtifactNavigationRequest,
): readonly AppAdvisorAction[] {
  if (request.kind === 'worktree_chat') {
    if (request.chatId !== undefined) {
      return [
        {
          type: 'navigation.open_chat_turn',
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        },
      ];
    }
    return [
      { type: 'navigation.go_to_page', page: 'main' },
      {
        type: 'worktree.select',
        projectId: request.projectId,
        worktreeId: request.worktreeId,
      },
    ];
  }
  return [artifactNavigationAction(request)];
}

function artifactNavigationAction(
  request: Exclude<InAppArtifactNavigationRequest, { kind: 'worktree_chat' }>,
): AppAdvisorAction {
  switch (request.kind) {
    case 'pipeline_editor':
      return {
        type: 'pipeline.open_editor',
        pipelineId: request.pipelineId,
        ...(request.projectId ? { projectId: request.projectId } : {}),
        ...(request.worktreeId ? { worktreeId: request.worktreeId } : {}),
        ...(request.repoId ? { repoId: request.repoId } : {}),
        ...(request.sharedRemoteId
          ? { sharedRemoteId: request.sharedRemoteId }
          : {}),
      };
    case 'pipeline_execution':
      return {
        type: 'pipeline.open_run',
        executionId: request.executionId,
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        ...(request.jobId ? { jobId: request.jobId } : {}),
      };
    case 'installed_skill':
      return {
        type: 'skills.open_viewer',
        sourceId: request.sourceId,
        skillName: request.skillName,
        ...(request.filePath ? { filePath: request.filePath } : {}),
      };
    case 'shared_skill':
      return { type: 'skills.open_shared_viewer', skillId: request.skillId };
    case 'automation_editor':
      return {
        type: 'automation.open_editor',
        id: request.activityId,
        ...(request.section ? { section: request.section } : {}),
        ...(request.runId ? { runId: request.runId } : {}),
      };
    case 'agent_editor':
    case 'shared_agent':
      return {
        type: 'agents.open_editor',
        agentId: request.agentId,
        source: request.kind === 'agent_editor' ? 'local' : 'shared',
      };
    case 'capability_entry':
      return { type: 'capabilities.open_entry', entry: request.entry };
    case 'bot_decision':
      return {
        type: 'navigation.go_to_page',
        page: 'decisions',
        decisionId: request.decisionId,
      };
  }
}

function validateArtifactNavigationIds(request: AppNavigationRequest): void {
  switch (request.kind) {
    case 'pipeline_editor':
      if (request.source !== 'project' && request.source !== 'shared') {
        validateId(request.pipelineId, 'pipeline id');
      }
      if (request.projectId) validateId(request.projectId, 'project id');
      if (request.worktreeId) validateId(request.worktreeId, 'worktree id');
      validateOptionalRepoId(request.repoId, 'repository id');
      if (request.sharedRemoteId) {
        validateId(request.sharedRemoteId, 'shared pipeline id');
      }
      return;
    case 'pipeline_execution':
      validateId(request.executionId, 'execution id');
      validateId(request.projectId, 'project id');
      validateId(request.worktreeId, 'worktree id');
      if (request.jobId !== undefined) {
        validatePipelineRuntimeIdentifier(request.jobId, 'job id');
      }
      return;
    case 'worktree_chat':
      validateId(request.projectId, 'project id');
      validateId(request.worktreeId, 'worktree id');
      if (request.chatId !== undefined) validateId(request.chatId, 'chat id');
      return;
    case 'agent_editor':
      validateAgentModelId(request.agentId, 'agent id');
      return;
    case 'shared_agent':
      validateId(request.agentId, 'shared agent id');
      return;
    case 'capability_entry':
    case 'external_url':
      return;
    case 'shared_skill':
      validateId(request.skillId, 'shared skill id');
      return;
    case 'automation_editor':
      validateId(request.activityId, 'activity id');
      return;
    case 'installed_skill':
      return;
    case 'github_workflow_run':
      return;
    case 'bot_decision':
      validateId(request.decisionId, 'decision id');
      return;
  }
}

function focusMainWindow(window: BrowserWindow | null): void {
  if (!window || window.isDestroyed()) return;
  presentWhenForegroundAllowed(window, (): void => {
    focusWindow(window, { moveTop: true, countsAsUserActivation: false });
  });
}

async function openAgentArtifactInMainWindow(
  request: AppNavigationRequest,
  accessors: AppAdvisorWindowAccessors,
  remote: RemoteAppAdvisorWindowHost | null = null,
): Promise<AgentArtifactNavigationResponse> {
  if (request.kind === 'external_url') {
    await openExternalGuarded(request.url);
    return { ok: true };
  }
  if (request.kind === 'github_workflow_run') {
    if (remote) {
      return {
        ok: false,
        error: {
          code: 'navigation_failed',
          message: 'Open the workflow run from this window again.',
          retryable: true,
        },
      };
    }
    await openExternalGuarded(request.htmlUrl);
    return { ok: true };
  }
  if (remote) void remote.focusMainWindow().catch(() => undefined);
  else focusMainWindow(accessors.getMainWindow());
  for (const action of artifactNavigationActions(request)) {
    const response = await requestAppAdvisorRendererTool(
      {
        kind: 'dispatch_action',
        requestId: randomUUID(),
        action,
        originWorktreeId: APP_ADVISOR_WORKTREE_ID,
      },
      remote ?? accessors,
      { followChatDriver: false },
    );
    if (!response.ok) {
      return {
        ok: false,
        error: normalizeAgentArtifactNavigationError(response.error),
      };
    }
  }
  return { ok: true };
}

const questionViews = new Map<number, RemoteAppAdvisorWindowHost>();

function publishQuestionToControllers(
  request: AppAdvisorRendererToolRequest,
  settled: boolean,
  originalRouteKey: string | null,
): void {
  if (request.kind !== 'ask_user_question' || !request.chatId) return;
  if (request.question.id?.startsWith('work:')) notifyBotWorkWritten();
  const windows = new Set<BrowserWindow>();
  for (const view of questionViews.values()) {
    if (view.routeKey === originalRouteKey) continue;
    const window = view.getAppAdvisorWindow();
    if (window && !windows.has(window)) {
      windows.add(window);
      if (settled) {
        sendToWindowDetailed(
          window,
          IPC_CHANNELS.appAdvisorToolRequestCancelled,
          {
            requestId: request.requestId,
            originChatId: request.chatId,
          },
        );
      } else {
        sendToWindowDetailed(
          window,
          IPC_CHANNELS.appAdvisorToolRequest,
          request,
        );
      }
    }
  }
}

function rememberCompletedResponse(
  key: string,
  response: AppAdvisorRendererToolResponse,
): void {
  if (!isReplayableAppAdvisorResponse(response)) {
    completed.delete(key);
    return;
  }
  rememberBoundedResponse(completed, key, response);
}

function rememberBoundedResponse(
  cache: Map<string, AppAdvisorRendererToolResponse>,
  key: string,
  response: AppAdvisorRendererToolResponse,
): void {
  cache.set(key, response);
  if (cache.size <= COMPLETED_RESPONSE_CACHE_LIMIT) return;
  const firstKey = cache.keys().next().value;
  if (firstKey !== undefined) cache.delete(firstKey);
}

function rememberCompletedResponseIfAbsent(
  key: string,
  response: AppAdvisorRendererToolResponse,
): void {
  if (completed.has(key)) {
    return;
  }
  rememberCompletedResponse(key, response);
}

function createFallbackUiState(): AppAdvisorUiStateEnvelope {
  const snapshot: AppAdvisorUiStateEnvelope['snapshot'] = {
    activePage: 'main',
    archivedContainers: {
      count: 0,
      viewerOpen: false,
    },
    overlays: {
      commandPaletteOpen: false,
      fileSearchPaletteOpen: false,
      prPickerOpen: false,
      canopyPortalOpen: false,
      appAdvisorOpen: false,
    },
  };
  return {
    version: 1,
    revision: 0,
    capturedAt: new Date().toISOString(),
    digest: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
    snapshot,
  };
}

export function getLatestAppAdvisorUiState(): AppAdvisorUiStateEnvelope {
  return latestUiState ?? createFallbackUiState();
}

export function setLatestAppAdvisorUiState(
  state: AppAdvisorUiStateEnvelope | undefined,
): void {
  if (state?.version === 1) {
    latestUiState = state;
  }
}

function serializeSettingsSaveRequest(
  settings: AppAdvisorSettingsSaveRequest,
): AppAdvisorSettingsSaveRequest {
  if (
    settings.description !== undefined &&
    typeof settings.description !== 'string'
  ) {
    throw new Error('Invalid App Advisor description');
  }
  if (
    settings.archiveRetentionDays !== undefined &&
    settings.archiveRetentionDays !== null &&
    (typeof settings.archiveRetentionDays !== 'number' ||
      !Number.isInteger(settings.archiveRetentionDays) ||
      settings.archiveRetentionDays < 0 ||
      settings.archiveRetentionDays > MAX_ARCHIVE_RETENTION_DAYS)
  ) {
    throw new Error('Invalid App Advisor deletion retention');
  }
  if (
    settings.autoArchiveDays !== undefined &&
    settings.autoArchiveDays !== null &&
    (typeof settings.autoArchiveDays !== 'number' ||
      !Number.isInteger(settings.autoArchiveDays) ||
      settings.autoArchiveDays < 1 ||
      settings.autoArchiveDays > MAX_ARCHIVE_RETENTION_DAYS)
  ) {
    throw new Error('Invalid App Advisor Auto Delete inactivity');
  }
  return {
    ...(settings.description !== undefined
      ? { description: settings.description }
      : {}),
    ...(settings.archiveRetentionDays !== undefined
      ? { archiveRetentionDays: settings.archiveRetentionDays }
      : {}),
    ...(settings.autoArchiveDays !== undefined
      ? { autoArchiveDays: settings.autoArchiveDays }
      : {}),
  };
}

function serializeBatchRemovalDialog(
  value: unknown,
): AppAdvisorWindowBatchRemovalDialog | null | undefined {
  if (value === undefined || value === null) return value;
  if (!isRecord(value)) {
    throw new Error('Invalid App Advisor window UI state');
  }
  const { open, mode, phase, count } = value;
  if (
    open !== true ||
    (mode !== 'archive' && mode !== 'delete') ||
    (phase !== 'confirm' && phase !== 'running' && phase !== 'results') ||
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 0
  ) {
    throw new Error('Invalid App Advisor window UI state');
  }
  return { open: true, mode, count, phase };
}

function serializeWindowUiState(
  state: AppAdvisorWindowUiState,
): AppAdvisorWindowUiState {
  if (
    !(
      state.activeWorkEntryId === null ||
      typeof state.activeWorkEntryId === 'string'
    ) ||
    !(state.activeChatId === null || typeof state.activeChatId === 'string') ||
    !(
      state.shownWorkEntryId === undefined ||
      state.shownWorkEntryId === null ||
      typeof state.shownWorkEntryId === 'string'
    ) ||
    !(
      state.groupEditorId === undefined ||
      state.groupEditorId === null ||
      isSidebarItemGroupId(state.groupEditorId)
    ) ||
    typeof state.navCollapsed !== 'boolean' ||
    typeof state.settingsModalOpen !== 'boolean' ||
    typeof state.archivedOverviewOpen !== 'boolean' ||
    !(
      state.archivedOverviewWorkspaceId === null ||
      typeof state.archivedOverviewWorkspaceId === 'string'
    ) ||
    typeof state.emptyTrashConfirmationOpen !== 'boolean' ||
    typeof state.emptyTrashRunning !== 'boolean' ||
    !(
      state.lastArchivedOverviewRequestId === null ||
      typeof state.lastArchivedOverviewRequestId === 'string'
    ) ||
    !(
      state.lastArchivedOverviewConfirmationOpened === null ||
      typeof state.lastArchivedOverviewConfirmationOpened === 'boolean'
    ) ||
    !(
      state.hasUnsentDraft === undefined ||
      typeof state.hasUnsentDraft === 'boolean'
    ) ||
    !(
      state.botId === undefined ||
      state.botId === null ||
      (typeof state.botId === 'string' &&
        isBotId(state.botId) &&
        state.botId !== APP_ADVISOR_BOT_ID)
    )
  ) {
    throw new Error('Invalid App Advisor window UI state');
  }
  const batchRemovalDialog = serializeBatchRemovalDialog(
    state.batchRemovalDialog,
  );
  if (state.activeWorkEntryId !== null) {
    validateId(state.activeWorkEntryId, 'activeWorkEntryId');
  }
  if (state.activeChatId !== null) {
    validateId(state.activeChatId, 'activeChatId');
  }
  const shownWorkEntryId = state.shownWorkEntryId ?? null;
  if (shownWorkEntryId !== null) {
    validateId(shownWorkEntryId, 'shownWorkEntryId');
  }
  if (state.archivedOverviewWorkspaceId !== null) {
    validateId(
      state.archivedOverviewWorkspaceId,
      'archivedOverviewWorkspaceId',
    );
  }
  if (state.lastArchivedOverviewRequestId !== null) {
    validateId(
      state.lastArchivedOverviewRequestId,
      'lastArchivedOverviewRequestId',
    );
  }
  return {
    activeWorkEntryId: state.activeWorkEntryId,
    activeChatId: state.activeChatId,
    shownWorkEntryId,
    navCollapsed: state.navCollapsed,
    groupEditorId: state.groupEditorId ?? null,
    settingsModalOpen: state.settingsModalOpen,
    archivedOverviewOpen: state.archivedOverviewOpen,
    archivedOverviewWorkspaceId: state.archivedOverviewWorkspaceId,
    emptyTrashConfirmationOpen: state.emptyTrashConfirmationOpen,
    emptyTrashRunning: state.emptyTrashRunning,
    lastArchivedOverviewRequestId: state.lastArchivedOverviewRequestId,
    lastArchivedOverviewConfirmationOpened:
      state.lastArchivedOverviewConfirmationOpened,
    ...(state.hasUnsentDraft === undefined
      ? {}
      : { hasUnsentDraft: state.hasUnsentDraft }),
    ...(batchRemovalDialog === undefined ? {} : { batchRemovalDialog }),
    ...(typeof state.botId === 'string' ? { botId: state.botId } : {}),
  };
}

function requireWorkspaceOperations(
  operations: AppAdvisorWorkspaceOperations | undefined,
): AppAdvisorWorkspaceOperations {
  if (!operations) {
    throw new Error('App Advisor project operations are unavailable');
  }
  return operations;
}

export function timeoutResponse(
  requestId: string,
): AppAdvisorRendererToolResponse {
  return {
    requestId,
    ok: false,
    uiState: latestUiState ?? undefined,
    error: {
      code: 'timeout',
      message: 'Timed out waiting for the Orchestrator renderer bridge.',
      retryable: true,
    },
  };
}

export function surfaceUnavailableResponse(
  request: AppAdvisorRendererToolRequest,
): AppAdvisorRendererToolResponse {
  return {
    requestId: request.requestId,
    ok: false,
    uiState: latestUiState ?? undefined,
    error: {
      code: 'surface_unavailable',
      message: targetsAppAdvisorSurface(request)
        ? 'The Orchestrator window is unavailable.'
        : `The main ${BRAND.displayName} window renderer bridge is unavailable.`,
      retryable: true,
    },
  };
}

export const APP_ADVISOR_CANCELLED_MESSAGE = 'ask_user_cancelled';

export function cancelledResponse(
  requestId: string,
  retryable = false,
): AppAdvisorRendererToolResponse {
  return {
    requestId,
    ok: false,
    uiState: latestUiState ?? undefined,
    error: {
      code: 'execution_failed',
      message: APP_ADVISOR_CANCELLED_MESSAGE,
      retryable,
    },
  };
}

function clampBrowserActionTimeoutMs(
  timeoutMs: number | undefined,
  defaultTimeoutMs: number,
  maxTimeoutMs: number,
): number {
  const finiteTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
      ? timeoutMs
      : defaultTimeoutMs;
  return Math.min(maxTimeoutMs, Math.max(1, finiteTimeoutMs));
}

function browserTypingBudgetForAction(action: AppAdvisorBrowserAction): number {
  switch (action.type) {
    case 'browser.type':
      return browserTypingBudgetMs(action.text.length, action.delayMs);
    case 'browser.fill': {
      const budgetMs = browserTypingBudgetMs(action.text.length);
      return budgetMs <= BROWSER_TYPING_BUDGET_MAX_MS ? budgetMs : 0;
    }
    case 'browser.select_option':
      return action.searchText === undefined
        ? 0
        : browserTypingBudgetMs(action.searchText.length);
    default:
      return 0;
  }
}

function timeoutMsForRequest(request: AppAdvisorRendererToolRequest): number {
  if (
    request.kind === 'dispatch_action' &&
    request.action.type === 'opencode.connection' &&
    request.action.operation === 'connect'
  ) {
    return OPENCODE_CONNECTION_TIMEOUT_MS + TOOL_REQUEST_TIMEOUT_MS;
  }
  if (request.kind === 'ask_user_question') {
    return ASK_USER_REQUEST_TIMEOUT_MS;
  }
  if (request.kind !== 'dispatch_action') {
    return TOOL_REQUEST_TIMEOUT_MS;
  }

  switch (request.action.type) {
    case 'browser.click':
    case 'browser.fill':
    case 'browser.set_checked':
    case 'browser.select_option':
    case 'browser.type':
    case 'browser.press':
    case 'browser.hover':
    case 'browser.scroll':
    case 'browser.drag':
    case 'browser.focus': {
      const actionTimeoutMs = clampBrowserActionTimeoutMs(
        request.action.timeoutMs,
        BROWSER_ACTION_TIMEOUT_DEFAULT_MS,
        BROWSER_ACTION_TIMEOUT_MAX_MS,
      );
      return (
        Math.max(
          TOOL_REQUEST_TIMEOUT_MS,
          actionTimeoutMs * 2 + BROWSER_BRIDGE_TIMEOUT_PADDING_MS,
        ) + browserTypingBudgetForAction(request.action)
      );
    }
    case 'browser.save_pdf':
      return Math.max(
        TOOL_REQUEST_TIMEOUT_MS,
        clampBrowserActionTimeoutMs(request.action.timeoutMs, 30_000, 60_000) +
          BROWSER_BRIDGE_TIMEOUT_PADDING_MS,
      );
    case 'browser.wait_for': {
      const actionTimeoutMs = clampBrowserActionTimeoutMs(
        request.action.timeoutMs,
        BROWSER_WAIT_FOR_TIMEOUT_DEFAULT_MS,
        BROWSER_WAIT_FOR_TIMEOUT_MAX_MS,
      );
      return Math.max(
        TOOL_REQUEST_TIMEOUT_MS,
        actionTimeoutMs + BROWSER_BRIDGE_TIMEOUT_PADDING_MS,
      );
    }
    case 'browser.upload_files':
    case 'browser.request_files':
    case 'browser.drop_files':
    case 'browser.save_download':
    case 'worktree.set_base_branch':
      return ASK_USER_REQUEST_TIMEOUT_MS;
    default:
      return TOOL_REQUEST_TIMEOUT_MS;
  }
}

function cancelBrowserAutomationForRequest(
  request: AppAdvisorRendererToolRequest,
): void {
  if (
    request.kind === 'dispatch_action' &&
    isAppAdvisorBrowserAction(request.action)
  ) {
    cancelBrowserAutomation(request.requestId);
  }
}

function notifyRendererToolCancellation(
  request: AppAdvisorRendererToolRequest,
  surfaces: AppAdvisorRendererToolSurfaces,
): void {
  const target = targetsAppAdvisorSurface(request)
    ? surfaces.getAppAdvisorWindow()
    : surfaces.getMainWindow();
  const originChatId = getAppAdvisorRendererToolRequestOriginChatId(request);
  sendToWindowDetailed(target, IPC_CHANNELS.appAdvisorToolRequestCancelled, {
    requestId: request.requestId,
    ...(originChatId ? { originChatId } : {}),
  });
}

async function sendRendererToolRequest(
  request: AppAdvisorRendererToolRequest,
  surfaces: AppAdvisorRendererToolSurfaces,
  signal: AbortSignal | undefined,
  isPending: () => boolean,
  onTarget?: (target: BrowserWindow | null) => void,
): Promise<'cancelled' | 'delivered' | 'unavailable'> {
  if (signal?.aborted || !isPending()) {
    return 'cancelled';
  }
  const targetsAppAdvisorWindow = targetsAppAdvisorSurface(request);
  const target = targetsAppAdvisorWindow
    ? await (async (): Promise<BrowserWindow | null> => {
        const backgroundPresentation =
          (request.kind === 'dispatch_action' &&
            isAppAdvisorBrowserAction(request.action)) ||
          (request.kind === 'show_files' &&
            request.payload.intent === 'agent' &&
            request.payload.presentation === 'background');
        const hiddenSafe =
          backgroundPresentation || request.kind === 'ask_user_question';
        const prepareSurface = hiddenSafe
          ? surfaces.ensureAppAdvisorWindow
          : surfaces.openAppAdvisorWindow;
        await prepareSurface({
          ...(hiddenSafe ? {} : { focus: true, background: true }),
          ...(request.kind === 'show_files'
            ? { workEntryId: request.payload.target.worktreeId }
            : {}),
        });
        return surfaces.getAppAdvisorWindow();
      })()
    : surfaces.getMainWindow();

  if (signal?.aborted || !isPending()) {
    return 'cancelled';
  }

  onTarget?.(target);
  return sendToWindowDetailed(
    target,
    IPC_CHANNELS.appAdvisorToolRequest,
    request,
  ).delivered
    ? 'delivered'
    : 'unavailable';
}

function fenceTimedOutRequest(
  key: string,
  requestId: string,
  target: BrowserWindow | null,
  workflowTabCreation: boolean,
  onLateResponse?: TimedOutRequest['onLateResponse'],
): TimedOutRequest {
  const waiters = new Set<(response: AppAdvisorRendererToolResponse) => void>();
  const release = (): void => {
    clearTimeout(expiry);
    if (target && !target.isDestroyed()) {
      target.webContents.removeListener('did-navigate', reset);
      target.webContents.removeListener('render-process-gone', reset);
      target.webContents.removeListener('destroyed', reset);
    }
    if (timedOut.get(key)?.release === release) {
      timedOut.delete(key);
    }
  };
  const reset = (): void => {
    release();
    waiters.forEach((waiter) => waiter(timeoutResponse(requestId)));
  };
  const expiry = setTimeout(reset, TIMED_OUT_FENCE_MS);
  if (target && !target.isDestroyed()) {
    target.webContents.once('did-navigate', reset);
    target.webContents.once('render-process-gone', reset);
    target.webContents.once('destroyed', reset);
  }
  timedOut.get(key)?.release();
  const fence: TimedOutRequest = {
    waiters,
    release,
    workflowTabCreation,
    onLateResponse,
    senderId:
      target && !target.isDestroyed() ? target.webContents.id : undefined,
    request: pending.get(key)?.request,
  };
  timedOut.set(key, fence);
  return fence;
}

function settleTimedOutRequest(
  key: string,
  response: AppAdvisorRendererToolResponse,
): void {
  const fence = timedOut.get(key);
  if (!fence) return;
  fence.release();
  fence.waiters.forEach((waiter) => waiter(response));
}

function joinTimedOutRequest(
  fence: TimedOutRequest,
  request: AppAdvisorRendererToolRequest,
  waitMs = timeoutMsForRequest(request),
): Promise<AppAdvisorRendererToolResponse> {
  return new Promise((resolve) => {
    const finish = (response: AppAdvisorRendererToolResponse): void => {
      clearTimeout(timer);
      fence.waiters.delete(finish);
      resolve(response);
    };
    const timer = setTimeout(
      () => finish(timeoutResponse(request.requestId)),
      waitMs,
    );
    fence.waiters.add(finish);
  });
}

function takePendingRequest(key: string): PendingRequest | undefined {
  const request = pending.get(key);
  if (!request) return undefined;
  if (request.timer !== null) clearTimeout(request.timer);
  pending.delete(key);
  return request;
}

function settlePendingRequest(
  key: string,
  response: AppAdvisorRendererToolResponse,
  cacheResponse = true,
): void {
  const request = takePendingRequest(key);
  if (!request) {
    if (timedOut.get(key)?.workflowTabCreation) {
      settleTimedOutRequest(key, response);
      return;
    }
    rememberCompletedResponseIfAbsent(key, response);
    settleTimedOutRequest(key, completed.get(key) ?? response);
    return;
  }
  if (cacheResponse) rememberCompletedResponse(key, response);
  request.resolve(response);
  if (request.request.kind === 'ask_user_question') {
    notifyRendererToolCancellation(request.request, request.surfaces);
    publishQuestionToControllers(request.request, true, request.routeKey);
  }
}

const askUserAnswerProvenance = new Map<string, 'person' | 'agent'>();
const askUserRemoteAnswers = new Set<string>();

export function takeAppAdvisorRemoteAnswer(requestId: string): boolean {
  return askUserRemoteAnswers.delete(requestId);
}

export function takeAppAdvisorAnswerProvenance(
  requestId: string,
): 'person' | 'agent' {
  const provenance = askUserAnswerProvenance.get(requestId);
  askUserAnswerProvenance.delete(requestId);
  return provenance ?? 'agent';
}

export async function requestAppAdvisorRendererTool(
  request: AppAdvisorRendererToolRequest,
  surfaces: AppAdvisorRendererToolSurfaces,
  options?: {
    signal?: AbortSignal;
    resumeWork?: ResumeBotWork;
    onLateResponse?: TimedOutRequest['onLateResponse'];
    followChatDriver?: boolean;
  },
): Promise<AppAdvisorRendererToolResponse> {
  const key = requestKey(request);
  const workflowTabCreation = isWorkflowTabCreation(request);
  const cached = (
    workflowTabCreation ? verifiedWorkflowTabReplies : completed
  ).get(key);
  if (
    cached &&
    (!workflowTabCreation || isReplayableAppAdvisorResponse(cached))
  ) {
    return Promise.resolve(cached);
  }

  const fence = timedOut.get(key);
  if (fence) {
    return joinTimedOutRequest(fence, request);
  }

  const existing = pending.get(key);
  if (existing) {
    return new Promise((resolve) => {
      const previousResolve = existing.resolve;
      existing.resolve = (response): void => {
        previousResolve(response);
        resolve(response);
      };
    });
  }

  if (options?.signal?.aborted) {
    cancelBrowserAutomationForRequest(request);
    return cancelledResponse(request.requestId, workflowTabCreation);
  }

  if (options?.resumeWork && request.kind === 'ask_user_question') {
    for (const other of pending.values()) {
      if (
        other.resumeWork &&
        other.request.kind === 'ask_user_question' &&
        other.request.question.id === request.question.id
      )
        throw new Error('A question is already waiting for this work item.');
    }
  }

  const routed =
    options?.followChatDriver === false
      ? null
      : (rendererToolRouter?.(request) ?? null);
  const routedSurfaces: AppAdvisorRendererToolSurfaces = routed ?? surfaces;
  const currentSurfaces = (): AppAdvisorRendererToolSurfaces =>
    pending.get(key)?.surfaces ?? routedSurfaces;
  return new Promise<AppAdvisorRendererToolResponse>((resolve) => {
    let settled = false;
    const isPendingRequest = (): boolean => !settled && pending.has(key);
    const abortPendingRequest = (): void => {
      if (!isPendingRequest()) {
        return;
      }
      const target = pending.get(key)?.target ?? null;
      const createWithoutDelivery = workflowTabCreation && target === null;
      cancelBrowserAutomationForRequest(request);
      if (!createWithoutDelivery)
        notifyRendererToolCancellation(request, currentSurfaces());
      if (
        target &&
        request.kind === 'dispatch_action' &&
        request.action.type === 'pipeline-assistant-chat.create_tab'
      ) {
        const fence = fenceTimedOutRequest(
          key,
          request.requestId,
          target,
          true,
          options?.onLateResponse,
        );
        if (!request.action.initialMessage?.trim()) {
          const caller = takePendingRequest(key);
          if (caller)
            void joinTimedOutRequest(
              fence,
              request,
              CREATE_ONLY_CANCEL_WAIT_MS,
            ).then(caller.resolve);
          return;
        }
      }
      settlePendingRequest(
        key,
        cancelledResponse(request.requestId, createWithoutDelivery),
        !workflowTabCreation,
      );
    };
    const timer = setTimeout(() => {
      if (!isPendingRequest()) {
        return;
      }
      cancelBrowserAutomationForRequest(request);
      notifyRendererToolCancellation(request, currentSurfaces());
      if (request.kind === 'dispatch_action') {
        fenceTimedOutRequest(
          key,
          request.requestId,
          pending.get(key)?.target ?? null,
          workflowTabCreation,
          workflowTabCreation ? options?.onLateResponse : undefined,
        );
      }
      settlePendingRequest(key, timeoutResponse(request.requestId));
    }, timeoutMsForRequest(request));

    const resolveAndCleanup = (
      response: AppAdvisorRendererToolResponse,
    ): void => {
      settled = true;
      options?.signal?.removeEventListener('abort', abortPendingRequest);
      resolve(response);
    };
    pending.set(key, {
      request,
      ...(options?.resumeWork ? { resumeWork: options.resumeWork } : {}),
      resolve: resolveAndCleanup,
      timer,
      target: null,
      surfaces: routedSurfaces,
      routeKey: routed?.routeKey ?? null,
    });
    publishQuestionToControllers(request, false, routed?.routeKey ?? null);
    options?.signal?.addEventListener('abort', abortPendingRequest, {
      once: true,
    });
    if (workflowTabCreation && options?.signal?.aborted) {
      abortPendingRequest();
      return;
    }
    const notDelivered = (): void => {
      endRelayedMerge(key);
      if (pending.has(key) || timedOut.has(key)) {
        settlePendingRequest(key, surfaceUnavailableResponse(request));
      }
    };
    void sendRendererToolRequest(
      request,
      routedSurfaces,
      options?.signal,
      isPendingRequest,
      (target) => {
        const entry = pending.get(key);
        if (entry) entry.target = target;
        if (target) noteRelayedMerge(key, request, target);
      },
    )
      .then((delivery) => {
        if (delivery === 'unavailable') notDelivered();
      })
      .catch(notDelivered);
  });
}

export function getCachedAppAdvisorUiStateForChat(
  originChatTabId: string | undefined,
): AppAdvisorUiStateEnvelope | null {
  const routed =
    originChatTabId !== undefined &&
    rendererToolRouter?.({
      kind: 'get_current_ui_state',
      requestId: '',
      originChatTabId,
    }) != null;
  return routed ? null : getLatestAppAdvisorUiState();
}

export interface AppAdvisorPipelineAssistantContext {
  locator: unknown;
  ownerKey: string;
  selectionRevision: number;
  routeKey: string;
  displayedScopeId?: string;
}

export type ReadAppAdvisorPipelineAssistantContext = () => Promise<
  AppAdvisorPipelineAssistantContext | undefined
>;

export type AppAdvisorUiStateWithRouting = AppAdvisorUiStateEnvelope & {
  pipelineAssistantContext?: AppAdvisorPipelineAssistantContext;
};

export async function requestCurrentAppAdvisorUiStateThroughLease(input: {
  scope: { workspaceId: string; worktreeId: string; chatId: string };
  originChatTabId: string;
  bound: boolean;
  signal?: AbortSignal;
}): Promise<AppAdvisorUiStateWithRouting> {
  const request: AppAdvisorRendererToolRequest = {
    kind: 'get_current_ui_state',
    requestId: randomUUID(),
    originChatTabId: input.originChatTabId,
  };
  const registry = getSessionInterfaceToolRegistry();
  if (!input.bound || !registry) return createFallbackUiState();
  const audience = interfaceToolAudienceOf(input.scope.chatId);
  const outcome = await registry.invoke({
    toolName: 'ui.get_current_ui_state',
    input: { originChatTabId: input.originChatTabId },
    scope: input.scope,
    ...audience,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const response = interfaceToolOutcomeToRendererResponse(outcome, request);
  if (response.ok && response.uiState) {
    if (audience.audience === undefined)
      setLatestAppAdvisorUiState(response.uiState);
    const context = isRecord(response.result)
      ? response.result.pipelineAssistantContext
      : undefined;
    if (
      isRecord(context) &&
      typeof context.routeKey === 'string' &&
      typeof context.ownerKey === 'string' &&
      typeof context.selectionRevision === 'number'
    ) {
      return {
        ...response.uiState,
        pipelineAssistantContext: {
          locator: context.locator ?? null,
          ownerKey: context.ownerKey,
          selectionRevision: context.selectionRevision,
          routeKey: context.routeKey,
          ...(typeof context.displayedScopeId === 'string'
            ? { displayedScopeId: context.displayedScopeId }
            : {}),
        },
      };
    }
    return response.uiState;
  }
  return createFallbackUiState();
}

export function redeliverPendingAppAdvisorAskUserRequests(
  getAppAdvisorWindow: () => BrowserWindow | null,
  remote?: RemoteAppAdvisorWindowHost,
): void {
  const win = getAppAdvisorWindow();
  for (const entry of Array.from(pending.values())) {
    if (entry.request.kind !== 'ask_user_question') {
      continue;
    }
    if (!remote && entry.routeKey !== null) continue;
    if (remote && entry.routeKey !== remote.routeKey && !entry.request.chatId)
      continue;
    if (remote && entry.routeKey === remote.routeKey) entry.surfaces = remote;
    sendToWindowDetailed(
      win,
      IPC_CHANNELS.appAdvisorToolRequest,
      entry.request,
    );
  }
}

export function registerAppAdvisorHandlers(
  accessors: AppAdvisorWindowAccessors,
  workspaceOperations?: AppAdvisorWorkspaceOperations,
): void {
  registerIpcHandler<[AppAdvisorWorkflowDraftRequest], void>(
    IPC_CHANNELS.appAdvisorOpenWorkflowDraft,
    (event, request) => {
      if (event.senderFrame !== event.sender.mainFrame) {
        throw new Error('Unexpected Orchestrator workflow draft request frame');
      }
      const botId: unknown = request?.botId;
      if (typeof botId !== 'string' || !isBotId(botId))
        throw new Error('Invalid workflow draft request.');
      return accessors.openAppAdvisorWorkflowDraft(event.sender, botId);
    },
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.appAdvisorOpenNewBotSetup,
    async (event, request) => {
      if (event.senderFrame !== event.sender.mainFrame) {
        throw new Error('Unexpected New Bot setup request frame');
      }
      const checked = await readNewBotSetupRequest(request);
      if (checked === null) throw new Error('Invalid New Bot setup request.');
      return accessors.openNewBotSetup(event.sender, checked);
    },
  );
  registerIpcHandler<[OpenTurnFileRequest], ShowFilesRendererResult>(
    IPC_CHANNELS.appAdvisorOpenTurnFile,
    async (event, request) => {
      if (
        !request ||
        typeof request.path !== 'string' ||
        !request.path.trim() ||
        request.path.includes('\0') ||
        request.origin?.projectId === undefined ||
        !isBotProjectId(request.origin.projectId)
      )
        throw new Error('Invalid file opening request.');
      validateId(request.target?.projectId, 'projectId');
      validateId(request.target?.worktreeId, 'worktreeId');
      validateId(request.origin.worktreeId, 'origin worktreeId');
      validateId(request.origin.chatTabId, 'chatTabId');
      if (request.focusReturnId !== undefined)
        validateId(request.focusReturnId, 'focusReturnId');
      if (request.reuseBrowserId !== undefined)
        validateId(request.reuseBrowserId, 'browserId');
      const remote = remoteWindowHostForSender?.(event.sender) ?? null;
      if (!isBotProjectId(request.target.projectId)) {
        if (remote) void remote.focusMainWindow().catch(() => undefined);
        else focusMainWindow(accessors.getMainWindow());
      }
      const { requestShowFiles } =
        await import('../canopy-tools/show-files-runtime');
      return requestShowFiles(
        {
          intent: 'user',
          files: [{ path: request.path }],
          target: request.target,
          origin: request.origin,
          ...(request.focusReturnId
            ? { focusReturnId: request.focusReturnId }
            : {}),
          ...(request.reuseBrowserId
            ? { reuseBrowserId: request.reuseBrowserId }
            : {}),
        },
        remote ?? accessors,
        { followChatDriver: false },
      );
    },
  );
  registerIpcHandler<[string], void>(
    IPC_CHANNELS.appAdvisorTurnFileClosed,
    (event, focusReturnId) => {
      validateId(focusReturnId, 'focusReturnId');
      const surfaces = remoteWindowHostForSender?.(event.sender) ?? accessors;
      const mainWindow = surfaces.getMainWindow();
      if (!mainWindow || event.sender !== mainWindow.webContents)
        throw new Error(
          'File viewer close notifications must come from the main window.',
        );
      sendToWindowDetailed(
        surfaces.getAppAdvisorWindow(),
        IPC_CHANNELS.appAdvisorTurnFileClosed,
        focusReturnId,
      );
    },
  );
  registerIpcHandler<[AppNavigationRequest], AgentArtifactNavigationResponse>(
    IPC_CHANNELS.appAdvisorOpenAgentArtifact,
    async (event, request) => {
      const normalized = normalizeAppNavigationRequest(request);
      if (!normalized) {
        return {
          ok: false,
          error: {
            code: 'validation_failed',
            message: 'Invalid agent artifact navigation request.',
            retryable: false,
          },
        };
      }
      try {
        validateArtifactNavigationIds(normalized);
      } catch {
        return {
          ok: false,
          error: {
            code: 'validation_failed',
            message: 'Invalid agent artifact navigation request.',
            retryable: false,
          },
        };
      }
      try {
        const remote = event
          ? (remoteWindowHostForSender?.(event.sender) ?? null)
          : null;
        const response =
          accessors.openAgentArtifact && !remote
            ? await accessors.openAgentArtifact(normalized)
            : await openAgentArtifactInMainWindow(
                normalized,
                accessors,
                remote,
              );
        return response.ok
          ? { ok: true }
          : {
              ok: false,
              error: normalizeAgentArtifactNavigationError(response.error),
            };
      } catch (error) {
        return {
          ok: false,
          error: normalizeAgentArtifactNavigationError({
            code: 'navigation_failed',
            message:
              error instanceof Error
                ? error.message
                : 'Agent artifact navigation failed.',
            retryable: false,
          }),
        };
      }
    },
  );

  registerIpcHandler<[AppAdvisorRendererToolResponse], void>(
    IPC_CHANNELS.appAdvisorToolResponse,
    async (event, response) => {
      if (!remoteWindowHostForSender?.(event.sender)) {
        setLatestAppAdvisorUiState(response.uiState);
      }
      if (interfaceToolReplyHandler?.(event.sender.id, response) === 'claimed')
        return;
      const key = responseKey(response);
      const waiting = pending.get(key);
      if (waiting?.answering) throw new Error('A reply is already being sent.');
      if (
        response.ok &&
        (waiting?.resumeWork ||
          response.answer?.questionId?.startsWith('work:'))
      ) {
        const request = waiting?.request;
        const answer = response.answer;
        if (
          !waiting?.resumeWork ||
          request?.kind !== 'ask_user_question' ||
          !answer ||
          request.question.id !== answer.questionId ||
          request.question.question !== answer.question ||
          validateQuestionControlAnswers([request.question], [answer]) ||
          (!request.question.multiSelect &&
            answer.selectedOptions.length > 1) ||
          answer.selectedOptions.some(
            (option) => !request.question.options.includes(option),
          )
        )
          throw new Error('This reply does not match the waiting question.');
        waiting.answering = true;
        try {
          const pauseIfWithdrawn = await waiting.resumeWork();
          if (pending.get(key) !== waiting) {
            await pauseIfWithdrawn?.();
            throw new Error('The question was withdrawn.');
          }
          if (!pauseIfWithdrawn) {
            const message = 'This work question is no longer active.';
            settlePendingRequest(key, {
              requestId: request.requestId,
              ok: false,
              error: { code: 'execution_failed', message, retryable: false },
            });
            throw new Error(message);
          }
        } finally {
          waiting.answering = false;
        }
      }
      endRelayedMerge(key, event.sender.id);
      if (
        response.ok &&
        response.answer &&
        pending.get(key)?.request.kind === 'ask_user_question'
      ) {
        askUserAnswerProvenance.set(response.requestId, 'person');
        if (
          remoteWindowHostForSender?.(event.sender) ||
          resolveRemoteBridgeSender(event.sender) !== null
        )
          askUserRemoteAnswers.add(response.requestId);
      }
      const late = timedOut.get(key);
      const active = pending.get(key);
      if (late?.workflowTabCreation || isWorkflowTabCreation(active?.request)) {
        const target = active?.target;
        const senderId = late
          ? late.senderId
          : target && !target.isDestroyed()
            ? target.webContents.id
            : undefined;
        if (senderId === undefined || senderId !== event.sender.id) return;
        if (late || isReplayableAppAdvisorResponse(response))
          rememberBoundedResponse(verifiedWorkflowTabReplies, key, response);
        if (late?.onLateResponse) {
          void late.onLateResponse(response).catch((error: unknown) => {
            logMainProcessWarn(
              'Could not record a late App Advisor response',
              error,
            );
          });
        }
        settlePendingRequest(key, response, false);
        return;
      }
      if (isRecord(response.result) && 'heldPrompt' in response.result) {
        const target = active?.target;
        const deliveredTo = active
          ? target && !target.isDestroyed()
            ? target.webContents.id
            : undefined
          : late?.senderId;
        const request =
          deliveredTo === event.sender.id
            ? (active?.request ?? late?.request)
            : undefined;
        void holdRelayedLinkPrompt(request, response).then((held) =>
          settlePendingRequest(key, held),
        );
        return;
      }
      settlePendingRequest(key, response);
    },
  );

  registerIpcHandler<[], AppAdvisorUiStateEnvelope>(
    IPC_CHANNELS.appAdvisorGetState,
    async (event) => {
      const remote = remoteWindowHostForSender?.(event.sender) ?? null;
      const response = await requestAppAdvisorRendererTool(
        { kind: 'get_current_ui_state', requestId: randomUUID() },
        remote ?? accessors,
      );
      if (remote) {
        return response.uiState ?? createFallbackUiState();
      }
      setLatestAppAdvisorUiState(response.uiState);
      return response.uiState ?? getLatestAppAdvisorUiState();
    },
  );

  registerIpcHandler<[], AppAdvisorSettingsLoadResponse>(
    IPC_CHANNELS.appAdvisorSettingsLoad,
    () => requireWorkspaceOperations(workspaceOperations).settingsLoad(),
  );

  registerIpcHandler<
    [AppAdvisorSettingsSaveRequest],
    AppAdvisorSettingsSaveResponse
  >(IPC_CHANNELS.appAdvisorSettingsSave, (_event, settings) => {
    const serialized = serializeSettingsSaveRequest(settings);
    return requireWorkspaceOperations(workspaceOperations)
      .settingsSave(serialized)
      .then((saved) => {
        sendToWindowDetailed(
          accessors.getMainWindow(),
          IPC_CHANNELS.appAdvisorSettingsChanged,
          saved,
        );
        sendToWindowDetailed(
          accessors.getAppAdvisorWindow(),
          IPC_CHANNELS.appAdvisorSettingsChanged,
          saved,
        );
        return saved;
      });
  });

  registerIpcHandler<[], AppAdvisorSettingsViewResponse>(
    IPC_CHANNELS.appAdvisorSettingsView,
    async () => {
      const { readAppAdvisorSettingsViewInDaemon } =
        await import('../lib/daemon-app-advisor-route');
      return readAppAdvisorSettingsViewInDaemon();
    },
  );

  registerIpcHandler<
    [AppAdvisorSettingsPatchRequest],
    AppAdvisorSettingsPatchResponse
  >(IPC_CHANNELS.appAdvisorSettingsPatch, async (_event, patch) => {
    const { applyAppAdvisorSettingsPatch } =
      await import('../app-advisor/settings-view');
    return applyAppAdvisorSettingsPatch(patch, accessors);
  });

  registerIpcHandler<[], AppAdvisorClaudeMdLoadResponse>(
    IPC_CHANNELS.appAdvisorLoadClaudeMd,
    () => requireWorkspaceOperations(workspaceOperations).loadClaudeMd(),
  );

  registerIpcHandler<
    [AppAdvisorClaudeMdSaveRequest],
    AppAdvisorClaudeMdSaveResponse
  >(IPC_CHANNELS.appAdvisorSaveClaudeMd, (_event, request) => {
    if (
      !isRecord(request) ||
      typeof request.content !== 'string' ||
      typeof request.revision !== 'string' ||
      !request.revision
    ) {
      throw new Error('Instructions and a loaded revision are required.');
    }
    return requireWorkspaceOperations(workspaceOperations).saveClaudeMd(
      request,
    );
  });

  const reloadWatchedSenders = new WeakSet<WebContents>();
  const forwardLatestWindowUiState = (): void => {
    sendToWindowDetailed(
      accessors.getMainWindow(),
      IPC_CHANNELS.appAdvisorWindowUiStateChanged,
      getLatestAppAdvisorWindowUiState(),
    );
  };
  registerIpcHandler<[AppAdvisorWindowUiState], void>(
    IPC_CHANNELS.appAdvisorReportWindowUiState,
    (event, state) => {
      const latestWindowUiState = serializeWindowUiState(state);
      const remote = remoteWindowHostForSender?.(event.sender);
      if (remote) {
        remote.reportAppAdvisorWindowUiState(latestWindowUiState);
        return;
      }
      setLatestAppAdvisorWindowUiState(latestWindowUiState);
      forwardLatestWindowUiState();
      if (!reloadWatchedSenders.has(event.sender)) {
        reloadWatchedSenders.add(event.sender);
        event.sender.on('did-navigate', () => {
          clearLatestAppAdvisorWindowSelection();
          forwardLatestWindowUiState();
        });
      }
    },
  );

  registerIpcHandler<
    [AppAdvisorWindowOpenRequest | undefined],
    AppAdvisorWindowState
  >(IPC_CHANNELS.appAdvisorWindowOpen, (event, request) =>
    (
      remoteWindowHostForSender?.(event.sender) ?? accessors
    ).openAppAdvisorWindow(request),
  );

  registerIpcHandler<
    [AppAdvisorWindowOpenRequest | undefined],
    AppAdvisorWindowState
  >(IPC_CHANNELS.appAdvisorWindowEnsure, (event, request) =>
    (
      remoteWindowHostForSender?.(event.sender) ?? accessors
    ).ensureAppAdvisorWindow(request),
  );

  registerIpcHandler<[unknown], AppAdvisorWindowCloseResult>(
    IPC_CHANNELS.appAdvisorWindowClose,
    async (event, options) => {
      const remote = remoteWindowHostForSender?.(event.sender);
      if (!remote) return accessors.closeAppAdvisorWindow(options);
      const remoteState = remote.getAppAdvisorWindowState();
      const refusal = appAdvisorDockOnlyCloseRefusal({
        options,
        placement:
          remoteState.open && remoteState.layout === 'docked'
            ? 'docked'
            : 'full',
      });
      if (refusal !== null) {
        return { ...remoteState, dockOnlyClose: refusal };
      }
      const state = await remote.closeAppAdvisorWindow();
      return isAppAdvisorDockOnlyClose(options)
        ? { ...state, dockOnlyClose: 'closed' }
        : state;
    },
  );

  registerIpcHandler<
    [AppAdvisorWindowOpenRequest | undefined],
    AppAdvisorWindowState
  >(IPC_CHANNELS.appAdvisorWindowToggle, (event, request) =>
    (
      remoteWindowHostForSender?.(event.sender) ?? accessors
    ).toggleAppAdvisorWindow(request),
  );

  registerIpcHandler<[], AppAdvisorWindowState>(
    IPC_CHANNELS.appAdvisorWindowGetState,
    (event) => {
      const remote = remoteWindowHostForSender?.(event.sender);
      return (remote ?? accessors).getAppAdvisorWindowState();
    },
  );

  registerIpcHandler<[], AppAdvisorWindowState>(
    IPC_CHANNELS.appAdvisorWindowRendererReady,
    (event) => {
      const remote = remoteWindowHostForSender?.(event.sender);
      if (remote && !questionViews.has(event.sender.id)) {
        const senderId = event.sender.id;
        questionViews.set(senderId, remote);
        event.sender.once('destroyed', () => questionViews.delete(senderId));
      }
      return remote
        ? remote.markAppAdvisorWindowRendererReady()
        : accessors.markAppAdvisorWindowRendererReady(event.sender);
    },
  );

  registerIpcHandler<[unknown], AppAdvisorWindowState>(
    IPC_CHANNELS.appAdvisorWindowSetFloatingSize,
    (_event, size) => accessors.setAppAdvisorFloatingSize(size),
  );

  registerIpcHandler<[unknown], AppAdvisorDockResult>(
    IPC_CHANNELS.appAdvisorWindowSetDock,
    (event, request) => accessors.setAppAdvisorDock(event.sender, request),
  );
}
