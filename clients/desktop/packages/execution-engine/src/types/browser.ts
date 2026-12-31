import { APP_SCOPE_PROJECT_IDS } from '@canopy/protocol/chat-targets';
import type {
  BrowserProfileBinding,
  BrowserProfileSelection,
  BrowserProfileRecord,
  BrowserProfilesApi,
  BrowserTaskScope,
} from '@canopy/protocol/browser-profiles';
import type {
  BROWSER_AGENT_ACTION_STATUSES,
  BROWSER_AGENT_OUTCOME_UNKNOWN_REASONS,
} from '@canopy/protocol/delegation/browser-agent';
import type {
  BrowserAutomationCommand,
  BrowserConsoleLevel,
  BrowserJavaScriptDialogResponse,
  BrowserProfileSwitchRequest,
  BrowserSavePdfRequest,
  BrowserTransferStatus,
} from '@canopy/protocol/browser';
import type {
  BrowserHandoffHydration,
  BrowserJavaScriptDialogType,
  BrowserHandoffEvent,
} from '@canopy/agent-transcript/chat-state/browser';
export type {
  BrowserHandoff,
  BrowserHandoffHydration,
  BrowserJavaScriptDialogType,
  BrowserHandoffEvent,
} from '@canopy/agent-transcript/chat-state/browser';
export * from '@canopy/protocol/browser';
export type {
  BrowserProfileBinding,
  BrowserProfileRecord,
  BrowserProfileSelection,
  BrowserTaskScope,
  BrowserTaskSlot,
} from '@canopy/protocol/browser-profiles';

export type BrowserThemeMode = 'system' | 'light' | 'dark';

export type BrowserLoadStatus = 'idle' | 'loading' | 'ready' | 'failed';

export interface BrowserSessionSnapshot {
  profile?: BrowserProfileBinding;
  profileInfo?: Pick<
    BrowserProfileRecord,
    'displayName' | 'color' | 'kind' | 'agentPermissions' | 'metadataRevision'
  >;
  taskScope?: BrowserTaskScope;
  id: string;
  projectId: string;
  worktreeId: string;
  createdAt: number;
  updatedAt: number;
  url: string;
  title: string;
  faviconUrl?: string;
  status: BrowserLoadStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  themeMode: BrowserThemeMode;
  pickMode: boolean;
  recording: boolean;
  lastError?: string;
}

export interface WorktreeBrowserLayoutState {
  browserOrder: string[];
  activeBrowserId: string | null;
}

export interface PersistedWorktreeBrowserStateFile extends WorktreeBrowserLayoutState {
  version: 1 | 2;
  browsers: BrowserSessionSnapshot[];
}

export interface BrowserRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserConsoleEntry {
  id: string;
  browserId: string;
  runtimeGeneration?: number;
  timestamp: number;
  level: BrowserConsoleLevel;
  text: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

export interface BrowserNetworkEntry {
  id: string;
  browserId: string;
  runtimeGeneration?: number;
  requestId: string;
  timestamp: number;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  fromCache?: boolean;
  durationMs?: number;
  failed?: boolean;
  errorText?: string;
}

export interface BrowserLocatorCandidate {
  kind:
    | 'testId'
    | 'role'
    | 'label'
    | 'placeholder'
    | 'text'
    | 'alt'
    | 'title'
    | 'css'
    | 'domPath';
  value: string;
  name?: string;
  unique: boolean;
  confidence: 'high' | 'medium' | 'low';
  playwright?: string;
}

export interface BrowserElementSnapshot {
  browserId: string;
  runtimeGeneration?: number;
  url: string;
  title: string;
  capturedAt: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  themeMode: BrowserThemeMode;
  tagName: string;
  role?: string;
  accessibleName?: string;
  text?: string;
  value?: string;
  valueRedacted?: boolean;
  attributes: Record<string, string>;
  bounds: BrowserRectangle;
  frameRef?: string;
  inShadowRoot?: boolean;
  preferredLocator?: BrowserLocatorCandidate;
  locatorCandidates: BrowserLocatorCandidate[];
  domPath: string[];
  outerHtml: string;
  screenshotAttachmentPath?: string;
}

export interface BrowserCreateRequest {
  selection?: BrowserProfileSelection;
  projectId: string;
  worktreeId: string;
  url?: string;
  themeMode?: BrowserThemeMode;
  browserId?: string;
  expectedRuntimeGeneration?: number;
}

export const MCP_OAUTH_BROWSER_SCOPE = {
  projectId: APP_SCOPE_PROJECT_IDS.appOAuth,
  worktreeId: 'mcp',
} as const;

export function isMcpOAuthBrowserScope(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === MCP_OAUTH_BROWSER_SCOPE.projectId &&
    worktreeId === MCP_OAUTH_BROWSER_SCOPE.worktreeId
  );
}

