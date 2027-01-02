import type { NoteCodexConfinedWrites } from './confined-writes';
import type { CodexSettingsHooks } from './settings-check';
import type { ChildProcess } from 'node:child_process';
import type {
  ResourceGroupId,
  ResourceMetadata,
  ResourceProcessKind,
} from '@canopy/execution-engine/execution-types';
import type { ClientInfo } from './generated/ClientInfo';

export interface CodexRuntimeResourceRegistrationHandle {
  update(metadata: Partial<CodexWorkerResourceRegistration>): void;
  unregister(): void;
}

export interface CodexWorkerResourceRegistration {
  id: string;
  groupId: ResourceGroupId;
  kind: ResourceProcessKind;
  label: string;
  pid?: number;
  startedAt?: string;
  metadata?: ResourceMetadata;
}

interface CodexRuntimeDiagnosticBase {
  version: 1;
  timestamp: string;
  appProcessId: number;
  codexAppServerProcessId?: number;
}

export interface CodexRuntimeStoppedDiagnostic extends CodexRuntimeDiagnosticBase {
  kind: 'resource_codex_app_server_stopped';
  trigger:
    | 'idle-timeout'
    | 'critical-pressure'
    | 'external-auth-change'
    | 'thread-budget'
    | 'final-owner-release'
    | 'runtime-shutdown'
    | 'unresponsive-thread-request'
    | 'writer-handoff';
  stoppedCodexAppServerCount: number;
}

export interface CodexRuntimeSuspendSkippedDiagnostic extends CodexRuntimeDiagnosticBase {
  kind: 'resource_codex_app_server_suspend_skipped';
  trigger: 'critical-pressure';
  skippedReason: 'minimum-process-lifetime' | 'pressure-backoff';
  processUptimeMs?: number;
  retryAfterMs?: number;
}

export interface CodexRuntimeStdoutHoldDiagnostic extends CodexRuntimeDiagnosticBase {
  kind: 'codex_app_server_stdout_hold';
  holdKind: 'owner-admission' | 'stdout-byte-cap';
  holdOutcome: 'released' | 'detached' | 'failed' | 'discarded';
  holdDurationMs: number;
  queuedFrameCount: number;
  queuedFrameBytes: number;
  responseQueued: boolean;
}

export interface CodexRuntimeThreadCloseWaitDiagnostic extends CodexRuntimeDiagnosticBase {
  kind: 'codex_app_server_thread_close_wait';
  closeWaitOutcome: 'resumed' | 'exhausted' | 'aborted' | 'failed';
  closeWaitDurationMs: number;
  closeWaitRetryCount: number;
  closedNotificationObserved: boolean;
}

export interface CodexRuntimeRequestTimeoutDiagnostic extends CodexRuntimeDiagnosticBase {
  kind: 'codex_app_server_request_timeout';
  requestMethod: string;
  requestTimeoutMs: number;
  processUptimeMs?: number;
  busyPeerCount: number;
  pendingRequestCount: number;
  stdoutPaused: boolean;
}

export interface CodexRuntimeSharedRestartDiagnostic extends CodexRuntimeDiagnosticBase {
  kind: 'codex_app_server_shared_restart';
  restartTrigger:
    | 'turn-cancelled'
    | 'session-destroyed'
    | 'turn-start-timeout'
    | 'other';
  recoveredPeerCount: number;
  failedPeerCount: number;
  processUptimeMs?: number;
}

export interface CodexRuntimeWriterHandoffDiagnostic extends CodexRuntimeDiagnosticBase {
  kind: 'codex_app_server_writer_handoff';
  writerHandoffOutcome: 'released' | 'holder-busy' | 'no-local-holder';
  writerHandoffDurationMs: number;
}

export interface CodexRuntimeTerminationFailedDiagnostic extends CodexRuntimeDiagnosticBase {
  kind: 'codex_app_server_termination_failed';
}

export type CodexRuntimeDiagnostic =
  | CodexRuntimeStoppedDiagnostic
  | CodexRuntimeSuspendSkippedDiagnostic
  | CodexRuntimeStdoutHoldDiagnostic
  | CodexRuntimeThreadCloseWaitDiagnostic
  | CodexRuntimeRequestTimeoutDiagnostic
  | CodexRuntimeSharedRestartDiagnostic
  | CodexRuntimeWriterHandoffDiagnostic
  | CodexRuntimeTerminationFailedDiagnostic;

export interface CodexRuntimeHostHooks extends CodexSettingsHooks {
  clientInfo(): ClientInfo;
  registerProcess(
    metadata: CodexWorkerResourceRegistration,
  ): CodexRuntimeResourceRegistrationHandle;
  registerProcessOwner(process: ChildProcess): void;
  unregisterProcessOwner(process: ChildProcess): void;
  recordDiagnostic(event: CodexRuntimeDiagnostic): void;
  productDisplayName(): string;
  ownerAdmissionBudget?(): CodexOwnerAdmissionBudget | undefined;
  sandboxDeniedReadPaths?(): readonly string[];
  signalExitedAppServerGroup?(
    this: void,
    proc: ChildProcess,
    signal: NodeJS.Signals,
  ): Promise<void> | void;
  logAppServerStderr?(this: void, text: string): void;
  recordsAppServerStderr?: true;
  sharedPluginDataDir?(): string | undefined;
  readonly noteConfinedWrites?: NoteCodexConfinedWrites | undefined;
}

export interface CodexOwnerAdmissionBudget {
  bytes: number;
  frames: number;
}

export const GROUP_COMMIT_OWNER_ADMISSION_BUDGET: CodexOwnerAdmissionBudget = {
  bytes: 256 * 1024,
  frames: 64,
};

const NOOP_RESOURCE_HANDLE: CodexRuntimeResourceRegistrationHandle = {
  update: () => {},
  unregister: () => {},
};

const DEFAULT_HOOKS: CodexRuntimeHostHooks = {
  clientInfo: () => ({
    name: 'codex-runtime',
    title: 'Codex Runtime',
    version: '0.0.0',
  }),
  registerProcess: () => NOOP_RESOURCE_HANDLE,
  registerProcessOwner: () => {},
  unregisterProcessOwner: () => {},
  recordDiagnostic: () => {},
  productDisplayName: () => 'the application',
};

let hostHooks: CodexRuntimeHostHooks = DEFAULT_HOOKS;

export function configureCodexRuntimeHostHooks(
  hooks: CodexRuntimeHostHooks,
): void {
  hostHooks = hooks;
}

export function getCodexRuntimeHostHooks(): CodexRuntimeHostHooks {
  return hostHooks;
}
