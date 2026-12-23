import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_CLAUDE_WORKER_MAX_LIST_ITEMS,
  CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
  CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS,
  WORKER_AGENT_CLAUDE_WORKER_ERRORS,
  WORKER_AGENT_CLAUDE_WORKER_RETRYABLE_ERRORS,
  WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyJsonValue,
  type ClaudeHookCallbackBody,
  type ClaudeHookReply,
  type CoreAgentClaudeWorkerCancelParams,
  type CoreAgentClaudeWorkerCancelResult,
  type CoreAgentClaudeWorkerEventsItem,
  type CoreAgentClaudeWorkerGetParams,
  type CoreAgentClaudeWorkerGetResult,
  type CoreAgentClaudeWorkerListParams,
  type CoreAgentClaudeWorkerListResult,
  type CoreAgentClaudeWorkerRetryParams,
  type CoreAgentClaudeWorkerRetryResult,
  type CoreAgentClaudeWorkerSnapshot,
  type CoreAgentClaudeWorkerStageParams,
  type CoreAgentClaudeWorkerStageResult,
  type CoreAgentClaudeWorkerStatus,
  type WorkerAgentClaudeWorkerResult,
  type WorkerAgentHelperUsage,
} from '@canopy/protocol/canopy-core';
import { TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL } from '@canopy/protocol/terminal';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import {
  buildClaudeWorkerLaunch,
  type ClaudeLaunchPermission,
  type ClaudeLaunchPlatform,
  type ClaudeWorkerLaunchInput,
  type ClaudeWorkerLaunchPorts,
} from '../claude-worker-launch';
import type { ClaudeWorkerApprovalSession } from '../host-requests/claude-worker-approvals';
import {
  parseStructuredOutputSchema,
  validateStructuredOutputReport,
} from './schema-validation';
import {
  ClaudeWorkerSignInRefusedError,
  type ClaudeWorkerSignInWork,
} from './sign-in';
import {
  ClaudeWorkerSpawnConfirmedNoTerminalError,
  ClaudeWorkerSpawnLifecycle,
  type ClaudeWorkerTerminalExit,
} from './spawn-lifecycle';
import {
  readClaudeTranscriptSummary,
  truncateWorkerFinalText,
  type ClaudeTranscriptSummary,
} from './transcript';
import {
  pinTranscriptRoot,
  type PinnedTranscriptRoot,
} from './transcript-root';
import type {
  ClaudeWorkerRunnerOptions,
  ClaudeWorkerRunnerRouteRegistration,
  ClaudeWorkerStructuredResultOutcome,
} from './types';

const DEFAULT_MAX_STAGED_RUNS = 256;
const DEFAULT_MAX_QUEUED_RUNS = 64;
const DEFAULT_MAX_RETAINED_SETTLED = 256;
const DEFAULT_MAX_EVENT_SUBSCRIBERS = 32;
const DEFAULT_MAX_WAITERS_PER_RUN = 32;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_STARTUP_TIMEOUT_MS = 60 * 1000;
const DEFAULT_TRANSCRIPT_READ_TIMEOUT_MS = 5_000;
const DEFAULT_CONCURRENCY_LIMIT = 2;
const CONCURRENCY_LIMIT_READ_TIMEOUT_MS = 2_000;

/**
 * The launch builder places the prompt and appended system prompt in argv.
 * Linux caps one argument at MAX_ARG_STRLEN (128 KiB including the NUL),
 * macOS caps argv plus env at ARG_MAX (1 MiB), and Windows caps the whole
 * command line at 32,767 UTF-16 units. Stage refuses what cannot launch.
 */
const POSIX_MAX_PROMPT_ARG_BYTES = 128 * 1024 - 1;
// Conservative macOS budget: older releases report ARG_MAX as 256 KiB for
// argv plus env; stage leaves room for the other flags and the environment.
const DARWIN_MAX_PROMPT_TOTAL_BYTES = 192 * 1024;
const WIN32_MAX_PROMPT_TOTAL_UNITS = 24 * 1024;
const WIN32_MAX_COMMAND_LINE_UNITS = 32_767;
const DARWIN_ARG_MAX_BYTES = 256 * 1024;

const REPORT_STRUCTURED_RESULT_TOOL = 'ReportStructuredResult';
const RESOURCE_EXHAUSTED_MESSAGE =
  'Too many requests in flight on this connection.';

type CoreErrorCode = `core.${string}.${string}`;

const SIGN_IN_REFUSAL_CODES = {
  sign_in_required: 'worker.agent.claudeWorkerSignInRequired',
  sign_in_unchecked: 'worker.agent.claudeWorkerSignInUnchecked',
  sign_in_unsupported: 'worker.agent.claudeWorkerSignInUnsupported',
} as const;

const [, SIGN_IN_UNCHECKED_MESSAGE] =
  WORKER_AGENT_CLAUDE_WORKER_ERRORS['worker.agent.claudeWorkerSignInUnchecked'];
const [, SIGN_IN_UNSUPPORTED_MESSAGE] =
  WORKER_AGENT_CLAUDE_WORKER_ERRORS[
    'worker.agent.claudeWorkerSignInUnsupported'
  ];

type FailureReason = NonNullable<CoreAgentClaudeWorkerSnapshot['reason']>;
type FailureCause = FailureReason | ClaudeWorkerSignInRefusedError['reason'];

type SettledOutcome = (
  | {
      readonly status: 'success';
      readonly value: CanopyJsonValue;
      readonly finalText: string;
      readonly usage: WorkerAgentHelperUsage;
    }
  | {
      readonly status: 'failure' | 'interrupted';
      readonly reason: FailureCause;
      readonly errorMessage: string;
      readonly finalText: string;
      readonly usage: WorkerAgentHelperUsage;
    }
  | {
      readonly status: 'cancelled';
      readonly finalText: string;
      readonly usage: WorkerAgentHelperUsage;
    }
) & {
  /** This session's bounded transcript rows, for helper task records. */
  readonly transcriptJsonl?: string;
};

interface StagedRun {
  readonly signInWork: ClaudeWorkerSignInWork;
  readonly workerRunId: string;
  readonly ownerPrincipalId: string;
  readonly params: CoreAgentClaudeWorkerStageParams;
  readonly cwd: string;
  /** Directory identity captured at stage, rechecked before launch and spawn. */
  readonly cwdIdentity: string | undefined;
  readonly structuredSchema: Record<string, unknown> | null;
  readonly stagedAt: number;
  readonly stageKey: string | undefined;
  consumed: boolean;
}

interface WorkerRecord {
  readonly workerId: string;
  readonly workerRunId: string;
  readonly ownerPrincipalId: string;
  readonly staged: StagedRun;
  readonly model: string | undefined;
  readonly startedAt: number;
  finishedAt: number | undefined;
  status: CoreAgentClaudeWorkerStatus;
  terminalId: string | undefined;
  settledResult: WorkerAgentClaudeWorkerResult | undefined;
  failureReason: FailureReason | undefined;
  errorMessage: string | undefined;
  /**
   * The current launch's abort. An in-place restart replaces it with a fresh
   * controller when it requeues the same record (CAN-9909).
   */
  runAbort: AbortController;
  readonly waiters: Set<(result: WorkerAgentClaudeWorkerResult) => void>;
  executionPromise: Promise<void> | undefined;
  settleInFlight: boolean;
  /**
   * Set by an in-place restart just before it aborts the current launch: the
   * cancelled settle then requeues this same record (same workerId and
   * workerRunId, waiters kept) instead of finalizing it.
   */
  restartRequested: boolean;
}