export const REMOTE_PREVIEW_BROWSER_PROJECT_ID =
  APP_SCOPE_PROJECT_IDS.remotePreview;

export function isRemotePreviewBrowserScope(projectId: string): boolean {
  return projectId === REMOTE_PREVIEW_BROWSER_PROJECT_ID;
}

export interface BrowserSetActiveRequest {
  projectId: string;
  worktreeId: string;
  browserId: string | null;
}

export interface BrowserNavigateRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  url: string;
}

export interface BrowserSetBoundsRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  bounds: BrowserRectangle;
  visible: boolean;
  cornerRadii?: BrowserCornerRadii;
  viewport?: { width: number; height: number };
}

export interface BrowserCornerRadii {
  topLeft: number;
  topRight: number;
  bottomRight: number;
  bottomLeft: number;
}

export interface BrowserGetConsoleRequest {
  browserId?: string;
  expectedRuntimeGeneration?: number;
  projectId?: string;
  worktreeId?: string;
  level?: BrowserConsoleLevel;
  since?: number;
  limit?: number;
}

export interface BrowserGetNetworkRequest {
  browserId?: string;
  expectedRuntimeGeneration?: number;
  projectId?: string;
  worktreeId?: string;
  status?: number;
  failed?: boolean;
  urlContains?: string;
  since?: number;
  limit?: number;
}

export type LoadWorktreeBrowserStateResponse = BrowserHandoffHydrationEnvelope &
  (
    | {
        status: 'loaded';
        state: PersistedWorktreeBrowserStateFile;
      }
    | {
        status: 'missing';
        state: null;
      }
    | {
        status: 'fallback';
        state: PersistedWorktreeBrowserStateFile;
        error: string;
      }
    | {
        status: 'rejected';
        state: null;
        error: string;
      }
  );

export interface BrowserHandoffHydrationEnvelope {
  handoffState?: BrowserHandoffHydration;
}

export interface SaveWorktreeBrowserStateRequest {
  projectId: string;
  worktreeId: string;
  state: PersistedWorktreeBrowserStateFile;
}

export interface BrowserInspectRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  ref?: string;
  locator?: string;
  frame?: string;
  x?: number;
  y?: number;
}

export interface BrowserInputSnapshotFilter {
  frame?: string;
  inputType?: string;
  role?: string;
  name?: string;
}

export interface BrowserInputSnapshotRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  filter?: BrowserInputSnapshotFilter;
  offset?: number;
  limit?: number;
}

export interface BrowserInputSnapshotItem {
  ref: string;
  frameRef?: string;
  inShadowRoot?: boolean;
  inViewport?: boolean;
  tagName: string;
  role?: string;
  inputType?: string;
  name?: string;
  text?: string;
  placeholder?: string;
  value?: string;
  valueRedacted?: boolean;
  disabled: boolean;
  checked?: boolean | 'mixed';
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean | 'mixed';
  required?: boolean;
  invalid?: boolean;
  readOnly?: boolean;
  editable?: boolean;
  options?: BrowserInputOption[];
  optionCount?: number;
  optionsRedacted?: boolean;
  constraints?: {
    pattern?: string;
    min?: string;
    max?: string;
    step?: string;
    minLength?: number;
    maxLength?: number;
    accept?: string;
    multiple?: boolean;
  };
  format?: string;
  bounds: BrowserRectangle;
  locator?: string;
}

