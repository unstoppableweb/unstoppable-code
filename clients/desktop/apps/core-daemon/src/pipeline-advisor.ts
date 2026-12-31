import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { pipelineExecutionNotFoundError } from '@canopy/core-runtime/node/pipeline';
import { readCodexSpeedRecord } from '@canopy/protocol/codex-speed';
import { isWindowsDeviceName } from '@canopy/core-runtime/node/identifiers';
import { AgentHostRequestRefusedError } from '@canopy/core-runtime/node/agent/host-requests';
import {
  HelperPolicyBlockedError,
  HelperWorkerUnavailableError,
} from '@canopy/core-runtime/node/agent/helpers';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { W5DaemonMetadataBinding } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { StructuredHelperService } from '@canopy/core-runtime/node/agent/helpers';
import {
  PIPELINE_ADVISOR_MODEL_BLOCKED_MESSAGE,
  PIPELINE_ADVISOR_REPORT_SCHEMA,
  PIPELINE_ADVISOR_SYSTEM_PROMPT,
  applyAdvisorFailure,
  applyAdvisorSuccess,
  buildAdvisorPrompt,
  createInitialAdvisorSnapshot,
  isTerminalAdvisorStatus,
  isTerminalPipelineStatus,
  normalizeAdvisorReport,
  resetTerminalAdvisorSnapshotForActivePipeline,
  shouldSkipFinalTurn,
} from '@canopy/execution-engine/node/pipelines/advisor-turn';
import {
  PipelineAdvisorContextTooSmallError,
  buildPipelineAdvisorDigest,
  resolvePipelineAdvisorInputBudget,
} from '@canopy/execution-engine/node/pipelines/advisor-input';
import { loadExecutionState } from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type {
  ExecutionState,
  PipelineAdvisorSnapshot,
  PipelineAdvisorTurnKind,
} from '@canopy/execution-engine/types/pipeline';
import {
  CorePipelineAdvisorSnapshotSchema,
  WORKER_PIPELINE_ADVISOR_INSTRUCTION_DEFINITIONS,
  normalizePipelineAdvisorSnapshot,
  type CorePipelineAdvisorSnapshot,
  type WorkerPipelineAdvisorRunParams,
  type WorkerPipelineAdvisorRunResult,
} from '@canopy/protocol/canopy-core';
import type {
  PreferencesData,
  PreferencesModelFacts,
} from '@canopy/protocol/preferences';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';
import type { PersonalOrgLinkResolver } from './telemetry-sync/data-root-readers';

export const PIPELINE_ADVISOR_ROUTE_UNAVAILABLE_MESSAGE =
  'Workflow Advisor could not run this model in the background. AI Credits, account proxy and model gateway models run only while the app watches the run.';
export const PIPELINE_ADVISOR_TURN_FAILED_MESSAGE =
  'Workflow Advisor could not finish this review.';
export const PIPELINE_ADVISOR_NO_REPORT_MESSAGE =
  'Workflow Advisor did not return a report.';
export const PIPELINE_ADVISOR_SPEED_UNAVAILABLE_MESSAGE =
  'Workflow Advisor could not confirm Ultra fast in the background. Choose Regular or Fast for this workflow, or review it while the app watches the run.';
export const PIPELINE_ADVISOR_PREVIOUS_FAILURE_MESSAGE =
  "Workflow Advisor's previous review did not finish.";
export const PIPELINE_ADVISOR_INTERRUPTED_MESSAGE =
  'Workflow Advisor was interrupted when the background service stopped. Run it again.';
export const PIPELINE_ADVISOR_OWNER_UNAVAILABLE_MESSAGE =
  'Workflow Advisor could not confirm which account this run belongs to. Try again in a moment.';
export const PIPELINE_ADVISOR_OWNER_MISSING_MESSAGE =
  "Workflow Advisor can't tell which account this run belongs to because its project's saved settings are missing or damaged. Trying again won't help.";
export const PIPELINE_ADVISOR_OWNER_UNSUPPORTED_MESSAGE =
  "Workflow Advisor can't review this run because the account saved with it isn't valid. Trying again won't help.";
export const PIPELINE_ADVISOR_OWNER_MISMATCH_MESSAGE =
  'This run belongs to a different account than the one this review was requested for. If its project just moved, try again.';

