import type { MemoryConsolidationMeasurement } from '@canopy/protocol/local-memory/metrics';
import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  MEMORY_CONSOLIDATION_PACKAGE_VERSION,
  MEMORY_CONSOLIDATION_PROMPT_VERSION,
} from '@canopy/memory-consolidation/version';
import type {
  ConsolidationInput,
  ConsolidationOutput,
} from '@canopy/memory-consolidation/input';
import { isConsolidationInputClean } from '@canopy/memory-consolidation/input';
import type { MemoryConsolidationResult } from '@canopy/memory-consolidation/run';
import type { ScopeTopicInventory } from '@canopy/memory-consolidation/topic-identity';
import {
  MEMORY_SYNC_PROTOCOL_VERSION,
  MEMORY_SYNC_PRIVATE_DIRNAME,
  MEMORY_SYNC_STATE_FILENAME,
  MEMORY_SYNC_TIMINGS,
  checkMemoryChangesPage,
  isMemoryNoteOriginBlocked,
  memoryDocumentRefusal,
  portableFileNameIdentity,
  type MemoryAccountPolicy,
  type MemoryCommitRequest,
  type MemoryCommitResponse,
  type MemoryDevicePlatformSchema,
  type MemoryDocument,
  type MemoryDocumentChange,
  type MemoryNoteOp,
  type MemoryNoteOpResult,
  type MemoryNoteRecord,
  type MemoryOriginPolicy,
  type MemoryProjectSettingList,
  type MemoryRevisionRecord,
  type MemoryScopeRef,
  type MemorySyncSettings,
  type MemorySyncStateFile,
} from '@canopy/protocol/memory-sync';
import { z } from 'zod';
import { withMemoryWriteLock } from '../edit-coordination';
import {
  isNodeError,
  readMemoryFileBytes,
  writeMemoryFileAtomically,
  writeMemoryFileDurably,
  assertMemoryAccessContained,
} from '@canopy/memory-store/memory-files';
import { memoryNoteIdAt } from '@canopy/memory-store/note-identity';
import {
  beginLocalMemoryConsolidationRun,
  endLocalMemoryConsolidationRun,
  isLocalMemoryConsolidationRunning,
} from './consolidation-run-tracker';
import {
  LocalMemoryReplicaUnavailableError,
  type LocalMemorySyncedCommitOutcome,
  type LocalMemorySyncedConsolidation,
} from './replica-hooks';
import { createReplicaManifest } from '../scope-manifest';
import { markMemoryNotesLocalOnly } from './outbox';
import {
  readReplicaConflict,
  settleReplicaConflict,
  type MemoryReplicaConflictView,
} from './conflicts';
import {
  documentChanges,
  firstEnableMergeInput,
  firstEnableNotes,
  firstEnableUpload,
  freeNoteFileKey,
  hasDistinctDocumentIdentities,
  hasFirstEnableSource,
  isFirstEnableNoteHeldBack,
  lateFirstEnableNotes,
  mergedDocuments,
  firstEnableReview,
  readFirstEnableSource,
  readReplicaInboxNotes,
  scopeFolderHasMemory,
  MemoryFirstEnableReviewSchema,
  type MemoryFirstEnableReview,
  type MemoryFirstEnableInboxNote,
  type MemoryFirstEnableSource,
  type MemoryMergeDocument,
} from './first-enable';
import { queueConflictNotes } from './conflict-notes';
import { collectReplicaEdits } from './manual-edits';
import {
  LocalMemoryScopeLockTimeoutError,
  acquireMemoryScopeLock,
  withMemoryScopeLock,
  type MemoryScopeLock,
} from '../scope-lock';
import {
  finishMemoryLocalDeletes,
  queueMemoryNoteOp,
  readQueuedMemoryNoteOps,
  recordMemoryUsageDeltas,
  settleMemoryPush,
  settleMemoryUsagePush,
  takeMemoryPushBatch,
  takeMemoryUsagePush,
} from './outbox';
import type { ProjectMemoryScopeTarget } from './project-scopes';
import {
  initialMemorySyncState,
  readMemoryReplicaAccount,
  readMemorySyncState,
  rebindMemoryReplicaFiles,
  writeMemoryReplicaAccount,
  writeMemorySyncState,
  type MemoryReplicaBinding,
} from './replica-files';
import {
  memoryReplicaAccountDir,
  memoryReplicaProjectsDir,
  memoryReplicaScopeDir,
  memoryScopeKey,
} from './replica-layout';
import type { MemoryReplicaRegistry } from './replica-registry';
import {
  MemoryReplicaGapError,
  applyMemoryReplicaChanges,
  applyMemoryReplicaCommit,
  applyMemoryReplicaSnapshot,
  listConsumableNotes,
  type MemoryReplicaApplyResult,
  type MemoryReplicaWriteOptions,
} from './replica-writer';
import type {
  MemorySyncFailure,
  MemorySyncResult,
  MemorySyncTransport,
} from './transport';

type MemoryDevicePlatform = z.output<typeof MemoryDevicePlatformSchema>;

export interface MemorySyncDevice {
  deviceId: string;
  installationGeneration: number;
  sessionNonce: string;
  label: string;
  platform: MemoryDevicePlatform;
  appVersion: string;
}

export interface MemorySyncTimer {
  cancel(): void;
}

export interface MemorySyncEngineTiming {
  launchQuietMs: number;
  pushDebounceMs: number;
  pullFallbackIntervalMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
  serverRetryAfterMaxMs: number;
}

export const MEMORY_SYNC_ENGINE_TIMING: MemorySyncEngineTiming = {
  launchQuietMs: MEMORY_SYNC_TIMINGS.launchQuietMs,
  pushDebounceMs: MEMORY_SYNC_TIMINGS.pushDebounceMs,
  pullFallbackIntervalMs: MEMORY_SYNC_TIMINGS.pullFallbackIntervalMs,
  retryBaseMs: MEMORY_SYNC_TIMINGS.retryBaseMs,
  retryMaxMs: MEMORY_SYNC_TIMINGS.retryMaxMs,
  serverRetryAfterMaxMs: MEMORY_SYNC_TIMINGS.serverRetryAfterMaxMs,
};

export type MemorySyncEngineState =
  | 'starting'
  | 'running'
  | 'standby'
  | 'paused'
  | 'unavailable'
  | 'update_required'
  | 'stopped';

export type MemorySyncScopeMode =
  | MemorySyncStateFile['mode']
  | 'needs_first_enable';

export interface MemorySyncScopeStatus {
  scope: MemoryScopeRef;
  mode: MemorySyncScopeMode;
  queuedOps: number;
  localOnlyNotes: number;
  conflicts: number;
  lastPulledAt: string | null;
  lastPushedAt: string | null;
  lastError: { code: string; at: string } | null;
}

export interface MemorySyncEngineStatus {
  accountId: string;
  state: MemorySyncEngineState;
  reason: string | null;
  retrying: boolean;
  scopes: MemorySyncScopeStatus[];
}

export interface MemorySyncProblem {
  kind:
    | 'page_check'
    | 'replica_gap'
    | 'replica_unreadable'
    | 'commit_refused'
    | 'push_refused'
    | 'usage_refused'
    | 'snapshot_inconsistent'
    | 'pass_failed'
    | 'local_edit_unsettled'
    | 'project_scopes'
    | 'project_replica'
    | 'stopped';
  code: string;
}

export interface MemorySyncEngineOptions {
  accountId: string;
  replicasRoot: string;
  transport: MemorySyncTransport;
  device: MemorySyncDevice;
  registry: MemoryReplicaRegistry;
  deviceLocalDir: (scope: MemoryScopeRef) => string | null;
  now?: () => number;
  random?: () => number;
  setTimer?: (run: () => void, delayMs: number) => MemorySyncTimer;
  timing?: Partial<MemorySyncEngineTiming>;
  onFirstEnablePending?: (pending: boolean) => void;
  onStatusChanged?: (status: MemorySyncEngineStatus) => void;
  onScopeChanged?: (scope: MemoryScopeRef) => void;
  requestConsolidation?: (scope: MemoryScopeRef, delayMs: number) => void;
  recordProblem?: (problem: MemorySyncProblem) => void;
  recordMetric?: (metric: MemorySyncMetric) => void;
  projectScopes?: () => Promise<readonly ProjectMemoryScopeTarget[]>;
  projectScope?: (
    projectId: string,
  ) => Promise<ProjectMemoryScopeTarget | null>;
  accountEligible?: () => boolean;
  onProjectModesChanged?: () => void;
}

export interface ProjectFirstEnableCandidate {
  scope: Extract<MemoryScopeRef, { kind: 'project' }>;
  workspaceId: string;
  sourceDir: string;
}

interface ProjectReplica {
  dir: string;
  projectId: string;
  scopeId: string;
}

interface ConsolidationEnd {
  retry: boolean;
  retryAfterMs?: number;
}
export type MemorySyncMetric =
  | { kind: 'delay'; delayMs: number }
  | {
      kind: 'merge';
      outcome: keyof MemoryReplicaApplyResult['merges'];
      count: number;
    }
  | { kind: 'consolidation'; status: string; durationMs: number }
  | {
      kind: 'first_enable';
      mode: MemoryFirstEnableKind;
      outcome: string;
    };

interface ScopeFence {
  scope: MemoryScopeRef;
  key: string;
  generation: number;
  workspaceId: string | null;
  signal: AbortSignal;
}

interface WriteGate {
  maySend: () => Promise<boolean>;
  refused: boolean;
}

class MemoryScopeFencedError extends Error {
  constructor() {
    super('The memory scope no longer syncs');
    this.name = 'MemoryScopeFencedError';
  }
}

type PassOutcome =
  | { kind: 'ok' }
  | { kind: 'retry'; retryAfterMs?: number }
  | { kind: 'standby' }
  | { kind: 'halt'; state: MemorySyncEngineState; reason: string };

type ScopeOutcome =
  | PassOutcome
  | { kind: 'scope_retry'; retryAfterMs?: number };

const ACCOUNT_RETRY_CODES: ReadonlySet<string> = new Set([
  'network',
  'memory_ingest_disabled',
  'memory_rate_limited',
]);

function isAccountWide(failure: MemorySyncFailure): boolean {
  switch (failure.kind) {
    case 'register':
    case 'stop':
    case 'update_required':
    case 'unavailable':
    case 'paused':
      return true;
    case 'retry':
      return (
        ACCOUNT_RETRY_CODES.has(failure.code) ||
        failure.code.startsWith('http_')
      );
    default:
      return false;
  }
}

export type MemorySyncControlResult<Value> =
  | { ok: true; value: Value }
  | { ok: false; code: string };

export type MemorySyncSettingsPatch = Partial<
  Pick<
    MemorySyncSettings,
    'enabled' | 'userScope' | 'defaultProjectScope' | 'serverConsolidation'
  >
>;

export type MemoryFirstEnableMergeRunner = (
  input: ConsolidationInput,
  scopeTopics: ScopeTopicInventory,
  scopeDir: string,
) => Promise<{
  consolidation?: MemoryConsolidationMeasurement;
  output: ConsolidationOutput | null;
  consumedFileKeys: string[];
  model: { modelId: string; thinkingLevel?: string } | null;
  reason?: string;
}>;

export type MemoryFirstEnableKind = 'upload' | 'merge' | 'keep';

export interface MemoryFirstEnablePreview {
  previewId: string;
  kind: MemoryFirstEnableKind;
  cloud: MemoryMergeDocument[];
  device: MemoryMergeDocument[];
  result: MemoryMergeDocument[];
  deviceNotes: number;
  keptOnDevice: number;
  skipped: number;
  skippedNotText: number;
  tooLargeAsNotes: number;
}

export interface MemoryFirstEnableApplied {
  refusedNotes: number;
}

interface PendingFirstEnable {
  consolidation?: MemoryConsolidationMeasurement;
  id: string;
  scopeKey: string;
  kind: MemoryFirstEnableKind;
  baseRevision: number;
  sourceDir: string;
  workspaceId: string | null;
  review: MemoryFirstEnableReview;
  fingerprint: string;
  inputNotes: ReadonlyArray<{ noteId: string; organizationId: string | null }>;
  keptOnDeviceIds: string[];
  inbox: MemoryFirstEnableInboxNote[];
  imports: MemoryNoteOp[];
  changes: MemoryDocumentChange[];
  consumedNoteIds: string[];
  inputHash: string | null;
  model: { modelId: string; thinkingLevel?: string } | null;
  cloud: MemoryMergeDocument[];
  device: MemoryMergeDocument[];
  result: MemoryMergeDocument[];
  deviceNotes: number;
  keptOnDevice: number;
  skipped: number;
  skippedNotText: number;
  tooLargeAsNotes: number;
}

const FIRST_ENABLE_PUSH_ROUNDS = 20;

const RETIRED_DIRNAME = '.retired';

const FirstEnableReviewFileSchema = z.looseObject({
  version: z.literal(1),
  kind: z.enum(['upload', 'merge', 'keep']),
  review: MemoryFirstEnableReviewSchema,
});

function firstEnableReviewFile(dir: string): string {
  return join(dir, MEMORY_SYNC_PRIVATE_DIRNAME, 'first-enable-review.json');
}

async function readFirstEnableSourceSettled(
  sourceDir: string,
  reserved = false,
): Promise<MemoryFirstEnableSource | null> {
  if (!reserved && isLocalMemoryConsolidationRunning(sourceDir)) return null;
  await assertMemoryAccessContained(sourceDir, sourceDir);
  if (!(await pathExists(sourceDir))) return readFirstEnableSource(sourceDir);
  try {
    return await withMemoryScopeLock(sourceDir, () =>
      readFirstEnableSource(sourceDir),
    );
  } catch (error) {
    if (error instanceof LocalMemoryScopeLockTimeoutError) return null;
    throw error;
  }
}

const RetiredSourceRecordSchema = z.looseObject({
  version: z.literal(1),
  dir: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
});

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return false;
    throw error;
  }
}

function noteIdOf(op: MemoryNoteOp): string {
  return op.op === 'tombstone' ? op.noteId : op.note.noteId;
}

function isMergeOutcome(
  value: string,
): value is keyof MemoryReplicaApplyResult['merges'] {
  return ['theirs', 'ours', 'same', 'merged', 'conflict'].includes(value);
}

function failureCode(failure: MemorySyncFailure): string | null {
  return 'code' in failure && typeof failure.code === 'string'
    ? failure.code
    : null;
}

function controlResultOf(failure: MemorySyncFailure): {
  ok: false;
  code: string;
} {
  switch (failure.kind) {
    case 'retry':
      return {
        ok: false,
        code: failure.code === 'memory_busy' ? 'memory_busy' : 'offline',
      };
    case 'unavailable':
      return { ok: false, code: 'offline' };
    case 'paused':
      return { ok: false, code: 'sync_off' };
    case 'update_required':
      return { ok: false, code: 'update_required' };
    default:
      return { ok: false, code: failureCode(failure) ?? failure.kind };
  }
}

interface LeaseRun {
  lost: boolean;
  committed: boolean;
  retry: boolean;
  done: boolean;
  renewal: MemorySyncTimer | null;
}

function leaseOutcome(
  committed: boolean,
  result: MemoryConsolidationResult | null,
): Parameters<MemorySyncTransport['releaseLease']>[1]['outcome'] {
  if (committed) return 'committed';
  switch (result?.status) {
    case 'clean':
      return 'clean';
    case 'failed':
    case 'invalid-output':
      return 'failed';
    default:
      return 'abandoned';
  }
}