export interface BrowserInputSnapshotResponse {
  browserId: string;
  runtimeGeneration?: number;
  url: string;
  title: string;
  capturedAt: string;
  filter: BrowserInputSnapshotFilter;
  offset: number;
  limit: number;
  total: number;
  returned: number;
  truncated: boolean;
  nextOffset?: number;
  inputs: BrowserInputSnapshotItem[];
  viewport?: { width: number; height: number };
  scroll?: { x: number; y: number; maxX: number; maxY: number };
  frames?: Array<{
    frameRef: string;
    url: string;
    status: 'included' | 'omitted';
    reason?: string;
  }>;
}

export interface BrowserScreenshotRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  saveToAttachments?: boolean;
  purpose?: 'freeze-frame';
}

export interface BrowserScreenshotResponse {
  runtimeGeneration?: number;
  attachmentPath?: string;
  dataUrl?: string;
}

export interface BrowserJavaScriptDialog {
  id: string;
  browserId: string;
  runtimeGeneration?: number;
  type: BrowserJavaScriptDialogType;
  message: string;
  defaultPrompt?: string;
  url: string;
  frameId?: string;
  openedAt: number;
}

export interface BrowserFileChooser {
  id: string;
  browserId: string;
  runtimeGeneration?: number;
  frameOrigin: string;
  topOrigin: string;
  multiple: boolean;
  directory?: boolean;
  accept?: string;
  openedAt: number;
  expiresAt: number;
}

export interface BrowserPrintRequest {
  id: string;
  browserId: string;
  runtimeGeneration?: number;
  frameOrigin: string;
  topOrigin: string;
  openedAt: number;
  expiresAt: number;
}

export interface BrowserAnswerPrintRequestRequest {
  browserId: string;
  printRequestId: string;
  answer: 'save_pdf' | 'print' | 'dismiss';
}

export interface BrowserAnswerPrintRequestResult {
  ok: boolean;
  transfer?: BrowserDownloadTransfer;
  error?: BrowserTransferError;
}

export interface BrowserAuthRequest {
  id: string;
  browserId: string;
  runtimeGeneration?: number;
  origin: string;
  realm?: string;
  isProxy: boolean;
  openedAt: number;
  expiresAt: number;
}

export interface BrowserAnswerAuthRequestRequest {
  browserId: string;
  authRequestId: string;
  answer: 'sign_in' | 'cancel';
  username?: string;
  password?: string;
}

export interface BrowserCertificateRequest {
  id: string;
  browserId: string;
  origin: string;
  fingerprint: string;
  subject: string;
  issuer: string;
  expiresAt: number;
}

export interface BrowserAnswerCertificateRequestRequest {
  browserId: string;
  certificateRequestId: string;
  answer: 'trust' | 'cancel';
}

export interface BrowserAnswerCertificateRequestResult {
  outcome: 'trusted' | 'cancelled' | 'limit' | 'unavailable' | 'stale';
}

export interface BrowserAnswerFileChooserRequest {
  browserId: string;
  chooserId: string;
  answer: 'choose' | 'dismiss';
}

export interface BrowserHandleJavaScriptDialogRequest extends BrowserJavaScriptDialogResponse {
  browserId: string;
  expectedRuntimeGeneration?: number;
  dialogId: string;
}

export interface BrowserHandleJavaScriptDialogResponse extends BrowserJavaScriptDialogResponse {
  runtimeGeneration?: number;
  dialog: BrowserJavaScriptDialog;
}

export interface BrowserInputOption {
  value: string;
  valueTruncated?: boolean;
  label: string;
  selected: boolean;
  disabled: boolean;
}