export const PIPELINE_ADVISOR_FIXED_MESSAGES: ReadonlySet<string> = new Set([
  PIPELINE_ADVISOR_ROUTE_UNAVAILABLE_MESSAGE,
  PIPELINE_ADVISOR_TURN_FAILED_MESSAGE,
  PIPELINE_ADVISOR_NO_REPORT_MESSAGE,
  PIPELINE_ADVISOR_PREVIOUS_FAILURE_MESSAGE,
  PIPELINE_ADVISOR_INTERRUPTED_MESSAGE,
  PIPELINE_ADVISOR_MODEL_BLOCKED_MESSAGE,
  PIPELINE_ADVISOR_SPEED_UNAVAILABLE_MESSAGE,
  PIPELINE_ADVISOR_OWNER_UNAVAILABLE_MESSAGE,
  PIPELINE_ADVISOR_OWNER_MISSING_MESSAGE,
  PIPELINE_ADVISOR_OWNER_UNSUPPORTED_MESSAGE,
  PIPELINE_ADVISOR_OWNER_MISMATCH_MESSAGE,
]);

const OWNER_STOP_MESSAGES: ReadonlySet<string> = new Set([
  PIPELINE_ADVISOR_OWNER_MISSING_MESSAGE,
  PIPELINE_ADVISOR_OWNER_UNSUPPORTED_MESSAGE,
  PIPELINE_ADVISOR_OWNER_MISMATCH_MESSAGE,
]);

const CONTEXT_TOO_SMALL =
  /^Workflow Advisor was skipped: the monitor model's \d{1,3}(?:,\d{3})*-token context window can't fit the run details with room for a reply\. Choose a model with a larger context window\.$/;

export function isPublicAdvisorErrorMessage(message: string): boolean {
  return (
    PIPELINE_ADVISOR_FIXED_MESSAGES.has(message) ||
    CONTEXT_TOO_SMALL.test(message)
  );
}

export function withPublicAdvisorError<
  T extends { readonly lastError?: { readonly message: string } | undefined },
>(snapshot: T): T {
  const lastError = snapshot.lastError;
  if (!lastError || isPublicAdvisorErrorMessage(lastError.message))
    return snapshot;
  return {
    ...snapshot,
    lastError: {
      ...lastError,
      message: PIPELINE_ADVISOR_PREVIOUS_FAILURE_MESSAGE,
    },
  };
}

export const PIPELINE_ADVISOR_CLOSE_GRACE_MS = 2_000;
export const PIPELINE_ADVISOR_TURN_TIMEOUT_MS = 10 * 60_000;
export const PIPELINE_ADVISOR_BACKOFF_MS: readonly number[] = [
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
];
export const PIPELINE_ADVISOR_STATE_POLL_MS = 30_000;
const SNAPSHOT_BYTES = 4 * 1024 * 1024 - 4096;
const FILE_NAME = 'pipeline-advisor.json';
const EXECUTION_ID = /^[A-Za-z0-9_-]+$/;

export type AdvisorWorkspaceOwnerRead =
  | {
      readonly authority: 'ok';
      readonly owner: WorkOwner;
      readonly linkedPersonalCandidate: boolean;
    }
  | { readonly authority: 'missing' | 'unavailable' };

export function createAdvisorWorkspaceOwnerReader(
  records: Pick<W5DaemonMetadataBinding, 'readManifest'>,
  normalizer: Pick<WorkspaceConfigNormalizer, 'normalizeWorkspaceConfig'>,
): (workspaceId: string) => Promise<AdvisorWorkspaceOwnerRead> {
  return async (workspaceId) => {
    const read = await records.readManifest(workspaceId);
    if (read.authority === 'absent') return { authority: 'missing' };
    const { authority, ownerMalformed, config } =
      normalizer.normalizeWorkspaceConfig(read);
    if (authority !== 'ok') return { authority: 'unavailable' };
    if (ownerMalformed) return { authority: 'missing' };
    return {
      authority: 'ok',
      owner: config.owner
        ? { kind: 'organization', organizationId: config.owner.organizationId }
        : { kind: 'personal' },
      linkedPersonalCandidate: config.type === 'single-repo',
    };
  };
}

export interface DaemonPipelineAdvisorOptions {
  readonly dataRoot: string;
  readonly helpers: () =>
    | { readonly service: StructuredHelperService }
    | undefined;
  readonly preferences: () => Promise<PreferencesData | undefined>;
  readonly readWorkspaceOwner?: (
    workspaceId: string,
  ) => Promise<AdvisorWorkspaceOwnerRead>;
  readonly resolvePersonalOrgLink?: PersonalOrgLinkResolver;
  readonly modelFacts?: Pick<
    PreferencesModelFacts,
    'executionHarness' | 'clampThinkingLevel'
  >;
  readonly timing?: {
    readonly backoffMs?: readonly number[];
    readonly statePollMs?: number;
  };
}

interface ActiveTurn {
  snapshot: PipelineAdvisorSnapshot;
  written: string | null;
  started: boolean;
  readonly state: ExecutionState;
  readonly attempt: RunAttempt;
  readonly workOwner: WorkOwner;
  readonly abort: AbortController;
  wake?: () => void;
  wakeRequested: boolean;
  stop?: 'closed' | 'fenced';
  interrupted?: boolean;
  readonly root: string;
  readonly done: Promise<void>;
}

function advisorUnavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'worker.pipeline.advisorUnavailable',
    message,
    retry: { kind: 'never' },
  });
}

function advisorOwnerRefused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    retry: { kind: 'never' },
  });
}

function sameWorkOwner(a: WorkOwner, b: WorkOwner): boolean {
  return a.kind === 'personal'
    ? b.kind === 'personal'
    : b.kind === 'organization' && a.organizationId === b.organizationId;
}

async function executionsRoot(dataRoot: string): Promise<string | null> {
  const canonical = await realpath(dataRoot).catch(() => null);
  if (!canonical) return null;
  const root = path.join(canonical, 'pipeline-executions');
  const info = await lstat(root).catch(() => null);
  return info?.isDirectory() &&
    (await realpath(root).catch(() => null)) === root
    ? root
    : null;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

async function runDirectory(
  root: string,
  executionId: string,
  create: boolean,
): Promise<string> {
  const dir = path.join(root, executionId);
  if (create)
    await mkdir(dir, { recursive: false }).catch((error: unknown) => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
  const info = await lstat(dir);
  if (!info.isDirectory() || (await realpath(dir)) !== dir)
    throw advisorUnavailable('The run folder is not a plain folder.');
  return dir;
}

async function readStoredSnapshot(
  root: string,
  executionId: string,
): Promise<PipelineAdvisorSnapshot | null> {
  const dir = path.join(root, executionId);
  const file = path.join(dir, FILE_NAME);
  try {
    if (
      !(await lstat(dir)).isDirectory() ||
      (await realpath(dir)) !== dir ||
      (await realpath(file)) !== file
    )
      return null;
    const before = await lstat(file);
    if (!before.isFile() || before.size > SNAPSHOT_BYTES) return null;
    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const text = await handle.readFile('utf8');
      if (Buffer.byteLength(text) > SNAPSHOT_BYTES) return null;
      return normalizePipelineAdvisorSnapshot(JSON.parse(text), executionId);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function snapshotText(snapshot: PipelineAdvisorSnapshot): string {
  const normalized = normalizePipelineAdvisorSnapshot(
    snapshot,
    snapshot.executionId,
  );
  if (!normalized)
    throw advisorUnavailable('The advisor snapshot is not valid.');
  const text = JSON.stringify(normalized, null, 2);
  if (Buffer.byteLength(text) > SNAPSHOT_BYTES)
    throw advisorUnavailable('The advisor snapshot is too large.');
  return text;
}

async function storedText(
  root: string,
  executionId: string,
): Promise<string | null> {
  const stored = await readStoredSnapshot(root, executionId);
  return stored ? snapshotText(stored) : null;
}

class AdvisorFencedError extends Error {
  constructor() {
    super('The advisor turn no longer owns this run.');
    this.name = 'AdvisorFencedError';
  }
}

async function writeSnapshot(
  root: string,
  snapshot: PipelineAdvisorSnapshot,
  text: string,
  options: {
    readonly create: boolean;
    readonly authorized: () => Promise<boolean>;
  },
): Promise<void> {
  if (!(await options.authorized())) throw new AdvisorFencedError();
  const dir = await runDirectory(root, snapshot.executionId, options.create);
  const target = path.join(dir, FILE_NAME);
  const temp = path.join(dir, `${FILE_NAME}.${randomUUID()}.tmp`);
  const handle = await open(
    temp,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let moved = false;
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
    await handle.close();
    if (!(await options.authorized())) throw new AdvisorFencedError();
    await rename(temp, target);
    moved = true;
  } finally {
    if (!moved) {
      await handle.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  }
}

function portable(
  snapshot: PipelineAdvisorSnapshot,
): CorePipelineAdvisorSnapshot {
  return CorePipelineAdvisorSnapshotSchema.parse(snapshot);
}

function turnFailure(error: unknown): Error {
  if (error instanceof PipelineAdvisorContextTooSmallError) return error;
  if (error instanceof Error) {
    if (PIPELINE_ADVISOR_FIXED_MESSAGES.has(error.message))
      return new Error(error.message);
    if (error instanceof HelperPolicyBlockedError)
      return new Error(PIPELINE_ADVISOR_MODEL_BLOCKED_MESSAGE);
    if (
      error instanceof AgentHostRequestRefusedError ||
      error instanceof HelperWorkerUnavailableError ||
      (error instanceof CanopyOperationError &&
        (error.payload.kind === 'unavailable' ||
          error.payload.kind === 'capability_unavailable'))
    )
      return new Error(PIPELINE_ADVISOR_ROUTE_UNAVAILABLE_MESSAGE);
  }
  return new Error(PIPELINE_ADVISOR_TURN_FAILED_MESSAGE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface RunAttempt {
  readonly startedAt: string;
  readonly terminal: boolean;
  readonly leaseEpoch: number | undefined;
  readonly paused: boolean;
  readonly pausedAt: string | undefined;
  readonly pausedMs: number;
  readonly executionContext: string;
  readonly projectId: string | undefined;
}

function attemptOf(state: ExecutionState): RunAttempt {
  return {
    startedAt: state.started_at,
    terminal: isTerminalPipelineStatus(state.status),
    leaseEpoch: state.owner_lease_epoch,
    paused: state.status === 'paused',
    pausedAt: state.paused_at,
    pausedMs: state.paused_ms ?? 0,
    executionContext: state.execution_context ?? 'personal',
    projectId: state.project_id,
  };
}

function endedFromPause(attempt: RunAttempt, state: ExecutionState): boolean {
  if (!isTerminalPipelineStatus(state.status) || state.paused_at !== undefined)
    return false;
  const pausedAt = Date.parse(attempt.pausedAt ?? '');
  if (Number.isNaN(pausedAt))
    return (
      state.status === 'cancelled' &&
      (state.paused_ms ?? 0) === attempt.pausedMs
    );
  const completedAt = Date.parse(state.completed_at ?? '');
  return (
    !Number.isNaN(completedAt) &&
    (state.paused_ms ?? 0) ===
      attempt.pausedMs + Math.max(0, completedAt - pausedAt)
  );
}

function attemptChanged(attempt: RunAttempt, state: ExecutionState): boolean {
  return (
    state.started_at !== attempt.startedAt ||
    state.owner_lease_epoch !== attempt.leaseEpoch ||
    (state.execution_context ?? 'personal') !== attempt.executionContext ||
    state.project_id !== attempt.projectId ||
    (attempt.terminal && !isTerminalPipelineStatus(state.status)) ||
    (attempt.paused &&
      (state.status !== 'paused' || state.paused_at !== attempt.pausedAt) &&
      !endedFromPause(attempt, state))
  );
}

export interface DaemonPipelineAdvisor {
  run(
    params: WorkerPipelineAdvisorRunParams,
  ): Promise<WorkerPipelineAdvisorRunResult>;
  close(): Promise<void>;
}

function pause(
  ms: number,
  signal: AbortSignal,
  arm: (wake: () => void) => void,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => done(), ms);
    timer.unref?.();
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
    arm(done);
  });
}

export function createDaemonPipelineAdvisor(
  options: DaemonPipelineAdvisorOptions,
): DaemonPipelineAdvisor {
  const modelFacts =
    options.modelFacts ??
    createDaemonPreferenceModelFacts({ platform: process.platform });
  const active = new Map<string, ActiveTurn>();
  const writes = new Map<string, Promise<void>>();
  let closed = false;
  const backoffMs = options.timing?.backoffMs ?? PIPELINE_ADVISOR_BACKOFF_MS;
  const statePollMs =
    options.timing?.statePollMs ?? PIPELINE_ADVISOR_STATE_POLL_MS;

  const storedState = (
    root: string,
    executionId: string,
  ): Promise<ExecutionState | null> =>
    loadExecutionState(executionId, root)
      .then((state) => (state?.id === executionId ? state : null))
      .catch(() => null);

  const resolveRunWorkOwner = async (
    state: ExecutionState,
  ): Promise<WorkOwner | 'unsupported' | 'missing' | 'unavailable'> => {
    const recorded = parseWorkspaceContext(
      state.execution_context ?? 'personal',
    );
    const workspaceId = state.project_id;
    if (
      !recorded ||
      workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      workspaceId === CODE_REVIEW_CHAT_PROJECT_ID
    )
      return 'unsupported';
    if (
      !workspaceId ||
      isBotProjectId(workspaceId) ||
      workspaceId === PIPELINE_EDITOR_PROJECT_ID ||
      workspaceId === STANDALONE_CHAT_PROJECT_ID
    )
      return { kind: 'personal' };
    const workspace = await options
      .readWorkspaceOwner?.(workspaceId)
      .catch(() => undefined);
    if (!workspace) return 'unavailable';
    if (workspace.authority !== 'ok') return workspace.authority;
    if (workspace.owner.kind === 'organization') {
      const organizationId = normalizeUuid(workspace.owner.organizationId);
      return organizationId === null
        ? 'missing'
        : { kind: 'organization', organizationId };
    }
    if (recorded.kind !== 'organization' || !workspace.linkedPersonalCandidate)
      return { kind: 'personal' };
    const { organizationId } = recorded;
    const link = await options
      .resolvePersonalOrgLink?.(workspaceId, organizationId)
      .catch(() => undefined);
    if (link === 'linked') return { kind: 'organization', organizationId };
    return link === 'unlinked' ? { kind: 'personal' } : 'unavailable';
  };

  const ownerProblem = async (turn: ActiveTurn): Promise<string | null> => {
    const owner = await resolveRunWorkOwner(turn.state);
    if (owner === 'unavailable')
      return PIPELINE_ADVISOR_OWNER_UNAVAILABLE_MESSAGE;
    if (owner === 'missing') return PIPELINE_ADVISOR_OWNER_MISSING_MESSAGE;
    if (owner === 'unsupported')
      return PIPELINE_ADVISOR_OWNER_UNSUPPORTED_MESSAGE;
    return sameWorkOwner(turn.workOwner, owner)
      ? null
      : PIPELINE_ADVISOR_OWNER_MISMATCH_MESSAGE;
  };

  const verifyWorkOwner = async (
    state: ExecutionState,
    requested: WorkOwner,
  ): Promise<WorkOwner> => {
    const owner = await resolveRunWorkOwner(state);
    if (owner === 'unavailable')
      throw advisorUnavailable(PIPELINE_ADVISOR_OWNER_UNAVAILABLE_MESSAGE);
    if (owner === 'missing')
      throw advisorUnavailable(PIPELINE_ADVISOR_OWNER_MISSING_MESSAGE);
    if (owner === 'unsupported')
      throw advisorOwnerRefused(PIPELINE_ADVISOR_OWNER_UNSUPPORTED_MESSAGE);
    if (!sameWorkOwner(requested, owner))
      throw advisorOwnerRefused(PIPELINE_ADVISOR_OWNER_MISMATCH_MESSAGE);
    return owner;
  };

  const authorized = async (turn: ActiveTurn): Promise<boolean> => {
    const state = await storedState(turn.root, turn.state.id);
    if (!state || attemptChanged(turn.attempt, state)) return false;
    const stored = await storedText(turn.root, turn.state.id).catch(
      () => undefined,
    );
    return stored === turn.written;
  };

  const fence = (turn: ActiveTurn): void => {
    turn.stop ??= 'fenced';
    turn.abort.abort();
  };

  const unchangedSince = async (turn: ActiveTurn): Promise<boolean> => {
    if (!(await storedState(turn.root, turn.state.id))) return false;
    const stored = await storedText(turn.root, turn.state.id).catch(
      () => undefined,
    );
    return stored === turn.written;
  };

  const persist = (
    turn: ActiveTurn,
    snapshot: PipelineAdvisorSnapshot,
    check: (turn: ActiveTurn) => Promise<boolean> = authorized,
  ): Promise<void> => {
    const previous = writes.get(snapshot.executionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const text = snapshotText(snapshot);
        await writeSnapshot(turn.root, snapshot, text, {
          create: !turn.started,
          authorized: () => check(turn),
        });
        turn.written = text;
        turn.started = true;
        turn.snapshot = snapshot;
      });
    const tail = next.catch(() => undefined);
    writes.set(snapshot.executionId, tail);
    void tail.then(() => {
      if (writes.get(snapshot.executionId) === tail)
        writes.delete(snapshot.executionId);
    });
    return next;
  };

  const save = async (
    turn: ActiveTurn,
    snapshot: PipelineAdvisorSnapshot,
  ): Promise<void> => {
    if (turn.abort.signal.aborted) return;
    try {
      await persist(turn, snapshot);
    } catch (error) {
      if (error instanceof AdvisorFencedError || errorCode(error) === 'ENOENT')
        fence(turn);
      else throw error;
    }
  };

  async function followUp(
    turn: ActiveTurn,
    next: PipelineAdvisorSnapshot,
  ): Promise<'final' | 'periodic' | null> {
    const state = await storedState(turn.root, turn.state.id);
    if (!state || attemptChanged(turn.attempt, state)) return null;
    if (isTerminalPipelineStatus(state.status))
      return shouldSkipFinalTurn(next, state) ? null : 'final';
    if (next.reports.length === 0) return null;
    const preferences = await options.preferences().catch(() => undefined);
    return preferences?.pipelineAdvisorEnabled === true &&
      preferences.pipelineAdvisorAutomaticRuns !== 'failed'
      ? 'periodic'
      : null;
  }

  async function reviewOnce(
    turn: ActiveTurn,
    requested: PipelineAdvisorTurnKind,
    admitted: PreferencesData,
  ): Promise<'final' | 'periodic' | null> {
    const { root } = turn;
    const { signal } = turn.abort;
    const state = await storedState(root, turn.state.id);
    if (!state || attemptChanged(turn.attempt, state)) {
      fence(turn);
      return null;
    }
    const problem = await ownerProblem(turn);
    const preferences =
      (await options.preferences().catch(() => undefined)) ?? admitted;
    const kind: PipelineAdvisorTurnKind =
      requested !== 'final' && isTerminalPipelineStatus(state.status)
        ? 'final'
        : requested;
    let next: PipelineAdvisorSnapshot;
    try {
      await save(turn, {
        ...turn.snapshot,
        status: 'running',
        nextUpdateAt: undefined,
        lastUpdatedAt: new Date().toISOString(),
      });
      if (signal.aborted) return null;
      if (problem !== null) throw new Error(problem);
      const { snapshot } = turn;
      if (
        snapshot.provider === 'codex' &&
        readCodexSpeedRecord(state.model_config) === 'ultrafast'
      )
        throw new Error(PIPELINE_ADVISOR_SPEED_UNAVAILABLE_MESSAGE);
      const helpers = options.helpers();
      if (!helpers) throw new Error(PIPELINE_ADVISOR_ROUTE_UNAVAILABLE_MESSAGE);
      const buildPrompt = (digest: string): string =>
        buildAdvisorPrompt(kind, {
          executionId: snapshot.executionId,
          pipelineStatus: state.status,
          digest,
        });
      const budget = resolvePipelineAdvisorInputBudget({
        contextWindow: undefined,
        instructions: `${PIPELINE_ADVISOR_SYSTEM_PROMPT}\n${JSON.stringify(
          PIPELINE_ADVISOR_REPORT_SCHEMA,
        )}\n${buildPrompt('')}`,
      });
      const executionDataDir = path.join(root, snapshot.executionId);
      const digest = await buildPipelineAdvisorDigest({
        state,
        executionDataDir,
        digestTokens: budget.digestTokens,
        previousReport: snapshot.latestReport,
      });
      let report: unknown = null;
      await helpers.service.run({
        kind: 'pipeline_advisor',
        runnerKind: 'pipeline_advisor',
        label: 'Workflow Advisor',
        model: snapshot.model,
        thinkingLevel: snapshot.thinkingLevel,
        ...(state.model_config !== undefined && {
          modelConfig: state.model_config,
        }),
        ephemeralSession: true,
        retryMalformedOutput: true,
        ...(state.project_id !== undefined && {
          workspaceId: state.project_id,
        }),
        workOwner: turn.workOwner,
        cwd: executionDataDir,
        systemPrompt: PIPELINE_ADVISOR_SYSTEM_PROMPT,
        userMessage: buildPrompt(digest.text),
        schema: PIPELINE_ADVISOR_REPORT_SCHEMA,
        maxTurns: 2,
        timeoutMs: PIPELINE_ADVISOR_TURN_TIMEOUT_MS,
        localMemoryEnabled: preferences.localMemoryEnabled === true,
        routing: {
          onDeviceOnly: false,
          allowNoNativeAuthFallback: false,
        },
        policyRefusalMessage: PIPELINE_ADVISOR_MODEL_BLOCKED_MESSAGE,
        signal,
        isolated: true,
        isResult: (value): value is Record<string, unknown> => {
          if (!isRecord(value)) return false;
          report = value;
          return true;
        },
      });
      if (signal.aborted) return null;
      if (report === null) throw new Error(PIPELINE_ADVISOR_NO_REPORT_MESSAGE);
      const latest = (await storedState(root, state.id)) ?? state;
      next = applyAdvisorSuccess(
        turn.snapshot,
        normalizeAdvisorReport({
          value: report,
          executionId: snapshot.executionId,
          kind,
          pipelineStatus: latest.status,
          state: latest,
        }),
        '',
        latest,
      );
    } catch (error) {
      if (signal.aborted) return null;
      const failure = turnFailure(error);
      const unrecoverable =
        failure instanceof PipelineAdvisorContextTooSmallError ||
        OWNER_STOP_MESSAGES.has(failure.message);
      next = applyAdvisorFailure(
        turn.snapshot,
        failure,
        kind === 'final' || unrecoverable,
        !unrecoverable ||
          failure.message === PIPELINE_ADVISOR_OWNER_MISMATCH_MESSAGE,
      );
      if (unrecoverable) {
        await save(turn, next).catch(() => undefined);
        return null;
      }
    }
    const follows = kind === 'final' ? null : await followUp(turn, next);
    if (follows === 'final') {
      next = { ...next, status: 'starting', nextUpdateAt: undefined };
    } else if (follows === 'periodic') {
      const delay =
        backoffMs[Math.min(next.backoffIndex, backoffMs.length - 1)] ??
        PIPELINE_ADVISOR_BACKOFF_MS[0];
      next = {
        ...next,
        status: next.status === 'failed' ? 'failed' : 'waiting',
        nextUpdateAt: new Date(Date.now() + delay).toISOString(),
        backoffIndex: next.backoffIndex + 1,
      };
    }
    await save(turn, next).catch(() => undefined);
    return signal.aborted ? null : follows;
  }

  async function waitForNext(
    turn: ActiveTurn,
  ): Promise<'final' | 'periodic' | null> {
    const { signal } = turn.abort;
    const due = Date.parse(turn.snapshot.nextUpdateAt ?? '');
    turn.wakeRequested = false;
    try {
      while (!signal.aborted) {
        const remaining = Number.isNaN(due) ? 0 : due - Date.now();
        if (remaining > 0 && !turn.wakeRequested)
          await pause(Math.min(remaining, statePollMs), signal, (wake) => {
            turn.wake = wake;
          });
        turn.wake = undefined;
        if (signal.aborted) return null;
        const state = await storedState(turn.root, turn.state.id);
        if (!state || attemptChanged(turn.attempt, state)) {
          fence(turn);
          return null;
        }
        if (isTerminalPipelineStatus(state.status))
          return shouldSkipFinalTurn(turn.snapshot, state) ? null : 'final';
        if (turn.wakeRequested || Number.isNaN(due) || Date.now() >= due)
          return 'periodic';
      }
      return null;
    } finally {
      turn.wake = undefined;
    }
  }

  async function monitor(
    turn: ActiveTurn,
    kind: PipelineAdvisorTurnKind,
    preferences: PreferencesData,
  ): Promise<void> {
    const check = setInterval(() => {
      void storedState(turn.root, turn.state.id).then((state) => {
        if (state && !attemptChanged(turn.attempt, state)) return;
        clearInterval(check);
        fence(turn);
        if (state) void release(turn);
      });
    }, statePollMs);
    check.unref?.();
    try {
      let next: PipelineAdvisorTurnKind | null = kind;
      while (next !== null && !turn.abort.signal.aborted) {
        const follows = await reviewOnce(turn, next, preferences);
        next = follows === 'periodic' ? await waitForNext(turn) : follows;
      }
    } finally {
      clearInterval(check);
      if (turn.stop === 'closed') await interrupt(turn);
      else if (turn.stop === 'fenced') await release(turn);
    }
  }

  async function release(turn: ActiveTurn): Promise<void> {
    const busy =
      turn.snapshot.status === 'starting' || turn.snapshot.status === 'running';
    if (
      turn.interrupted ||
      !turn.started ||
      (!busy && turn.snapshot.nextUpdateAt === undefined)
    )
      return;
    turn.interrupted = true;
    await releaseUnchecked(turn, busy);
  }

  async function releaseUnchecked(
    turn: ActiveTurn,
    busy: boolean,
  ): Promise<void> {
    await persist(
      turn,
      {
        ...turn.snapshot,
        status: busy ? 'waiting' : turn.snapshot.status,
        nextUpdateAt: undefined,
        lastUpdatedAt: new Date().toISOString(),
      },
      unchangedSince,
    ).catch(() => undefined);
  }

  async function interrupt(turn: ActiveTurn): Promise<void> {
    const busy =
      turn.snapshot.status === 'starting' || turn.snapshot.status === 'running';
    if (
      turn.interrupted ||
      !turn.started ||
      (!busy && turn.snapshot.nextUpdateAt === undefined)
    )
      return;
    turn.interrupted = true;
    const state = await storedState(turn.root, turn.state.id);
    if (!state) return;
    if (attemptChanged(turn.attempt, state)) {
      await releaseUnchecked(turn, busy);
      return;
    }
    await persist(
      turn,
      busy
        ? applyAdvisorFailure(
            turn.snapshot,
            new Error(PIPELINE_ADVISOR_INTERRUPTED_MESSAGE),
            isTerminalPipelineStatus(state.status),
          )
        : {
            ...turn.snapshot,
            nextUpdateAt: undefined,
            lastUpdatedAt: new Date().toISOString(),
          },
    ).catch(() => undefined);
  }

  async function prepare(
    root: string,
    state: ExecutionState,
    preferences: PreferencesData,
  ): Promise<{
    readonly snapshot: PipelineAdvisorSnapshot;
    readonly stored: string | null;
  }> {
    const existing = await readStoredSnapshot(root, state.id);
    if (existing) {
      const stored = snapshotText(existing);
      const located = withPublicAdvisorError({
        ...existing,
        executionDataDir: path.join(root, state.id),
        stateFilePath: path.join(root, `${state.id}.json`),
      });
      return {
        stored,
        snapshot:
          isTerminalAdvisorStatus(existing.status) &&
          !isTerminalPipelineStatus(state.status)
            ? resetTerminalAdvisorSnapshotForActivePipeline(
                located,
                state.started_at,
              )
            : {
                ...located,
                pipelineStartedAt:
                  existing.pipelineStartedAt ?? state.started_at,
              },
      };
    }
    const model = preferences.pipelineAdvisorModel;
    const harness = modelFacts.executionHarness(model);
    if (harness !== 'claude' && harness !== 'codex')
      throw advisorUnavailable(
        `Configured Workflow Advisor model has no execution harness: ${model}`,
      );
    return {
      stored: null,
      snapshot: {
        ...createInitialAdvisorSnapshot(root, state.id, state.started_at),
        provider: harness,
        model,
        thinkingLevel: modelFacts.clampThinkingLevel(
          preferences.pipelineAdvisorThinkingLevel,
          model,
        ),
      },
    };
  }

  const stopping = (): CanopyOperationError =>
    advisorUnavailable('The background service is stopping.');

  const join = (turn: ActiveTurn): WorkerPipelineAdvisorRunResult => {
    const wake = turn.wake;
    if (!wake || turn.abort.signal.aborted)
      return { snapshot: portable(turn.snapshot), started: false };
    turn.wakeRequested = true;
    wake();
    return {
      snapshot: portable({
        ...turn.snapshot,
        status: 'starting',
        nextUpdateAt: undefined,
      }),
      started: true,
    };
  };

  const joinAs = (
    turn: ActiveTurn,
    owner: WorkOwner,
  ): WorkerPipelineAdvisorRunResult => {
    if (!sameWorkOwner(turn.workOwner, owner))
      throw advisorOwnerRefused(PIPELINE_ADVISOR_OWNER_MISMATCH_MESSAGE);
    return join(turn);
  };

  return {
    async run({ executionId, workOwner }) {
      if (closed) throw stopping();
      if (!EXECUTION_ID.test(executionId) || isWindowsDeviceName(executionId))
        throw pipelineExecutionNotFoundError();
      const root = await executionsRoot(options.dataRoot);
      if (!root) throw pipelineExecutionNotFoundError();
      const state = await storedState(root, executionId);
      if (!state) throw pipelineExecutionNotFoundError();
      const verifiedOwner = await verifyWorkOwner(state, workOwner);
      if (closed) throw stopping();
      const running = active.get(executionId);
      if (running) return joinAs(running, verifiedOwner);
      const preferences = await options.preferences();
      if (!preferences)
        throw advisorUnavailable('Workflow Advisor settings are unavailable.');
      const prepared = await prepare(root, state, preferences);
      let { snapshot } = prepared;
      const kind: PipelineAdvisorTurnKind = isTerminalPipelineStatus(
        state.status,
      )
        ? 'final'
        : snapshot.reports.length === 0
          ? 'initial'
          : 'periodic';
      if (kind === 'final' && shouldSkipFinalTurn(snapshot, state))
        return { snapshot: portable(snapshot), started: false };
      if (closed) throw stopping();
      const winner = active.get(executionId);
      if (winner) return joinAs(winner, verifiedOwner);
      snapshot = {
        ...snapshot,
        status: 'starting',
        nextUpdateAt: undefined,
        lastUpdatedAt: new Date().toISOString(),
      };
      let finish: () => void = () => undefined;
      const turn: ActiveTurn = {
        root,
        snapshot,
        written: prepared.stored,
        started: false,
        wakeRequested: false,
        state,
        attempt: attemptOf(state),
        workOwner: verifiedOwner,
        abort: new AbortController(),
        done: new Promise<void>((resolve) => {
          finish = resolve;
        }),
      };
      active.set(executionId, turn);
      try {
        await persist(turn, snapshot);
      } catch (error) {
        active.delete(executionId);
        finish();
        if (error instanceof AdvisorFencedError)
          throw advisorUnavailable(
            'The run changed while Workflow Advisor was starting. Try again.',
          );
        throw error instanceof CanopyOperationError
          ? error
          : advisorUnavailable('Workflow Advisor could not save its state.');
      }
      void monitor(turn, kind, preferences).finally(() => {
        if (active.get(executionId) === turn) active.delete(executionId);
        finish();
      });
      return { snapshot: portable(snapshot), started: true };
    },

    async close() {
      closed = true;
      const turns = [...active.values()];
      for (const turn of turns) {
        turn.stop ??= 'closed';
        turn.abort.abort();
      }
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(turns.map((turn) => turn.done)),
        new Promise<void>((resolve) => {
          grace = setTimeout(resolve, PIPELINE_ADVISOR_CLOSE_GRACE_MS);
          grace.unref?.();
        }),
      ]);
      clearTimeout(grace);
      await Promise.all(
        turns
          .filter((turn) => turn.stop === 'closed')
          .map((turn) => interrupt(turn)),
      );
      await Promise.all([...writes.values()]);
    },
  };
}

export const DAEMON_PIPELINE_ADVISOR_DEFINITIONS =
  WORKER_PIPELINE_ADVISOR_INSTRUCTION_DEFINITIONS;