function isTransient(failure: MemorySyncFailure): boolean {
  return (
    failure.kind === 'retry' ||
    failure.kind === 'conflict' ||
    failure.kind === 'snapshot' ||
    failure.kind === 'register'
  );
}

function consolidationRetryDelay(
  attempt: number,
  retryAfterMs: number | undefined,
): number {
  const cap = MEMORY_SYNC_TIMINGS.consolidationMinIntervalMs;
  const backoff = Math.min(
    MEMORY_SYNC_TIMINGS.desktopIdleDebounceMs * 2 ** (attempt - 1),
    cap,
  );
  return Math.max(backoff, Math.min(retryAfterMs ?? 0, cap));
}

const MAX_PAGES_PER_PASS = 1_000;
const MAX_PUSHES_PER_PASS = 100;
const USER_SCOPE: MemoryScopeRef = { kind: 'user' };

type ProjectScopeRef = Extract<MemoryScopeRef, { kind: 'project' }>;

function projectScopeRef(projectId: string): ProjectScopeRef {
  return { kind: 'project', projectId };
}

function bindsScope(
  binding: MemoryReplicaBinding,
  accountId: string,
  scope: MemoryScopeRef,
): boolean {
  return (
    binding.accountId === accountId &&
    binding.kind === scope.kind &&
    binding.projectId === (scope.kind === 'project' ? scope.projectId : null)
  );
}

function sameProjectModes(
  left: ReadonlyMap<string, string> | null,
  right: ReadonlyMap<string, string> | null,
): boolean {
  if (left === null || right === null) return left === right;
  if (left.size !== right.size) return false;
  for (const [projectId, mode] of left) {
    if (right.get(projectId) !== mode) return false;
  }
  return true;
}

function emptyScopeStatus(
  scope: MemoryScopeRef,
  mode: MemorySyncScopeMode,
): MemorySyncScopeStatus {
  return {
    scope,
    mode,
    queuedOps: 0,
    localOnlyNotes: 0,
    conflicts: 0,
    lastPulledAt: null,
    lastPushedAt: null,
    lastError: null,
  };
}

function defaultSetTimer(run: () => void, delayMs: number): MemorySyncTimer {
  const handle = setTimeout(run, delayMs);
  handle.unref();
  return {
    cancel: (): void => {
      clearTimeout(handle);
    },
  };
}

function isReady(state: MemorySyncStateFile): boolean {
  return (
    state.cursor !== null &&
    (state.firstEnable === null || state.firstEnable.state === 'done')
  );
}

function awaitsFirstEnable(state: MemorySyncStateFile): boolean {
  return state.firstEnable !== null && state.firstEnable.state !== 'done';
}

function firstEnableStarted(
  at: Date,
): NonNullable<MemorySyncStateFile['firstEnable']> {
  return {
    state: 'uploading',
    startedAt: at.toISOString(),
    preMergeRevision: null,
  };
}

function abortError(): Error {
  const error = new Error('Memory sync pass cancelled');
  error.name = 'AbortError';
  return error;
}

export class MemorySyncEngine {
  private readonly timing: MemorySyncEngineTiming;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (
    run: () => void,
    delayMs: number,
  ) => MemorySyncTimer;
  private readonly accountDir: string;
  private engineState: MemorySyncEngineState = 'starting';
  private reason: string | null = null;
  private lock: MemoryScopeLock | null = null;
  private lockReleased: Promise<void> = Promise.resolve();
  private deviceSessionId: string | null = null;
  private settings: MemorySyncSettings | null = null;
  private policy: MemoryAccountPolicy | null = null;
  private quietUntil = 0;
  private retryNotBefore = 0;
  private timer: MemorySyncTimer | null = null;
  private timerAt = Number.POSITIVE_INFINITY;
  private running: Promise<void> | null = null;
  private rerunAt: number | null = null;
  private failures = 0;
  private controller = new AbortController();
  private stopped = false;
  private halted = false;
  private pendingHalt: PassOutcome | null = null;
  private exclusiveTail: Promise<void> = Promise.resolve();
  private readonly firstEnables = new Map<string, PendingFirstEnable>();
  private readonly retiredServed = new Map<string, string>();
  private readonly retiredReserved = new Set<string>();
  private readonly scopeStatus = new Map<string, MemorySyncScopeStatus>();
  private readonly consolidationRetries = new Map<string, number>();
  private projectReplicas = new Map<string, ProjectReplica>();
  private contestedProjects = new Set<string>();
  private targetedProjects = new Set<string>();
  private projectModes: Map<string, 'sync' | 'device_only'> | null = null;
  private readonly requestedProjectModes = new Map<
    string,
    'sync' | 'device_only'
  >();
  private eligibilityClock = 0;
  private readonly scopeChangedAt = new Map<string, number>();
  private projectsChangedAt = 0;
  private readonly scopeControllers = new Map<string, AbortController>();
  private pendingSettle: Set<string> | 'all' | null = null;
  private readonly scopeRetries = new Map<
    string,
    { failures: number; notBefore: number }
  >();

  constructor(private readonly options: MemorySyncEngineOptions) {
    this.timing = { ...MEMORY_SYNC_ENGINE_TIMING, ...options.timing };
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.accountDir = memoryReplicaAccountDir(
      options.replicasRoot,
      options.accountId,
    );
  }

  get accountId(): string {
    return this.options.accountId;
  }

  get deviceLabel(): string {
    return this.options.device.label;
  }

  async loadReplicas(): Promise<void> {
    await this.registerReplica(USER_SCOPE);
    const targets = await this.readProjectTargets();
    await this.scanProjectReplicas();
    for (const target of targets ?? []) {
      if (!this.contestedProjects.has(target.scope.projectId)) {
        await this.registerReplica(target.scope);
      }
    }
  }

  private async readProjectTargets(): Promise<
    readonly ProjectMemoryScopeTarget[] | null
  > {
    if (this.options.projectScopes === undefined) return [];
    try {
      return await this.options.projectScopes();
    } catch (error) {
      this.options.recordProblem?.({
        kind: 'project_scopes',
        code: error instanceof Error ? error.name : 'unknown',
      });
      return null;
    }
  }

  private async scanProjectReplicas(): Promise<void> {
    const root = memoryReplicaProjectsDir(
      this.options.replicasRoot,
      this.options.accountId,
    );
    let names: string[];
    try {
      names = await readdir(root);
    } catch (error) {
      if (!isNodeError(error, 'ENOENT') && !isNodeError(error, 'ENOTDIR')) {
        throw error;
      }
      names = [];
    }
    const found = new Map<string, ProjectReplica[]>();
    for (const name of names.sort()) {
      if (name.startsWith('.')) continue;
      const dir = join(root, name);
      const state = await readMemorySyncState(dir).catch(() => null);
      if (state === undefined || state === null) continue;
      const { binding } = state;
      if (
        binding.accountId !== this.options.accountId ||
        binding.kind !== 'project' ||
        binding.projectId === null
      ) {
        continue;
      }
      found.set(binding.projectId, [
        ...(found.get(binding.projectId) ?? []),
        { dir, projectId: binding.projectId, scopeId: binding.scopeId },
      ]);
    }
    const replicas = new Map<string, ProjectReplica>();
    const contested = new Set<string>();
    for (const [projectId, dirs] of found) {
      const [only, ...others] = dirs;
      if (only !== undefined && others.length === 0) {
        replicas.set(projectId, only);
        continue;
      }
      contested.add(projectId);
      for (const replica of dirs)
        this.options.registry.unregisterDir(replica.dir);
      this.options.recordProblem?.({
        kind: 'project_replica',
        code: 'contested',
      });
    }
    this.projectReplicas = replicas;
    this.contestedProjects = contested;
  }

  private async finishLocalDeletes(): Promise<void> {
    await this.scanProjectReplicas();
    const dirs = [
      this.scopeDir(USER_SCOPE),
      ...[...this.projectReplicas.values()].map((replica) => replica.dir),
    ];
    for (const dir of dirs) {
      const state = await readMemorySyncState(dir);
      if (
        state === undefined ||
        state === null ||
        state.binding.accountId !== this.options.accountId
      ) {
        continue;
      }
      const unsettled = await finishMemoryLocalDeletes(
        dir,
        new Date(this.now()),
      );
      if (unsettled > 0) {
        this.options.recordProblem?.({
          kind: 'local_edit_unsettled',
          code: 'replacement_missing',
        });
      }
      await this.queueConflictNotes(dir, state.binding);
    }
  }

  private async queueConflictNotes(
    dir: string,
    binding: MemoryReplicaBinding,
  ): Promise<void> {
    try {
      const queued = await withMemoryWriteLock(dir, () =>
        queueConflictNotes(
          dir,
          binding,
          {
            deviceId: this.options.device.deviceId,
            label: this.options.device.label,
          },
          new Date(this.now()),
        ),
      );
      if (queued > 0) this.requestPush();
    } catch (error) {
      this.options.recordProblem?.({
        kind: 'pass_failed',
        code: error instanceof Error ? error.name : 'conflict_notes',
      });
    }
  }

  start(): void {
    if (this.stopped) return;
    this.quietUntil = this.now() + this.timing.launchQuietMs;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.timer?.cancel();
    this.timer = null;
    this.controller.abort();
    for (const controller of this.scopeControllers.values()) controller.abort();
    this.scopeControllers.clear();
    this.scopeRetries.clear();
    await this.running?.catch(() => undefined);
    await this.exclusiveTail;
    await this.lock?.release().catch(() => undefined);
    this.lock = null;
    await this.lockReleased;
    this.engineState = 'stopped';
    this.reason ??= 'stopped';
    this.emitStatus();
  }

  projectEligibilityChanged(projectIds?: readonly string[]): void {
    if (projectIds?.length === 0) return;
    this.eligibilityClock += 1;
    if (projectIds === undefined) {
      this.projectsChangedAt = this.eligibilityClock;
      for (const [key, controller] of this.scopeControllers) {
        if (key === memoryScopeKey(USER_SCOPE)) continue;
        controller.abort();
        this.scopeControllers.delete(key);
      }
      for (const key of [...this.scopeRetries.keys()]) {
        if (key !== memoryScopeKey(USER_SCOPE)) this.scopeRetries.delete(key);
      }
    } else {
      for (const projectId of projectIds) {
        const key = memoryScopeKey(projectScopeRef(projectId));
        this.scopeChangedAt.set(key, this.eligibilityClock);
        this.scopeControllers.get(key)?.abort();
        this.scopeControllers.delete(key);
        this.scopeRetries.delete(key);
      }
    }
    this.settleProjectsSoon(projectIds);
  }

  requestPush(): void {
    this.schedule(this.timing.pushDebounceMs);
  }

  requestPull(): void {
    this.schedule(0);
  }

  async syncNow(): Promise<MemorySyncEngineStatus> {
    if (this.stopped || this.halted) return this.status();
    await this.running?.catch(() => undefined);
    if (this.running === null && !this.stopped && !this.halted) {
      this.timer?.cancel();
      this.timer = null;
      this.timerAt = Number.POSITIVE_INFINITY;
      await this.runPass();
    }
    return this.status();
  }

  async projectFirstEnableSource(
    scope: ProjectScopeRef,
  ): Promise<ProjectFirstEnableCandidate | null> {
    const target = (await this.firstEnableTargets()).find(
      (entry) => entry.scope.projectId === scope.projectId,
    );
    return target === undefined ? null : this.firstEnableCandidate(target);
  }

  private async firstEnableTargets(): Promise<
    readonly ProjectMemoryScopeTarget[]
  > {
    if (this.stopped || this.settings?.enabled !== true) return [];
    const targets = await this.readProjectTargets();
    if (targets === null) return [];
    await this.scanProjectReplicas();
    return targets;
  }

  private async firstEnableCandidate(
    target: ProjectMemoryScopeTarget,
  ): Promise<ProjectFirstEnableCandidate | null> {
    const { scope } = target;
    const settings = this.settings;
    if (
      settings === null ||
      this.contestedProjects.has(scope.projectId) ||
      this.projectScopeMode(target, settings) !== 'sync'
    ) {
      return null;
    }
    const state = await readMemorySyncState(this.scopeDir(scope)).catch(
      () => null,
    );
    if (state === null) return null;
    const rebinding = await this.awaitsRebinding(scope);
    if (state !== undefined) {
      if (!bindsScope(state.binding, this.options.accountId, scope)) {
        return null;
      }
      if (!awaitsFirstEnable(state) && !rebinding) return null;
    }
    const sourceDir = await this.firstEnableSourceDir(scope);
    if (sourceDir === null) return null;
    if (!(await this.firstEnableSourceHasMemory(scope)) && !rebinding) {
      return null;
    }
    return { scope, workspaceId: target.workspaceId, sourceDir };
  }

  projectMode(projectId: string): 'sync' | 'device_only' | null {
    if (this.projectModes === null || this.settings === null) return null;
    return (
      this.projectModes.get(projectId) ?? this.settings.defaultProjectScope
    );
  }

  async setProjectMode(
    projectId: string,
    mode: 'sync' | 'device_only',
  ): Promise<MemorySyncResult<null>> {
    if (this.stopped || this.halted) {
      return { ok: false, failure: { kind: 'stop', code: 'stopped' } };
    }
    if (this.settings?.enabled !== true) {
      return {
        ok: false,
        failure: { kind: 'paused', code: 'memory_sync_disabled' },
      };
    }
    this.requestedProjectModes.set(projectId, mode);
    if (mode === 'device_only') this.projectEligibilityChanged([projectId]);
    let result: Awaited<ReturnType<MemorySyncTransport['setProjectSetting']>>;
    try {
      result = await this.options.transport.setProjectSetting(
        projectId,
        mode,
        this.controller.signal,
      );
    } finally {
      if (this.requestedProjectModes.get(projectId) === mode) {
        this.requestedProjectModes.delete(projectId);
      }
    }
    if (!result.ok) {
      if (mode === 'device_only') this.requestPull();
      return result;
    }
    if (this.projectModes !== null) {
      const before = this.projectMode(projectId);
      this.projectModes.set(projectId, mode);
      if (before !== mode) this.options.onProjectModesChanged?.();
    }
    this.requestPull();
    return { ok: true, value: null };
  }

  status(): MemorySyncEngineStatus {
    return {
      accountId: this.options.accountId,
      state: this.engineState,
      reason: this.reason,
      retrying: this.failures > 0,
      scopes: [...this.scopeStatus.values()],
    };
  }