export interface BrowserAutomationRequest {
  browserId?: string;
  expectedRuntimeGeneration?: number;
  projectId?: string;
  worktreeId?: string;
  cancellationKey?: string;
  approvalChat?: { projectId: string; worktreeId: string; chatId: string };
  command: BrowserAutomationCommand;
}

export interface BrowserWaitForResult {
  satisfied: boolean;
  elapsedMs: number;
  observed: {
    url?: string;
    readyState?: 'loading' | 'interactive' | 'complete';
    matchCount?: number;
    visibleCount?: number;
    inflightRequests?: number;
    download?: BrowserDownloadTransfer;
    upload?: BrowserUploadTransfer;
  };
}

export type BrowserActionStatus =
  (typeof BROWSER_AGENT_ACTION_STATUSES)[number];
export type BrowserInputMode = 'trusted' | 'synthetic' | 'direct';

export type BrowserActionErrorCode =
  | 'target_not_found'
  | 'target_stale'
  | 'target_ambiguous'
  | 'target_not_visible'
  | 'target_disabled'
  | 'target_obscured'
  | 'not_editable'
  | 'unsupported_control'
  | 'option_not_found'
  | 'frame_unavailable'
  | 'timeout'
  | 'cancelled'
  | 'policy_denied'
  | 'approval_denied'
  | 'file_not_eligible'
  | 'file_changed'
  | 'origin_changed'
  | 'chooser_expired'
  | 'disk_full'
  | 'unsupported_capability'
  | 'execution_failed'
  | 'dialog_pending';

export interface BrowserActionError {
  code: BrowserActionErrorCode;
  message: string;
  retryable: boolean;
  next?: string;
  candidates?: BrowserLocatorCandidate[];
  options?: BrowserInputOption[];
  candidatesRedacted?: boolean;
}

export interface BrowserActionTargetState {
  ref?: string;
  tagName: string;
  role?: string;
  name?: string;
  inputType?: string;
  value?: string;
  valueRedacted?: boolean;
  checked?: boolean | 'mixed';
  selectedOptions?: Array<{ value: string; label: string }>;
  options?: BrowserInputOption[];
  optionsRedacted?: boolean;
  expanded?: boolean;
  pressed?: boolean | 'mixed';
  disabled: boolean;
  focused: boolean;
  invalid?: boolean;
  validationMessage?: string;
  inViewport: boolean;
  bounds: BrowserRectangle;
}

export interface BrowserScrollEffect {
  container: 'page' | 'element';
  axis: 'x' | 'y';
  x: number;
  y: number;
  maxX: number;
  maxY: number;
  atStart: boolean;
  atEnd: boolean;
  moved: boolean;
  contentGrew: boolean;
}

export interface BrowserActionEffects {
  navigation?: {
    kind: 'none' | 'same_document' | 'new_document';
    url?: string;
    committed: boolean;
  };
  dialog?: BrowserJavaScriptDialog;
  fileChooser?: BrowserFileChooser;
  printRequest?: BrowserPrintRequest;
  downloads?: BrowserDownloadTransfer[];
  popup?: {
    url: string;
    handled: 'blocked' | 'opened_externally' | 'opened_in_tab';
    browserId?: string;
  };
  permissionDenied?: string[];
  scroll?: BrowserScrollEffect;
  domChanged?: boolean;
  focusMoved?: boolean;
}

export interface BrowserActionReceipt {
  actionId: string;
  sequence: number;
  kind: BrowserAutomationCommand['kind'];
  status: BrowserActionStatus;
  outcomeReason?: (typeof BROWSER_AGENT_OUTCOME_UNKNOWN_REASONS)[number];
  inputMode?: BrowserInputMode;
  target?: BrowserActionTargetState;
  effects?: BrowserActionEffects;
  warnings?: string[];
  readback?: {
    code: 'invalid_format' | 'state_unchanged';
    expectedFormat?: string;
    next?: string;
  };
  error?: BrowserActionError;
  upload?: BrowserUploadTransfer;
  requestedFiles?: Array<{ name: string; sizeBytes: number }>;
  durationMs: number;
}

