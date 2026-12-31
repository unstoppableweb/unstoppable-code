// The names the Claude worker session core takes from its host. Electron main
// binds them once, before it builds the service; until then each function
// throws, so a missing binding fails loudly (the two values are undefined).
import type { ExecutionObservabilityIngest } from '@canopy/core-runtime/observability';
import type { WorkerTerminalPort } from '@canopy/core-runtime/node/terminal';
import type { CanopyInjectedToolKey } from '@canopy/execution-engine/lib/canopy-injected-tools';
import type { LedgerToolsRuntime } from '@canopy/execution-engine/node/ledger-tools/runtime';
import type {
  ClaudeTerminalHookCallbackBody,
  ClaudeTerminalHookEventName,
} from '@canopy/desktop-shared/lib/desktop-integration-transport';
import type {
  AgentProviderAuthStatus,
  ApprovalCheck,
  ApprovalMode,
  ApprovalRequestDetails,
  ApprovalRule,
  ApprovalRuleTarget,
  ChatModel,
  PersistedChatMessage,
  PreferencesData,
  TerminalSession,
  TerminalSpawnRequest,
} from '@canopy/desktop-shared/types';
import type {
  ClaudeTerminalLaunchConfig,
  ClaudeTerminalLaunchConfigInput,
  ClaudeTerminalRuntimeFile,
} from './claude-terminal-launch-config';
import type { ClaudeWorkerMemoryToolExposure } from './claude-worker-tool-exposure';

export type { ClaudeTerminalPermission } from './claude-terminal-launch-config';

/** The session route a worker registers with the host's integration server. */
export interface ClaudeWorkerSessionRoute {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  chatTurn: boolean;
  toolSurface: 'claude-worker';
  workerMemoryToolExposure: ClaudeWorkerMemoryToolExposure;
  cwd: string;
  sdkSessionId: string;
  authToken: string;
  createdAt: number;
  model?: ChatModel;
  ledgerTools?: LedgerToolsRuntime;
  pipelineAgentActions?: { executionId: string };
  reportStructuredResultSchema?: Record<string, unknown>;
  onReportStructuredResult: (payload: unknown) => {
    ok: boolean;
    error?: string;
  };
  hookHandler: (body: ClaudeTerminalHookCallbackBody) => Promise<unknown>;
}

export interface ClaudeWorkerIntegrationServer {
  registerCanopyWorktreeSessionRoute(
    route: ClaudeWorkerSessionRoute,
  ): Promise<unknown>;
  unregisterCanopyWorktreeSessionRoute(sessionKey: string): void;
  unregisterMcpProxyRoutesForSession(sessionKey: string): void;
}

export interface ApprovalOutcome {
  decision: 'allow' | 'deny';
  message?: string;
  stopTurn?: boolean;
  grantedByModeChange?: true;
}

export interface ApprovalSessionHandle {
  check(
    check: ApprovalCheck,
    display: {
      title: string;
      details: ApprovalRequestDetails;
      suggestedTarget?: ApprovalRuleTarget;
      toolUseId?: string;
    },
  ): Promise<ApprovalOutcome>;
  dispose(): void;
}

/** A worker's approval session: unattended, so it never has a window. */
export interface ClaudeWorkerApprovalSessionContext {
  sessionKey: string;
  projectId: string;
  worktreeId: string;
  chatId: string;
  chatTurn: boolean;
  provider: 'claude';
  workspaceRoot: string;
  mode: ApprovalMode;
  sessionRules: ApprovalRule[];
  getWindow: () => null;
}

export interface ClaudeWorkerTranscriptSyncRequest {
  projectId: string;
  worktreeId: string;
  chatId: string;
  sessionKey: string;
  sdkSessionId: string;
  transcriptPath?: string;
  hookEventName: ClaudeTerminalHookEventName;
  hookPayload: unknown;
  persistChatState?: boolean;
  runtimeDir?: string;
  /**
   * Keeps the transcript cursor where the host does not own the folder
   * (CAN-9909 W-a1'): reads come from `read`, never the folder.
   */
  cursorStore?: ClaudeWorkerTranscriptCursorStore;
}

export interface ClaudeWorkerTranscriptCursorStore {
  /** The cursor text the last sync wrote; undefined starts from the beginning. */
  read(): string | undefined;
  write(content: string): Promise<void>;
}

export interface ClaudeWorkerTranscriptSyncResult {
  importedMessages: PersistedChatMessage[];
  importedEvents: unknown[];
  replayedFromStart?: boolean;
}

/**
 * A worker's runtime folder, kept by core-daemon (CAN-9909 W-a1', folder
 * custody): the host never resolves or writes it.
 */
export interface ClaudeWorkerRuntimeCustody {
  /** Creates the worker's folder and answers its path. */
  create(runtimeId: string): Promise<string>;
  /** Replaces the named files in the worker's folder. */
  write(
    runtimeId: string,
    files: readonly ClaudeTerminalRuntimeFile[],
  ): Promise<void>;
  /** Removes the worker's folder. */
  remove(runtimeId: string): Promise<void>;
}