  private emitStatus(): void {
    this.options.onStatusChanged?.(this.status());
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.halted) return;
    const at = Math.max(
      this.now() + delayMs,
      this.quietUntil,
      this.retryNotBefore,
    );
    if (this.running !== null) {
      this.rerunAt = Math.min(this.rerunAt ?? Number.POSITIVE_INFINITY, at);
      return;
    }
    if (this.timer !== null && this.timerAt <= at) return;
    this.timer?.cancel();
    this.timerAt = at;
    this.timer = this.setTimer(
      () => {
        this.timer = null;
        this.timerAt = Number.POSITIVE_INFINITY;
        void this.runPass();
      },
      Math.max(0, at - this.now()),
    );
  }

  private runPass(): Promise<void> {
    if (this.stopped || this.running !== null) {
      return this.running ?? Promise.resolve();
    }
    this.running = this.exclusive(() => this.pass(this.controller.signal))
      .catch((error: unknown): PassOutcome => {
        if (error instanceof Error && error.name === 'AbortError') {
          return { kind: 'halt', state: 'stopped', reason: 'stopped' };
        }
        this.options.recordProblem?.({
          kind: 'pass_failed',
          code: error instanceof Error ? error.name : 'unknown',
        });
        return { kind: 'retry' };
      })
      .then((outcome) => {
        this.running = null;
        this.afterPass(outcome);
      });
    return this.running;
  }

  private afterPass(outcome: PassOutcome): void {
    let nextDelay: number | null;
    switch (outcome.kind) {
      case 'ok':
        this.failures = 0;
        this.retryNotBefore = 0;
        this.engineState = 'running';
        this.reason = null;
        nextDelay = Math.min(
          this.timing.pullFallbackIntervalMs,
          Math.max(
            this.nextScopeRetryAt() - this.now(),
            this.timing.retryBaseMs,
          ),
        );
        break;
      case 'standby':
        this.engineState = 'standby';
        nextDelay = this.timing.pullFallbackIntervalMs;
        break;
      case 'retry':
        this.failures += 1;
        nextDelay = this.retryDelay(this.failures, outcome.retryAfterMs);
        this.retryNotBefore = this.now() + nextDelay;
        break;
      case 'halt':
        this.engineState = outcome.state;
        this.reason = outcome.reason;
        nextDelay =
          outcome.state === 'paused' || outcome.state === 'unavailable'
            ? this.timing.pullFallbackIntervalMs
            : null;
        if (nextDelay === null && !this.stopped) {
          this.halted = true;
          this.options.recordProblem?.({
            kind: 'stopped',
            code: outcome.reason,
          });
          this.lockReleased =
            this.lock?.release().catch(() => undefined) ?? Promise.resolve();
          this.lock = null;
        }
        break;
    }
    this.emitStatus();
    if (this.stopped || nextDelay === null) return;
    const rerunAt = this.rerunAt;
    this.rerunAt = null;
    this.schedule(
      rerunAt !== null && outcome.kind !== 'retry'
        ? Math.min(rerunAt - this.now(), nextDelay)
        : nextDelay,
    );
  }

  private retryDelay(
    failures: number,
    retryAfterMs: number | undefined,
  ): number {
    const exponential = Math.min(
      this.timing.retryBaseMs * 2 ** Math.max(0, failures - 1),
      this.timing.retryMaxMs,
    );
    const jittered = exponential * (0.5 + this.random() / 2);
    return retryAfterMs === undefined
      ? jittered
      : Math.max(
          jittered,
          Math.min(retryAfterMs, this.timing.serverRetryAfterMaxMs),
        );
  }

  private nextScopeRetryAt(): number {
    const now = this.now();
    let at = Number.POSITIVE_INFINITY;
    for (const retry of this.scopeRetries.values()) {
      if (retry.notBefore > now) at = Math.min(at, retry.notBefore);
    }
    return at;
  }

  private scopeWaits(key: string): boolean {
    return (this.scopeRetries.get(key)?.notBefore ?? 0) > this.now();
  }

  private clearScopeRetry(scope: MemoryScopeRef): void {
    this.scopeRetries.delete(memoryScopeKey(scope));
  }

  private afterScope(key: string, outcome: ScopeOutcome): PassOutcome | null {
    if (outcome.kind === 'scope_retry') {
      const failures = (this.scopeRetries.get(key)?.failures ?? 0) + 1;
      this.scopeRetries.set(key, {
        failures,
        notBefore: this.now() + this.retryDelay(failures, outcome.retryAfterMs),
      });
      return null;
    }
    if (outcome.kind !== 'ok') return outcome;
    this.scopeRetries.delete(key);
    return null;
  }

  private scopeFailureOutcome(failure: MemorySyncFailure): ScopeOutcome {
    if (isAccountWide(failure)) return this.engineOutcome(failure);
    switch (failure.kind) {
      case 'retry':
      case 'conflict':
        return failure.retryAfterMs === undefined
          ? { kind: 'scope_retry' }
          : { kind: 'scope_retry', retryAfterMs: failure.retryAfterMs };
      default:
        return { kind: 'scope_retry' };
    }
  }

  private checkAborted(signal: AbortSignal): void {
    if (signal.aborted || this.stopped) throw abortError();
  }

  private reportApplied(result: MemoryReplicaApplyResult): void {
    const record = this.options.recordMetric;
    if (record === undefined) return;
    for (const delayMs of result.delaysMs) record({ kind: 'delay', delayMs });
    for (const [outcome, count] of Object.entries(result.merges)) {
      if (count > 0 && isMergeOutcome(outcome)) {
        record({ kind: 'merge', outcome, count });
      }
    }
  }

  private writeOptions(): MemoryReplicaWriteOptions {
    return {
      deviceId: this.options.device.deviceId,
      deviceLabel: this.options.device.label,
      blockedOriginOrganizationIds: new Set(
        this.policy?.blockedOriginOrganizationIds ?? [],
      ),
      now: () => new Date(this.now()),
    };
  }

  private async takeLock(): Promise<boolean> {
    if (this.lock !== null && !this.lock.lost) return true;
    if (this.lock !== null) await this.lock.release().catch(() => undefined);
    try {
      this.lock = await acquireMemoryScopeLock(this.accountDir, {
        timeoutMs: 0,
      });
      return true;
    } catch (error) {
      this.lock = null;
      if (error instanceof LocalMemoryScopeLockTimeoutError) return false;
      throw error;
    }
  }

  private async pass(signal: AbortSignal): Promise<PassOutcome> {
    await this.finishLocalDeletes();
    if (!(await this.takeLock())) {
      await this.loadReplicas();
      return { kind: 'standby' };
    }
    this.checkAborted(signal);
    const halt = this.pendingHalt;
    this.pendingHalt = null;
    if (halt !== null) return halt;
    if (this.deviceSessionId === null) {
      const failure = await this.registerDevice(signal);
      if (failure === 'unsupported') {
        return {
          kind: 'halt',
          state: 'update_required',
          reason: 'memory_unsupported_protocol',
        };
      }
      if (failure !== null) return this.engineOutcome(failure);
    } else {
      const settings = await this.options.transport.settings(signal);
      if (!settings.ok) return this.engineOutcome(settings.failure);
      this.settings = settings.value.settings;
      this.policy = settings.value.policy;
    }
    this.checkAborted(signal);
    const settings = this.settings;
    if (settings === null) return { kind: 'retry' };
    if (!settings.enabled) {
      this.scopeRetries.clear();
      await this.setIdleMode(USER_SCOPE, 'paused');
      for (const replica of this.projectReplicas.values()) {
        await this.setIdleMode(projectScopeRef(replica.projectId), 'paused');
      }
      return { kind: 'halt', state: 'paused', reason: 'memory_sync_disabled' };
    }
    if (settings.userScope === 'sync') {
      const fence = this.openFence(USER_SCOPE, null);
      if (!this.scopeWaits(fence.key)) {
        const user = await this.syncFenced(fence);
        if (user === 'fenced') return { kind: 'retry' };
        const stop = this.afterScope(fence.key, user);
        if (stop !== null) return stop;
      }
    } else {
      await this.setIdleMode(USER_SCOPE, 'device_only');
    }
    return this.syncProjects(settings, signal);
  }

  private async syncProjects(
    settings: MemorySyncSettings,
    signal: AbortSignal,
  ): Promise<PassOutcome> {
    const targets = await this.readProjectTargets();
    await this.scanProjectReplicas();
    if (targets === null) return { kind: 'ok' };
    this.targetedProjects = new Set(
      targets.map((target) => target.scope.projectId),
    );
    for (const replica of this.projectReplicas.values()) {
      if (this.targetedProjects.has(replica.projectId)) continue;
      const scope = projectScopeRef(replica.projectId);
      this.options.registry.unregisterDir(replica.dir);
      this.scopeStatus.delete(memoryScopeKey(scope));
      await this.setIdleMode(scope, 'paused');
    }
    for (const key of [...this.scopeStatus.keys()]) {
      const status = this.scopeStatus.get(key);
      if (
        status?.scope.kind === 'project' &&
        !this.targetedProjects.has(status.scope.projectId)
      ) {
        this.scopeStatus.delete(key);
      }
    }
    const targetKeys = new Set(
      targets.map((target) => memoryScopeKey(target.scope)),
    );
    for (const key of [...this.scopeRetries.keys()]) {
      if (key !== memoryScopeKey(USER_SCOPE) && !targetKeys.has(key)) {
        this.scopeRetries.delete(key);
      }
    }
    if (targets.some((target) => target.mode === 'sync')) {
      const read = await this.options.transport.projectSettings(signal);
      if (read.ok) {
        this.applyProjectModes(read.value);
      } else {
        this.applyProjectModes(null);
        const failure = read.failure;
        if (
          failure.kind === 'retry' ||
          failure.kind === 'register' ||
          failure.kind === 'stop' ||
          failure.kind === 'update_required' ||
          failure.kind === 'paused'
        ) {
          return this.engineOutcome(failure);
        }
        this.options.recordProblem?.({
          kind: 'project_scopes',
          code: 'project_settings_unavailable',
        });
      }
    }
    const generation = this.eligibilityClock;
    for (const target of targets) {
      this.checkAborted(signal);
      const stop = await this.syncProject(target, settings, generation);
      if (stop !== null) return stop;
    }
    return { kind: 'ok' };
  }

  private async syncProject(
    target: ProjectMemoryScopeTarget,
    settings: MemorySyncSettings,
    generation: number,
  ): Promise<PassOutcome | null> {
    const { scope } = target;
    if (this.contestedProjects.has(scope.projectId)) {
      this.clearScopeRetry(scope);
      this.scopeStatus.set(
        memoryScopeKey(scope),
        emptyScopeStatus(scope, 'paused'),
      );
      return null;
    }
    const mode = this.projectScopeMode(target, settings);
    if (mode === null) {
      this.clearScopeRetry(scope);
      return null;
    }
    if (mode !== 'sync') {
      await this.holdProjectScope(
        scope,
        mode === 'stopped' ? 'paused' : 'device_only',
      );
      return null;
    }
    if (this.options.deviceLocalDir(scope) === null) {
      this.clearScopeRetry(scope);
      return null;
    }
    const fence = this.openFence(scope, target.workspaceId, generation);
    if (this.scopeWaits(fence.key)) return null;
    const outcome = await this.syncFenced(fence);
    if (outcome !== 'fenced') return this.afterScope(fence.key, outcome);
    if (this.options.accountEligible?.() === false) return { kind: 'retry' };
    if (await this.settleProject(scope, settings)) this.requestPull();
    return null;
  }

  private async syncFenced(
    fence: ScopeFence,
  ): Promise<ScopeOutcome | 'fenced'> {
    let outcome: ScopeOutcome;
    try {
      outcome = await this.syncScope(fence);
    } catch (error) {
      if (!this.isFenced(error)) throw error;
      return 'fenced';
    }
    return this.fenceHolds(fence) ? outcome : 'fenced';
  }

  private isFenced(error: unknown): boolean {
    if (error instanceof MemoryScopeFencedError) return true;
    return (
      error instanceof Error &&
      error.name === 'AbortError' &&
      !this.stopped &&
      !this.controller.signal.aborted
    );
  }

  private openFence(
    scope: MemoryScopeRef,
    workspaceId: string | null,
    generation = this.eligibilityClock,
  ): ScopeFence {
    const key = memoryScopeKey(scope);
    let controller = this.scopeControllers.get(key);
    if (controller === undefined) {
      controller = new AbortController();
      this.scopeControllers.set(key, controller);
    }
    if (this.stopped) controller.abort();
    return { scope, key, generation, workspaceId, signal: controller.signal };
  }

  private fenceHolds(fence: ScopeFence): boolean {
    const changedAt = Math.max(
      this.scopeChangedAt.get(fence.key) ?? 0,
      fence.scope.kind === 'project' ? this.projectsChangedAt : 0,
    );
    const settings = this.settings;
    if (
      this.stopped ||
      fence.signal.aborted ||
      changedAt > fence.generation ||
      this.options.accountEligible?.() === false ||
      settings?.enabled !== true
    ) {
      return false;
    }
    if (fence.scope.kind === 'user') return settings.userScope === 'sync';
    return (
      !this.contestedProjects.has(fence.scope.projectId) &&
      this.accountProjectMode(fence.scope.projectId, settings) === 'sync'
    );
  }

  private ensureFence(fence: ScopeFence): void {
    if (!this.fenceHolds(fence)) throw new MemoryScopeFencedError();
  }

  private async stillBound(fence: ScopeFence): Promise<boolean> {
    if (fence.scope.kind === 'user') return true;
    const target = await this.freshProjectTarget(fence.scope.projectId);
    return (
      target !== 'unreadable' &&
      target !== null &&
      target.workspaceId === fence.workspaceId &&
      target.mode === 'sync'
    );
  }

  private async mayWrite(
    fence: ScopeFence,
    dir: string,
    scopeId: string,
  ): Promise<boolean> {
    if (!this.fenceHolds(fence)) return false;
    const state = await readMemorySyncState(dir).catch(() => null);
    if (
      state === undefined ||
      state === null ||
      state.binding.scopeId !== scopeId ||
      !bindsScope(state.binding, this.options.accountId, fence.scope) ||
      (state.mode !== 'syncing' && state.mode !== 'repair_needed')
    ) {
      return false;
    }
    return (await this.stillBound(fence)) && this.fenceHolds(fence);
  }

  private writeGate(
    fence: ScopeFence,
    dir: string,
    scopeId: string,
  ): WriteGate {
    const gate: WriteGate = {
      refused: false,
      maySend: async (): Promise<boolean> => {
        const allowed = await this.mayWrite(fence, dir, scopeId);
        gate.refused = !allowed;
        return allowed;
      },
    };
    return gate;
  }

  private async freshProjectTarget(
    projectId: string,
  ): Promise<ProjectMemoryScopeTarget | null | 'unreadable'> {
    const { projectScope } = this.options;
    if (projectScope !== undefined) {
      return projectScope(projectId).catch(() => 'unreadable' as const);
    }
    const targets = await this.readProjectTargets();
    if (targets === null) return 'unreadable';
    return (
      targets.find((target) => target.scope.projectId === projectId) ?? null
    );
  }

  private accountProjectMode(
    projectId: string,
    settings: MemorySyncSettings,
  ): 'sync' | 'device_only' | null {
    if (this.requestedProjectModes.get(projectId) === 'device_only') {
      return 'device_only';
    }
    if (this.projectModes === null) return null;
    return this.projectModes.get(projectId) ?? settings.defaultProjectScope;
  }

  private settleProjectsSoon(projectIds: readonly string[] | undefined): void {
    if (this.stopped || this.halted) return;
    const queued = this.pendingSettle;
    if (queued !== null) {
      if (projectIds === undefined) this.pendingSettle = 'all';
      else if (queued !== 'all') for (const id of projectIds) queued.add(id);
      return;
    }
    this.pendingSettle = projectIds === undefined ? 'all' : new Set(projectIds);
    void this.exclusive(async () => {
      const pending = this.pendingSettle;
      this.pendingSettle = null;
      const settings = this.settings;
      if (
        pending === null ||
        this.stopped ||
        settings?.enabled !== true ||
        this.lock === null ||
        this.lock.lost
      ) {
        return;
      }
      await this.scanProjectReplicas();
      const projectIds =
        pending === 'all' ? [...this.projectReplicas.keys()] : [...pending];
      for (const projectId of projectIds) {
        if (this.stopped) return;
        if (!this.projectReplicas.has(projectId)) continue;
        await this.settleProject(projectScopeRef(projectId), settings);
      }
    }).catch((error: unknown) => {
      this.options.recordProblem?.({
        kind: 'pass_failed',
        code: error instanceof Error ? error.name : 'unknown',
      });
    });
  }

  private async settleProject(
    scope: ProjectScopeRef,
    settings: MemorySyncSettings,
  ): Promise<boolean> {
    const target = await this.freshProjectTarget(scope.projectId);
    if (target === 'unreadable') return false;
    if (target === null) {
      const replica = this.projectReplicas.get(scope.projectId);
      if (replica !== undefined)
        this.options.registry.unregisterDir(replica.dir);
      this.scopeStatus.delete(memoryScopeKey(scope));
      await this.setIdleMode(scope, 'paused');
      return false;
    }
    const mode = this.projectScopeMode(target, settings);
    if (mode === null) {
      this.clearScopeRetry(scope);
      return false;
    }
    if (mode === 'sync') return true;
    await this.holdProjectScope(
      scope,
      mode === 'stopped' ? 'paused' : 'device_only',
    );
    return false;
  }

  private applyProjectModes(list: MemoryProjectSettingList | null): void {
    const next =
      list === null
        ? null
        : new Map(
            list.projects.map((project) => [project.projectId, project.mode]),
          );
    const before = this.projectModes;
    this.projectModes = next;
    if (sameProjectModes(before, next)) return;
    this.options.onProjectModesChanged?.();
    if (before === null) return;
    if (next === null) {
      this.projectEligibilityChanged();
      return;
    }
    const changed = [...new Set([...before.keys(), ...next.keys()])].filter(
      (projectId) => before.get(projectId) !== next.get(projectId),
    );
    this.projectEligibilityChanged(changed);
  }

  private projectScopeMode(
    target: ProjectMemoryScopeTarget,
    settings: MemorySyncSettings,
  ): ProjectMemoryScopeTarget['mode'] | null {
    if (target.mode !== 'sync') return target.mode;
    const mode = this.accountProjectMode(target.scope.projectId, settings);
    if (mode === null) return null;
    return mode === 'device_only' ? 'device_only' : 'sync';
  }

  private async holdProjectScope(
    scope: ProjectScopeRef,
    mode: 'paused' | 'device_only',
  ): Promise<void> {
    this.clearScopeRetry(scope);
    const state = await readMemorySyncState(this.scopeDir(scope)).catch(
      () => null,
    );
    if (
      state === undefined ||
      state === null ||
      !bindsScope(state.binding, this.options.accountId, scope)
    ) {
      this.scopeStatus.set(
        memoryScopeKey(scope),
        emptyScopeStatus(scope, mode),
      );
      return;
    }
    await this.setIdleMode(scope, mode);
    await this.registerReplica(scope);
  }

  private async adoptRekeyedReplica(
    scope: ProjectScopeRef,
    signal: AbortSignal,
  ): Promise<MemorySyncFailure | null> {
    const candidates = [...this.projectReplicas.values()].filter(
      (replica) =>
        replica.projectId !== scope.projectId &&
        !this.targetedProjects.has(replica.projectId) &&
        !this.contestedProjects.has(replica.projectId),
    );
    if (candidates.length === 0) return null;
    const resolved = await this.options.transport.resolveScope(
      scope,
      false,
      signal,
    );
    if (!resolved.ok) {
      return resolved.failure.kind === 'refused' ? null : resolved.failure;
    }
    const { scopeId } = resolved.value.scope;
    const matches = candidates.filter((replica) => replica.scopeId === scopeId);
    const [replica] = matches;
    if (replica === undefined || matches.length !== 1) return null;
    await withMemoryWriteLock(replica.dir, async () => {
      const state = await readMemorySyncState(replica.dir);
      if (
        state === undefined ||
        state === null ||
        state.binding.scopeId !== scopeId ||
        !bindsScope(
          state.binding,
          this.options.accountId,
          projectScopeRef(replica.projectId),
        )
      ) {
        return;
      }
      await rebindMemoryReplicaFiles(replica.dir, {
        ...state.binding,
        projectId: scope.projectId,
      });
    });
    this.options.registry.unregisterDir(replica.dir);
    this.scopeStatus.delete(memoryScopeKey(projectScopeRef(replica.projectId)));
    await this.scanProjectReplicas();
    return null;
  }

  private async registerDevice(
    signal: AbortSignal,
  ): Promise<MemorySyncFailure | 'unsupported' | null> {
    const { device, transport } = this.options;
    const result = await transport.register(
      {
        protocolVersion: MEMORY_SYNC_PROTOCOL_VERSION,
        device: {
          deviceId: device.deviceId,
          installationGeneration: device.installationGeneration,
          sessionNonce: device.sessionNonce,
          label: device.label,
          platform: device.platform,
          appVersion: device.appVersion,
        },
      },
      signal,
    );
    if (!result.ok) return result.failure;
    if (result.value.minimumProtocolVersion > MEMORY_SYNC_PROTOCOL_VERSION) {
      return 'unsupported';
    }
    this.deviceSessionId = result.value.deviceSessionId;
    transport.setDeviceSession(result.value.deviceSessionId);
    this.settings = result.value.settings;
    this.policy = result.value.policy;
    return null;
  }

  private engineOutcome(failure: MemorySyncFailure): PassOutcome {
    switch (failure.kind) {
      case 'retry':
        return failure.retryAfterMs === undefined
          ? { kind: 'retry' }
          : { kind: 'retry', retryAfterMs: failure.retryAfterMs };
      case 'register':
        this.forgetDeviceSession();
        return { kind: 'retry' };
      case 'update_required':
        return {
          kind: 'halt',
          state: 'update_required',
          reason: 'memory_unsupported_protocol',
        };
      case 'unavailable':
        return { kind: 'halt', state: 'unavailable', reason: 'not_found' };
      case 'paused':
        return { kind: 'halt', state: 'paused', reason: failure.code };
      case 'stop':
        return { kind: 'halt', state: 'stopped', reason: failure.code };
      case 'conflict':
        return { kind: 'retry' };
      case 'snapshot':
      case 'device_only':
      case 'scope_deleted':
      case 'refused':
        return { kind: 'retry' };
    }
  }

  private leaseRunFailure(failure: MemorySyncFailure): void {
    const outcome = this.engineOutcome(failure);
    if (outcome.kind === 'halt') this.pendingHalt = outcome;
    else if (failure.kind !== 'register') return;
    this.requestPull();
  }

  private controlFailure(failure: MemorySyncFailure): {
    ok: false;
    code: string;
  } {
    this.leaseRunFailure(failure);
    return controlResultOf(failure);
  }

  private async ensureDeviceSession(
    signal: AbortSignal,
  ): Promise<{ ok: false; code: string } | null> {
    if (this.deviceSessionId !== null) return null;
    const failure = await this.registerDevice(signal);
    if (failure === null) return null;
    return failure === 'unsupported'
      ? { ok: false, code: 'update_required' }
      : this.controlFailure(failure);
  }

  private forgetDeviceSession(): void {
    this.deviceSessionId = null;
    this.options.transport.setDeviceSession(null);
  }

  private scopeDir(scope: MemoryScopeRef): string {
    if (scope.kind === 'project') {
      const replica = this.projectReplicas.get(scope.projectId);
      if (replica !== undefined) return replica.dir;
    }
    return memoryReplicaScopeDir(
      this.options.replicasRoot,
      this.options.accountId,
      scope,
    );
  }

  private async setIdleMode(
    scope: MemoryScopeRef,
    mode: 'paused' | 'device_only',
  ): Promise<void> {
    this.clearScopeRetry(scope);
    const dir = this.scopeDir(scope);
    const state = await readMemorySyncState(dir);
    if (state === undefined || state === null) return;
    if (state.mode !== mode && state.mode !== 'deleted_in_cloud') {
      await this.updateState(dir, { mode });
    }
    await this.refreshScopeStatus(scope);
  }

  private async updateState(
    dir: string,
    patch: Partial<MemorySyncStateFile>,
  ): Promise<void> {
    await withMemoryWriteLock(dir, async () => {
      const state = await readMemorySyncState(dir);
      if (state === undefined || state === null) return;
      await writeMemorySyncState(dir, { ...state, ...patch });
    });
  }

  private async recordScopeError(dir: string, code: string): Promise<void> {
    await this.updateState(dir, {
      lastError: { code, at: new Date(this.now()).toISOString() },
    });
  }

  private async registerReplica(scope: MemoryScopeRef): Promise<boolean> {
    const dir = this.scopeDir(scope);
    if (this.stopped) return false;
    const state = await readMemorySyncState(dir);
    if (
      state === undefined ||
      state === null ||
      !bindsScope(state.binding, this.options.accountId, scope) ||
      !isReady(state)
    ) {
      const retired = await this.pendingRetiredSource(scope);
      if (retired !== null) await this.registerRetiredSource(scope, retired);
      return false;
    }
    const retired = this.retiredServed.get(memoryScopeKey(scope));
    if (retired !== undefined) {
      this.options.registry.unregisterDir(retired);
      this.retiredServed.delete(memoryScopeKey(scope));
    }
    this.options.registry.register({
      accountId: this.options.accountId,
      scope,
      dir,
      binding: state.binding,
      device: {
        deviceId: this.options.device.deviceId,
        label: this.options.device.label,
      },
      onLocalChange: () => {
        this.requestPush();
      },
      recordUsage: (counts, usedAt) => {
        void recordMemoryUsageDeltas(dir, state.binding, counts, usedAt).catch(
          (error: unknown) => {
            this.options.recordProblem?.({
              kind: 'pass_failed',
              code: error instanceof Error ? error.name : 'usage',
            });
          },
        );
      },
      recordUsageAdmitted: (counts, usedAt, shouldContinue) =>
        recordMemoryUsageDeltas(
          dir,
          state.binding,
          counts,
          usedAt,
          shouldContinue,
        ),
      runConsolidation: (reason, run, signal) =>
        this.runLeasedConsolidation(scope, reason, run, signal),
    });
    return true;
  }

  private async syncScope(fence: ScopeFence): Promise<ScopeOutcome> {
    const { scope, signal } = fence;
    let dir = this.scopeDir(scope);
    const key = memoryScopeKey(scope);
    let state = await readMemorySyncState(dir);
    if (state === null) {
      this.options.recordProblem?.({ kind: 'replica_unreadable', code: key });
      return { kind: 'ok' };
    }
    if (state === undefined && scope.kind === 'project') {
      const adopted = await this.adoptRekeyedReplica(scope, signal);
      if (adopted !== null) return this.scopeFailureOutcome(adopted);
      dir = this.scopeDir(scope);
      state = await readMemorySyncState(dir);
      if (state === null) return { kind: 'ok' };
    }
    if (state === undefined) {
      const created = await this.createReplica(fence);
      if (created.kind !== 'ok') return created;
      state = await readMemorySyncState(dir);
      if (state === undefined || state === null) return { kind: 'ok' };
    }
    if (!bindsScope(state.binding, this.options.accountId, scope)) {
      this.options.recordProblem?.({
        kind: 'replica_unreadable',
        code: 'binding',
      });
      return { kind: 'ok' };
    }
    if (state.mode === 'deleted_in_cloud') {
      await this.registerReplica(scope);
      await this.refreshScopeStatus(scope);
      return { kind: 'ok' };
    }
    if (state.mode !== 'syncing' && state.mode !== 'repair_needed') {
      state = { ...state, mode: 'syncing' };
      await this.updateState(dir, { mode: 'syncing' });
    }
    if (state.firstEnable === null && state.cursor === null) {
      state = {
        ...state,
        firstEnable: firstEnableStarted(new Date(this.now())),
      };
      await this.updateState(dir, { firstEnable: state.firstEnable });
    }
    if (awaitsFirstEnable(state) && state.firstEnable?.commitId !== undefined) {
      const recovered = await this.recoverFirstEnable(scope, signal);
      if (recovered !== 'none' && recovered !== 'done') {
        return this.scopeOutcome(scope, recovered);
      }
      state = (await readMemorySyncState(dir)) ?? state;
    }
    const firstEnable = awaitsFirstEnable(state);
    if (firstEnable && (await this.firstEnableSourceHasMemory(scope))) {
      await this.registerReplica(scope);
      this.markNeedsFirstEnable(scope);
      return { kind: 'ok' };
    }
    const pulled = await this.pull(scope, signal);
    if (pulled !== null) return this.scopeOutcome(scope, pulled);
    if (!firstEnable) {
      await this.registerReplica(scope);
    } else if (!(await this.finishFirstEnable(scope))) {
      this.markNeedsFirstEnable(scope);
      return { kind: 'ok' };
    }
    const steps: Array<{
      refusal: MemorySyncProblem['kind'];
      run: () => Promise<MemorySyncFailure | null>;
    }> = [
      { refusal: 'commit_refused', run: () => this.commitEdits(fence) },
      { refusal: 'push_refused', run: () => this.push(fence) },
      { refusal: 'usage_refused', run: () => this.pushUsage(fence) },
    ];
    for (const step of steps) {
      this.checkAborted(signal);
      const failure = await step.run();
      if (failure === null) continue;
      if (failure.kind === 'refused') {
        await this.recordRefusal(dir, step.refusal, failure.code);
        continue;
      }
      await this.refreshScopeStatus(scope);
      return this.scopeOutcome(scope, failure);
    }
    await this.refreshScopeStatus(scope);
    return { kind: 'ok' };
  }

  private async recordRefusal(
    dir: string,
    kind: MemorySyncProblem['kind'],
    code: string,
  ): Promise<void> {
    this.options.recordProblem?.({ kind, code });
    await this.recordScopeError(dir, code);
  }

  private async commitEdits(
    fence: ScopeFence,
  ): Promise<MemorySyncFailure | null> {
    const { scope, signal } = fence;
    const dir = this.scopeDir(scope);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const edits = await collectReplicaEdits(dir);
      const [refused] = edits.refused;
      if (refused !== undefined) {
        await this.recordScopeError(dir, `document_${refused.reason}`);
      }
      if (edits.changes.length === 0 || !this.keeps(dir)) return null;
      const state = await readMemorySyncState(dir);
      if (state === undefined || state === null) return null;
      const sent = await this.sendCommit(
        scope,
        state,
        {
          kind: 'manual_edit',
          lease: null,
          changes: edits.changes,
          consumedNoteIds: [],
          metadata: {
            model: null,
            promptVersion: null,
            consolidationPackageVersion: null,
            inputHash: null,
          },
        },
        fence,
      );
      if (sent.ok) {
        if (edits.deferred > 0) this.requestPush();
        return null;
      }
      if (
        sent.failure.kind !== 'conflict' ||
        sent.failure.code !== 'memory_revision_conflict'
      ) {
        return sent.failure;
      }
      const pulled = await this.pull(scope, signal);
      if (pulled !== null) return pulled;
    }
    return null;
  }

  private async sendCommit(
    scope: MemoryScopeRef,
    state: MemorySyncStateFile,
    body: Omit<MemoryCommitRequest, 'commitId' | 'baseRevision'>,
    fence: ScopeFence,
    commitId: string = memoryNoteIdAt(this.now()),
  ): Promise<MemorySyncResult<MemoryCommitResponse>> {
    const dir = this.scopeDir(scope);
    const request: MemoryCommitRequest = {
      commitId,
      baseRevision: state.baseRevision,
      ...body,
    };
    const gate = this.writeGate(fence, dir, state.binding.scopeId);
    await withMemoryWriteLock(dir, async () => {
      if (!(await gate.maySend())) return;
      const current = await readMemorySyncState(dir);
      if (current === undefined || current === null) return;
      await writeMemorySyncState(dir, {
        ...current,
        pendingCommit: {
          commitId: request.commitId,
          kind: request.kind,
          baseRevision: request.baseRevision,
          startedAt: new Date(this.now()).toISOString(),
        },
      });
    });
    if (gate.refused) throw new MemoryScopeFencedError();
    this.ensureFence(fence);
    const result = await this.options.transport.commit(
      state.binding.scopeId,
      request,
      fence.signal,
    );
    if (result.ok) {
      const applied = await applyMemoryReplicaCommit(
        dir,
        {
          revision: result.value.revision,
          changes: request.changes,
          consumedNoteIds: request.consumedNoteIds,
          keepLiveDocuments: request.kind === 'manual_edit',
        },
        this.writeOptions(),
      );
      this.reportApplied(applied);
      if (applied.documentsChanged > 0 || request.consumedNoteIds.length > 0) {
        this.options.onScopeChanged?.(scope);
      }
    } else if (result.failure.kind !== 'retry') {
      await this.updateState(dir, { pendingCommit: null });
    }
    return result;
  }

  private async pushUsage(
    fence: ScopeFence,
  ): Promise<MemorySyncFailure | null> {
    const dir = this.scopeDir(fence.scope);
    const state = await readMemorySyncState(dir);
    if (state === undefined || state === null) return null;
    const gate = this.writeGate(fence, dir, state.binding.scopeId);
    const push = await takeMemoryUsagePush(dir, state.binding, gate.maySend);
    if (gate.refused) throw new MemoryScopeFencedError();
    if (push === null) return null;
    this.ensureFence(fence);
    const result = await this.options.transport.pushUsage(
      state.binding.scopeId,
      { deltas: [...push.deltas] },
      fence.signal,
    );
    if (!result.ok) {
      if (result.failure.kind === 'refused') {
        await settleMemoryUsagePush(dir, state.binding, push.seq);
      }
      return result.failure;
    }
    await settleMemoryUsagePush(dir, state.binding, push.seq);
    return null;
  }

  async runLeasedConsolidation(
    scope: MemoryScopeRef,
    reason: 'scheduled' | 'manual',
    run: (
      consolidation: LocalMemorySyncedConsolidation,
    ) => Promise<MemoryConsolidationResult>,
    runSignal?: AbortSignal,
  ): Promise<MemoryConsolidationResult> {
    const ended: ConsolidationEnd = { retry: false };
    const startedMs = this.now();
    try {
      const result = await this.leasedConsolidation(
        scope,
        reason,
        run,
        ended,
        runSignal,
      );
      this.options.recordMetric?.({
        kind: 'consolidation',
        status: result.status,
        durationMs: Math.max(0, this.now() - startedMs),
      });
      return result;
    } catch (error) {
      ended.retry = false;
      throw error;
    } finally {
      this.afterConsolidation(scope, ended);
    }
  }

  private afterConsolidation(
    scope: MemoryScopeRef,
    ended: ConsolidationEnd,
  ): void {
    const key = memoryScopeKey(scope);
    if (!ended.retry || !this.keeps(this.scopeDir(scope))) {
      this.consolidationRetries.delete(key);
      return;
    }
    const attempt = (this.consolidationRetries.get(key) ?? 0) + 1;
    this.consolidationRetries.set(key, attempt);
    this.options.requestConsolidation?.(
      scope,
      consolidationRetryDelay(attempt, ended.retryAfterMs),
    );
  }

  private async leasedConsolidation(
    scope: MemoryScopeRef,
    reason: 'scheduled' | 'manual',
    run: (
      consolidation: LocalMemorySyncedConsolidation,
    ) => Promise<MemoryConsolidationResult>,
    ended: ConsolidationEnd,
    runSignal?: AbortSignal,
  ): Promise<MemoryConsolidationResult> {
    const cancelled = (why: string): MemoryConsolidationResult => ({
      status: 'cancelled',
      reason: why,
    });
    const dir = this.scopeDir(scope);
    const engine = await this.syncNow();
    const scopeFence = await this.syncingFence(scope);
    if (engine.state !== 'running') {
      ended.retry = engine.state === 'starting';
      return cancelled('cancelled');
    }
    const state = await readMemorySyncState(dir);
    if (
      state === undefined ||
      state === null ||
      state.mode !== 'syncing' ||
      state.binding.accountId !== this.options.accountId ||
      !this.keeps(dir) ||
      scopeFence === null
    ) {
      return cancelled('cancelled');
    }
    if (runSignal) {
      scopeFence.signal = AbortSignal.any([scopeFence.signal, runSignal]);
      if (scopeFence.signal.aborted) return cancelled('cancelled');
    }
    const { signal } = this.controller;
    const scopeId = state.binding.scopeId;
    const acquired = await this.options.transport.acquireLease(
      scopeId,
      reason,
      signal,
    );
    if (!acquired.ok) {
      this.leaseRunFailure(acquired.failure);
      ended.retry = isTransient(acquired.failure);
      const retryAfterMs =
        'retryAfterMs' in acquired.failure
          ? acquired.failure.retryAfterMs
          : undefined;
      if (retryAfterMs !== undefined) ended.retryAfterMs = retryAfterMs;
      return cancelled(
        acquired.failure.kind === 'retry' &&
          acquired.failure.code === 'memory_lease_held'
          ? 'already-running'
          : 'cancelled',
      );
    }
    const { lease } = acquired.value;
    const fence = { leaseId: lease.leaseId, epoch: lease.epoch };
    const maxUntil = Date.parse(lease.maxUntil);
    const held: LeaseRun = {
      lost: false,
      committed: false,
      retry: false,
      done: false,
      renewal: null,
    };
    const scheduleRenewal = (): void => {
      if (held.done || held.lost || this.stopped) return;
      held.renewal = this.setTimer(() => {
        void this.options.transport
          .renewLease(scopeId, fence, signal)
          .then((renewed) => {
            if (!renewed.ok) {
              this.leaseRunFailure(renewed.failure);
              if (renewed.failure.kind !== 'retry') {
                held.lost = true;
                held.retry = isTransient(renewed.failure);
              }
            }
            scheduleRenewal();
          });
      }, MEMORY_SYNC_TIMINGS.leaseRenewIntervalMs);
    };
    let result: MemoryConsolidationResult | null = null;
    try {
      const pulled = await this.exclusive(async () => {
        await this.finishLocalDeletes();
        return this.pull(scope, signal);
      });
      if (pulled !== null) {
        this.leaseRunFailure(pulled);
        held.retry = isTransient(pulled);
        return cancelled('cancelled');
      }
      if (
        (await readMemorySyncState(dir))?.baseRevision !== lease.baseRevision
      ) {
        held.retry = true;
        return cancelled('cancelled');
      }
      scheduleRenewal();
      result = await run({
        consumable: await listConsumableNotes(dir, this.originPolicy(scope)),
        listConsumable: () =>
          listConsumableNotes(dir, this.originPolicy(scope)),
        usage: acquired.value.usage,
        shouldContinue: () =>
          !held.lost &&
          this.keeps(dir) &&
          this.fenceHolds(scopeFence) &&
          this.now() < maxUntil,
        commit: (request) =>
          this.exclusive(() =>
            this.commitConsolidation(
              scope,
              lease.baseRevision,
              held,
              request.inputsCurrent,
              {
                kind: 'consolidation',
                lease: fence,
                changes: request.changes,
                consumedNoteIds: request.consumedNoteIds,
                ...(request.prunedTopicPaths.length > 0
                  ? { prunedTopicPaths: request.prunedTopicPaths }
                  : {}),
                metadata: {
                  model: request.model,
                  promptVersion: MEMORY_CONSOLIDATION_PROMPT_VERSION,
                  consolidationPackageVersion:
                    MEMORY_CONSOLIDATION_PACKAGE_VERSION,
                  inputHash: request.inputHash,
                  consolidation: request.consolidation,
                },
              },
              maxUntil,
              scopeFence,
            ),
          ),
      });
      return result;
    } finally {
      ended.retry = held.retry && !held.committed;
      held.done = true;
      held.renewal?.cancel();
      const released = await this.options.transport
        .releaseLease(scopeId, {
          ...fence,
          outcome: leaseOutcome(held.committed, result),
        })
        .catch(() => null);
      if (released !== null && !released.ok) {
        this.leaseRunFailure(released.failure);
      }
      if (!held.committed) this.requestPull();
    }
  }

  private async commitConsolidation(
    scope: MemoryScopeRef,
    leaseBase: number,
    held: LeaseRun,
    inputsCurrent: () => Promise<boolean>,
    body: Omit<MemoryCommitRequest, 'commitId' | 'baseRevision'>,
    maxUntil: number,
    fence: ScopeFence,
  ): Promise<LocalMemorySyncedCommitOutcome> {
    const dir = this.scopeDir(scope);
    if (
      held.lost ||
      !this.keeps(dir) ||
      !this.fenceHolds(fence) ||
      this.now() >= maxUntil
    ) {
      return 'lost';
    }
    const current = await readMemorySyncState(dir);
    if (
      current === undefined ||
      current === null ||
      current.baseRevision !== leaseBase ||
      !(await inputsCurrent())
    ) {
      held.retry = true;
      return 'changed';
    }
    let sent: MemorySyncResult<MemoryCommitResponse>;
    try {
      sent = await this.sendCommit(scope, current, body, fence);
    } catch (error) {
      if (!this.isFenced(error)) throw error;
      return 'lost';
    }
    if (sent.ok) {
      held.committed = true;
      return 'committed';
    }
    if (!this.fenceHolds(fence)) return 'lost';
    this.leaseRunFailure(sent.failure);
    if (
      sent.failure.kind === 'conflict' &&
      sent.failure.code.startsWith('memory_lease')
    ) {
      held.lost = true;
      held.retry = true;
      return 'lost';
    }
    if (sent.failure.kind === 'refused') {
      await this.recordRefusal(dir, 'commit_refused', sent.failure.code);
      return 'refused';
    }
    held.retry = isTransient(sent.failure);
    return 'changed';
  }

  private async syncingFence(
    scope: MemoryScopeRef,
  ): Promise<ScopeFence | null> {
    const generation = this.eligibilityClock;
    if (scope.kind === 'user') {
      const fence = this.openFence(scope, null, generation);
      return this.fenceHolds(fence) ? fence : null;
    }
    const target = await this.freshProjectTarget(scope.projectId);
    if (target === 'unreadable' || target === null || target.mode !== 'sync') {
      return null;
    }
    const fence = this.openFence(scope, target.workspaceId, generation);
    return this.fenceHolds(fence) ? fence : null;
  }

  private keeps(dir: string): boolean {
    return (
      !this.stopped &&
      this.options.registry.entryForDir(dir)?.accountId ===
        this.options.accountId
    );
  }

  accountSettings(): {
    settings: MemorySyncSettings;
    policy: MemoryAccountPolicy;
  } | null {
    return this.settings === null || this.policy === null
      ? null
      : { settings: this.settings, policy: this.policy };
  }

  async scopeState(scope: MemoryScopeRef): Promise<MemorySyncStateFile | null> {
    return (await readMemorySyncState(this.scopeDir(scope))) ?? null;
  }

  private controlling(): { ok: false; code: string } | null {
    return this.engineState === 'running' || this.engineState === 'paused'
      ? null
      : { ok: false, code: 'not_running' };
  }

  async updateSettings(
    patch: MemorySyncSettingsPatch,
  ): Promise<MemorySyncControlResult<null>> {
    const refused = this.controlling();
    if (refused !== null) return refused;
    const result = await this.exclusive(async () => {
      const { signal } = this.controller;
      let last: MemorySyncFailure = { kind: 'retry', code: 'settings' };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (this.settings === null || attempt > 0) {
          const fresh = await this.options.transport.settings(signal);
          if (!fresh.ok) return fresh;
          this.settings = fresh.value.settings;
          this.policy = fresh.value.policy;
        }
        const current = this.settings;
        const updated = await this.options.transport.updateSettings(
          { revision: current.revision, ...patch },
          signal,
        );
        if (updated.ok) {
          this.settings = updated.value.settings;
          this.policy = updated.value.policy;
          return updated;
        }
        last = updated.failure;
        if (failureCode(last) !== 'memory_settings_conflict') break;
      }
      return { ok: false as const, failure: last };
    });
    this.requestPull();
    return result.ok
      ? { ok: true, value: null }
      : this.controlFailure(result.failure);
  }

  async listHistory(
    scope: MemoryScopeRef,
    before: number | null,
  ): Promise<
    MemorySyncControlResult<{
      revisions: MemoryRevisionRecord[];
      nextBefore: number | null;
      baseRevision: number;
    }>
  > {
    const state = await this.scopeState(scope);
    if (state === null) return { ok: false, code: 'not_synced' };
    const result = await this.options.transport.listRevisions(
      state.binding.scopeId,
      before,
      this.controller.signal,
    );
    return result.ok
      ? {
          ok: true,
          value: { ...result.value, baseRevision: state.baseRevision },
        }
      : this.controlFailure(result.failure);
  }

  async restoreRevision(
    scope: MemoryScopeRef,
    targetRevision: number,
  ): Promise<MemorySyncControlResult<null>> {
    const refused = this.controlling();
    if (refused !== null) return refused;
    const result = await this.exclusive(async () => {
      const { signal } = this.controller;
      const unregistered = await this.ensureDeviceSession(signal);
      if (unregistered !== null) return unregistered;
      const dir = this.scopeDir(scope);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const state = await readMemorySyncState(dir);
        if (state === undefined || state === null) {
          return { ok: false as const, code: 'not_synced' };
        }
        if (targetRevision >= state.baseRevision) {
          return { ok: false as const, code: 'invalid_revision' };
        }
        const restored = await this.options.transport.restore(
          state.binding.scopeId,
          {
            commitId: memoryNoteIdAt(this.now()),
            targetRevision,
            baseRevision: state.baseRevision,
          },
          signal,
        );
        if (restored.ok) {
          const pulled = await this.pull(scope, signal);
          return pulled === null
            ? { ok: true as const, value: null }
            : this.controlFailure(pulled);
        }
        if (failureCode(restored.failure) !== 'memory_revision_conflict') {
          return this.controlFailure(restored.failure);
        }
        const pulled = await this.pull(scope, signal);
        if (pulled !== null) return this.controlFailure(pulled);
      }
      return { ok: false as const, code: 'changed' };
    });
    await this.refreshScopeStatus(scope);
    this.emitStatus();
    return result;
  }

  async deleteFromCloud(): Promise<MemorySyncControlResult<null>> {
    const refused = this.controlling();
    if (refused !== null) return refused;
    const result = await this.exclusive(async () => {
      const purged = await this.options.transport.purge(this.controller.signal);
      if (purged.ok) this.forgetDeviceSession();
      return purged;
    });
    if (!result.ok) return this.controlFailure(result.failure);
    this.requestPull();
    return { ok: true, value: null };
  }

  async readConflict(
    scope: MemoryScopeRef,
    path: string,
  ): Promise<MemoryReplicaConflictView | null> {
    return readReplicaConflict(this.scopeDir(scope), path);
  }

  async settleConflict(
    scope: MemoryScopeRef,
    path: string,
    action: 'restore' | 'dismiss',
  ): Promise<MemorySyncControlResult<null>> {
    const dir = this.scopeDir(scope);
    let settled: Awaited<ReturnType<typeof settleReplicaConflict>>;
    try {
      settled = await settleReplicaConflict(dir, path, action, () => {
        if (!this.keeps(dir)) throw new LocalMemoryReplicaUnavailableError();
      });
    } catch (error) {
      if (error instanceof LocalMemoryReplicaUnavailableError) {
        return { ok: false, code: 'not_synced' };
      }
      throw error;
    }
    if (settled !== 'settled') return { ok: false, code: settled };
    await this.refreshScopeStatus(scope);
    this.emitStatus();
    this.requestPush();
    return { ok: true, value: null };
  }

  async previewFirstEnable(
    scope: MemoryScopeRef,
    runMerge: MemoryFirstEnableMergeRunner,
  ): Promise<MemorySyncControlResult<MemoryFirstEnablePreview>> {
    const refused = this.controlling();
    if (refused !== null) return refused;
    const { signal } = this.controller;
    const unregistered = await this.exclusive(() =>
      this.ensureDeviceSession(signal),
    );
    if (unregistered !== null) return unregistered;
    const recovered = await this.exclusive(() =>
      this.recoverFirstEnable(scope, signal),
    );
    if (recovered !== 'none') {
      await this.refreshScopeStatus(scope);
      this.emitStatus();
      return recovered === 'done'
        ? { ok: false, code: 'already_applied' }
        : this.controlFailure(recovered);
    }
    const sourceDir = await this.firstEnableSourceDir(scope);
    if (sourceDir === null) return { ok: false, code: 'nothing_to_merge' };
    const bound = await this.boundFirstEnableWorkspace(scope);
    if (bound === null) return { ok: false, code: 'not_bound' };
    const source = await readFirstEnableSourceSettled(sourceDir);
    if (source === null) return { ok: false, code: 'memory_busy' };
    if (!hasFirstEnableSource(source) && !(await this.awaitsRebinding(scope))) {
      return { ok: false, code: 'nothing_to_merge' };
    }
    const resolved = await this.options.transport.resolveScope(
      scope,
      false,
      signal,
    );
    let cloud: {
      revision: number;
      documents: MemoryDocument[];
      pendingNotes: MemoryNoteRecord[];
    } = { revision: 0, documents: [], pendingNotes: [] };
    let consumedInCloud = new Set<string>();
    if (resolved.ok) {
      const read = await this.readSnapshot(
        resolved.value.scope.scopeId,
        signal,
      );
      if (!read.ok) return this.controlFailure(read.failure);
      cloud = read.value;
      consumedInCloud = await this.earlierTryConsumed(
        scope,
        resolved.value.scope.scopeId,
        cloud.pendingNotes,
      );
    } else if (failureCode(resolved.failure) !== 'memory_scope_not_found') {
      return this.controlFailure(resolved.failure);
    }
    const device = {
      deviceId: this.options.device.deviceId,
      label: this.options.device.label,
    };
    const notes = firstEnableNotes(source, device);
    const origins = this.originPolicy(scope);
    const localOnly = await this.localOnlyNoteIds(scope, sourceDir);
    const keptOnDeviceIds = notes.inbox
      .filter(
        (note) =>
          isFirstEnableNoteHeldBack(note.op, origins) ||
          localOnly.has(note.op.note.noteId),
      )
      .map((note) => note.op.note.noteId);
    const kept = new Set(keptOnDeviceIds);
    const sendable = notes.inbox.filter(
      (note) => !kept.has(note.op.note.noteId),
    );
    const keptOnDevice = keptOnDeviceIds.length;
    const imports = notes.imports.filter((op) => !localOnly.has(noteIdOf(op)));
    const mergeable = (op: MemoryNoteOp): boolean =>
      !consumedInCloud.has(noteIdOf(op));
    const skipped = notes.skipped + notes.imports.length - imports.length;
    const cloudDocuments = cloud.documents.map((document) => ({
      path: document.path,
      content: document.content,
    }));
    const empty =
      cloud.revision === 0 &&
      cloud.documents.length === 0 &&
      cloud.pendingNotes.length === 0 &&
      hasDistinctDocumentIdentities(source.documents);
    const id = memoryNoteIdAt(this.now());
    let preview: PendingFirstEnable;
    if (empty) {
      const upload = firstEnableUpload(source, device);
      const result = upload.documents;
      const uploadNotes = upload.notes.filter(
        (op) => !localOnly.has(noteIdOf(op)),
      );
      const skipped =
        source.skipped.length +
        (source.notes.length - notes.inbox.length) +
        upload.skipped +
        (upload.notes.length - uploadNotes.length);
      preview = {
        id,
        scopeKey: memoryScopeKey(scope),
        kind: 'upload',
        baseRevision: 0,
        sourceDir,
        workspaceId: bound.workspaceId,
        review: firstEnableReview(source, device),
        fingerprint: source.fingerprint,
        inputNotes: [],
        keptOnDeviceIds,
        inbox: notes.inbox,
        imports: uploadNotes,
        changes: documentChanges([], result),
        consumedNoteIds: [],
        inputHash: null,
        model: null,
        cloud: [],
        device: source.documents.map(({ path, content }) => ({
          path,
          content,
        })),
        result,
        deviceNotes: sendable.length,
        keptOnDevice,
        skipped,
        skippedNotText: notes.notText,
        tooLargeAsNotes: upload.asNotes,
      };
    } else {
      const merge = firstEnableMergeInput(
        cloud,
        [...sendable.map((note) => note.op), ...imports].filter(mergeable),
        new Date(this.now()).toISOString(),
        origins,
      );
      const run = isConsolidationInputClean(merge.input)
        ? null
        : await runMerge(merge.input, merge.scopeTopics, this.scopeDir(scope));
      const output = run === null ? null : run.output;
      if (run !== null && output === null) {
        return { ok: false, code: run.reason ?? 'merge_failed' };
      }
      const result =
        output === null
          ? cloudDocuments
          : mergedDocuments(cloudDocuments, output);
      preview = {
        id,
        scopeKey: memoryScopeKey(scope),
        kind: output === null ? 'keep' : 'merge',
        baseRevision: cloud.revision,
        sourceDir,
        workspaceId: bound.workspaceId,
        review: firstEnableReview(source, device),
        fingerprint: source.fingerprint,
        inputNotes: merge.inputs,
        keptOnDeviceIds,
        inbox: notes.inbox.filter((note) => mergeable(note.op)),
        imports: imports.filter(mergeable),
        changes: documentChanges(cloudDocuments, result),
        consumedNoteIds: (run?.consumedFileKeys ?? []).flatMap((fileKey) => {
          const noteId = merge.noteIds.get(fileKey);
          return noteId === undefined ? [] : [noteId];
        }),
        inputHash: merge.input.inputHash,
        ...(run?.consolidation ? { consolidation: run.consolidation } : {}),
        model: run?.model ?? null,
        cloud: cloudDocuments,
        device: source.documents.map(({ path, content }) => ({
          path,
          content,
        })),
        result,
        deviceNotes: sendable.length,
        keptOnDevice,
        skipped,
        skippedNotText: notes.notText,
        tooLargeAsNotes: 0,
      };
    }
    if (
      preview.changes.some(
        (change) =>
          change.op === 'put' &&
          memoryDocumentRefusal(change.path, change.content) !== null,
      )
    ) {
      return { ok: false, code: 'merge_failed' };
    }
    this.firstEnables.set(preview.scopeKey, preview);
    return {
      ok: true,
      value: {
        previewId: preview.id,
        kind: preview.kind,
        cloud: preview.cloud,
        device: preview.device,
        result: preview.result,
        deviceNotes: preview.deviceNotes,
        keptOnDevice: preview.keptOnDevice,
        skipped: preview.skipped,
        skippedNotText: preview.skippedNotText,
        tooLargeAsNotes: preview.tooLargeAsNotes,
      },
    };
  }

  async applyFirstEnable(
    scope: MemoryScopeRef,
    previewId: string,
  ): Promise<MemorySyncControlResult<MemoryFirstEnableApplied>> {
    const refused = this.controlling();
    if (refused !== null) return refused;
    const preview = this.firstEnables.get(memoryScopeKey(scope)) ?? null;
    const result = await this.exclusive(
      async (): Promise<MemorySyncControlResult<MemoryFirstEnableApplied>> => {
        const unregistered = await this.ensureDeviceSession(
          this.controller.signal,
        );
        if (unregistered !== null) return unregistered;
        const recovered = await this.recoverFirstEnable(
          scope,
          this.controller.signal,
        );
        if (recovered === 'done') {
          return { ok: true, value: { refusedNotes: 0 } };
        }
        if (recovered !== 'none') return this.controlFailure(recovered);
        if (
          preview?.id !== previewId ||
          preview.scopeKey !== memoryScopeKey(scope)
        ) {
          return { ok: false, code: 'changed' };
        }
        if ((await this.firstEnableSourceDir(scope)) !== preview.sourceDir) {
          return { ok: false, code: 'changed' };
        }
        const stillBound = await this.boundFirstEnableWorkspace(scope);
        if (
          stillBound === null ||
          stillBound.workspaceId !== preview.workspaceId
        ) {
          return { ok: false, code: 'changed' };
        }
        const reserved = preview.sourceDir;
        if (!beginLocalMemoryConsolidationRun(reserved, 'first_enable')) {
          return { ok: false, code: 'memory_busy' };
        }
        try {
          const current = await readFirstEnableSourceSettled(reserved, true);
          if (current === null) return { ok: false, code: 'memory_busy' };
          if (current.fingerprint !== preview.fingerprint) {
            return { ok: false, code: 'changed' };
          }
          return await this.firstEnableSteps(scope, preview);
        } catch (error) {
          if (!this.isFenced(error)) throw error;
          return {
            ok: false,
            code: scope.kind === 'user' ? 'sync_off' : 'changed',
          };
        } finally {
          endLocalMemoryConsolidationRun(reserved);
          if (this.retiredReserved.delete(preview.sourceDir))
            endLocalMemoryConsolidationRun(preview.sourceDir);
        }
      },
    );
    if (preview !== null) {
      this.options.recordMetric?.({
        kind: 'first_enable',
        mode: preview.kind,
        outcome: result.ok ? 'applied' : result.code,
      });
    }
    if (result.ok) this.firstEnables.delete(memoryScopeKey(scope));
    await this.refreshScopeStatus(scope);
    this.emitStatus();
    this.requestPush();
    return result;
  }

  private async earlierTryConsumed(
    scope: MemoryScopeRef,
    scopeId: string,
    cloudPending: readonly MemoryNoteRecord[],
  ): Promise<Set<string>> {
    const dir = this.scopeDir(scope);
    const state = await readMemorySyncState(dir);
    if (
      state === undefined ||
      state === null ||
      state.binding.scopeId !== scopeId ||
      !awaitsFirstEnable(state)
    ) {
      return new Set();
    }
    const pending = new Set(cloudPending.map((note) => note.noteId));
    const queued = new Set(
      (await readQueuedMemoryNoteOps(dir, state.binding).catch(() => [])).map(
        (entry) => noteIdOf(entry.op),
      ),
    );
    return new Set(
      (state.firstEnable?.sentNoteIds ?? []).filter(
        (noteId) => !pending.has(noteId) && !queued.has(noteId),
      ),
    );
  }

  private async firstEnableSourceDir(
    scope: MemoryScopeRef,
  ): Promise<string | null> {
    const retired = await this.pendingRetiredSource(scope);
    if (retired !== null) return retired;
    const state = await this.scopeState(scope);
    if (state !== null && !awaitsFirstEnable(state)) {
      return state.mode === 'deleted_in_cloud' ? this.scopeDir(scope) : null;
    }
    return this.options.deviceLocalDir(scope);
  }

  private async awaitsRebinding(scope: MemoryScopeRef): Promise<boolean> {
    if ((await this.pendingRetiredSource(scope)) !== null) return true;
    return (await this.scopeState(scope))?.mode === 'deleted_in_cloud';
  }

  private async boundFirstEnableWorkspace(
    scope: MemoryScopeRef,
  ): Promise<{ workspaceId: string | null } | null> {
    if (scope.kind === 'user') return { workspaceId: null };
    const candidate = await this.projectFirstEnableSource(scope);
    return candidate === null ? null : { workspaceId: candidate.workspaceId };
  }

  private async firstEnableSourceHasMemory(
    scope: MemoryScopeRef,
  ): Promise<boolean> {
    const retired = await this.pendingRetiredSource(scope);
    return retired === null
      ? this.deviceLocalHasMemory(scope)
      : scopeFolderHasMemory(retired);
  }

  private async localOnlyNoteIds(
    scope: MemoryScopeRef,
    sourceDir: string,
  ): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const dir of new Set([this.scopeDir(scope), sourceDir])) {
      const state = await readMemorySyncState(dir);
      for (const noteId of state?.localOnlyNoteIds ?? []) ids.add(noteId);
    }
    return ids;
  }

  private get retiredDir(): string {
    return join(this.accountDir, RETIRED_DIRNAME);
  }

  private retiredSourceRecord(scope: MemoryScopeRef): string {
    const scopeName = basename(
      memoryReplicaScopeDir(
        this.options.replicasRoot,
        this.options.accountId,
        scope,
      ),
    );
    return join(this.retiredDir, `first-enable-${scopeName}.json`);
  }

  private async pendingRetiredSource(
    scope: MemoryScopeRef,
  ): Promise<string | null> {
    const record = this.retiredSourceRecord(scope);
    let name: unknown;
    try {
      name = RetiredSourceRecordSchema.safeParse(
        JSON.parse(await readFile(record, 'utf8')),
      ).data?.dir;
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return null;
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (typeof name !== 'string') return null;
    const dir = join(this.retiredDir, name);
    const moved = await pathExists(join(dir, MEMORY_SYNC_STATE_FILENAME));
    const state = await readMemorySyncState(this.scopeDir(scope));
    if (state !== undefined && state !== null && !awaitsFirstEnable(state)) {
      if (moved) await rm(record, { force: true });
      return null;
    }
    return moved ? dir : null;
  }

  private async retireDeletedReplica(
    scope: MemoryScopeRef,
  ): Promise<string | null> {
    const dir = this.scopeDir(scope);
    const name = `${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-${basename(dir)}`;
    const retired = join(this.retiredDir, name);
    if (!beginLocalMemoryConsolidationRun(retired, 'first_enable')) return null;
    this.retiredReserved.add(retired);
    try {
      await mkdir(this.retiredDir, { recursive: true });
      await writeMemoryFileAtomically(
        this.retiredDir,
        this.retiredSourceRecord(scope),
        `${JSON.stringify({ version: 1, dir: name })}\n`,
      );
      this.options.registry.unregisterDir(dir);
      try {
        await rename(dir, retired);
      } catch (error) {
        await rm(this.retiredSourceRecord(scope), { force: true });
        throw error;
      } finally {
        await this.registerReplica(scope);
      }
    } catch (error) {
      if (this.retiredReserved.delete(retired))
        endLocalMemoryConsolidationRun(retired);
      throw error;
    }
    return retired;
  }

  private async registerRetiredSource(
    scope: MemoryScopeRef,
    dir: string,
  ): Promise<boolean> {
    const state = await readMemorySyncState(dir);
    if (
      this.stopped ||
      state === undefined ||
      state === null ||
      state.binding.accountId !== this.options.accountId
    ) {
      return false;
    }
    this.options.registry.unregisterDir(this.scopeDir(scope));
    this.retiredServed.set(memoryScopeKey(scope), dir);
    this.options.registry.register({
      accountId: this.options.accountId,
      scope,
      dir,
      binding: state.binding,
      device: {
        deviceId: this.options.device.deviceId,
        label: this.options.device.label,
      },
      onLocalChange: () => undefined,
      recordUsage: () => undefined,
      runConsolidation: () =>
        Promise.resolve({ status: 'cancelled', reason: 'cancelled' }),
    });
    return true;
  }

  private async recoverFirstEnable(
    scope: MemoryScopeRef,
    signal: AbortSignal,
  ): Promise<'none' | 'done' | MemorySyncFailure> {
    const dir = this.scopeDir(scope);
    const state = await readMemorySyncState(dir);
    const firstEnable = state?.firstEnable ?? null;
    if (
      state === undefined ||
      state === null ||
      firstEnable === null ||
      !awaitsFirstEnable(state) ||
      firstEnable.commitId === undefined ||
      firstEnable.preMergeRevision === null
    ) {
      return 'none';
    }
    const parent = firstEnable.preMergeRevision;
    const forget = async (): Promise<'none'> => {
      await this.updateState(dir, {
        firstEnable: {
          state: firstEnable.state,
          startedAt: firstEnable.startedAt,
          preMergeRevision: firstEnable.preMergeRevision,
          ...(firstEnable.sentNoteIds === undefined
            ? {}
            : { sentNoteIds: firstEnable.sentNoteIds }),
        },
      });
      return 'none';
    };
    const listed = await this.options.transport.listRevisions(
      state.binding.scopeId,
      parent + 2,
      signal,
    );
    if (!listed.ok) {
      return listed.failure.kind === 'scope_deleted' ||
        failureCode(listed.failure) === 'memory_scope_not_found'
        ? forget()
        : listed.failure;
    }
    const landed = listed.value.revisions.find(
      (revision) => revision.revision === parent + 1,
    );
    if (landed === undefined) return 'none';
    if (landed.commitId !== firstEnable.commitId) return forget();
    const pulled = await this.pull(scope, signal);
    if (pulled !== null) return pulled;
    const done: NonNullable<MemorySyncStateFile['firstEnable']> = {
      state: 'done',
      startedAt: firstEnable.startedAt,
      preMergeRevision: landed.kind === 'merge' ? parent : null,
    };
    const reviewed = await this.readFirstEnableReview(dir);
    const sourceDir =
      reviewed === null ? null : await this.firstEnableSourceDir(scope);
    if (reviewed === null || sourceDir === null) {
      await this.markFirstEnableDone(scope, done);
      return 'done';
    }
    if (!beginLocalMemoryConsolidationRun(sourceDir, 'first_enable')) {
      return { kind: 'retry', code: 'memory_busy' };
    }
    try {
      await this.finishAppliedFirstEnable(
        scope,
        state.binding,
        { ...reviewed, sourceDir },
        done,
      );
    } finally {
      endLocalMemoryConsolidationRun(sourceDir);
    }
    return 'done';
  }

  private async markFirstEnableDone(
    scope: MemoryScopeRef,
    firstEnable: NonNullable<MemorySyncStateFile['firstEnable']>,
  ): Promise<void> {
    await this.updateState(this.scopeDir(scope), { firstEnable });
    await this.registerReplica(scope);
    await rm(this.retiredSourceRecord(scope), { force: true });
    await rm(firstEnableReviewFile(this.scopeDir(scope)), { force: true });
  }

  private async firstEnableSteps(
    scope: MemoryScopeRef,
    preview: PendingFirstEnable,
  ): Promise<MemorySyncControlResult<MemoryFirstEnableApplied>> {
    const { signal } = this.controller;
    const scopeFence = await this.syncingFence(scope);
    if (scopeFence === null) {
      return {
        ok: false,
        code: scope.kind === 'user' ? 'sync_off' : 'changed',
      };
    }
    const dir = this.scopeDir(scope);
    const resolved = await this.options.transport.resolveScope(
      scope,
      true,
      signal,
    );
    if (!resolved.ok) return this.controlFailure(resolved.failure);
    const record = resolved.value.scope;
    if (record.revision !== preview.baseRevision) {
      return { ok: false, code: 'changed' };
    }
    const settings = await this.options.transport.settings(signal);
    if (!settings.ok) return this.controlFailure(settings.failure);
    this.settings = settings.value.settings;
    this.policy = settings.value.policy;
    if (this.reviewHoldsBackNotes(scope, preview)) {
      return { ok: false, code: 'changed' };
    }
    const existing = await readMemorySyncState(dir);
    if (existing !== undefined && existing !== null) {
      if (!awaitsFirstEnable(existing)) {
        if (existing.mode !== 'deleted_in_cloud') {
          return { ok: false, code: 'already_applied' };
        }
        const retired = await this.retireDeletedReplica(scope);
        if (retired === null) return { ok: false, code: 'memory_busy' };
        preview.sourceDir = retired;
      } else if (existing.binding.scopeId !== record.scopeId) {
        await mkdir(this.retiredDir, { recursive: true });
        await rename(
          dir,
          join(
            this.retiredDir,
            `${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}-${basename(dir)}-unfinished`,
          ),
        );
      }
    }
    const binding: MemoryReplicaBinding = {
      accountId: this.options.accountId,
      scopeId: record.scopeId,
      kind: record.kind,
      projectId: record.projectId,
    };
    await this.ensureAccountFile();
    const startedAt = new Date(this.now()).toISOString();
    await withMemoryScopeLock(dir, async () => {
      await createReplicaManifest(dir, binding);
      const read = await readMemorySyncState(dir);
      const state =
        read === undefined || read === null
          ? initialMemorySyncState(binding, this.options.device.deviceId)
          : read;
      await writeMemorySyncState(dir, {
        ...state,
        localOnlyNoteIds: [
          ...new Set([...state.localOnlyNoteIds, ...preview.keptOnDeviceIds]),
        ],
        firstEnable: {
          state: 'uploading',
          startedAt,
          preMergeRevision: preview.baseRevision,
          ...(state.firstEnable?.sentNoteIds === undefined
            ? {}
            : { sentNoteIds: state.firstEnable.sentNoteIds }),
        },
      });
      await writeMemoryFileAtomically(
        dir,
        firstEnableReviewFile(dir),
        `${JSON.stringify({ version: 1, kind: preview.kind, review: preview.review })}\n`,
      );
    });
    const synced = await this.pull(scope, signal);
    if (synced !== null) return this.controlFailure(synced);
    await this.queueFirstEnableNotes(
      dir,
      binding,
      preview.inbox,
      preview.imports,
      new Set(preview.keptOnDeviceIds),
    );
    const pushed = await this.pushFirstEnableNotes(scopeFence, preview);
    if (!pushed.ok) return pushed;
    const { consumedNoteIds, refusedNotes } = pushed.value;
    const commitId =
      preview.changes.length > 0 || consumedNoteIds.length > 0
        ? memoryNoteIdAt(this.now())
        : null;
    const sent = (await readMemorySyncState(dir))?.firstEnable?.sentNoteIds;
    await this.updateState(dir, {
      firstEnable: {
        state: 'merging',
        startedAt,
        preMergeRevision: preview.baseRevision,
        ...(commitId === null ? {} : { commitId }),
        ...(sent === undefined ? {} : { sentNoteIds: sent }),
      },
    });
    if (commitId !== null) {
      const committed = await this.commitFirstEnable(
        scopeFence,
        binding.scopeId,
        preview,
        commitId,
        consumedNoteIds,
      );
      if (!committed.ok) return committed;
    }
    const pulled = await this.pull(scope, signal);
    if (pulled !== null) return this.controlFailure(pulled);
    const finished = await this.finishAppliedFirstEnable(
      scope,
      binding,
      {
        kind: preview.kind,
        review: preview.review,
        sourceDir: preview.sourceDir,
      },
      {
        state: 'done',
        startedAt,
        preMergeRevision:
          preview.kind === 'merge' ? preview.baseRevision : null,
      },
      scopeFence,
    );
    if (!finished) {
      return {
        ok: false,
        code: scope.kind === 'user' ? 'sync_off' : 'changed',
      };
    }
    return { ok: true, value: { refusedNotes } };
  }

  private originPolicy(scope: MemoryScopeRef): MemoryOriginPolicy {
    return {
      scopeKind: scope.kind,
      blockedOriginOrganizationIds: new Set(
        this.policy?.blockedOriginOrganizationIds ?? [],
      ),
    };
  }

  private reviewHoldsBackNotes(
    scope: MemoryScopeRef,
    preview: PendingFirstEnable,
  ): boolean {
    const origins = this.originPolicy(scope);
    const kept = new Set(preview.keptOnDeviceIds);
    return (
      preview.inputNotes.some(({ organizationId }) =>
        isMemoryNoteOriginBlocked(origins, organizationId),
      ) ||
      preview.inbox.some(
        ({ op }) =>
          !kept.has(op.note.noteId) && isFirstEnableNoteHeldBack(op, origins),
      )
    );
  }

  private async readFirstEnableReview(dir: string): Promise<{
    kind: MemoryFirstEnableKind;
    review: MemoryFirstEnableReview;
  } | null> {
    try {
      const parsed = FirstEnableReviewFileSchema.safeParse(
        JSON.parse(await readFile(firstEnableReviewFile(dir), 'utf8')),
      );
      return parsed.success
        ? { kind: parsed.data.kind, review: parsed.data.review }
        : null;
    } catch (error) {
      if (isNodeError(error, 'ENOENT') || error instanceof SyntaxError) {
        return null;
      }
      throw error;
    }
  }

  private async finishAppliedFirstEnable(
    scope: MemoryScopeRef,
    binding: MemoryReplicaBinding,
    applied: {
      kind: MemoryFirstEnableKind;
      review: MemoryFirstEnableReview;
      sourceDir: string;
    },
    firstEnable: NonNullable<MemorySyncStateFile['firstEnable']>,
    fence?: ScopeFence,
  ): Promise<boolean> {
    return withMemoryScopeLock(applied.sourceDir, async () => {
      if (
        fence !== undefined &&
        (!this.fenceHolds(fence) || !(await this.stillBound(fence)))
      ) {
        return false;
      }
      const current = await readFirstEnableSource(applied.sourceDir);
      const late = lateFirstEnableNotes(
        applied.review,
        current,
        {
          deviceId: this.options.device.deviceId,
          label: this.options.device.label,
        },
        applied.kind,
      );
      const origins = this.originPolicy(scope);
      await this.queueFirstEnableNotes(
        this.scopeDir(scope),
        binding,
        late.inbox,
        late.imports,
        new Set(
          late.inbox
            .filter(({ op }) => isFirstEnableNoteHeldBack(op, origins))
            .map(({ op }) => op.note.noteId),
        ),
      );
      await this.markFirstEnableDone(scope, firstEnable);
      return true;
    });
  }

  private async queueFirstEnableNotes(
    dir: string,
    binding: MemoryReplicaBinding,
    inbox: readonly MemoryFirstEnableInboxNote[],
    imports: readonly MemoryNoteOp[],
    kept: ReadonlySet<string>,
  ): Promise<void> {
    const now = new Date(this.now());
    await withMemoryWriteLock(dir, async () => {
      const queued = new Set(
        (await readQueuedMemoryNoteOps(dir, binding)).map((entry) =>
          noteIdOf(entry.op),
        ),
      );
      const present = await readReplicaInboxNotes(dir);
      for (const { content, op } of inbox) {
        const { noteId } = op.note;
        if (queued.has(noteId) || present.noteIds.has(noteId)) continue;
        const fileKey = freeNoteFileKey(op.note.fileKey, noteId, present.names);
        if (kept.has(noteId)) {
          await markMemoryNotesLocalOnly(dir, [noteId]);
        } else {
          await queueMemoryNoteOp(
            dir,
            binding,
            fileKey === op.note.fileKey
              ? op
              : { ...op, note: { ...op.note, fileKey } },
            now,
            null,
          );
        }
        const notePath = join(dir, fileKey);
        const contentBytes = Buffer.from(content, 'utf8');
        try {
          await writeMemoryFileDurably(dir, notePath, content, {
            replace: false,
          });
        } catch (error) {
          if (
            !isNodeError(error, 'EEXIST') ||
            (await readMemoryFileBytes(notePath, dir))?.equals(contentBytes) !==
              true
          ) {
            throw error;
          }
        }
        present.noteIds.add(noteId);
        present.names.add(portableFileNameIdentity(fileKey));
        queued.add(noteId);
      }
      for (const op of imports) {
        if (!queued.has(noteIdOf(op))) {
          await queueMemoryNoteOp(dir, binding, op, now, null);
          queued.add(noteIdOf(op));
        }
      }
      const state = await readMemorySyncState(dir);
      const firstEnable = state?.firstEnable ?? null;
      if (state && firstEnable !== null && firstEnable.state !== 'done') {
        const sent = [
          ...inbox
            .map(({ op }) => op.note.noteId)
            .filter((noteId) => !kept.has(noteId)),
          ...imports.map(noteIdOf),
        ];
        await writeMemorySyncState(dir, {
          ...state,
          firstEnable: {
            ...firstEnable,
            sentNoteIds: [
              ...new Set([...(firstEnable.sentNoteIds ?? []), ...sent]),
            ],
          },
        });
      }
    });
  }

  private async pushFirstEnableNotes(
    scopeFence: ScopeFence,
    preview: PendingFirstEnable,
  ): Promise<
    MemorySyncControlResult<{
      consumedNoteIds: string[];
      refusedNotes: number;
    }>
  > {
    const { scope } = scopeFence;
    const dir = this.scopeDir(scope);
    const ours = new Set([
      ...preview.inbox.map(({ op }) => op.note.noteId),
      ...preview.imports.map(noteIdOf),
    ]);
    const canonical = new Map<string, string>();
    const refusedIds = new Set<string>();
    for (let round = 0; round < FIRST_ENABLE_PUSH_ROUNDS; round += 1) {
      const failure = await this.push(scopeFence, (results) => {
        for (const result of results) {
          if (result.outcome === 'deduplicated') {
            canonical.set(result.noteId, result.canonicalNoteId);
          } else if (result.outcome === 'rejected' && ours.has(result.noteId)) {
            refusedIds.add(result.noteId);
          }
        }
      });
      if (failure !== null) return this.controlFailure(failure);
      const state = await readMemorySyncState(dir);
      if (state === undefined || state === null) {
        return { ok: false, code: 'not_synced' };
      }
      const queued = await readQueuedMemoryNoteOps(dir, state.binding);
      if (!queued.some((entry) => ours.has(noteIdOf(entry.op)))) {
        const keptLocal = new Set(state.localOnlyNoteIds);
        if (
          preview.inputNotes.some(({ noteId }) => keptLocal.has(noteId)) ||
          this.reviewHoldsBackNotes(scope, preview)
        ) {
          return { ok: false, code: 'changed' };
        }
        return {
          ok: true,
          value: {
            consumedNoteIds: [
              ...new Set(
                preview.consumedNoteIds.map(
                  (noteId) => canonical.get(noteId) ?? noteId,
                ),
              ),
            ],
            refusedNotes: refusedIds.size,
          },
        };
      }
    }
    return { ok: false, code: 'offline' };
  }

  private async commitFirstEnable(
    scopeFence: ScopeFence,
    scopeId: string,
    preview: PendingFirstEnable,
    commitId: string,
    consumedNoteIds: string[],
  ): Promise<MemorySyncControlResult<null>> {
    const { scope, signal } = scopeFence;
    const acquired = await this.options.transport.acquireLease(
      scopeId,
      'first_enable',
      signal,
    );
    if (!acquired.ok) return this.controlFailure(acquired.failure);
    const { lease } = acquired.value;
    const fence = { leaseId: lease.leaseId, epoch: lease.epoch };
    let committed = false;
    try {
      const state = await readMemorySyncState(this.scopeDir(scope));
      if (
        this.stopped ||
        state?.binding.accountId !== this.options.accountId ||
        state.binding.scopeId !== scopeId
      ) {
        return { ok: false, code: 'not_running' };
      }
      if (
        state === undefined ||
        state === null ||
        lease.baseRevision !== preview.baseRevision ||
        state.baseRevision !== preview.baseRevision
      ) {
        return { ok: false, code: 'changed' };
      }
      const sent = await this.sendCommit(
        scope,
        state,
        {
          kind: preview.kind === 'upload' ? 'import' : 'merge',
          lease: fence,
          changes: preview.changes,
          consumedNoteIds,
          metadata: {
            model: preview.model,
            promptVersion:
              preview.kind === 'upload'
                ? null
                : MEMORY_CONSOLIDATION_PROMPT_VERSION,
            consolidationPackageVersion:
              preview.kind === 'upload'
                ? null
                : MEMORY_CONSOLIDATION_PACKAGE_VERSION,
            inputHash: preview.inputHash,
            consolidation: preview.consolidation,
          },
        },
        scopeFence,
        commitId,
      );
      if (!sent.ok) {
        const code = failureCode(sent.failure);
        return code === 'memory_revision_conflict' ||
          code === 'memory_notes_changed'
          ? { ok: false, code: 'changed' }
          : this.controlFailure(sent.failure);
      }
      committed = true;
      return { ok: true, value: null };
    } finally {
      const released = await this.options.transport
        .releaseLease(scopeId, {
          ...fence,
          outcome: committed ? 'committed' : 'abandoned',
        })
        .catch(() => null);
      if (released !== null && !released.ok) {
        this.leaseRunFailure(released.failure);
      }
    }
  }

  private exclusive<T>(section: () => Promise<T>): Promise<T> {
    const next = this.exclusiveTail.then(section, section);
    this.exclusiveTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async scopeOutcome(
    scope: MemoryScopeRef,
    failure: MemorySyncFailure,
  ): Promise<ScopeOutcome> {
    const dir = this.scopeDir(scope);
    switch (failure.kind) {
      case 'scope_deleted':
        await this.updateState(dir, { mode: 'deleted_in_cloud' });
        await this.registerReplica(scope);
        await this.refreshScopeStatus(scope);
        return { kind: 'ok' };
      case 'device_only':
        await this.updateState(dir, { mode: 'device_only' });
        await this.refreshScopeStatus(scope);
        return { kind: 'ok' };
      case 'paused':
        await this.updateState(dir, { mode: 'paused' });
        await this.refreshScopeStatus(scope);
        return { kind: 'halt', state: 'paused', reason: failure.code };
      case 'refused':
        await this.recordRefusal(dir, 'push_refused', failure.code);
        await this.refreshScopeStatus(scope);
        return { kind: 'ok' };
      default: {
        const outcome = this.scopeFailureOutcome(failure);
        if (outcome.kind === 'scope_retry' && 'code' in failure) {
          await this.recordScopeError(dir, failure.code);
        }
        await this.refreshScopeStatus(scope);
        return outcome;
      }
    }
  }

  private async createReplica(fence: ScopeFence): Promise<ScopeOutcome> {
    const { scope, signal } = fence;
    if (await this.firstEnableSourceHasMemory(scope)) {
      await this.registerReplica(scope);
      this.markNeedsFirstEnable(scope);
      return { kind: 'ok' };
    }
    if (!(await this.stillBound(fence))) throw new MemoryScopeFencedError();
    this.ensureFence(fence);
    const resolved = await this.options.transport.resolveScope(
      scope,
      true,
      signal,
    );
    if (!resolved.ok) {
      return scope.kind === 'project'
        ? this.projectCreateRefusal(scope, resolved.failure)
        : this.scopeFailureOutcome(resolved.failure);
    }
    this.checkAborted(signal);
    const record = resolved.value.scope;
    const binding: MemoryReplicaBinding = {
      accountId: this.options.accountId,
      scopeId: record.scopeId,
      kind: record.kind,
      projectId: record.projectId,
    };
    await this.ensureAccountFile();
    const dir = this.scopeDir(scope);
    await withMemoryScopeLock(dir, async () => {
      await createReplicaManifest(dir, binding);
      if ((await readMemorySyncState(dir)) === undefined) {
        await writeMemorySyncState(dir, {
          ...initialMemorySyncState(binding, this.options.device.deviceId),
          firstEnable: firstEnableStarted(new Date(this.now())),
        });
      }
    });
    return { kind: 'ok' };
  }

  private projectCreateRefusal(
    scope: ProjectScopeRef,
    failure: MemorySyncFailure,
  ): ScopeOutcome {
    const key = memoryScopeKey(scope);
    if (failure.kind === 'device_only') {
      this.scopeStatus.set(key, emptyScopeStatus(scope, 'device_only'));
      return { kind: 'ok' };
    }
    if (failure.kind === 'refused' || failure.kind === 'scope_deleted') {
      this.options.recordProblem?.({
        kind: 'project_replica',
        code: failure.code,
      });
      this.scopeStatus.set(key, {
        ...emptyScopeStatus(scope, 'paused'),
        lastError: {
          code: failure.code,
          at: new Date(this.now()).toISOString(),
        },
      });
      return { kind: 'ok' };
    }
    return this.scopeFailureOutcome(failure);
  }

  private async deviceLocalHasMemory(scope: MemoryScopeRef): Promise<boolean> {
    const localDir = this.options.deviceLocalDir(scope);
    return localDir !== null && (await scopeFolderHasMemory(localDir));
  }

  private markNeedsFirstEnable(scope: MemoryScopeRef): void {
    this.scopeStatus.set(memoryScopeKey(scope), {
      scope,
      mode: 'needs_first_enable',
      queuedOps: 0,
      localOnlyNotes: 0,
      conflicts: 0,
      lastPulledAt: null,
      lastPushedAt: null,
      lastError: null,
    });
  }

  private async finishFirstEnable(scope: MemoryScopeRef): Promise<boolean> {
    const dir = this.scopeDir(scope);
    const localDir =
      (await this.pendingRetiredSource(scope)) ??
      this.options.deviceLocalDir(scope);
    const finish = async (): Promise<boolean> => {
      if (localDir !== null && (await scopeFolderHasMemory(localDir))) {
        return false;
      }
      await withMemoryWriteLock(dir, async () => {
        const state = await readMemorySyncState(dir);
        if (state === undefined || state === null) return;
        await writeMemorySyncState(dir, {
          ...state,
          firstEnable: {
            ...(state.firstEnable ?? firstEnableStarted(new Date(this.now()))),
            state: 'done',
          },
        });
      });
      const registered = await this.registerReplica(scope);
      if (registered)
        await rm(this.retiredSourceRecord(scope), { force: true });
      return registered;
    };
    this.options.onFirstEnablePending?.(true);
    try {
      return await (localDir === null
        ? finish()
        : withMemoryScopeLock(localDir, finish));
    } finally {
      this.options.onFirstEnablePending?.(false);
    }
  }

  private async ensureAccountFile(): Promise<void> {
    if ((await readMemoryReplicaAccount(this.accountDir)) !== undefined) return;
    await writeMemoryReplicaAccount(this.accountDir, {
      version: 1,
      accountId: this.options.accountId,
      deviceId: this.options.device.deviceId,
      createdAt: new Date(this.now()).toISOString(),
      settingsRevision: this.settings?.revision ?? 0,
    });
  }

  private async pull(
    scope: MemoryScopeRef,
    signal: AbortSignal,
  ): Promise<MemorySyncFailure | null> {
    const dir = this.scopeDir(scope);
    let snapshotTaken = false;
    for (let page = 0; page < MAX_PAGES_PER_PASS; page += 1) {
      this.checkAborted(signal);
      const state = await readMemorySyncState(dir);
      if (state === undefined || state === null) return null;
      if (state.cursor !== null && state.mode !== 'repair_needed') {
        const step = await this.pullPage(
          scope,
          state.binding.scopeId,
          state.cursor,
          signal,
        );
        if (step === 'done') {
          if ((await readMemorySyncState(dir))?.pendingCommit != null) {
            await this.updateState(dir, { pendingCommit: null });
          }
          return null;
        }
        if (step !== 'more') return step;
        continue;
      }
      if (snapshotTaken) return { kind: 'retry', code: 'snapshot_repeated' };
      snapshotTaken = true;
      const failure = await this.snapshot(scope, state.binding.scopeId, signal);
      if (failure !== null) {
        return failure.kind === 'snapshot'
          ? { kind: 'retry', code: failure.code }
          : failure;
      }
    }
    return null;
  }

  private async pullPage(
    scope: MemoryScopeRef,
    scopeId: string,
    fromCursor: string,
    signal: AbortSignal,
  ): Promise<'done' | 'more' | MemorySyncFailure> {
    const dir = this.scopeDir(scope);
    const needsSnapshot = async (
      problem: MemorySyncProblem,
    ): Promise<'more'> => {
      this.options.recordProblem?.(problem);
      await this.updateState(dir, { mode: 'repair_needed' });
      return 'more';
    };
    const result = await this.options.transport.changesPage(
      scopeId,
      fromCursor,
      signal,
    );
    if (!result.ok) {
      return result.failure.kind === 'snapshot'
        ? needsSnapshot({ kind: 'page_check', code: result.failure.code })
        : result.failure;
    }
    const problem = checkMemoryChangesPage(fromCursor, result.value);
    if (problem !== null)
      return needsSnapshot({ kind: 'page_check', code: problem });
    try {
      this.reportApplied(
        await applyMemoryReplicaChanges(
          dir,
          {
            fromCursor,
            nextCursor: result.value.nextCursor,
            changes: result.value.changes,
          },
          this.writeOptions(),
        ),
      );
    } catch (error) {
      if (!(error instanceof MemoryReplicaGapError)) throw error;
      return needsSnapshot({ kind: 'replica_gap', code: error.reason });
    }
    if (result.value.changes.length > 0) this.options.onScopeChanged?.(scope);
    return result.value.hasMore ? 'more' : 'done';
  }

  private async readSnapshot(
    scopeId: string,
    signal: AbortSignal,
  ): Promise<
    MemorySyncResult<{
      revision: number;
      cursor: string;
      documents: MemoryDocument[];
      pendingNotes: MemoryNoteRecord[];
    }>
  > {
    const documents: MemoryDocument[] = [];
    const pendingNotes: MemoryNoteRecord[] = [];
    let pinned: { revision: number; cursor: string } | null = null;
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_PAGES_PER_PASS; page += 1) {
      this.checkAborted(signal);
      const result = await this.options.transport.snapshotPage(
        scopeId,
        pageToken,
        signal,
      );
      if (!result.ok) return result;
      const value = result.value;
      if (
        pinned !== null &&
        (pinned.revision !== value.revision || pinned.cursor !== value.cursor)
      ) {
        this.options.recordProblem?.({
          kind: 'snapshot_inconsistent',
          code: 'pin_moved',
        });
        return {
          ok: false,
          failure: { kind: 'retry', code: 'snapshot_inconsistent' },
        };
      }
      pinned = { revision: value.revision, cursor: value.cursor };
      documents.push(...value.documents);
      pendingNotes.push(...value.pendingNotes);
      pageToken = value.nextPageToken;
      if (pageToken === null) break;
    }
    if (pinned === null || pageToken !== null) {
      return {
        ok: false,
        failure: { kind: 'retry', code: 'snapshot_incomplete' },
      };
    }
    return { ok: true, value: { ...pinned, documents, pendingNotes } };
  }

  private async snapshot(
    scope: MemoryScopeRef,
    scopeId: string,
    signal: AbortSignal,
  ): Promise<MemorySyncFailure | null> {
    const read = await this.readSnapshot(scopeId, signal);
    if (!read.ok) return read.failure;
    const { revision, cursor, documents, pendingNotes } = read.value;
    const pinned = { revision, cursor };
    const dir = this.scopeDir(scope);
    await applyMemoryReplicaSnapshot(
      dir,
      { ...pinned, documents, pendingNotes },
      this.writeOptions(),
    );
    this.options.onScopeChanged?.(scope);
    await this.updateState(dir, { mode: 'syncing' });
    return null;
  }

  private async push(
    fence: ScopeFence,
    onResults?: (results: readonly MemoryNoteOpResult[]) => void,
  ): Promise<MemorySyncFailure | null> {
    const { scope, signal } = fence;
    const dir = this.scopeDir(scope);
    let replayedKept = false;
    for (let push = 0; push < MAX_PUSHES_PER_PASS; push += 1) {
      this.checkAborted(signal);
      const state = await readMemorySyncState(dir);
      if (state === undefined || state === null) return null;
      const gate = this.writeGate(fence, dir, state.binding.scopeId);
      const batch = await takeMemoryPushBatch(
        dir,
        new Set(this.policy?.blockedOriginOrganizationIds ?? []),
        gate.maySend,
      );
      if (gate.refused) throw new MemoryScopeFencedError();
      if (batch.length === 0) break;
      this.ensureFence(fence);
      const result = await this.options.transport.pushNotes(
        state.binding.scopeId,
        { ops: batch.map(({ op }) => op) },
        signal,
      );
      if (!result.ok) return result.failure;
      onResults?.(result.value.results);
      const settled = await settleMemoryPush(
        dir,
        batch,
        result.value.results,
        new Date(this.now()),
        result.value.cursor,
      );
      if (settled.snapshotKeptReplayed > 0) replayedKept = true;
      if (settled.rejectedCode !== null) {
        this.options.recordProblem?.({
          kind: 'push_refused',
          code: settled.rejectedCode,
        });
      }
      if (settled.acknowledged + settled.keptLocal === 0) {
        return { kind: 'retry', code: 'push_unacknowledged' };
      }
    }
    return replayedKept ? this.pull(scope, signal) : null;
  }

  private async refreshScopeStatus(scope: MemoryScopeRef): Promise<void> {
    const dir = this.scopeDir(scope);
    const state = await readMemorySyncState(dir).catch(() => null);
    if (state === undefined || state === null) return;
    const queued = await readQueuedMemoryNoteOps(dir, state.binding).catch(
      () => [],
    );
    this.scopeStatus.set(memoryScopeKey(scope), {
      scope,
      mode: state.mode,
      queuedOps: queued.length,
      localOnlyNotes: state.localOnlyNoteIds.length,
      conflicts: state.conflicts.length,
      lastPulledAt: state.lastPulledAt,
      lastPushedAt: state.lastPushedAt,
      lastError:
        state.lastError === null
          ? null
          : { code: state.lastError.code, at: state.lastError.at },
    });
  }
}