export interface BrowserPostDispatchUnknown {
  kind: 'post-dispatch-unknown';
  receipt: BrowserActionReceipt;
  capturedRuntimeGeneration: number;
}

export interface BrowserAutomationResponse {
  runtimeGeneration?: number;
  ok: boolean;
  browser?: BrowserSessionSnapshot;
  element?: BrowserElementSnapshot;
  handledDialog?: BrowserHandleJavaScriptDialogResponse;
  dialog?: BrowserJavaScriptDialog;
  completed?: boolean;
  receipt?: BrowserActionReceipt;
  waitFor?: BrowserWaitForResult;
  repeated?: true;
  error?: {
    code:
      | 'not_found'
      | 'invalid_payload'
      | 'invalid_target'
      | 'validation_failed'
      | 'authorization_conflict'
      | 'timeout'
      | 'execution_failed';
    message: string;
    details?: BrowserActionReceipt | { error: BrowserActionError };
  };
}

export interface BrowserRecordingStep {
  id: string;
  action:
    | 'goto'
    | 'click'
    | 'fill'
    | 'press'
    | 'select'
    | 'check'
    | 'uncheck'
    | 'submit'
    | 'hover'
    | 'scroll'
    | 'drag'
    | 'upload'
    | 'download'
    | 'print';
  locator?: string;
  value?: string;
  values?: string[];
  valueRedacted?: boolean;
  chooserOpenedAt?: number;
  playwright: string;
  timestamp: number;
}

export interface BrowserRecordingResult {
  browserId: string;
  runtimeGeneration?: number;
  recording: boolean;
  steps: BrowserRecordingStep[];
  playwrightScript: string;
}

export type BrowserShortcutEventAction =
  | 'new-tab'
  | 'focus-address-bar'
  | 'toggle-sidebar'
  | 'find-in-page'
  | 'close-tab'
  | 'select-next-tab'
  | 'select-previous-tab';

export interface BrowserFindInPageRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  text: string;
  findNext?: boolean;
  forward?: boolean;
}

export type BrowserStopFindInPageAction =
  | 'clearSelection'
  | 'keepSelection'
  | 'activateSelection';

export interface BrowserStopFindInPageRequest {
  browserId: string;
  expectedRuntimeGeneration?: number;
  action: BrowserStopFindInPageAction;
}

export type AppLinkOpenRequestSource =
  | 'app-link'
  | 'system-default'
  | 'link-context-menu';

export type BrowserOpenLinkRequestPhase =
  | 'acknowledge'
  | 'reserve'
  | 'complete';

export interface BrowserOpenLinkRequestResolution {
  requestId: string;
  handled: boolean;
  phase: BrowserOpenLinkRequestPhase;
  outcome?: TerminalPageOpenOutcome;
  failedBrowserId?: string;
}

export type TerminalPageOpenOutcome = 'loaded' | 'not-started';

export type AppLinkBrowserEvent =
  | {
      type: 'app-link-open-requested';
      requestId: string;
      url: string;
      source: AppLinkOpenRequestSource;
      awaitCompletion?: boolean;
      openInApp: boolean;
    }
  | {
      type: 'app-link-local-only-conflict';
      url: string;
    }
  | {
      type: 'settings-link-open-requested';
      requestId: string;
      url: string;
      path: string;
    }
  | {
      type: 'terminal-page-open-requested';
      requestId: string;
      url: string;
      projectId: string;
      worktreeId: string;
    };

export type DefaultBrowserRegistrationFailure =
  | 'registration-refused'
  | 'user-action-required'
  | 'unsupported';

export interface DefaultBrowserRegistrationStatus {
  enabled: boolean;
  registered: boolean;
  platform: 'darwin' | 'win32' | 'linux';
  failure?: DefaultBrowserRegistrationFailure;
}

export type BrowserServiceEvent = BrowserEvent | BrowserHandoffEvent;

