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

/*
 * Portable port interfaces for the daemon Claude worker runner (CAN-9909 B4).
 * Zero Electron, desktop-shared, or execution-engine runtime imports.
 */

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

/** B1 Canopy tool server route port for unattended Claude workers. */
export interface ClaudeWorkerRunnerRoutePort {
  ensureStarted?(): Promise<void>;
  register(
    session: ClaudeWorkerRunnerRouteSession,
  ): ClaudeWorkerRunnerRouteRegistration;
  has(sessionKey: string): boolean;
}

/** Exact-environment managed terminal port backed by a private supervisor. */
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
    /**
     * Aborts a create that has not reached the OS spawn yet. A terminal that
     * was already created is still returned and released by the runner.
     */
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly terminalId: string;
    readonly unsubscribeExit?: () => void;
  }>;
  kill(terminalId: string, signal?: string): Promise<void>;
  /** Stops the process tree and waits for confirmed exit before returning. */
  release?(terminalId: string, signal?: string): Promise<void>;
  onExit(
    terminalId: string,
    listener: (exit: {
      readonly exitCode: number | null;
      readonly signal: string | null;
    }) => void,
  ): () => void;
  /**
   * Classifies a rejected `spawn`: `no_terminal` proves no PTY exists, so the
   * runtime folder may be removed. Defaults to `unconfirmed` (folder kept).
   */
  classifySpawnError?(error: unknown): 'no_terminal' | 'unconfirmed';
}

/** Daemon-owned working-directory resolver: callers never pass host paths. */
export interface ClaudeWorkerRunnerScopePort {
  resolveCwd(
    scope: CoreAgentClaudeWorkerScope,
    signal?: AbortSignal,
  ): Promise<string>;
  /**
   * Opaque identity of the resolved directory (canonical path plus file
   * identity). Captured at stage and rechecked before launch and right before
   * spawn, so a directory replaced at the same path is never launched.
   */
  identify?(cwd: string, signal?: AbortSignal): Promise<string>;
  /**
   * Private per-run working folder for a worker with no checkout scope,
   * keyed by the run's runtime id. Removed only after the terminal exit is
   * confirmed, with the runtime folder.
   */
  readonly scratch?: {
    create(runId: string, signal?: AbortSignal): Promise<string>;
    remove(runId: string): Promise<void>;
  };
}

/** Daemon-owned eligibility and concurrency policy for Claude workers. */
export interface ClaudeWorkerRunnerPolicyPort {
  isEnabled(signal?: AbortSignal): Promise<boolean>;
  /** A workspace-dependent login check cannot run without a live stage. */
  readonly requiresStagedWork?: boolean;
  /** Captures the owner once, before the stage does any other async work. */
  ownerAtStage?(
    projectId: string,
    signal: AbortSignal,
  ): Promise<ClaudeWorkerSignInWork['ownerAtStage']>;
  /** Refusal tears down the newly created terminal before publishing it. */
  recheckOwnerAfterSpawn?(
    work: ClaudeWorkerSignInWork,
    signal: AbortSignal,
  ): Promise<void>;
  /** `false` is signed out; a live check refuses with `ClaudeWorkerSignInRefusedError`. */
  isSignedIn(
    signal?: AbortSignal,
    work?: ClaudeWorkerSignInWork,
  ): Promise<boolean>;
  /**
   * A last, cheap look at the sign-in right before the spawn, for a host whose
   * `isSignedIn` is a live check (CAN-10760). Absent, there is none.
   */
  isStillSignedIn?(
    signal?: AbortSignal,
    work?: ClaudeWorkerSignInWork,
  ): Promise<boolean>;
  concurrencyLimit(signal?: AbortSignal): Promise<number>;
}

export interface ClaudeWorkerRunnerOptions {
  readonly platform: ClaudeLaunchPlatform;
  readonly hostEnv: () => Readonly<Record<string, string | undefined>>;
  readonly launchPorts: ClaudeWorkerLaunchPorts;
  /**
   * Resolves `claude`, `rg`, `rtk`, and the private hook Node per launch. A
   * rejection refuses only that launch (`launch_failed`). When present it
   * replaces `launchPorts.binaries`.
   */
  readonly resolveLaunchBinaries?: (
    signal: AbortSignal,
  ) => Promise<ClaudeLaunchBinaries>;
  readonly runtimeFiles: ClaudeWorkerRuntimeFiles;
  readonly routes: ClaudeWorkerRunnerRoutePort;
  readonly approvals: ClaudeWorkerToolApprovalPort;
  readonly terminals: ClaudeWorkerRunnerTerminalPort;
  readonly scope: ClaudeWorkerRunnerScopePort;
  readonly policy?: Partial<ClaudeWorkerRunnerPolicyPort>;
  /**
   * Writes Claude workspace trust for the launch folder. May return a release
   * that undoes exactly that write; the runner calls it when it removes a
   * per-run scratch folder (every exit path), so scratch trust never persists.
   */
  readonly workspaceTrust?: (
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<void | (() => Promise<void>)>;
  /**
   * Host file-system ports for #14856's pinned, handle-anchored transcript
   * reader (Darwin `openAt`/`statAt`, Linux statx identity, Windows native
   * directory handles). Without them transcript reads fail closed.
   */
  readonly transcriptFs?: {
    readonly rootFs?: TranscriptRootFs;
    readonly readFs?: TranscriptReadFs;
  };
  /** Additional root directories trusted for Claude JSONL transcript reads. */
  readonly allowedTranscriptRoots?: readonly string[];
  readonly allowedOwnerPrincipalId?: string;
  /**
   * Optional trusted in-process forwarder principal (set only by core-daemon
   * when the outer bundled graph has already authenticated `owning-core`).
   */
  readonly trustedForwarderPrincipalId?: string;
  /** Optional teardown hook run in graph stop phase 4 after workers drain. */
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
