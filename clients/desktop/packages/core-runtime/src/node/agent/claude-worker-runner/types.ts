import type {
  ClaudeHookCallbackBody,
  ClaudeHookReply,
  CoreAgentClaudeWorkerScope,
} from '@canopy/protocol/canopy-core';
import type {
  ClaudeLaunchBinaries,
  ClaudeLaunchPlatform,
  ClaudeWorkerLaunchPorts,
} from '../claude-worker-launch';
import type { ClaudeWorkerRuntimeFiles } from '../claude-worker-runtime-files';
import type { ClaudeWorkerToolApprovalPort } from '../host-requests/claude-worker-approvals';
import type { ClaudeWorkerSignInWork } from './sign-in';
import type { TranscriptReadFs } from './transcript-read';
import type { TranscriptRootFs } from './transcript-root';

export type ClaudeWorkerMemoryExposure = 'read-write' | 'read-only' | 'none';

export type ClaudeWorkerStructuredResultOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface ClaudeWorkerRunnerStructuredResult {
  readonly inputSchema: Record<string, unknown>;
  report(payload: unknown): ClaudeWorkerStructuredResultOutcome;
}

export type ClaudeWorkerRunnerHookHandler = (
  body: ClaudeHookCallbackBody,
  signal: AbortSignal,
) => Promise<ClaudeHookReply | undefined>;

export interface ClaudeWorkerRunnerRouteRegistration {
  readonly routeId: string;
  readonly url: string;
  readonly hookUrl: string;
  readonly authorization: string;
  close(): void;
}

export interface ClaudeWorkerRunnerRouteSession {
  readonly sessionKey: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly sessionId?: string;
  readonly memoryExposure: ClaudeWorkerMemoryExposure;
  readonly hooks: ClaudeWorkerRunnerHookHandler;
  readonly structuredResult?: ClaudeWorkerRunnerStructuredResult;
  readonly signal?: AbortSignal;
}

export interface ClaudeWorkerRunnerRoutePort {
  ensureStarted?(): Promise<void>;
  register(
    session: ClaudeWorkerRunnerRouteSession,
  ): ClaudeWorkerRunnerRouteRegistration;
  has(sessionKey: string): boolean;
}

export interface ClaudeWorkerRunnerTerminalPort {
  spawn(request: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly cwd: string;
    readonly executable: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly title: string;
    readonly chatId?: string;
    readonly sessionKey?: string;
    readonly cols?: number;
    readonly rows?: number;
    readonly onExit?: (exit: {
      readonly exitCode: number | null;
      readonly signal: string | null;
    }) => void;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly terminalId: string;
    readonly unsubscribeExit?: () => void;
  }>;
  kill(terminalId: string, signal?: string): Promise<void>;
  release?(terminalId: string, signal?: string): Promise<void>;
  onExit(
    terminalId: string,
    listener: (exit: {
      readonly exitCode: number | null;
      readonly signal: string | null;
    }) => void,
  ): () => void;
  classifySpawnError?(error: unknown): 'no_terminal' | 'unconfirmed';
}

export interface ClaudeWorkerRunnerScopePort {
  resolveCwd(
    scope: CoreAgentClaudeWorkerScope,
    signal?: AbortSignal,
  ): Promise<string>;
  identify?(cwd: string, signal?: AbortSignal): Promise<string>;
  readonly scratch?: {
    create(runId: string, signal?: AbortSignal): Promise<string>;
    remove(runId: string): Promise<void>;
  };
}

export interface ClaudeWorkerRunGuard {
  mayCallTool(signal: AbortSignal): Promise<boolean>;
}

export interface ClaudeWorkerRunnerPolicyPort {
  isEnabled(signal?: AbortSignal): Promise<boolean>;
  readonly requiresStagedWork?: boolean;
  ownerAtStage?(
    projectId: string,
    signal: AbortSignal,
  ): Promise<ClaudeWorkerSignInWork['ownerAtStage']>;
  recheckOwnerAfterSpawn?(
    work: ClaudeWorkerSignInWork,
    signal: AbortSignal,
  ): Promise<void>;
  isSignedIn(
    signal?: AbortSignal,
    work?: ClaudeWorkerSignInWork,
  ): Promise<boolean>;
  guardRun?(
    work: ClaudeWorkerSignInWork,
    ended: AbortSignal,
    stop: () => void,
  ): Promise<ClaudeWorkerRunGuard>;
  concurrencyLimit(signal?: AbortSignal): Promise<number>;
}

export type ClaudeWorkerNetworkEnvironment = (
  scope: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  signal: AbortSignal,
) => Promise<Readonly<Record<string, string | undefined>>>;

export interface ClaudeWorkerRunnerOptions {
  readonly platform: ClaudeLaunchPlatform;
  readonly hostEnv: () => Readonly<Record<string, string | undefined>>;
  readonly launchPorts: ClaudeWorkerLaunchPorts;
  readonly networkEnvironment?: ClaudeWorkerNetworkEnvironment;
  readonly resolveLaunchBinaries?: (
    signal: AbortSignal,
  ) => Promise<ClaudeLaunchBinaries>;
  readonly runtimeFiles: ClaudeWorkerRuntimeFiles;
  readonly routes: ClaudeWorkerRunnerRoutePort;
  readonly approvals: ClaudeWorkerToolApprovalPort;
  readonly terminals: ClaudeWorkerRunnerTerminalPort;
  readonly scope: ClaudeWorkerRunnerScopePort;
  readonly policy?: Partial<ClaudeWorkerRunnerPolicyPort>;
  readonly workspaceTrust?: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<void | (() => Promise<void>)>;
  readonly transcriptFs?: {
    readonly rootFs?: TranscriptRootFs;
    readonly readFs?: TranscriptReadFs;
  };
  readonly allowedTranscriptRoots?: readonly string[];
  readonly allowedOwnerPrincipalId?: string;
  readonly trustedForwarderPrincipalId?: string;
  readonly onAfterShutdown?: () => Promise<void>;
  readonly now?: () => number;
  readonly maxStagedRuns?: number;
  readonly maxQueuedRuns?: number;
  readonly maxRetainedSettled?: number;
  readonly maxEventSubscribers?: number;
  readonly maxWaitersPerRun?: number;
  readonly defaultTimeoutMs?: number;
  readonly defaultStartupTimeoutMs?: number;
  readonly transcriptReadTimeoutMs?: number;
}