export type BrowserEvent = (
  | AppLinkBrowserEvent
  | { type: 'snapshot'; browserId: string; snapshot: BrowserSessionSnapshot }
  | {
      type: 'remote-preview-opened';
      browserId: string;
      snapshot: BrowserSessionSnapshot;
    }
  | {
      type: 'remote-preview-closed';
      deviceId: string;
    }
  | {
      type: 'open-pending';
      presentation?: 'foreground' | 'background';
      browserId: string;
      projectId: string;
      worktreeId: string;
      url?: string;
      originChatTabId: string;
    }
  | {
      type: 'open-requested';
      presentation?: 'foreground' | 'background';
      browserId: string;
      snapshot: BrowserSessionSnapshot;
      originChatTabId: string;
      createdNewSession: boolean;
    }
  | {
      type: 'shortcut';
      browserId: string;
      snapshot: BrowserSessionSnapshot;
      action: BrowserShortcutEventAction;
    }
  | {
      type: 'new-tab-requested';
      presentation?: 'background';
      browserId: string;
      snapshot: BrowserSessionSnapshot;
      url: string;
      newBrowserId: string;
    }
  | { type: 'user-interaction'; browserId: string }
  | {
      type: 'find-result';
      browserId: string;
      requestId: number;
      activeMatchOrdinal: number;
      matches: number;
      finalUpdate: boolean;
    }
  | { type: 'destroyed'; browserId: string }
  | { type: 'console'; browserId: string; entry: BrowserConsoleEntry }
  | { type: 'network'; browserId: string; entry: BrowserNetworkEntry }
  | { type: 'load-failed'; browserId: string; snapshot: BrowserSessionSnapshot }
  | {
      type: 'element-picked';
      browserId: string;
      snapshot: BrowserElementSnapshot;
    }
  | { type: 'recording-step'; browserId: string; step: BrowserRecordingStep }
  | { type: 'recording-state'; browserId: string; recording: boolean }
  | {
      type: 'dialog-opened';
      browserId: string;
      dialog: BrowserJavaScriptDialog;
    }
  | {
      type: 'dialog-closed';
      browserId: string;
      dialogId: string;
    }
  | {
      type: 'file-chooser';
      browserId: string;
      chooser: BrowserFileChooser | null;
    }
  | {
      type: 'print-request';
      browserId: string;
      request: BrowserPrintRequest | null;
    }
  | {
      type: 'remote-preview-certificate';
      deviceId: string;
      request: BrowserCertificateRequest | null;
    }
  | {
      type: 'auth-request';
      browserId: string;
      request: BrowserAuthRequest | null;
    }
  | {
      type: 'transfer';
      browserId: string;
      transfer: BrowserTransfer;
    }
  | {
      type: 'download-blocked';
      browserId: string;
      blockedCount: number;
    }
) & { runtimeGeneration?: number };

export type BrowserDownloadSource = 'user' | 'agent' | 'print' | 'pdf_document';

export type BrowserTransferErrorCode =
  | 'disk_full'
  | 'download_failed'
  | 'download_rate_limited'
  | 'not_found'
  | 'not_cancellable'
  | 'not_resumable'
  | 'approval_denied'
  | 'destination_exists'
  | 'file_not_eligible'
  | 'invalid_path'
  | 'copy_failed'
  | 'file_changed'
  | 'origin_changed'
  | 'upload_failed';

export interface BrowserTransferError {
  code: BrowserTransferErrorCode;
  message: string;
}

export interface BrowserDownloadTransfer {
  kind: 'download';
  id: string;
  browserId: string;
  source: BrowserDownloadSource;
  actionId?: string;
  origin: string;
  fileName: string;
  mimeType?: string;
  receivedBytes: number;
  totalBytes: number | null;
  status: BrowserTransferStatus;
  canResume?: boolean;
  error?: BrowserTransferError;
  startedAt: number;
  endedAt?: number;
}

