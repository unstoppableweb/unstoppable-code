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
  type CoreAgentClaudeWorkerActiveListParams,
  type CoreAgentClaudeWorkerActiveListResult,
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
  claudeWorkerLaunchFailureLine,
  describeLaunchError,
  describeLaunchExit,
  describeStartupTimeout,
  type ClaudeWorkerLaunchStep,
} from './launch-failure';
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
  ClaudeWorkerRunGuard,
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

const POSIX_MAX_PROMPT_ARG_BYTES = 128 * 1024 - 1;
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
  readonly transcriptJsonl?: string;
};

interface StagedRun {
  readonly signInWork: ClaudeWorkerSignInWork;
  readonly workerRunId: string;
  readonly ownerPrincipalId: string;
  readonly params: CoreAgentClaudeWorkerStageParams;
  readonly cwd: string;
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
  runAbort: AbortController;
  readonly waiters: Set<(result: WorkerAgentClaudeWorkerResult) => void>;
  executionPromise: Promise<void> | undefined;
  settleInFlight: boolean;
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

const FOLDER_CHANGED = 'the folder is not the one the run was staged for';

const OWNER_UNCHECKED_MESSAGE =
  "The workspace's owner could not be checked, so this tool call was denied. Try it again.";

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

export interface ClaudeWorkerChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface ChatAdmission {
  readonly scope: Partial<ClaudeWorkerChat>;
  chatClosed: boolean;
}

function isOfChat(
  scope: Partial<ClaudeWorkerChat>,
  chat: ClaudeWorkerChat,
): boolean {
  return (
    scope.projectId === chat.projectId &&
    scope.worktreeId === chat.worktreeId &&
    scope.chatId === chat.chatId
  );
}

export interface ClaudeWorkerRunner {
  readonly coreModule: RuntimeModule;
  readonly workerModule: RuntimeModule;
  hasLiveWorker(chat: ClaudeWorkerChat): boolean;
  cancelChatWorkers(chat: ClaudeWorkerChat): Promise<void>;
  close(): Promise<void>;
}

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
  const pendingOrigins = new WeakMap<Promise<unknown>, AbortSignal>();
  const pendingRetries = new WeakMap<
    Promise<CoreAgentClaudeWorkerRetryResult>,
    {
      signal: AbortSignal;
      admission: ChatAdmission;
    }
  >();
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
      } catch {}
    }
  };

  const recordsByRunId = new Map<string, WorkerRecord>();
  const recordsByWorkerId = new Map<string, WorkerRecord>();
  const settledOrder: WorkerRecord[] = [];
  const queue: WorkerRecord[] = [];
  let activeCount = 0;
  let closed = false;
  let pumpScheduled = false;
  let pumping = false;
  let pumpAgain = false;

  const pendingAdmissions = new Set<ChatAdmission>();
  const whileAdmitting = async <T>(
    admission: ChatAdmission,
    admit: () => Promise<T>,
  ): Promise<T> => {
    pendingAdmissions.add(admission);
    try {
      return await admit();
    } finally {
      pendingAdmissions.delete(admission);
    }
  };
  const throwIfChatClosed = (admission: ChatAdmission): void => {
    if (admission.chatClosed)
      throw coreError(
        'not_found',
        'core.agent.claudeWorker.scopeUnavailable',
        'The chat this Claude worker belongs to was closed.',
      );
  };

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
      } catch {}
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

  const warnSafely = (message: string): void => {
    try {
      options.launchPorts.warn(message);
    } catch {}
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
    const runAbort = record.runAbort;
    const runSignal = runAbort.signal;
    const { signInWork } = record.staged;
    const recheckOwnerAfterSpawn = options.policy?.recheckOwnerAfterSpawn;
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
    const unscoped =
      params.scope.projectId === undefined &&
      params.scope.worktreeId === undefined &&
      params.scope.rootId === undefined;
    const scratchPort = unscoped ? options.scope.scratch : undefined;
    let scratchCreated = false;
    let launchCwd = cwd;
    let releaseScratchTrust: (() => Promise<void>) | undefined;
    const removeRunFolders = async (): Promise<void> => {
      await options.runtimeFiles.remove(runtimeId);
      if (releaseScratchTrust) {
        const release = releaseScratchTrust;
        releaseScratchTrust = undefined;
        await release().catch(() => undefined);
      }
      if (scratchCreated && scratchPort) {
        await scratchPort.remove(runtimeId);
        scratchCreated = false;
      }
    };
    let runtimeDir: string | undefined;
    let approvalSession: ClaudeWorkerApprovalSession | undefined;
    let runGuard: ClaudeWorkerRunGuard | undefined;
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

    const disposeAuxResources = async (): Promise<void> => {
      const route = routeReg;
      routeReg = undefined;
      if (route) {
        try {
          route.close();
        } catch {}
      }
      const approvals = approvalSession;
      approvalSession = undefined;
      if (approvals) {
        try {
          await approvals.close();
        } catch {}
      }
    };

    let activeDispose: Promise<void> = Promise.resolve();
    let exitConfirmed = true;
    const disposeAcquiredResources = (): Promise<void> => {
      const runDispose = async (): Promise<void> => {
        clearTimers();
        if (lifecycle) {
          try {
            exitConfirmed = (await lifecycle.dispose()).terminalExitConfirmed;
          } catch {}
          return;
        }
        await disposeAuxResources();
        if (runtimeDirCreated) {
          runtimeDirCreated = false;
          try {
            await removeRunFolders();
          } catch {}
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
            readonly reason: Exclude<
              FailureCause,
              'launch_failed' | 'startup_timeout'
            >;
            readonly detail?: string;
          }
        | {
            readonly type: 'failure';
            readonly reason: 'launch_failed' | 'startup_timeout';
            readonly detail?: undefined;
            readonly step: ClaudeWorkerLaunchStep;
            readonly cause: string;
          }
        | { readonly type: 'cancelled' },
    ): Promise<void> => {
      if (settlePromise) return settlePromise;
      if (settleStarted || record.settledResult !== undefined) {
        return Promise.resolve();
      }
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
      if (
        kind.type === 'failure' &&
        (kind.reason === 'launch_failed' || kind.reason === 'startup_timeout')
      )
        warnSafely(
          claudeWorkerLaunchFailureLine({
            workerId: record.workerId,
            kind: params.kind,
            step: kind.step,
            cause: kind.cause,
          }),
        );
      return settlePromise;
    };

    const onAbort = (): void => {
      void settleOnce({ type: 'cancelled' });
    };
    runSignal.addEventListener('abort', onAbort, { once: true });

    const startupTimeoutMs = params.startupTimeoutMs ?? defaultStartupTimeoutMs;
    const timeoutMs = params.timeoutMs ?? defaultTimeoutMs;
    let launchStep: ClaudeWorkerLaunchStep = 'settings and sign-in check';
    startupTimer = setTimeout(() => {
      if (
        !sessionStarted &&
        !record.settleInFlight &&
        record.settledResult === undefined
      ) {
        void settleOnce({
          type: 'failure',
          reason: 'startup_timeout',
          step: 'session start',
          cause: describeStartupTimeout(startupTimeoutMs, launchStep),
        });
      }
    }, startupTimeoutMs);
    runTimer = setTimeout(() => {
      if (!record.settleInFlight && record.settledResult === undefined) {
        void settleOnce({ type: 'failure', reason: 'timeout' });
      }
    }, timeoutMs);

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

    const failLaunch = (cause: string): Promise<void> =>
      settleOnce({
        type: 'failure',
        reason: 'launch_failed',
        step: launchStep,
        cause,
      });

    try {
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

      launchStep = 'first folder check';
      if (!(await checkoutUnchanged())) {
        await failLaunch(FOLDER_CHANGED);
        return;
      }
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      launchStep = 'tool server start';
      if (options.routes.ensureStarted) {
        await raceAbort(options.routes.ensureStarted(), runSignal);
      }
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      launchStep = 'runtime folder';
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
        launchStep = 'scratch folder';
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

      launchStep = 'folder trust';
      const trustRelease = await options.workspaceTrust?.(launchCwd, runSignal);
      if (scratchCreated && typeof trustRelease === 'function') {
        releaseScratchTrust = trustRelease;
      }
      if (runSignal.aborted) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      launchStep = 'approval session';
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

            const allowUnlessRefused = async (): Promise<ClaudeHookReply> => {
              const allowed =
                runGuard === undefined ||
                (await runGuard.mayCallTool(hookSignal).catch(() => false));
              if (allowed && !isEnding() && !hookSignal.aborted) {
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'allow',
                  },
                };
              }
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason:
                    isEnding() || hookSignal.aborted
                      ? 'Worker session has ended.'
                      : OWNER_UNCHECKED_MESSAGE,
                },
              };
            };

            if (
              structuredSchema !== null &&
              toolName === structuredResultMcpToolName
            ) {
              return allowUnlessRefused();
            }

            const decision = await activeApprovals.decide(
              {
                toolName,
                toolInput: toolInput ?? {},
                ...(toolUseId !== undefined && { toolUseId }),
                cwd: extractStringField(body.hookPayload, 'cwd'),
              },
              hookSignal,
            );
            if (isEnding() || hookSignal.aborted) {
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: 'Worker session has ended.',
                },
              };
            }
            if (decision.decision === 'allow') return allowUnlessRefused();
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

      launchStep = 'tool route';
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

      launchStep = 'network settings';
      const networkEnv = options.networkEnvironment
        ? await raceAbort(
            options.networkEnvironment(
              { projectId, worktreeId, chatId },
              runSignal,
            ),
            runSignal,
          )
        : undefined;

      launchStep = 'launch build';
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
        ...(networkEnv !== undefined && { networkEnv }),
        signal: runSignal,
      };

      launchStep = 'program lookup';
      const launchPorts: ClaudeWorkerLaunchPorts = options.resolveLaunchBinaries
        ? {
            ...options.launchPorts,
            binaries: await raceAbort(
              options.resolveLaunchBinaries(runSignal),
              runSignal,
            ),
          }
        : options.launchPorts;
      launchStep = 'launch build';
      const launch = await raceAbort(
        buildClaudeWorkerLaunch(launchInput, launchPorts),
        runSignal,
      );
      if (launch.plugins.admitted) {
        await failLaunch('the launch includes plugins, which it must not');
        return;
      }
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      launchStep = 'launch files';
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

      if (options.policy?.guardRun) {
        launchStep = 'sign-in guard';
        runGuard = await raceAbort(
          options.policy.guardRun(signInWork, runSignal, () => {
            void settleOnce({ type: 'cancelled' });
          }),
          runSignal,
        );
        if (isEnding()) {
          await settleOnce({ type: 'cancelled' });
          return;
        }
      }

      launchStep = 'second folder check';
      if (!(await checkoutUnchanged())) {
        await failLaunch(FOLDER_CHANGED);
        return;
      }
      if (isEnding()) {
        await settleOnce({ type: 'cancelled' });
        return;
      }

      launchStep = 'command size check';
      if (
        !assembledCommandFits(
          options.platform,
          launch.config.executable,
          launch.config.args,
          launch.config.env,
        )
      ) {
        await failLaunch('the command is too long for this system');
        return;
      }
      launchSpec = {
        cwd: launch.config.cwd,
        executable: launch.config.executable,
        args: launch.config.args,
        env: launch.config.env,
      };
      launchStep = 'process start';
      const started = await lifecycle.start(runSignal);
      if (started.status === 'failed') {
        await failLaunch(describeLaunchError(started.error));
        return;
      }
      if (started.status === 'cancelled') {
        await settleOnce({ type: 'cancelled' });
        return;
      }
      launchStep = 'owner check';
      if (recheckOwnerAfterSpawn && !isEnding()) {
        await raceAbort(
          recheckOwnerAfterSpawn(signInWork, runSignal),
          runSignal,
        );
        ownerPending = false;
        finishOwnerCheck?.();
      }
      launchStep = 'session start';
      record.terminalId = started.terminalId;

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
      } else if (error instanceof ClaudeWorkerSignInRefusedError) {
        await settleOnce({
          type: 'failure',
          reason: error.reason,
          ...(error.detail && { detail: error.detail }),
        });
      } else {
        await failLaunch(describeLaunchError(error));
      }
    } finally {
      runSignal.removeEventListener('abort', onAbort);
      if (settlePromise) {
        await settlePromise;
      }
      await disposeAcquiredResources();
      resolveDone?.();
      if (!exitConfirmed)
        warnSafely(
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
      } else if (sessionStarted) {
        void settleOnce({ type: 'failure', reason: 'failed' });
      } else {
        launchStep = 'session start';
        void failLaunch(describeLaunchExit(exit));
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

    const owned: {
      reservation?: IdempotencyRecord<CoreAgentClaudeWorkerStageResult>;
    } = {};

    const admission: ChatAdmission = {
      scope: params.scope,
      chatClosed: false,
    };
    const executeStage =
      async (): Promise<CoreAgentClaudeWorkerStageResult> => {
        const { projectId } = params.scope;
        const signInWork: ClaudeWorkerSignInWork = {
          ...(projectId !== undefined && { projectId }),
          ...(params.claudeEnvOverride && {
            providerEnv: params.claudeEnvOverride,
          }),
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

        throwIfChatClosed(admission);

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
      return whileAdmitting(admission, executeStage);
    }

    const pendingPromise = whileAdmitting(admission, executeStage);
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

      const launchable = (): StagedRun | undefined => {
        const found = stagedByRunId.get(params.workerRunId);
        return found &&
          !found.consumed &&
          callerMatchesRecordOwner(caller, found.ownerPrincipalId) &&
          found.params.kind === params.kind
          ? found
          : undefined;
      };

      const launch = launchable();
      if (!launch && options.policy?.requiresStagedWork)
        throw workerCodedError('worker.agent.claudeWorkerLaunchUnavailable');
      let signedIn: boolean;
      try {
        signedIn =
          (await options.policy?.isSignedIn?.(
            signal,
            launch?.signInWork ?? {},
          )) ?? true;
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof ClaudeWorkerSignInRefusedError)) throw error;
        const refused = launchable();
        if (!refused)
          throw workerCodedError('worker.agent.claudeWorkerLaunchUnavailable');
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

    if (countPending(runIdempotency) >= maxQueuedRuns) {
      throw workerResourceExhausted();
    }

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

  const cancelRecord = async (record: WorkerRecord): Promise<void> => {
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
      return;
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
  };

  const liveRecordsOf = (chat: ClaudeWorkerChat): WorkerRecord[] =>
    [...recordsByWorkerId.values()].filter(
      (record) =>
        record.settledResult === undefined &&
        isOfChat(record.staged.params.scope, chat),
    );

  const cancelChatWorkers = async (chat: ClaudeWorkerChat): Promise<void> => {
    for (const admission of pendingAdmissions)
      if (isOfChat(admission.scope, chat)) admission.chatClosed = true;
    for (const staged of [...stagedByRunId.values()])
      if (isOfChat(staged.params.scope, chat)) spendStage(staged);
    await Promise.all(liveRecordsOf(chat).map(cancelRecord));
  };

  const handleCancel = async (
    params: CoreAgentClaudeWorkerCancelParams,
    caller: CanopyCallerDescriptor,
  ): Promise<CoreAgentClaudeWorkerCancelResult> => {
    requireOwner(caller);
    const record = lookupRecord(params.workerId, params.workerRunId);
    if (!record || record.ownerPrincipalId !== caller.principalId) {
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

    await cancelRecord(record);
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

  const handleActiveList = ({
    scope,
  }: CoreAgentClaudeWorkerActiveListParams): CoreAgentClaudeWorkerActiveListResult => {
    const workers: CoreAgentClaudeWorkerActiveListResult['workers'] = [];
    for (const record of recordsByWorkerId.values()) {
      const { label, scope: held } = record.staged.params;
      if (
        record.settledResult !== undefined ||
        held.projectId !== scope.workspaceId ||
        held.worktreeId !== scope.worktreeId
      )
        continue;
      workers.push({ workerId: record.workerId, label, status: record.status });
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
        const origin = pendingRetries.get(existing.promise);
        if (!origin) return raceAbort(existing.promise, signal);
        const joined = { ...origin.admission };
        return whileAdmitting(joined, async () => {
          try {
            return await raceAbort(existing.promise, signal);
          } catch (error) {
            if (signal.aborted || !origin.signal.aborted) throw error;
            throwIfChatClosed(joined);
            if (retryIdempotency.get(scopedKey) === existing)
              retryIdempotency.delete(scopedKey);
            return handleRetry(params, caller, idempotencyKey, signal);
          }
        });
      }
    }

    signal.throwIfAborted();

    const admission: ChatAdmission = {
      scope:
        lookupRecord(params.workerId, params.workerRunId)?.staged.params
          .scope ?? {},
      chatClosed: false,
    };
    const throwIfAdmissionClosed = (): void => {
      signal.throwIfAborted();
      if (closed) {
        throw coreError(
          'unavailable',
          'core.agent.claudeWorker.unavailable',
          'The daemon Claude worker runner is closed.',
        );
      }
      throwIfChatClosed(admission);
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
      return whileAdmitting(admission, executeRetry);
    }

    const pendingPromise = whileAdmitting(admission, executeRetry);
    pendingRetries.set(pendingPromise, { signal, admission });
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
        'core.agent.claudeWorker.active.list': (params) =>
          handleActiveList(params),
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

  return {
    coreModule,
    workerModule,
    hasLiveWorker: (chat) => liveRecordsOf(chat).length > 0,
    cancelChatWorkers,
    close,
  };
}