export interface ClaudeWorkerHost {
  PIPELINE_AGENT_ACTION_TOOL_KEYS: readonly CanopyInjectedToolKey[];
  ensureClaudeWorkspaceTrust: (cwd: string) => Promise<unknown>;
  buildClaudeTerminalLaunchConfig: (
    input: ClaudeTerminalLaunchConfigInput,
  ) => Promise<ClaudeTerminalLaunchConfig>;
  getDesktopIntegrationServer: () => ClaudeWorkerIntegrationServer;
  isAllowedClaudeTerminalTranscriptPath: (
    transcriptPath: string,
    runtimeDir: string,
  ) => boolean;
  syncClaudeTerminalTranscript: (
    input: ClaudeWorkerTranscriptSyncRequest,
  ) => Promise<ClaudeWorkerTranscriptSyncResult>;
  claudeWorkerRuntime: () => ClaudeWorkerRuntimeCustody;
  readPreferencesFile: () => Promise<PreferencesData>;
  getEffectiveClaudeWorkerConcurrencyLimit: (
    preferences: Pick<PreferencesData, 'workerConcurrencyLimit'> | null,
  ) => number;
  isClaudeTuiWorkersEnabled: () => boolean;
  spawnPlacedManagedTerminal: (
    request: TerminalSpawnRequest & { cwd?: string },
  ) => Promise<TerminalSession>;
  workerTerminal: WorkerTerminalPort;
  getExecutionObservabilityIngest: () => ExecutionObservabilityIngest;
  getCachedClaudeAuthStatusObserved: (
    reason: string,
    options?: { forceRefresh?: boolean },
  ) => Promise<AgentProviderAuthStatus>;
  createApprovalSession: (
    ctx: ClaudeWorkerApprovalSessionContext,
  ) => ApprovalSessionHandle;
}

const unbound = (name: string) => (): never => {
  throw new Error(`The Claude worker host is not bound: ${name}`);
};

export let PIPELINE_AGENT_ACTION_TOOL_KEYS: ClaudeWorkerHost['PIPELINE_AGENT_ACTION_TOOL_KEYS'];
export let workerTerminal: ClaudeWorkerHost['workerTerminal'];
export let ensureClaudeWorkspaceTrust: ClaudeWorkerHost['ensureClaudeWorkspaceTrust'] =
  unbound('ensureClaudeWorkspaceTrust');
export let buildClaudeTerminalLaunchConfig: ClaudeWorkerHost['buildClaudeTerminalLaunchConfig'] =
  unbound('buildClaudeTerminalLaunchConfig');
export let getDesktopIntegrationServer: ClaudeWorkerHost['getDesktopIntegrationServer'] =
  unbound('getDesktopIntegrationServer');
export let isAllowedClaudeTerminalTranscriptPath: ClaudeWorkerHost['isAllowedClaudeTerminalTranscriptPath'] =
  unbound('isAllowedClaudeTerminalTranscriptPath');
export let syncClaudeTerminalTranscript: ClaudeWorkerHost['syncClaudeTerminalTranscript'] =
  unbound('syncClaudeTerminalTranscript');
export let claudeWorkerRuntime: ClaudeWorkerHost['claudeWorkerRuntime'] =
  unbound('claudeWorkerRuntime');
export let readPreferencesFile: ClaudeWorkerHost['readPreferencesFile'] =
  unbound('readPreferencesFile');
export let getEffectiveClaudeWorkerConcurrencyLimit: ClaudeWorkerHost['getEffectiveClaudeWorkerConcurrencyLimit'] =
  unbound('getEffectiveClaudeWorkerConcurrencyLimit');
export let isClaudeTuiWorkersEnabled: ClaudeWorkerHost['isClaudeTuiWorkersEnabled'] =
  unbound('isClaudeTuiWorkersEnabled');
export let spawnPlacedManagedTerminal: ClaudeWorkerHost['spawnPlacedManagedTerminal'] =
  unbound('spawnPlacedManagedTerminal');
export let getExecutionObservabilityIngest: ClaudeWorkerHost['getExecutionObservabilityIngest'] =
  unbound('getExecutionObservabilityIngest');
export let getCachedClaudeAuthStatusObserved: ClaudeWorkerHost['getCachedClaudeAuthStatusObserved'] =
  unbound('getCachedClaudeAuthStatusObserved');
export let createApprovalSession: ClaudeWorkerHost['createApprovalSession'] =
  unbound('createApprovalSession');

let boundHost: ClaudeWorkerHost | null = null;

export function bindClaudeWorkerHost(host: ClaudeWorkerHost): void {
  if (boundHost === host) return;
  if (boundHost)
    throw new Error('The Claude worker host is already bound to another host');
  boundHost = host;
  ({
    PIPELINE_AGENT_ACTION_TOOL_KEYS,
    workerTerminal,
    ensureClaudeWorkspaceTrust,
    buildClaudeTerminalLaunchConfig,
    getDesktopIntegrationServer,
    isAllowedClaudeTerminalTranscriptPath,
    syncClaudeTerminalTranscript,
    claudeWorkerRuntime,
    readPreferencesFile,
    getEffectiveClaudeWorkerConcurrencyLimit,
    isClaudeTuiWorkersEnabled,
    spawnPlacedManagedTerminal,
    getExecutionObservabilityIngest,
    getCachedClaudeAuthStatusObserved,
    createApprovalSession,
  } = host);
}