export interface BrowserCopyTransfer {
  kind: 'copy';
  id: string;
  browserId: string;
  sourceId: string;
  source: 'user' | 'agent';
  actionId?: string;
  destinationName: string;
  copiedBytes: number;
  totalBytes: number;
  status: BrowserTransferStatus;
  error?: BrowserTransferError;
  startedAt: number;
  endedAt?: number;
}

export type BrowserUploadStatus =
  | 'staging'
  | 'awaiting_approval'
  | 'attached'
  | 'cancelled'
  | 'denied'
  | 'failed';

export interface BrowserUploadTransfer {
  kind: 'upload';
  id: string;
  browserId: string;
  actionId?: string;
  frameOrigin: string;
  topOrigin: string;
  files: Array<{
    name: string;
    displayPath: string;
    sizeBytes: number;
    sha256?: string;
  }>;
  stagedBytes: number;
  totalBytes: number;
  status: BrowserUploadStatus;
  error?: BrowserTransferError;
  startedAt: number;
  endedAt?: number;
}

export type BrowserTransfer =
  | BrowserDownloadTransfer
  | BrowserCopyTransfer
  | BrowserUploadTransfer;

export interface BrowserListTransfersRequest {
  browserId: string;
  kind?: BrowserTransfer['kind'];
  status?: BrowserTransferStatus;
  offset?: number;
  limit?: number;
}

export interface BrowserListTransfersResult {
  transfers: BrowserTransfer[];
  total: number;
  offset: number;
  limit: number;
}

export interface BrowserCancelTransferRequest {
  browserId: string;
  transferId: string;
}

export interface BrowserCancelTransferResult {
  ok: boolean;
  transfer?: BrowserTransfer;
  error?: BrowserTransferError;
}

export type BrowserTransferCommand =
  | { kind: 'cancel'; browserId: string; transferId: string }
  | { kind: 'resume'; browserId: string; transferId: string }
  | { kind: 'show'; browserId: string; transferId: string }
  | { kind: 'save_copy'; browserId: string; transferId: string }
  | { kind: 'attach'; browserId: string; transferId: string }
  | { kind: 'allow_more'; browserId: string };

export interface BrowserTransferCommandResult {
  ok: boolean;
  transfer?: BrowserTransfer;
  error?: BrowserTransferError;
  dismissed?: boolean;
  attachPath?: string;
}

export interface BrowserSaveDownloadRequest {
  browserId: string;
  downloadId: string;
  path: string;
  overwrite?: boolean;
  timeoutMs?: number;
  approvalChat?: { projectId: string; worktreeId: string; chatId: string };
}

export interface BrowserSaveDownloadResult {
  ok: boolean;
  transfer?: BrowserCopyTransfer;
  error?: BrowserTransferError;
}

export interface BrowserSavePdfResult {
  ok: boolean;
  transfer?: BrowserDownloadTransfer;
  error?: BrowserTransferError;
}