type IdempotencyRecord<T> =
  | {
      readonly status: 'pending';
      readonly fingerprint: string;
      readonly promise: Promise<T>;
    }
  | {
      readonly status: 'settled';
      readonly fingerprint: string;
      readonly result: T;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (!isPlainObject(value)) {
    return JSON.stringify(value);
  }
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(
      ([key, entryValue]) =>
        `${JSON.stringify(key)}:${canonicalJson(entryValue)}`,
    )
    .join(',')}}`;
}

function fingerprintOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function workerCodedError(
  code: keyof typeof WORKER_AGENT_CLAUDE_WORKER_ERRORS,
): CanopyOperationError {
  const [kind, message] = WORKER_AGENT_CLAUDE_WORKER_ERRORS[code];
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: {
      kind: WORKER_AGENT_CLAUDE_WORKER_RETRYABLE_ERRORS.has(code)
        ? 'same_idempotency_key'
        : 'never',
    },
  });
}

function workerPermissionDenied(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: 'The caller is not permitted to perform this operation.',
    retry: { kind: 'never' },
  });
}

function workerResourceExhausted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'resource_exhausted',
    message: RESOURCE_EXHAUSTED_MESSAGE,
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

function coreError(
  kind:
    | 'permission_denied'
    | 'invalid_argument'
    | 'failed_precondition'
    | 'conflict'
    | 'not_found'
    | 'resource_exhausted'
    | 'unavailable',
  code: CoreErrorCode | undefined,
  message: string,
  retry: 'never' | 'same_idempotency_key' = 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    ...(code !== undefined && { code }),
    message,
    retry: { kind: retry },
  });
}

/** Evicts the oldest settled replays only; pending reservations are never evicted. */
function pruneSettledOldest<K, T>(
  map: Map<K, IdempotencyRecord<T>>,
  maxEntries: number,
): void {
  if (map.size <= maxEntries) return;
  for (const [key, entry] of map) {
    if (map.size <= maxEntries) break;
    if (entry.status === 'settled') map.delete(key);
  }
}

function countPending<K, T>(map: Map<K, IdempotencyRecord<T>>): number {
  let pending = 0;
  for (const entry of map.values())
    if (entry.status === 'pending') pending += 1;
  return pending;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new DOMException('This operation was aborted', 'AbortError');
}

/**
 * Settles with `work` or rejects as soon as `signal` aborts, so a stalled
 * port can never hold an execution slot past a watchdog or cancel. A value
 * that arrives after the abort is handed to `onLate` for cleanup.
 */
function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  onLate?: (value: T) => void | Promise<void>,
): Promise<T> {
  if (signal.aborted) {
    void work.then(
      (value) => onLate?.(value),
      () => undefined,
    );
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const onAbort = (): void => {
      if (done) return;
      done = true;
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (done) {
          void Promise.resolve()
            .then(() => onLate?.(value))
            .catch(() => undefined);
          return;
        }
        done = true;
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        if (done) return;
        done = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** Length of one argument as libuv quotes it into a Windows command line. */
function win32QuotedLength(arg: string): number {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg.length;
  let length = 2;
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    length += ch === '"' ? 2 * backslashes + 2 : backslashes + ch.length;
    backslashes = 0;
  }
  return length + 2 * backslashes;
}

const APPEND_SYSTEM_PROMPT_FLAG = '--append-system-prompt=';

/**
 * Refuses at stage a prompt pair that cannot fit the host command line once
 * serialized as the launch builder does (`--append-system-prompt=<text>`,
 * `-- <prompt>`), including Windows quoting.
 */
function promptArgvRefusal(
  platform: ClaudeLaunchPlatform,
  prompt: string,
  systemPrompt: string | undefined,
): string | undefined {
  const systemArg =
    systemPrompt !== undefined && systemPrompt.length > 0
      ? `${APPEND_SYSTEM_PROMPT_FLAG}${systemPrompt}`
      : undefined;
  if (platform === 'win32') {
    const total =
      win32QuotedLength(prompt) +
      (systemArg !== undefined ? win32QuotedLength(systemArg) + 1 : 0);
    return total > WIN32_MAX_PROMPT_TOTAL_UNITS
      ? 'The Claude worker prompt and system prompt exceed the Windows command-line limit.'
      : undefined;
  }
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  const systemBytes =
    systemArg !== undefined ? Buffer.byteLength(systemArg, 'utf8') : 0;
  // Only Linux caps one argument (MAX_ARG_STRLEN); macOS caps the total.
  if (
    platform === 'linux' &&
    (promptBytes > POSIX_MAX_PROMPT_ARG_BYTES ||
      systemBytes > POSIX_MAX_PROMPT_ARG_BYTES)
  ) {
    return 'The Claude worker prompt or system prompt exceeds the per-argument command-line limit.';
  }
  if (
    platform === 'darwin' &&
    promptBytes + systemBytes > DARWIN_MAX_PROMPT_TOTAL_BYTES
  ) {
    return 'The Claude worker prompt and system prompt exceed the macOS command-line limit.';
  }
  return undefined;
}

/** Whether the assembled launch fits the host's exec limits. */
function assembledCommandFits(
  platform: ClaudeLaunchPlatform,
  executable: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
): boolean {
  if (platform === 'win32') {
    let total = win32QuotedLength(executable);
    for (const arg of args) total += 1 + win32QuotedLength(arg);
    return total <= WIN32_MAX_COMMAND_LINE_UNITS;
  }
  let total = 0;
  for (const value of [executable, ...args]) {
    const bytes = Buffer.byteLength(value, 'utf8') + 1;
    if (platform === 'linux' && bytes > POSIX_MAX_PROMPT_ARG_BYTES + 1)
      return false;
    total += bytes;
  }
  for (const [key, value] of Object.entries(env)) {
    total +=
      Buffer.byteLength(key, 'utf8') + Buffer.byteLength(value, 'utf8') + 2;
  }
  return platform !== 'darwin' || total <= DARWIN_ARG_MAX_BYTES;
}

function failureMessageFor(reason: FailureCause): string {
  switch (reason) {
    case 'disabled':
      return 'Claude workers are turned off.';
    case 'sign_in_required':
      return 'Claude sign-in is required to run a worker.';
    case 'sign_in_unchecked':
      return SIGN_IN_UNCHECKED_MESSAGE;
    case 'sign_in_unsupported':
      return SIGN_IN_UNSUPPORTED_MESSAGE;
    case 'launch_failed':
      return 'The Claude worker could not start.';
    case 'startup_timeout':
      return 'The Claude worker did not start in time.';
    case 'timeout':
      return 'The Claude worker timed out.';
    case 'invalid_output':
      return 'The Claude worker did not report a valid structured result.';
    case 'failed':
      return 'The Claude worker failed.';
  }
}

function extractStringField(payload: unknown, key: string): string | undefined {
  if (!isPlainObject(payload)) return undefined;
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  if (timeoutMs <= 0) return fallback;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Native Claude permissions for an unattended worker. Every tool call is
 * gated by the B2 `PreToolUse` hook, so the default is the desktop worker
 * posture (`bypassPermissions`: no interactive native prompt can stall the
 * PTY). Plan mode is honoured natively: a plan-mode worker launches in
 * `plan` and never with the dangerous-skip flag.
 */
function nativePermissionFor(
  params: CoreAgentClaudeWorkerStageParams,
): ClaudeLaunchPermission {
  const planMode = params.approval?.planMode === true;
  const explicit = params.permission;
  if (!explicit) {
    return planMode
      ? { permissionMode: 'plan' }
      : {
          permissionMode: 'bypassPermissions',
          allowDangerouslySkipPermissions: true,
        };
  }
  // Plan mode always launches native `plan`; a writing mode was refused at
  // stage, so an explicit permission here can only narrow tools.
  return {
    ...(planMode
      ? { permissionMode: 'plan' as const }
      : {
          ...(explicit.permissionMode !== undefined && {
            permissionMode: explicit.permissionMode,
          }),
          ...(explicit.allowDangerouslySkipPermissions !== undefined && {
            allowDangerouslySkipPermissions:
              explicit.allowDangerouslySkipPermissions,
          }),
        }),
    ...(explicit.tools !== undefined && { tools: explicit.tools }),
    ...(explicit.allowedTools !== undefined && {
      allowedTools: explicit.allowedTools,
    }),
    ...(explicit.disallowedTools !== undefined && {
      disallowedTools: explicit.disallowedTools,
    }),
  };
}

/** A plan-mode approval cannot be paired with a native mode that writes. */
function permissionConflictsWithPlanMode(
  params: CoreAgentClaudeWorkerStageParams,
): boolean {
  if (params.approval?.planMode !== true || !params.permission) return false;
  const { permissionMode, allowDangerouslySkipPermissions } = params.permission;
  return (
    (permissionMode !== undefined && permissionMode !== 'plan') ||
    allowDangerouslySkipPermissions === true
  );
}

function buildSnapshot(record: WorkerRecord): CoreAgentClaudeWorkerSnapshot {
  const { scope, kind, label } = record.staged.params;
  const canRetry =
    record.status === 'failure' ||
    record.status === 'interrupted' ||
    record.status === 'cancelled';
  return {
    workerId: record.workerId,
    workerRunId: record.workerRunId,
    kind,
    label,
    status: record.status,
    startedAt: record.startedAt,
    ...(record.finishedAt !== undefined && { finishedAt: record.finishedAt }),
    ...(scope.projectId !== undefined && { projectId: scope.projectId }),
    ...(scope.worktreeId !== undefined && { worktreeId: scope.worktreeId }),
    ...(scope.chatId !== undefined && { chatId: scope.chatId }),
    ...(record.terminalId !== undefined && { terminalId: record.terminalId }),
    ...(record.model !== undefined && { model: record.model }),
    ...(record.failureReason !== undefined && { reason: record.failureReason }),
    ...(record.errorMessage !== undefined && { error: record.errorMessage }),
    canRetry,
  };
}

export interface ClaudeWorkerRunner {
  /** Core-plane runtime module (`core.agent.claudeWorker.{stage,cancel,get}`). */
  readonly coreModule: RuntimeModule;
  /** Worker-plane runtime module (`worker.agent.claudeWorker.{run,result}`). */
  readonly workerModule: RuntimeModule;
  /** Cancels every queued and active worker and waits for cleanup. */
  close(): Promise<void>;
}

/**
 * Daemon-hosted Claude worker runner (CAN-9909 B4 Batch 1).
 *
 * Composes B1 (`canopyToolServer.claudeWorkers`), B2 (`claudeWorkerApprovals`),
 * B3a-v2 (`buildClaudeWorkerLaunch`), `claude_worker_runtime` single writer,
 * and exact-environment private-supervisor `TerminalEngine` execution behind
 * the 5 Batch 1 protocol operations.
 */
export function createClaudeWorkerRunner(
  options: ClaudeWorkerRunnerOptions,
): ClaudeWorkerRunner {
  const ownerPrincipalId =
    options.allowedOwnerPrincipalId ?? CANOPY_DAEMON_OWNER_PRINCIPAL_ID;
  const trustedForwarderPrincipalId = options.trustedForwarderPrincipalId;
  const now = options.now ?? ((): number => Date.now());
  const maxStagedRuns = options.maxStagedRuns ?? DEFAULT_MAX_STAGED_RUNS;
  const maxQueuedRuns = options.maxQueuedRuns ?? DEFAULT_MAX_QUEUED_RUNS;
  const maxRetainedSettled =
    options.maxRetainedSettled ?? DEFAULT_MAX_RETAINED_SETTLED;
  const maxEventSubscribers =
    options.maxEventSubscribers ?? DEFAULT_MAX_EVENT_SUBSCRIBERS;
  const maxWaitersPerRun =
    options.maxWaitersPerRun ?? DEFAULT_MAX_WAITERS_PER_RUN;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultStartupTimeoutMs =
    options.defaultStartupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const transcriptReadTimeoutMs =
    options.transcriptReadTimeoutMs ?? DEFAULT_TRANSCRIPT_READ_TIMEOUT_MS;

  const stagedByRunId = new Map<string, StagedRun>();
  const stageIdempotency = new Map<
    string,
    IdempotencyRecord<CoreAgentClaudeWorkerStageResult>
  >();
  const runIdempotency = new Map<
    string,
    IdempotencyRecord<{
      readonly workerRunId: string;
      readonly workerId: string;
    }>
  >();
  const retryIdempotency = new Map<
    string,
    IdempotencyRecord<CoreAgentClaudeWorkerRetryResult>
  >();
  // Request signal of each in-flight run or retry admission, for same-key
  // replays.
  const pendingOrigins = new WeakMap<Promise<unknown>, AbortSignal>();
  // Evict oldest SETTLED retry keys only: a pending reservation must stay so
  // a same-key replay joins it instead of starting a second admission.
  const pruneSettledRetryKeys = (max: number): void => {
    if (retryIdempotency.size <= max) return;
    for (const [key, entry] of retryIdempotency) {
      if (retryIdempotency.size <= max) break;
      if (entry.status === 'settled') retryIdempotency.delete(key);
    }
  };

  let nextEventSubscriberId = 0;
  const eventSubscribers = new Map<
    number,
    {
      readonly ownerPrincipalId: string;
      readonly emit: (item: CoreAgentClaudeWorkerEventsItem) => void;
    }
  >();

  const emitWorkerEvent = (
    recordOwnerPrincipalId: string,
    item: CoreAgentClaudeWorkerEventsItem,
  ): void => {
    if (eventSubscribers.size === 0) return;
    for (const subscriber of [...eventSubscribers.values()]) {
      if (subscriber.ownerPrincipalId !== recordOwnerPrincipalId) continue;
      try {
        subscriber.emit(item);
      } catch {
        // Isolate subscriber delivery errors from runner execution.
      }
    }
  };

  const recordsByRunId = new Map<string, WorkerRecord>();
  const recordsByWorkerId = new Map<string, WorkerRecord>();
  const settledOrder: WorkerRecord[] = [];
  const queue: WorkerRecord[] = [];
  let activeCount = 0;
  let closed = false;
  let pumpScheduled = false;
  // Single-flight pump: a newer trigger during the async limit read reruns
  // the loop with a fresh read instead of racing an older read's limit.
  let pumping = false;
  let pumpAgain = false;

  const requireOwner = (caller: CanopyCallerDescriptor): void => {
    if (caller.principalId !== ownerPrincipalId) {
      throw coreError(
        'permission_denied',
        undefined,
        'The caller is not permitted to perform this operation.',
      );
    }
  };

  const isAuthorizedWorkerCaller = (caller: CanopyCallerDescriptor): boolean =>
    caller.principalId === ownerPrincipalId ||
    (trustedForwarderPrincipalId !== undefined &&
      caller.principalId === trustedForwarderPrincipalId);

  const callerMatchesRecordOwner = (
    caller: CanopyCallerDescriptor,
    recordOwnerPrincipalId: string,
  ): boolean =>
    caller.principalId === recordOwnerPrincipalId ||
    (trustedForwarderPrincipalId !== undefined &&
      caller.principalId === trustedForwarderPrincipalId);

  const lookupRecord = (
    workerId: string | undefined,
    workerRunId: string | undefined,
  ): WorkerRecord | undefined => {
    const byWorker =
      workerId !== undefined ? recordsByWorkerId.get(workerId) : undefined;
    const byRun =
      workerRunId !== undefined ? recordsByRunId.get(workerRunId) : undefined;
    if (workerId !== undefined && workerRunId !== undefined) {
      if (!byWorker || !byRun || byWorker !== byRun) return undefined;
      return byWorker;
    }
    return byWorker ?? byRun;
  };

  const pruneStagedRuns = (): void => {
    while (stagedByRunId.size > maxStagedRuns) {
      const oldest = stagedByRunId.entries().next().value;
      if (!oldest) break;
      const [oldestRunId, oldestStaged] = oldest;
      stagedByRunId.delete(oldestRunId);
      if (oldestStaged.stageKey !== undefined) {
        const entry = stageIdempotency.get(oldestStaged.stageKey);
        if (
          entry?.status === 'settled' &&
          entry.result.workerRunId === oldestRunId
        ) {
          stageIdempotency.delete(oldestStaged.stageKey);
        }
      }
    }
  };

  /**
   * No run can use this stage again. Its keyed replay goes with it, so the
   * same stage key stages a fresh run instead of replaying a spent id.
   */
  const spendStage = (staged: StagedRun): void => {
    staged.consumed = true;
    stagedByRunId.delete(staged.workerRunId);
    if (staged.stageKey === undefined) return;
    const replay = stageIdempotency.get(staged.stageKey);
    if (
      replay?.status === 'settled' &&
      replay.result.workerRunId === staged.workerRunId
    )
      stageIdempotency.delete(staged.stageKey);
  };

  const retainSettled = (record: WorkerRecord): void => {
    settledOrder.push(record);
    while (settledOrder.length > maxRetainedSettled) {
      const evicted = settledOrder.shift();
      if (!evicted) break;
      if (recordsByRunId.get(evicted.workerRunId) === evicted) {
        recordsByRunId.delete(evicted.workerRunId);
      }
      if (recordsByWorkerId.get(evicted.workerId) === evicted) {
        recordsByWorkerId.delete(evicted.workerId);
      }
    }
  };

  const finalizeRecord = (
    record: WorkerRecord,
    outcome: SettledOutcome,
  ): void => {
    if (record.settledResult !== undefined) return;
    record.finishedAt = now();
    record.status = outcome.status;
    let wireResult: WorkerAgentClaudeWorkerResult;
    if (outcome.status === 'success') {
      wireResult = {
        workerRunId: record.workerRunId,
        workerId: record.workerId,
        status: 'success',
        usage: outcome.usage,
        finalText: truncateWorkerFinalText(outcome.finalText),
        value: outcome.value,
      };
    } else if (outcome.status === 'cancelled') {
      wireResult = {
        workerRunId: record.workerRunId,
        workerId: record.workerId,
        status: 'cancelled',
        usage: outcome.usage,
        finalText: truncateWorkerFinalText(outcome.finalText),
      };
    } else {
      // Version 1 has a closed reason set. Keep the specific login failure
      // in the snapshot and event error text. Only a sign-out asks for login.
      record.failureReason =
        outcome.reason === 'sign_in_unchecked' ||
        outcome.reason === 'sign_in_unsupported'
          ? 'launch_failed'
          : outcome.reason;
      record.errorMessage = outcome.errorMessage;
      wireResult = {
        workerRunId: record.workerRunId,
        workerId: record.workerId,
        status: outcome.status,
        reason: record.failureReason,
        usage: outcome.usage,
        finalText: truncateWorkerFinalText(outcome.finalText),
      };
    }
    if (
      outcome.transcriptJsonl !== undefined &&
      outcome.transcriptJsonl !== ''
    ) {
      wireResult = { ...wireResult, transcriptJsonl: outcome.transcriptJsonl };
    }
    record.settledResult = wireResult;
    const canRetry =
      record.status === 'failure' ||
      record.status === 'interrupted' ||
      record.status === 'cancelled';
    emitWorkerEvent(record.ownerPrincipalId, {
      type: 'updated',
      workerId: record.workerId,
      workerRunId: record.workerRunId,
      patch: {
        status: record.status,
        ...(record.finishedAt !== undefined && {
          finishedAt: record.finishedAt,
        }),
        ...(record.failureReason !== undefined && {
          reason: record.failureReason,
        }),
        ...(record.errorMessage !== undefined && {
          error: record.errorMessage,
        }),
        canRetry,
      },
    });
    emitWorkerEvent(record.ownerPrincipalId, {
      type: 'exited',
      workerId: record.workerId,
      workerRunId: record.workerRunId,
      status: record.status,
      ...(record.finishedAt !== undefined && {
        finishedAt: record.finishedAt,
      }),
      ...(record.failureReason !== undefined && {
        reason: record.failureReason,
      }),
      ...(record.errorMessage !== undefined && {
        error: record.errorMessage,
      }),
      canRetry,
    });
    for (const waiter of record.waiters) {
      waiter(wireResult);
    }
    record.waiters.clear();
    retainSettled(record);
  };

  const allowedTranscriptRootsFor = (runtimeDir: string): string[] => {
    const roots: string[] = [runtimeDir];
    if (options.launchPorts.claudeConfigDir) {
      roots.push(join(options.launchPorts.claudeConfigDir, 'projects'));
    }
    const env = options.hostEnv();
    const home = env.HOME ?? env.USERPROFILE;
    if (home) {
      roots.push(join(home, '.claude', 'projects'));
    }
    if (options.allowedTranscriptRoots) {
      roots.push(...options.allowedTranscriptRoots);
    }
    return roots;
  };

  /**
   * Pins each allowed root by identity, then reads through #14856's
   * handle-anchored reader. A root that cannot be pinned is skipped; with no
   * pinned root, or no capable file-system port on this host, the read fails
   * closed to an empty summary and the Stop hook's last message stands.
   */
  const readPinnedTranscript = async (
    transcriptPath: string,
    sessionId: string,
    roots: readonly string[],
    signal: AbortSignal,
  ): Promise<ClaudeTranscriptSummary> => {
    const pinned: PinnedTranscriptRoot[] = [];
    for (const root of roots) {
      if (signal.aborted) break;
      try {
        pinned.push(
          await pinTranscriptRoot(root, {
            platform: options.platform,
            signal,
            ...(options.transcriptFs?.rootFs && {
              fs: options.transcriptFs.rootFs,
            }),
          }),
        );
      } catch {
        // An unpinnable root is never read.
      }
    }
    return readClaudeTranscriptSummary(transcriptPath, sessionId, pinned, {
      platform: options.platform,
      signal,
      ...(options.transcriptFs?.rootFs && {
        rootFs: options.transcriptFs.rootFs,
      }),
      ...(options.transcriptFs?.readFs && {
        readFs: options.transcriptFs.readFs,
      }),
    });
  };

  const schedulePump = (): void => {
    if (pumping) {
      pumpAgain = true;
      return;
    }
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      void pumpQueue();
    });
  };

  // The last limit read; a stalled or failed read falls back to it so the
  // single pump never waits on a preference read indefinitely.
  let lastConcurrencyLimit = DEFAULT_CONCURRENCY_LIMIT;
  const readConcurrencyLimit = async (): Promise<number> => {
    const read = (async (): Promise<number | undefined> => {
      try {
        const configured = await options.policy?.concurrencyLimit?.();
        return typeof configured === 'number' &&
          Number.isFinite(configured) &&
          configured >= 1
          ? Math.floor(configured)
          : undefined;
      } catch {
        return undefined;
      }
    })();
    const limit = await withTimeout(
      read,
      CONCURRENCY_LIMIT_READ_TIMEOUT_MS,
      undefined,
    );
    if (limit !== undefined) lastConcurrencyLimit = limit;
    return lastConcurrencyLimit;
  };

  /**
   * Evicts the oldest settled run replays past the bound, but never the key
   * of a worker that is still queued or running: retrying its original
   * request must keep answering with that worker.
   */
  const pruneRunReplays = (): void => {
    const maxEntries = maxRetainedSettled * 2;
    if (runIdempotency.size <= maxEntries) return;
    for (const [key, entry] of runIdempotency) {
      if (runIdempotency.size <= maxEntries) break;
      if (entry.status !== 'settled') continue;
      const live = recordsByRunId.get(entry.result.workerRunId);
      if (live !== undefined && live.settledResult === undefined) continue;
      runIdempotency.delete(key);
    }
  };

  const pumpQueue = async (): Promise<void> => {
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        if (closed || queue.length === 0) return;
        const limit = await readConcurrencyLimit();
        // A trigger that arrived during the read wins: read again.
        if (pumpAgain) continue;
        while (!closed && activeCount < limit && queue.length > 0) {
          const next = queue.shift();
          if (!next) break;
          if (
            next.settledResult !== undefined ||
            next.runAbort.signal.aborted
          ) {
            continue;
          }
          activeCount += 1;
          const execution = executeWorker(next).finally(() => {
            activeCount = Math.max(0, activeCount - 1);
            schedulePump();
          });
          next.executionPromise = execution;
        }
      } while (pumpAgain && !closed);
    } finally {
      pumping = false;
    }
  };

  /**
   * CAN-9909 in-place restart: the cancelled launch has been disposed (its
   * terminal released, route and approvals closed, runtime folder removed);
   * the same record goes back to the front of the queue with a fresh abort, so
   * its workerId, workerRunId and every awaiting result waiter carry over.
   */
  const requeueForRestart = (record: WorkerRecord): void => {
    record.restartRequested = false;
    record.settleInFlight = false;
    record.terminalId = undefined;
    record.status = 'queued';
    record.runAbort = new AbortController();
    queue.unshift(record);
    emitWorkerEvent(record.ownerPrincipalId, {
      type: 'updated',
      workerId: record.workerId,
      workerRunId: record.workerRunId,
      patch: { status: 'queued' },
    });
    schedulePump();
  };

  const executeWorker = async (record: WorkerRecord): Promise<void> => {
    if (record.settledResult !== undefined || record.runAbort.signal.aborted) {
      finalizeRecord(record, {
        status: 'cancelled',
        finalText: '',
        usage: {},
      });
      return;
    }

    record.status = 'starting';
    emitWorkerEvent(record.ownerPrincipalId, {
      type: 'updated',
      workerId: record.workerId,
      workerRunId: record.workerRunId,
      patch: { status: 'starting' },
    });
    const { params, cwd, cwdIdentity, structuredSchema } = record.staged;
    // This launch's own abort: an in-place restart gives the record a new one.
    const runAbort = record.runAbort;
    const runSignal = runAbort.signal;
    const { signInWork } = record.staged;
    const recheckOwnerAfterSpawn = options.policy?.recheckOwnerAfterSpawn;
    // Do not approve tools or accept a result until the spawned worker's
    // ownership has been confirmed. Desktop has no additional gate.
    let ownerPending = recheckOwnerAfterSpawn !== undefined;
    let finishOwnerCheck: (() => void) | undefined;
    const ownerChecked = ownerPending
      ? new Promise<void>((resolve) => {
          finishOwnerCheck = resolve;
        })
      : undefined;
    const projectId = params.scope.projectId ?? 'claude-worker';
    const worktreeId = params.scope.worktreeId ?? record.workerId;
    const chatId = params.scope.chatId ?? record.workerId;
    const sessionKey = `claude-worker:${record.workerId}`;
    const sdkSessionId = randomUUID();
    const runtimeId = randomUUID();
    const canopyMcpServerName = options.launchPorts.brand.toolsNamespace;
    const structuredResultMcpToolName = `mcp__${canopyMcpServerName}__${REPORT_STRUCTURED_RESULT_TOOL}`;

    let runtimeDirCreated = false;
    // An unscoped run gets its own private scratch folder (per runtimeId),
    // used as cwd and approval root, removed with the runtime folder.
    const unscoped =
      params.scope.projectId === undefined &&
      params.scope.worktreeId === undefined &&
      params.scope.rootId === undefined;
    const scratchPort = unscoped ? options.scope.scratch : undefined;
    let scratchCreated = false;
    let launchCwd = cwd;
    // Undoes the scratch folder's trust entry; set only for scratch launches.
    let releaseScratchTrust: (() => Promise<void>) | undefined;
    const removeRunFolders = async (): Promise<void> => {
      await options.runtimeFiles.remove(runtimeId);
      if (releaseScratchTrust) {
        const release = releaseScratchTrust;
        releaseScratchTrust = undefined;
        // Best effort: a failed cleanup must not change the run's outcome.
        await release().catch(() => undefined);
      }
      if (scratchCreated && scratchPort) {
        await scratchPort.remove(runtimeId);
        scratchCreated = false;
      }
    };
    let runtimeDir: string | undefined;
    let approvalSession: ClaudeWorkerApprovalSession | undefined;
    let routeReg: ClaudeWorkerRunnerRouteRegistration | undefined;
    let lifecycle: ClaudeWorkerSpawnLifecycle | undefined;
    let launchSpec:
      | {
          readonly cwd: string;
          readonly executable: string;
          readonly args: readonly string[];
          readonly env: Readonly<Record<string, string>>;
        }
      | undefined;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let runTimer: ReturnType<typeof setTimeout> | undefined;

    let sessionStarted = false;
    let stopSeen = false;
    let transcriptPath: string | undefined;
    let lastAssistantMessage = '';
    let reportedStructuredValue: CanopyJsonValue = null;
    let hasReportedStructuredValue = false;

    const clearTimers = (): void => {
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      if (runTimer !== undefined) {
        clearTimeout(runTimer);
        runTimer = undefined;
      }
    };

    const isEnding = (): boolean =>
      runSignal.aborted ||
      record.settleInFlight ||
      record.settledResult !== undefined;

    let resolveDone: (() => void) | undefined;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    // Route and B2 approvals close independently of the terminal; the spawn
    // lifecycle runs this after the terminal is released.
    const disposeAuxResources = async (): Promise<void> => {
      const route = routeReg;
      routeReg = undefined;
      if (route) {
        try {
          route.close();
        } catch {
          // Continue independent disposals.
        }
      }
      const approvals = approvalSession;
      approvalSession = undefined;
      if (approvals) {
        try {
          await approvals.close();
        } catch {
          // Continue independent disposals.
        }
      }
    };

    // Serialized, re-entrant, fault-isolated disposal. Once the runtime folder
    // exists, `ClaudeWorkerSpawnLifecycle` owns teardown: it joins an
    // in-flight spawn, releases a late terminal, and removes the runtime
    // folder only after the terminal's exit is confirmed.
    let activeDispose: Promise<void> = Promise.resolve();
    let exitConfirmed = true;
    const disposeAcquiredResources = (): Promise<void> => {
      const runDispose = async (): Promise<void> => {
        clearTimers();
        if (lifecycle) {
          try {
            exitConfirmed = (await lifecycle.dispose()).terminalExitConfirmed;
          } catch {
            // Re-entrant or failed teardown hooks are isolated by the lifecycle.
          }
          return;
        }
        await disposeAuxResources();
        if (runtimeDirCreated) {
          runtimeDirCreated = false;
          try {
            await removeRunFolders();
          } catch {
            // Best-effort runtime folder cleanup.
          }
        }
      };

      activeDispose = activeDispose.then(runDispose, runDispose);
      return activeDispose;
    };

    let settleStarted = false;
    let settlePromise: Promise<void> | undefined;
    const settleOnce = (
      kind:
        | { readonly type: 'success' }
        | {
            readonly type: 'failure';
            readonly reason: FailureCause;
            readonly detail?: string;
          }
        | { readonly type: 'cancelled' },
    ): Promise<void> => {
      if (settlePromise) return settlePromise;
      if (settleStarted || record.settledResult !== undefined) {
        return Promise.resolve();
      }
      // Freeze settlement inputs synchronously before any async transcript I/O
      // or synchronous `runAbort.abort()` so concurrent hooks/reports or a
      // re-entrant abort listener cannot mutate the settled outcome.
      settleStarted = true;
      finishOwnerCheck?.();
      record.settleInFlight = true;
      runSignal.removeEventListener('abort', onAbort);
      clearTimers();
      const frozenLastMessage = lastAssistantMessage;
      const frozenHasStructured = hasReportedStructuredValue;
      const frozenStructuredValue = reportedStructuredValue;
      const frozenTranscriptPath = transcriptPath;
      const frozenRuntimeDir = runtimeDir;

      settlePromise = (async (): Promise<void> => {
        let settledOutcome: SettledOutcome =
          kind.type === 'cancelled'
            ? { status: 'cancelled', finalText: frozenLastMessage, usage: {} }
            : kind.type === 'failure'
              ? {
                  status: 'failure',
                  reason: kind.reason,
                  errorMessage: kind.detail ?? failureMessageFor(kind.reason),
                  finalText: frozenLastMessage,
                  usage: {},
                }
              : {
                  status: 'failure',
                  reason: 'failed',
                  errorMessage: failureMessageFor('failed'),
                  finalText: frozenLastMessage,
                  usage: {},
                };

        try {
          let transcriptText = '';
          let transcriptJsonl = '';
          let usage: WorkerAgentHelperUsage = {};
          if (
            frozenTranscriptPath !== undefined &&
            frozenRuntimeDir !== undefined
          ) {
            const transcriptAbort = new AbortController();
            const summary = await withTimeout(
              readPinnedTranscript(
                frozenTranscriptPath,
                sdkSessionId,
                allowedTranscriptRootsFor(frozenRuntimeDir),
                transcriptAbort.signal,
              ),
              transcriptReadTimeoutMs,
              { finalText: '', usage: {} },
            );
            transcriptAbort.abort();
            transcriptText = summary.finalText;
            transcriptJsonl = summary.transcriptJsonl ?? '';
            usage = summary.usage;
          }
          const finalText =
            frozenLastMessage.length > 0 ? frozenLastMessage : transcriptText;

          if (kind.type === 'cancelled') {
            settledOutcome = {
              status: 'cancelled',
              finalText,
              usage,
              transcriptJsonl,
            };
          } else if (kind.type === 'failure') {
            settledOutcome = {
              status: 'failure',
              reason: kind.reason,
              errorMessage: kind.detail ?? failureMessageFor(kind.reason),
              finalText,
              usage,
              transcriptJsonl,
            };
          } else if (structuredSchema !== null && !frozenHasStructured) {
            settledOutcome = {
              status: 'failure',
              reason: 'invalid_output',
              errorMessage: failureMessageFor('invalid_output'),
              finalText,
              usage,
              transcriptJsonl,
            };
          } else {
            settledOutcome = {
              status: 'success',
              value: structuredSchema !== null ? frozenStructuredValue : null,
              finalText,
              usage,
              transcriptJsonl,
            };
          }

          if (!runSignal.aborted) {
            runAbort.abort();
          }
        } finally {
          await disposeAcquiredResources();
          if (
            kind.type === 'cancelled' &&
            record.restartRequested &&
            !closed &&
            record.settledResult === undefined
          ) {
            requeueForRestart(record);
          } else {
            record.restartRequested = false;
            finalizeRecord(record, settledOutcome);
          }
          resolveDone?.();
        }
      })();
      return settlePromise;
    };

    const onAbort = (): void => {
      void settleOnce({ type: 'cancelled' });
    };
    runSignal.addEventListener('abort', onAbort, { once: true });

    // Arm startup and run watchdogs BEFORE preparation begins so a stalled
    // route start, approval open, or runtime file write cannot hold a slot
    // past the configured deadlines.
    const startupTimeoutMs = params.startupTimeoutMs ?? defaultStartupTimeoutMs;
    const timeoutMs = params.timeoutMs ?? defaultTimeoutMs;
    startupTimer = setTimeout(() => {
      if (
        !sessionStarted &&
        !record.settleInFlight &&
        record.settledResult === undefined
      ) {
        void settleOnce({ type: 'failure', reason: 'startup_timeout' });
      }
    }, startupTimeoutMs);
    runTimer = setTimeout(() => {
      if (!record.settleInFlight && record.settledResult === undefined) {
        void settleOnce({ type: 'failure', reason: 'timeout' });
      }
    }, timeoutMs);

    // Re-resolves the daemon-owned scope and re-reads the directory identity
    // captured at stage, so a moved or replaced checkout is never launched.
    const checkoutUnchanged = async (): Promise<boolean> => {
      const revalidatedCwd = await raceAbort(
        options.scope.resolveCwd(params.scope, runSignal),
        runSignal,
      );
      if (revalidatedCwd !== cwd) return false;
      if (options.scope.identify === undefined) return true;
      const identity = await raceAbort(
        options.scope.identify(cwd, runSignal),
        runSignal,
      );
      return cwdIdentity !== undefined && identity === cwdIdentity;
    };

    try {
      // A queued worker may wait for a slot long after admission: the
      // feature gate and sign-in are read again before anything launches.
      const enabledNow = await raceAbort(
        options.policy?.isEnabled?.(runSignal) ?? Promise.resolve(true),
        runSignal,
      );
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }
      if (!enabledNow) {
        await settleOnce({ type: 'failure', reason: 'disabled' });
        return;
      }
      const signedInNow = await raceAbort(
        options.policy?.isSignedIn?.(runSignal, signInWork) ??
          Promise.resolve(true),
        runSignal,
      );
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }
      if (!signedInNow) {
        await settleOnce({ type: 'failure', reason: 'sign_in_required' });
        return;
      }

      if (!(await checkoutUnchanged())) {
        await settleOnce({ type: 'failure', reason: 'launch_failed' });
        return;
      }
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      if (options.routes.ensureStarted) {
        await raceAbort(options.routes.ensureStarted(), runSignal);
      }
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      // Daemon-owned runtime folder (single writer of claude_worker_runtime).
      // A folder created after an abort is removed by the late handler.
      const createdRuntimeDir = await raceAbort(
        options.runtimeFiles.create(runtimeId, { signal: runSignal }),
        runSignal,
        async () => {
          await options.runtimeFiles.remove(runtimeId).catch(() => undefined);
        },
      );
      runtimeDirCreated = true;
      runtimeDir = createdRuntimeDir;
      lifecycle = new ClaudeWorkerSpawnLifecycle({
        spawn: async (
          spawnSignal: AbortSignal,
          onExit: (exit: ClaudeWorkerTerminalExit) => void,
        ): Promise<{
          readonly terminalId: string;
          readonly unsubscribeExit: () => void;
        }> => {
          // `launchSpec` is assigned before `lifecycle.start()` runs.
          const spec = launchSpec;
          if (spec === undefined) {
            throw new ClaudeWorkerSpawnConfirmedNoTerminalError(
              'The Claude worker launch was not prepared.',
            );
          }
          const spawned = await options.terminals.spawn({
            projectId,
            worktreeId,
            cwd: spec.cwd,
            executable: spec.executable,
            args: spec.args,
            env: spec.env,
            title: params.label,
            chatId,
            sessionKey,
            onExit,
            signal: spawnSignal,
          });
          return {
            terminalId: spawned.terminalId,
            unsubscribeExit:
              spawned.unsubscribeExit ??
              options.terminals.onExit(spawned.terminalId, onExit),
          };
        },
        release: async (terminalId: string): Promise<void> => {
          if (options.terminals.release) {
            await options.terminals.release(
              terminalId,
              TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
            );
          } else {
            await options.terminals.kill(
              terminalId,
              TERMINAL_CANOPY_MANAGED_CLEANUP_SIGNAL,
            );
          }
        },
        removeRuntimeDir: removeRunFolders,
        onDisposeAuxResources: disposeAuxResources,
        onExit: (exit: ClaudeWorkerTerminalExit): void => {
          handleTerminalExit(exit);
        },
        classifySpawnError: (error: unknown): 'no_terminal' | 'unconfirmed' =>
          options.terminals.classifySpawnError?.(error) ??
          (error instanceof ClaudeWorkerSpawnConfirmedNoTerminalError
            ? 'no_terminal'
            : 'unconfirmed'),
      });
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      if (scratchPort) {
        launchCwd = await raceAbort(
          scratchPort.create(runtimeId, runSignal),
          runSignal,
          async () => {
            await scratchPort.remove(runtimeId).catch(() => undefined);
          },
        );
        scratchCreated = true;
        if (isEnding()) {
          await settleOnce({ type: 'cancelled' });
          return;
        }
      }

      // Daemon-side workspace trust for the folder Claude launches in (the
      // daemon-resolved checkout, or the per-run scratch for unscoped runs).
      const trustRelease = await options.workspaceTrust?.(launchCwd, runSignal);
      // A per-run scratch folder is deleted with the run, so its trust entry
      // goes with it on every exit path; checkout trust stays.
      if (scratchCreated && typeof trustRelease === 'function') {
        releaseScratchTrust = trustRelease;
      }
      if (runSignal.aborted) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      // Open B2 approval session BEFORE registering hooks or spawning terminal.
      const approvalConfig = params.approval ?? {
        mode: 'ask' as const,
        planMode: false,
      };
      const openedApprovals = await raceAbort(
        options.approvals.open(
          {
            workerSessionId: record.workerId,
            ...(params.scope.projectId !== undefined && {
              workspaceId: params.scope.projectId,
            }),
            ...(params.scope.worktreeId !== undefined && {
              worktreeId: params.scope.worktreeId,
            }),
            cwd: launchCwd,
            mode: approvalConfig.mode,
            planMode: approvalConfig.planMode,
            allowances: approvalConfig.allowances ?? [],
          },
          runSignal,
        ),
        runSignal,
        async (late) => {
          await late.close().catch(() => undefined);
        },
      );
      approvalSession = openedApprovals;
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      const activeApprovals = openedApprovals;
      const hookHandler = async (
        body: ClaudeHookCallbackBody,
        hookSignal: AbortSignal,
      ): Promise<ClaudeHookReply | undefined> => {
        if (ownerPending) await ownerChecked;
        if (isEnding()) {
          if (body.hookEventName === 'PreToolUse') {
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: 'Worker session has ended.',
              },
            };
          }
          // An empty reply lets the prompt go out. Until the owner check has
          // passed, stop the session instead: its process may not be gone yet.
          return ownerPending
            ? { continue: false, stopReason: 'Worker session has ended.' }
            : undefined;
        }

        const maybeTranscript = extractStringField(
          body.hookPayload,
          'transcript_path',
        );
        if (maybeTranscript !== undefined && !isEnding()) {
          transcriptPath = maybeTranscript;
        }

        switch (body.hookEventName) {
          case 'SessionStart': {
            sessionStarted = true;
            if (startupTimer !== undefined) {
              clearTimeout(startupTimer);
              startupTimer = undefined;
            }
            if (record.status === 'starting') {
              record.status = 'running';
              emitWorkerEvent(record.ownerPrincipalId, {
                type: 'updated',
                workerId: record.workerId,
                workerRunId: record.workerRunId,
                patch: { status: 'running' },
              });
            }
            return undefined;
          }
          case 'PreToolUse': {
            const toolName = extractStringField(body.hookPayload, 'tool_name');
            const toolUseId = extractStringField(
              body.hookPayload,
              'tool_use_id',
            );
            const toolInput = isPlainObject(body.hookPayload)
              ? body.hookPayload.tool_input
              : undefined;

            if (toolName === undefined) {
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: 'Invalid tool call payload.',
                },
              };
            }

            if (
              structuredSchema !== null &&
              toolName === structuredResultMcpToolName
            ) {
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'allow',
                },
              };
            }

            const decision = await activeApprovals.decide(
              {
                toolName,
                toolInput: toolInput ?? {},
                ...(toolUseId !== undefined && { toolUseId }),
              },
              hookSignal,
            );
            // Recheck liveness after awaiting B2 approval so a late allow
            // never reaches a cancelling or settling worker.
            if (isEnding() || hookSignal.aborted) {
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: 'Worker session has ended.',
                },
              };
            }
            if (decision.decision === 'allow') {
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'allow',
                },
              };
            }
            return {
              ...(decision.stopTurn === true && {
                continue: false,
                ...(decision.message !== undefined && {
                  stopReason: decision.message,
                }),
              }),
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason:
                  decision.message ?? 'Denied by approval policy.',
              },
            };
          }
          case 'Stop': {
            sessionStarted = true;
            stopSeen = true;
            const assistantMsg = extractStringField(
              body.hookPayload,
              'last_assistant_message',
            );
            if (assistantMsg !== undefined) {
              lastAssistantMessage = assistantMsg;
            }
            void settleOnce({ type: 'success' });
            return undefined;
          }
          case 'StopFailure': {
            sessionStarted = true;
            void settleOnce({ type: 'failure', reason: 'failed' });
            return undefined;
          }
          case 'SessionEnd': {
            if (!isEnding()) {
              if (
                hasReportedStructuredValue ||
                (structuredSchema === null &&
                  (stopSeen || lastAssistantMessage.length > 0))
              ) {
                void settleOnce({ type: 'success' });
              } else {
                void settleOnce({ type: 'failure', reason: 'failed' });
              }
            }
            return undefined;
          }
          default:
            return undefined;
        }
      };

      // Daemon-owned B1 tool & hook route.
      const registeredRoute = options.routes.register({
        sessionKey,
        projectId,
        worktreeId,
        chatId,
        sessionId: sdkSessionId,
        memoryExposure: params.memoryExposure ?? 'none',
        hooks: hookHandler,
        ...(structuredSchema !== null && {
          structuredResult: {
            inputSchema: structuredSchema,
            report: (payload: unknown): ClaudeWorkerStructuredResultOutcome => {
              if (ownerPending || isEnding()) {
                return {
                  ok: false,
                  error: 'Worker session is already settling or ended.',
                };
              }
              sessionStarted = true;
              if (startupTimer !== undefined) {
                clearTimeout(startupTimer);
                startupTimer = undefined;
              }
              if (record.status === 'starting') {
                record.status = 'running';
                emitWorkerEvent(record.ownerPrincipalId, {
                  type: 'updated',
                  workerId: record.workerId,
                  workerRunId: record.workerRunId,
                  patch: { status: 'running' },
                });
              }
              // The wire-aligned 256 KiB UTF-8 JSON gate runs BEFORE any
              // staged schema branch is walked.
              const checked = validateStructuredOutputReport(
                structuredSchema,
                payload,
              );
              if (!checked.ok) {
                return { ok: false, error: checked.error };
              }
              reportedStructuredValue = checked.value;
              hasReportedStructuredValue = true;
              return { ok: true };
            },
          },
        }),
        signal: runSignal,
      });
      routeReg = registeredRoute;
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      const launchInput: ClaudeWorkerLaunchInput = {
        platform: options.platform,
        hostEnv: options.hostEnv(),
        route: {
          url: registeredRoute.url,
          hookUrl: registeredRoute.hookUrl,
          authorization: registeredRoute.authorization,
        },
        projectId,
        worktreeId,
        chatId,
        cwd: launchCwd,
        runtimeDir: createdRuntimeDir,
        sessionKey,
        sdkSessionId,
        resumeExistingSession: false,
        permission: nativePermissionFor(params),
        // Always [] in Batch 1: ambient settings sources stay refused until B3b.
        settingSources: [],
        ...(params.maxTurns !== undefined && { maxTurns: params.maxTurns }),
        ...(record.model !== undefined && { model: record.model }),
        thinking: {
          ...(params.thinking?.effort !== undefined && {
            effort: params.thinking.effort,
          }),
          ...(params.thinking?.ultracode !== undefined && {
            ultracode: params.thinking.ultracode,
          }),
        },
        ...(params.systemPrompt !== undefined &&
          params.systemPrompt.length > 0 && {
            systemPromptAppend: params.systemPrompt,
          }),
        initialPrompt: params.prompt,
        ...(params.rtkEnabled !== undefined && {
          rtkEnabled: params.rtkEnabled,
        }),
        preventClaudeNativeCaffeinate:
          params.preventClaudeNativeCaffeinate ?? true,
        suppressNativeAutoMemory: params.suppressNativeAutoMemory ?? true,
        canopyMcpServerName,
        ...(params.claudeEnvOverride !== undefined && {
          claudeEnvOverride: params.claudeEnvOverride,
        }),
        signal: runSignal,
      };

      // Packaged binaries and the private hook Node are resolved per launch;
      // an unresolvable binary refuses this launch instead of the daemon.
      const launchPorts: ClaudeWorkerLaunchPorts = options.resolveLaunchBinaries
        ? {
            ...options.launchPorts,
            binaries: await raceAbort(
              options.resolveLaunchBinaries(runSignal),
              runSignal,
            ),
          }
        : options.launchPorts;
      const launch = await raceAbort(
        buildClaudeWorkerLaunch(launchInput, launchPorts),
        runSignal,
      );
      if (launch.plugins.admitted) {
        // Defense in depth: Batch 1 runs with plugins off until B3b lands.
        await settleOnce({ type: 'failure', reason: 'launch_failed' });
        return;
      }
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      await raceAbort(
        options.runtimeFiles.write(runtimeId, launch.stagedFiles, {
          signal: runSignal,
        }),
        runSignal,
      );
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      // Preparing the launch took time: the sign-in may be gone since.
      if (options.policy?.isStillSignedIn) {
        const stillSignedIn = await raceAbort(
          options.policy.isStillSignedIn(runSignal, signInWork),
          runSignal,
        );
        if (isEnding()) {
          await settleOnce({ type: 'cancelled' });
          return;
        }
        if (!stillSignedIn) {
          await settleOnce({ type: 'failure', reason: 'sign_in_required' });
          return;
        }
      }

      // Last identity check immediately before the PTY is created.
      if (!(await checkoutUnchanged())) {
        await settleOnce({ type: 'failure', reason: 'launch_failed' });
        return;
      }
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      // The assembled argv and env must fit the host exec limits; a launch
      // that would fail with E2BIG (or a truncated Windows command line)
      // settles before anything is spawned.
      if (
        !assembledCommandFits(
          options.platform,
          launch.config.executable,
          launch.config.args,
          launch.config.env,
        )
      ) {
        await settleOnce({ type: 'failure', reason: 'launch_failed' });
        return;
      }
      launchSpec = {
        cwd: launch.config.cwd,
        executable: launch.config.executable,
        args: launch.config.args,
        env: launch.config.env,
      };
      const started = await lifecycle.start(runSignal);
      if (started.status === 'failed') {
        await settleOnce({ type: 'failure', reason: 'launch_failed' });
        return;
      }
      if (started.status === 'cancelled') {
        await settleOnce({ type: 'cancelled' });
        return;
      }
      // A refused check goes through settleOnce and the spawn lifecycle,
      // which stops the process tree and waits for exit before cleanup.
      if (recheckOwnerAfterSpawn && !isEnding()) {
        await raceAbort(
          recheckOwnerAfterSpawn(signInWork, runSignal),
          runSignal,
        );
        ownerPending = false;
        finishOwnerCheck?.();
      }
      record.terminalId = started.terminalId;

      // If cancel/timeout/Stop won while spawn() was pending, the lifecycle
      // already marked the start cancelled; a settle racing this line still
      // releases the terminal through the lifecycle.
      if (isEnding()) {
        if (!settlePromise) {
          await settleOnce({ type: 'cancelled' });
        } else {
          await settlePromise;
        }
        return;
      }

      emitWorkerEvent(record.ownerPrincipalId, {
        type: 'updated',
        workerId: record.workerId,
        workerRunId: record.workerRunId,
        patch: { terminalId: started.terminalId },
      });

      await donePromise;
    } catch (error) {
      if (runSignal.aborted) {
        await settleOnce({ type: 'cancelled' });
      } else {
        await settleOnce({
          type: 'failure',
          reason:
            error instanceof ClaudeWorkerSignInRefusedError
              ? error.reason
              : 'launch_failed',
          ...(error instanceof ClaudeWorkerSignInRefusedError &&
            error.detail && { detail: error.detail }),
        });
      }
    } finally {
      runSignal.removeEventListener('abort', onAbort);
      if (settlePromise) {
        await settlePromise;
      }
      await disposeAcquiredResources();
      resolveDone?.();
      // After the last attempt: a process may still be using the login.
      if (!exitConfirmed)
        options.launchPorts.warn(
          `Claude worker ${record.workerId} could not be confirmed stopped; its process may still be running.`,
        );
    }

    function handleTerminalExit(exit: ClaudeWorkerTerminalExit): void {
      if (record.settledResult !== undefined || record.settleInFlight) {
        return;
      }
      if (runSignal.aborted) {
        void settleOnce({ type: 'cancelled' });
        return;
      }
      if (
        exit.exitCode === 0 &&
        (stopSeen ||
          hasReportedStructuredValue ||
          (structuredSchema === null && sessionStarted))
      ) {
        void settleOnce({ type: 'success' });
      } else {
        void settleOnce({
          type: 'failure',
          reason: sessionStarted ? 'failed' : 'launch_failed',
        });
      }
    }
  };

  const handleStage = async (
    params: CoreAgentClaudeWorkerStageParams,
    caller: CanopyCallerDescriptor,
    idempotencyKey: string | undefined,
    signal: AbortSignal,
  ): Promise<CoreAgentClaudeWorkerStageResult> => {
    requireOwner(caller);
    if (closed) {
      throw coreError(
        'unavailable',
        'core.agent.claudeWorker.unavailable',
        'The daemon Claude worker runner is closed.',
      );
    }
    if (params.pluginSelections && params.pluginSelections.length > 0) {
      throw coreError(
        'failed_precondition',
        'core.agent.claudeWorker.pluginsUnsupported',
        'Claude worker plugins are not supported yet.',
      );
    }
    if (params.settingSources && params.settingSources.length > 0) {
      throw coreError(
        'failed_precondition',
        'core.agent.claudeWorker.settingSourcesUnsupported',
        'Ambient Claude setting sources are not supported yet.',
      );
    }

    if (permissionConflictsWithPlanMode(params)) {
      throw coreError(
        'invalid_argument',
        undefined,
        'A plan-mode Claude worker cannot request a native permission mode that writes.',
      );
    }
    const argvRefusal = promptArgvRefusal(
      options.platform,
      params.prompt,
      params.systemPrompt,
    );
    if (argvRefusal !== undefined) {
      throw coreError('invalid_argument', undefined, argvRefusal);
    }

    let structuredSchema: Record<string, unknown> | null = null;
    if (params.structuredOutputSchemaJson !== undefined) {
      structuredSchema = parseStructuredOutputSchema(
        params.structuredOutputSchemaJson,
      );
      if (structuredSchema === null) {
        throw coreError(
          'invalid_argument',
          undefined,
          'Structured output schema must be a valid JSON Schema object in the supported subset.',
        );
      }
    }

    const fingerprint = fingerprintOf(params);
    const scopedKey =
      idempotencyKey !== undefined
        ? `${caller.principalId}:${idempotencyKey}`
        : undefined;

    if (scopedKey !== undefined) {
      const existing = stageIdempotency.get(scopedKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw coreError(
            'conflict',
            'core.agent.claudeWorker.idempotencyKeyReused',
            'This idempotency key was used with other parameters.',
          );
        }
        return existing.status === 'pending'
          ? await existing.promise
          : existing.result;
      }
    }

    if (
      scopedKey !== undefined &&
      countPending(stageIdempotency) >= maxQueuedRuns
    ) {
      throw new CanopyOperationError({
        kind: 'resource_exhausted',
        message: RESOURCE_EXHAUSTED_MESSAGE,
        retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
      });
    }

    // The reservation this call owns; completion touches the key only while
    // it still holds this exact reservation.
    const owned: {
      reservation?: IdempotencyRecord<CoreAgentClaudeWorkerStageResult>;
    } = {};

    const executeStage =
      async (): Promise<CoreAgentClaudeWorkerStageResult> => {
        const { projectId } = params.scope;
        const signInWork: ClaudeWorkerSignInWork = {
          ...(projectId !== undefined && { projectId }),
          ...(options.policy?.ownerAtStage && {
            ownerAtStage:
              projectId === undefined
                ? null
                : ((await raceAbort(
                    options.policy.ownerAtStage(projectId, signal),
                    signal,
                  )) ?? null),
          }),
        };
        let cwd: string;
        let cwdIdentity: string | undefined;
        try {
          // Raced against the request so an aborted stage on a wedged mount
          // releases its reservation instead of holding it.
          cwd = await raceAbort(
            options.scope.resolveCwd(params.scope, signal),
            signal,
          );
          if (typeof cwd !== 'string' || cwd.length === 0) {
            throw new Error('Empty scope directory.');
          }
          cwdIdentity = options.scope.identify
            ? await raceAbort(options.scope.identify(cwd, signal), signal)
            : undefined;
        } catch {
          signal.throwIfAborted();
          throw coreError(
            'not_found',
            'core.agent.claudeWorker.scopeUnavailable',
            'The requested Claude worker scope could not be resolved.',
          );
        }
        signal.throwIfAborted();
        if (closed) {
          throw coreError(
            'unavailable',
            'core.agent.claudeWorker.unavailable',
            'The daemon Claude worker runner is closed.',
          );
        }

        const workerRunId = randomUUID();
        const staged: StagedRun = {
          signInWork,
          workerRunId,
          ownerPrincipalId: caller.principalId,
          params,
          cwd,
          cwdIdentity,
          structuredSchema,
          stagedAt: now(),
          stageKey: scopedKey,
          consumed: false,
        };
        const result: CoreAgentClaudeWorkerStageResult = { workerRunId };
        // Publish the staged run and its settled replay in one synchronous
        // step, THEN evict: eviction always sees a settled replay to drop, so
        // a replay can never name an evicted run.
        stagedByRunId.set(workerRunId, staged);
        if (
          scopedKey !== undefined &&
          owned.reservation !== undefined &&
          stageIdempotency.get(scopedKey) === owned.reservation
        ) {
          stageIdempotency.set(scopedKey, {
            status: 'settled',
            fingerprint,
            result,
          });
        }
        pruneStagedRuns();
        pruneSettledOldest(stageIdempotency, maxStagedRuns * 2);
        return result;
      };

    if (scopedKey === undefined) {
      return executeStage();
    }

    // Reserve key synchronously across the async scope resolution.
    const pendingPromise = executeStage();
    const ownReservation: IdempotencyRecord<CoreAgentClaudeWorkerStageResult> =
      {
        status: 'pending',
        fingerprint,
        promise: pendingPromise,
      };
    owned.reservation = ownReservation;
    stageIdempotency.set(scopedKey, ownReservation);
    try {
      return await pendingPromise;
    } catch (error) {
      if (stageIdempotency.get(scopedKey) === ownReservation) {
        stageIdempotency.delete(scopedKey);
      }
      throw error;
    }
  };

  const handleRun = async (
    params: {
      readonly scope: {
        readonly authorityId?: string;
        readonly targetId?: string;
        readonly projectId?: string;
        readonly worktreeId?: string;
        readonly chatId?: string;
      };
      readonly workerRunId: string;
      readonly kind: string;
      readonly model?: string;
    },
    caller: CanopyCallerDescriptor,
    idempotencyKey: string | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly workerRunId: string; readonly workerId: string }> => {
    // Authorize BEFORE touching replay state.
    if (!isAuthorizedWorkerCaller(caller)) {
      throw workerPermissionDenied();
    }

    const fingerprint = fingerprintOf({
      scope: params.scope,
      workerRunId: params.workerRunId,
      kind: params.kind,
      model: params.model,
    });
    const scopedKey =
      idempotencyKey !== undefined
        ? `${caller.principalId}:${idempotencyKey}`
        : undefined;

    if (scopedKey !== undefined) {
      const existing = runIdempotency.get(scopedKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw workerCodedError('worker.agent.idempotencyKeyReused');
        }
        if (existing.status === 'settled') return existing.result;
        signal.throwIfAborted();
        try {
          return await raceAbort(existing.promise, signal);
        } catch (error) {
          // As for retry: the request this one joined was ended by its own
          // signal before it admitted anything, so a live one admits itself.
          if (
            !signal.aborted &&
            pendingOrigins.get(existing.promise)?.aborted === true
          ) {
            if (runIdempotency.get(scopedKey) === existing) {
              runIdempotency.delete(scopedKey);
            }
            return handleRun(params, caller, idempotencyKey, signal);
          }
          throw error;
        }
      }
    }

    const executeRun = async (): Promise<{
      readonly workerRunId: string;
      readonly workerId: string;
    }> => {
      if (closed) {
        throw workerCodedError('worker.agent.claudeWorkersDisabled');
      }

      const enabled = (await options.policy?.isEnabled?.(signal)) ?? true;
      signal.throwIfAborted();
      if (closed || !enabled) {
        throw workerCodedError('worker.agent.claudeWorkersDisabled');
      }

      // The launch this caller staged and nobody spent or cancelled. Another
      // caller's looks like one that was never there.
      const launchable = (): StagedRun | undefined => {
        const found = stagedByRunId.get(params.workerRunId);
        return found &&
          !found.consumed &&
          callerMatchesRecordOwner(caller, found.ownerPrincipalId) &&
          found.params.kind === params.kind
          ? found
          : undefined;
      };

      // Desktop custody still checks its cached status first. A live policy
      // would report a missing workspace for a launch that no longer exists.
      const launch = launchable();
      if (!launch && options.policy?.requiresStagedWork)
        throw workerCodedError('worker.agent.claudeWorkerLaunchUnavailable');
      let signedIn: boolean;
      try {
        signedIn =
          (await options.policy?.isSignedIn?.(
            signal,
            // The staged worker's own workspace, never the one a caller names.
            launch?.signInWork ?? {},
          )) ?? true;
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof ClaudeWorkerSignInRefusedError)) throw error;
        // A launch that is not there has no sign-in to talk about.
        const refused = launchable();
        if (!refused)
          throw workerCodedError('worker.agent.claudeWorkerLaunchUnavailable');
        // No later run can pass, so the same stage key must stage afresh.
        if (
          error.reason === 'sign_in_unsupported' &&
          refused.signInWork.ownerChanged
        )
          spendStage(refused);
        throw workerCodedError(SIGN_IN_REFUSAL_CODES[error.reason]);
      }
      signal.throwIfAborted();
      if (closed) {
        throw workerCodedError('worker.agent.claudeWorkersDisabled');
      }
      if (!signedIn) {
        throw workerCodedError('worker.agent.claudeWorkerSignInRequired');
      }

      if (queue.length >= maxQueuedRuns) {
        throw workerResourceExhausted();
      }

      const staged = launchable();
      if (!staged) {
        throw workerCodedError('worker.agent.claudeWorkerLaunchUnavailable');
      }
      if (
        params.model !== undefined &&
        staged.params.model !== undefined &&
        params.model !== staged.params.model
      ) {
        throw workerCodedError('worker.agent.claudeWorkerLaunchUnavailable');
      }
      if (
        (params.scope.projectId !== undefined &&
          params.scope.projectId !== staged.params.scope.projectId) ||
        (params.scope.worktreeId !== undefined &&
          params.scope.worktreeId !== staged.params.scope.worktreeId) ||
        (params.scope.chatId !== undefined &&
          params.scope.chatId !== staged.params.scope.chatId)
      ) {
        throw workerCodedError('worker.agent.claudeWorkerLaunchUnavailable');
      }

      spendStage(staged);

      const workerId = randomUUID();
      const record: WorkerRecord = {
        workerId,
        workerRunId: params.workerRunId,
        ownerPrincipalId: staged.ownerPrincipalId,
        staged,
        model: params.model ?? staged.params.model,
        startedAt: now(),
        finishedAt: undefined,
        status: 'queued',
        terminalId: undefined,
        settledResult: undefined,
        failureReason: undefined,
        errorMessage: undefined,
        runAbort: new AbortController(),
        waiters: new Set(),
        executionPromise: undefined,
        settleInFlight: false,
        restartRequested: false,
      };

      recordsByRunId.set(record.workerRunId, record);
      recordsByWorkerId.set(record.workerId, record);
      queue.push(record);
      emitWorkerEvent(record.ownerPrincipalId, {
        type: 'started',
        worker: buildSnapshot(record),
      });
      schedulePump();

      return { workerRunId: record.workerRunId, workerId };
    };

    if (scopedKey === undefined) {
      return executeRun();
    }

    // Pending reservations are bounded separately and never evicted, so a
    // held key can never admit a second launch under eviction churn.
    if (countPending(runIdempotency) >= maxQueuedRuns) {
      throw workerResourceExhausted();
    }

    // Reserve key synchronously across async policy checks.
    const pendingPromise = executeRun();
    const ownReservation: IdempotencyRecord<{
      readonly workerRunId: string;
      readonly workerId: string;
    }> = {
      status: 'pending',
      fingerprint,
      promise: pendingPromise,
    };
    pendingOrigins.set(pendingPromise, signal);
    runIdempotency.set(scopedKey, ownReservation);
    try {
      const admission = await pendingPromise;
      if (runIdempotency.get(scopedKey) === ownReservation) {
        runIdempotency.set(scopedKey, {
          status: 'settled',
          fingerprint,
          result: admission,
        });
      }
      pruneRunReplays();
      return admission;
    } catch (error) {
      if (runIdempotency.get(scopedKey) === ownReservation) {
        runIdempotency.delete(scopedKey);
      }
      throw error;
    }
  };

  const handleResult = async (
    params: {
      readonly workerRunId: string;
      readonly waitMs?: number;
    },
    caller: CanopyCallerDescriptor,
    signal: AbortSignal,
  ): Promise<WorkerAgentClaudeWorkerResult> => {
    if (!isAuthorizedWorkerCaller(caller)) {
      throw workerPermissionDenied();
    }
    const record = recordsByRunId.get(params.workerRunId);
    if (!record || !callerMatchesRecordOwner(caller, record.ownerPrincipalId)) {
      throw workerCodedError('worker.agent.claudeWorkerNotFound');
    }
    if (record.settledResult !== undefined) {
      return record.settledResult;
    }

    const liveStatus = (): WorkerAgentClaudeWorkerResult => {
      if (record.settledResult !== undefined) return record.settledResult;
      const status =
        record.status === 'queued' ||
        record.status === 'starting' ||
        record.status === 'running'
          ? record.status
          : 'running';
      return {
        workerRunId: record.workerRunId,
        workerId: record.workerId,
        status,
      };
    };

    const waitMs = params.waitMs ?? 0;
    if (waitMs <= 0) {
      return liveStatus();
    }

    if (record.waiters.size >= maxWaitersPerRun) {
      throw workerResourceExhausted();
    }

    signal.throwIfAborted();
    return new Promise<WorkerAgentClaudeWorkerResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        record.waiters.delete(onSettle);
        signal.removeEventListener('abort', onAbort);
      };
      const onSettle = (result: WorkerAgentClaudeWorkerResult): void => {
        cleanup();
        resolve(result);
      };
      const onAbort = (): void => {
        cleanup();
        const reason: unknown = signal.reason;
        reject(
          reason instanceof Error
            ? reason
            : new DOMException('This operation was aborted', 'AbortError'),
        );
      };

      record.waiters.add(onSettle);
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        cleanup();
        resolve(liveStatus());
      }, waitMs);
    });
  };

  const handleCancel = async (
    params: CoreAgentClaudeWorkerCancelParams,
    caller: CanopyCallerDescriptor,
  ): Promise<CoreAgentClaudeWorkerCancelResult> => {
    requireOwner(caller);
    const record = lookupRecord(params.workerId, params.workerRunId);
    if (!record || record.ownerPrincipalId !== caller.principalId) {
      // A caller that lost the admission reply cancels by the staged run id.
      // Revoke an unadmitted staged run so an in-flight or later
      // worker.agent.claudeWorker.run for it is refused instead of launching.
      if (params.workerId === undefined && params.workerRunId !== undefined) {
        const staged = stagedByRunId.get(params.workerRunId);
        if (
          staged &&
          !staged.consumed &&
          staged.ownerPrincipalId === caller.principalId
        ) {
          spendStage(staged);
        }
      }
      throw coreError(
        'not_found',
        'core.agent.claudeWorker.notFound',
        'No Claude worker with this id was found.',
      );
    }

    if (record.settledResult !== undefined) {
      return {
        workerId: record.workerId,
        workerRunId: record.workerRunId,
        cancelled: false,
        status: record.status,
      };
    }

    // A cancel always wins over a pending in-place restart.
    record.restartRequested = false;
    const queueIndex = queue.indexOf(record);
    if (queueIndex !== -1) {
      queue.splice(queueIndex, 1);
      record.runAbort.abort();
      finalizeRecord(record, {
        status: 'cancelled',
        finalText: '',
        usage: {},
      });
      return {
        workerId: record.workerId,
        workerRunId: record.workerRunId,
        cancelled: true,
        status: 'cancelled',
      };
    }

    record.runAbort.abort();
    if (record.executionPromise) {
      await record.executionPromise;
    } else if (record.settledResult === undefined) {
      await new Promise<void>((resolve) => {
        if (record.settledResult !== undefined) {
          resolve();
          return;
        }
        record.waiters.add(() => resolve());
      });
    }

    return {
      workerId: record.workerId,
      workerRunId: record.workerRunId,
      cancelled: record.status === 'cancelled',
      status: record.status,
    };
  };

  const handleGet = (
    params: CoreAgentClaudeWorkerGetParams,
    caller: CanopyCallerDescriptor,
  ): CoreAgentClaudeWorkerGetResult => {
    requireOwner(caller);
    const record = lookupRecord(params.workerId, params.workerRunId);
    if (!record || record.ownerPrincipalId !== caller.principalId) {
      throw coreError(
        'not_found',
        'core.agent.claudeWorker.notFound',
        'No Claude worker with this id was found.',
      );
    }
    return { worker: buildSnapshot(record) };
  };

  const handleList = (
    params: CoreAgentClaudeWorkerListParams,
    caller: CanopyCallerDescriptor,
  ): CoreAgentClaudeWorkerListResult => {
    requireOwner(caller);
    const includeSettled = params.includeSettled === true;
    const workers: CoreAgentClaudeWorkerSnapshot[] = [];
    for (const record of recordsByWorkerId.values()) {
      if (record.ownerPrincipalId !== caller.principalId) continue;
      if (!includeSettled && record.settledResult !== undefined) continue;
      workers.push(buildSnapshot(record));
      if (workers.length >= CORE_AGENT_CLAUDE_WORKER_MAX_LIST_ITEMS) break;
    }
    return { workers };
  };

  const handleRetry = async (
    params: CoreAgentClaudeWorkerRetryParams,
    caller: CanopyCallerDescriptor,
    idempotencyKey: string | undefined,
    signal: AbortSignal,
  ): Promise<CoreAgentClaudeWorkerRetryResult> => {
    requireOwner(caller);
    const fingerprint = fingerprintOf({
      workerId: params.workerId,
      workerRunId: params.workerRunId,
      ...(params.inPlace === true && { inPlace: true }),
    });
    const scopedKey =
      idempotencyKey !== undefined
        ? `${caller.principalId}:${idempotencyKey}`
        : undefined;

    if (scopedKey !== undefined) {
      const existing = retryIdempotency.get(scopedKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw coreError(
            'conflict',
            'core.agent.claudeWorker.idempotencyKeyReused',
            'This idempotency key was used with other parameters.',
          );
        }
        if (existing.status === 'settled') {
          return existing.result;
        }
        signal.throwIfAborted();
        try {
          return await raceAbort(existing.promise, signal);
        } catch (error) {
          // The pending admission was ended by ITS request's signal (deadline,
          // caller abort, lease loss) before admitting anything. This replay
          // is still live, so it admits for itself instead of inheriting that
          // request's failure.
          if (
            !signal.aborted &&
            pendingOrigins.get(existing.promise)?.aborted === true
          ) {
            if (retryIdempotency.get(scopedKey) === existing) {
              retryIdempotency.delete(scopedKey);
            }
            return handleRetry(params, caller, idempotencyKey, signal);
          }
          throw error;
        }
      }
    }

    signal.throwIfAborted();

    const throwIfAdmissionClosed = (): void => {
      // The request signal covers caller cancellation, deadline, and owner
      // lease loss; a refused reply must never leave an admitted retry behind.
      signal.throwIfAborted();
      if (closed) {
        throw coreError(
          'unavailable',
          'core.agent.claudeWorker.unavailable',
          'The daemon Claude worker runner is closed.',
        );
      }
    };

    const executeRetry =
      async (): Promise<CoreAgentClaudeWorkerRetryResult> => {
        throwIfAdmissionClosed();

        const previous = lookupRecord(params.workerId, params.workerRunId);
        if (!previous || previous.ownerPrincipalId !== caller.principalId) {
          throw coreError(
            'not_found',
            'core.agent.claudeWorker.notFound',
            'No Claude worker with this id was found.',
          );
        }
        const inPlace = params.inPlace === true;
        // In place (CAN-9909): only an unsettled worker restarts, keeping its
        // ids and awaiting caller; a settled one is never relaunched this way
        // (the paired-desktop `workers:retry` tunnel relies on that).
        const restartable = (): boolean =>
          previous.settledResult === undefined &&
          (!previous.settleInFlight || previous.restartRequested);
        if (inPlace && !restartable()) {
          throw coreError(
            'failed_precondition',
            'core.agent.claudeWorker.notRetryable',
            'Only queued or running Claude workers can be restarted in place.',
          );
        }
        if (
          !inPlace &&
          (previous.settledResult === undefined ||
            (previous.status !== 'failure' &&
              previous.status !== 'interrupted' &&
              previous.status !== 'cancelled'))
        ) {
          throw coreError(
            'failed_precondition',
            'core.agent.claudeWorker.notRetryable',
            'Only failed, interrupted, or cancelled Claude workers can be retried.',
          );
        }

        // Fail closed: a missing policy port or a failing check refuses.
        const policy = options.policy;
        const enabled =
          policy?.isEnabled !== undefined &&
          (await policy.isEnabled(signal)) === true;
        throwIfAdmissionClosed();
        if (!enabled) {
          throw coreError(
            'failed_precondition',
            'core.agent.claudeWorker.disabled',
            'Claude workers are turned off.',
          );
        }
        const signInRequired = (): CanopyOperationError =>
          coreError(
            'failed_precondition',
            'core.agent.claudeWorker.signInRequired',
            'Claude sign-in is required to retry a worker.',
          );
        let signedIn: boolean;
        try {
          signedIn =
            policy?.isSignedIn !== undefined &&
            (await policy.isSignedIn(signal, previous.staged.signInWork)) ===
              true;
        } catch (error) {
          throwIfAdmissionClosed();
          if (!(error instanceof ClaudeWorkerSignInRefusedError)) throw error;
          if (error.reason === 'sign_in_required') throw signInRequired();
          throw error.reason === 'sign_in_unchecked'
            ? coreError(
                'failed_precondition',
                'core.agent.claudeWorker.signInUnchecked',
                SIGN_IN_UNCHECKED_MESSAGE,
                'same_idempotency_key',
              )
            : coreError(
                'failed_precondition',
                'core.agent.claudeWorker.signInUnsupported',
                error.detail ?? SIGN_IN_UNSUPPORTED_MESSAGE,
              );
        }
        throwIfAdmissionClosed();
        if (!signedIn) throw signInRequired();
        if (inPlace) {
          throwIfAdmissionClosed();
          if (!restartable()) {
            throw coreError(
              'failed_precondition',
              'core.agent.claudeWorker.notRetryable',
              'Only queued or running Claude workers can be restarted in place.',
            );
          }
          // A queued worker has not launched yet: nothing to restart. A
          // restart already in flight is joined, not repeated.
          if (!queue.includes(previous) && !previous.restartRequested) {
            previous.restartRequested = true;
            previous.runAbort.abort();
          }
          return {
            workerId: previous.workerId,
            workerRunId: previous.workerRunId,
            previousWorkerId: previous.workerId,
            previousWorkerRunId: previous.workerRunId,
            worker: buildSnapshot(previous),
          };
        }
        if (queue.length >= maxQueuedRuns) {
          throw coreError(
            'resource_exhausted',
            undefined,
            'The daemon Claude worker queue is full.',
          );
        }

        let cwd: string;
        let cwdIdentity: string | undefined;
        try {
          cwd = await raceAbort(
            options.scope.resolveCwd(previous.staged.params.scope, signal),
            signal,
          );
          // The retry is admitted against the checkout as it is now; launch
          // rechecks this identity like a fresh stage's.
          cwdIdentity =
            typeof cwd === 'string' && cwd.length > 0 && options.scope.identify
              ? await raceAbort(options.scope.identify(cwd, signal), signal)
              : undefined;
        } catch {
          throwIfAdmissionClosed();
          throw coreError(
            'not_found',
            'core.agent.claudeWorker.scopeUnavailable',
            'The requested Claude worker scope could not be resolved.',
          );
        }
        if (typeof cwd !== 'string' || cwd.length === 0) {
          throw coreError(
            'not_found',
            'core.agent.claudeWorker.scopeUnavailable',
            'The requested Claude worker scope could not be resolved.',
          );
        }

        // Final admission fence after every await: abort/lease, shutdown,
        // queue capacity. Nothing below this line awaits before insertion.
        throwIfAdmissionClosed();
        if (queue.length >= maxQueuedRuns) {
          throw coreError(
            'resource_exhausted',
            undefined,
            'The daemon Claude worker queue is full.',
          );
        }

        const newWorkerRunId = randomUUID();
        const newWorkerId = randomUUID();
        const nextStaged: StagedRun = {
          ...previous.staged,
          workerRunId: newWorkerRunId,
          cwd,
          cwdIdentity,
          stagedAt: now(),
          // The retry owns no stage idempotency entry of its own.
          stageKey: undefined,
          consumed: true,
        };
        const nextRecord: WorkerRecord = {
          workerId: newWorkerId,
          workerRunId: newWorkerRunId,
          ownerPrincipalId: previous.ownerPrincipalId,
          staged: nextStaged,
          model: previous.model,
          startedAt: now(),
          finishedAt: undefined,
          status: 'queued',
          terminalId: undefined,
          settledResult: undefined,
          failureReason: undefined,
          errorMessage: undefined,
          runAbort: new AbortController(),
          waiters: new Set(),
          executionPromise: undefined,
          settleInFlight: false,
          restartRequested: false,
        };

        recordsByRunId.set(nextRecord.workerRunId, nextRecord);
        recordsByWorkerId.set(nextRecord.workerId, nextRecord);
        queue.push(nextRecord);
        const snapshot = buildSnapshot(nextRecord);
        emitWorkerEvent(nextRecord.ownerPrincipalId, {
          type: 'started',
          worker: snapshot,
        });
        schedulePump();

        return {
          workerId: nextRecord.workerId,
          workerRunId: nextRecord.workerRunId,
          previousWorkerId: previous.workerId,
          previousWorkerRunId: previous.workerRunId,
          worker: snapshot,
        };
      };

    if (scopedKey === undefined) {
      return executeRetry();
    }

    // Reserve the key synchronously so concurrent same-key calls join one
    // admission instead of enqueuing duplicates.
    const pendingPromise = executeRetry();
    pendingOrigins.set(pendingPromise, signal);
    retryIdempotency.set(scopedKey, {
      status: 'pending',
      fingerprint,
      promise: pendingPromise,
    });
    try {
      const result = await pendingPromise;
      retryIdempotency.set(scopedKey, {
        status: 'settled',
        fingerprint,
        result,
      });
      pruneSettledRetryKeys(maxRetainedSettled * 2);
      return result;
    } catch (error) {
      retryIdempotency.delete(scopedKey);
      throw error;
    }
  };

  const handleEvents = (
    caller: CanopyCallerDescriptor,
    signal: AbortSignal,
    emit: (item: CoreAgentClaudeWorkerEventsItem) => void,
  ): (() => void) => {
    requireOwner(caller);
    if (closed) {
      throw coreError(
        'unavailable',
        'core.agent.claudeWorker.unavailable',
        'The daemon Claude worker runner is closed.',
      );
    }
    if (signal.aborted) {
      return (): void => {};
    }
    if (eventSubscribers.size >= maxEventSubscribers) {
      throw coreError(
        'resource_exhausted',
        undefined,
        'Too many Claude worker event subscribers are open.',
      );
    }
    const id = ++nextEventSubscriberId;
    eventSubscribers.set(id, {
      ownerPrincipalId: caller.principalId,
      emit,
    });
    const cleanup = (): void => {
      signal.removeEventListener('abort', cleanup);
      eventSubscribers.delete(id);
    };
    signal.addEventListener('abort', cleanup, { once: true });
    return cleanup;
  };

  const close = async (): Promise<void> => {
    closed = true;
    const queued = queue.splice(0, queue.length);
    for (const record of queued) {
      record.runAbort.abort();
      finalizeRecord(record, {
        status: 'cancelled',
        finalText: '',
        usage: {},
      });
    }

    const activeRecords = [...recordsByWorkerId.values()].filter(
      (record) => record.settledResult === undefined,
    );
    for (const record of activeRecords) {
      record.runAbort.abort();
    }

    const cleanups: Promise<void>[] = [];
    for (const record of recordsByWorkerId.values()) {
      if (record.executionPromise) {
        cleanups.push(record.executionPromise);
      } else if (record.settledResult === undefined) {
        cleanups.push(
          new Promise<void>((resolve) => {
            if (record.settledResult !== undefined) {
              resolve();
              return;
            }
            record.waiters.add(() => resolve());
          }),
        );
      }
    }
    await Promise.allSettled(cleanups);
    stagedByRunId.clear();
    eventSubscribers.clear();
  };

  const onAfterShutdown = options.onAfterShutdown;

  const coreModule = defineRuntimeModule({
    name: 'core.agent.claudeWorker',
    plane: 'core',
    services: [
      {
        name: 'core.agent.claudeWorker.runner',
        plane: 'core',
        stop: {
          3: (): Promise<void> => close(),
          ...(onAfterShutdown && {
            4: (): Promise<void> => onAfterShutdown(),
          }),
        },
      },
    ],
    definitions: {
      queries: CORE_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
      instructions: CORE_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
      streams: CORE_AGENT_CLAUDE_WORKER_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.agent.claudeWorker.get': (params, context) =>
          handleGet(params, context.caller),
        'core.agent.claudeWorker.list': (params, context) =>
          handleList(params, context.caller),
      },
      instructions: {
        'core.agent.claudeWorker.stage': (params, context) =>
          handleStage(
            params,
            context.caller,
            context.metadata.idempotencyKey,
            context.signal,
          ),
        'core.agent.claudeWorker.cancel': (params, context) =>
          handleCancel(params, context.caller),
        'core.agent.claudeWorker.retry': (params, context) =>
          handleRetry(
            params,
            context.caller,
            context.metadata.idempotencyKey,
            context.signal,
          ),
      },
      streams: {
        'core.agent.claudeWorker.events': (_params, context, sink) =>
          Promise.resolve().then(() =>
            handleEvents(context.caller, context.signal, (item) => {
              sink.emit(item);
            }),
          ),
      },
    },
  });

  const workerModule = defineRuntimeModule({
    name: 'worker.agent.claudeWorker',
    plane: 'worker',
    definitions: {
      queries: WORKER_AGENT_CLAUDE_WORKER_QUERY_DEFINITIONS,
      instructions: WORKER_AGENT_CLAUDE_WORKER_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'worker.agent.claudeWorker.result': (params, context) =>
          handleResult(params, context.caller, context.signal),
      },
      instructions: {
        'worker.agent.claudeWorker.run': (params, context) =>
          handleRun(
            params,
            context.caller,
            context.metadata.idempotencyKey,
            context.signal,
          ),
      },
      streams: {},
    },
  });

  return { coreModule, workerModule, close };
}