export interface BrowserApi {
  profiles: BrowserProfilesApi;
  switchProfile(
    request: BrowserProfileSwitchRequest,
  ): Promise<BrowserProfileSwitchResult>;
  create(request: BrowserCreateRequest): Promise<BrowserSessionSnapshot>;
  destroy(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<void>;
  disposeLiveView(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<void>;
  loadWorktreeState(request: {
    projectId: string;
    worktreeId: string;
  }): Promise<LoadWorktreeBrowserStateResponse>;
  saveWorktreeState(request: SaveWorktreeBrowserStateRequest): Promise<void>;
  setActive(request: BrowserSetActiveRequest): Promise<void>;
  setBounds(request: BrowserSetBoundsRequest): Promise<void>;
  setVisible(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
    visible: boolean;
  }): Promise<void>;
  navigate(request: BrowserNavigateRequest): Promise<BrowserSessionSnapshot>;
  back(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<BrowserSessionSnapshot>;
  forward(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<BrowserSessionSnapshot>;
  reload(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<BrowserSessionSnapshot>;
  stop(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<BrowserSessionSnapshot>;
  setTheme(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
    themeMode: BrowserThemeMode;
  }): Promise<BrowserSessionSnapshot>;
  setPickMode(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
    enabled: boolean;
  }): Promise<BrowserSessionSnapshot>;
  startRecording(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<BrowserSessionSnapshot>;
  stopRecording(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<BrowserRecordingResult>;
  clearRecording(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<void>;
  findInPage(request: BrowserFindInPageRequest): Promise<number>;
  stopFindInPage(request: BrowserStopFindInPageRequest): Promise<void>;
  openExternal(request: {
    url: string;
    browserId?: string;
    signInToSharedArtifact?: boolean;
  }): Promise<void>;
  openLink(request: {
    url: string;
    signInToSharedArtifact?: boolean;
  }): Promise<void>;
  reportLinkBrowserTarget(request: { available: boolean }): void;
  resolveOpenLinkRequest(
    request: BrowserOpenLinkRequestResolution,
  ): Promise<boolean>;
  getDefaultRegistrationStatus(): Promise<DefaultBrowserRegistrationStatus>;
  onDefaultRegistrationStatusChanged(
    listener: (status: DefaultBrowserRegistrationStatus) => void,
  ): () => void;
  getConsole(request: BrowserGetConsoleRequest): Promise<BrowserConsoleEntry[]>;
  getNetwork(request: BrowserGetNetworkRequest): Promise<BrowserNetworkEntry[]>;
  screenshot(
    request: BrowserScreenshotRequest,
  ): Promise<{ attachmentPath?: string; dataUrl?: string }>;
  inputSnapshot(
    request: BrowserInputSnapshotRequest,
  ): Promise<BrowserInputSnapshotResponse>;
  inspect(request: BrowserInspectRequest): Promise<BrowserElementSnapshot>;
  getDialog(request: {
    browserId: string;
    expectedRuntimeGeneration?: number;
  }): Promise<BrowserJavaScriptDialog | null>;
  handleDialog(
    request: BrowserHandleJavaScriptDialogRequest,
  ): Promise<BrowserHandleJavaScriptDialogResponse>;
  automation(
    request: BrowserAutomationRequest,
  ): Promise<BrowserAutomationResponse>;
  listTransfers(
    request: BrowserListTransfersRequest,
  ): Promise<BrowserListTransfersResult>;
  transferCommand(
    command: BrowserTransferCommand,
  ): Promise<BrowserTransferCommandResult>;
  saveDownload(
    request: BrowserSaveDownloadRequest,
  ): Promise<BrowserSaveDownloadResult>;
  answerFileChooser(
    request: BrowserAnswerFileChooserRequest,
  ): Promise<{ ok: boolean }>;
  getFileChooser(request: {
    browserId: string;
  }): Promise<BrowserFileChooser | null>;
  savePdf(request: BrowserSavePdfRequest): Promise<BrowserSavePdfResult>;
  getPrintRequest(request: {
    browserId: string;
  }): Promise<BrowserPrintRequest | null>;
  answerPrintRequest(
    request: BrowserAnswerPrintRequestRequest,
  ): Promise<BrowserAnswerPrintRequestResult>;
  getAuthRequest(request: {
    browserId: string;
  }): Promise<BrowserAuthRequest | null>;
  answerAuthRequest(
    request: BrowserAnswerAuthRequestRequest,
  ): Promise<{ ok: boolean }>;
  answerCertificateRequest(
    request: BrowserAnswerCertificateRequestRequest,
  ): Promise<BrowserAnswerCertificateRequestResult>;
  onEvent(listener: (event: BrowserServiceEvent) => void): () => void;
}
export interface BrowserProfileSwitchResult {
  status:
    | 'complete'
    | 'cancelled'
    | 'source_reloaded_after_failure'
    | 'pending';
  browser: BrowserSessionSnapshot;
  message?: string;
  operationId?: string;
  dialog?: BrowserJavaScriptDialog;
}
