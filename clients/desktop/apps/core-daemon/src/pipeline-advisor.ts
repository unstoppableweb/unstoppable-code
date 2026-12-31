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

/*
 * Workflow Advisor's on-demand turn on core-daemon (CAN-9910 run-advisor S1).
 * The daemon owns and writes the run's `pipeline-advisor.json`: it loads the
 * stored run, writes `starting`, then `running`, then the report or the
 * failure. The turn runs on the daemon's structured helper host. Its route
 * comes over the owner channel, which answers proxy, gateway and AI Credits
 * routes `unavailable` (CAN-9909 QR-4), so no account credential reaches
 * the helper run. Such a turn ends `failed` with ROUTE_UNAVAILABLE_MESSAGE.
 *
 * Live runs' watchers stay in Electron main until the watcher handover (S2).
 * Main keeps a manual turn for a run it watches; every other run's turn
 * comes here. As main's one-shot turn did, a turn on a run still going keeps
 * monitoring it with periodic reviews (unless automatic reviews cover failed
 * runs only) and ends with its final review.
 *
 * Write authority is fenced to the run attempt the turn was admitted for:
 * every write, `starting` included, first checks that the stored run is
 * still that attempt (same start, owner lease and, for a paused run, the
 * same pause) and that the snapshot on disk is still the one this turn last
 * wrote, then checks both again just before its atomic rename. A retry,
 * resume or a write by main's watcher fences the turn, also while a review
 * runs. A turn fenced by a retry or resume releases the run: once, and only
 * while the stored snapshot is still its own, it clears a busy or scheduled
 * state, so no view waits on a review nobody runs. A cancel straight from a
 * pause is the same attempt and gets its final review. A run whose state or
 * folder was removed (worktree cleanup) is never written or recreated.
 */

/*
 * The advisor failure text core-daemon passes on (CAN-9910 run-advisor S1).
 * Electron main's watcher may store a provider's own error text in a run's
 * `pipeline-advisor.json`, which can quote a request, a host path or a
 * credential-bearing URL. Every snapshot the daemon returns or rewrites
 * carries one of these fixed messages instead: the daemon's turn and its
 * reads (`core.pipeline.execution.advisor.get` and `.list`) alike.
 */

/** A turn on a model route only the app can run (CAN-9909 QR-4). */
export const PIPELINE_ADVISOR_ROUTE_UNAVAILABLE_MESSAGE =
  'Workflow Advisor could not run this model in the background. AI Credits, account proxy and model gateway models run only while the app watches the run.';
/** The provider failed: no provider or error text is kept. */
export const PIPELINE_ADVISOR_TURN_FAILED_MESSAGE =
  'Workflow Advisor could not finish this review.';
/** The model's answer was not a report. */
export const PIPELINE_ADVISOR_NO_REPORT_MESSAGE =
  'Workflow Advisor did not return a report.';
/** The run asks for Ultra fast, which only the app can confirm. */
export const PIPELINE_ADVISOR_SPEED_UNAVAILABLE_MESSAGE =
  'Workflow Advisor could not confirm Ultra fast in the background. Choose Regular or Fast for this workflow, or review it while the app watches the run.';
/** The previous review failed; its stored text is not shown again. */
export const PIPELINE_ADVISOR_PREVIOUS_FAILURE_MESSAGE =
  "Workflow Advisor's previous review did not finish.";
/** The daemon stopped during the turn; the turn can be run again. */
export const PIPELINE_ADVISOR_INTERRUPTED_MESSAGE =
  'Workflow Advisor was interrupted when the background service stopped. Run it again.';

/** The fixed messages passed on as they are; any other text is replaced. */
export const PIPELINE_ADVISOR_FIXED_MESSAGES: ReadonlySet<string> = new Set([
  PIPELINE_ADVISOR_ROUTE_UNAVAILABLE_MESSAGE,
  PIPELINE_ADVISOR_TURN_FAILED_MESSAGE,
  PIPELINE_ADVISOR_NO_REPORT_MESSAGE,
  PIPELINE_ADVISOR_PREVIOUS_FAILURE_MESSAGE,
  PIPELINE_ADVISOR_INTERRUPTED_MESSAGE,
  PIPELINE_ADVISOR_MODEL_BLOCKED_MESSAGE,
  PIPELINE_ADVISOR_SPEED_UNAVAILABLE_MESSAGE,
]);

/** The context-window refusal, which names only a token count. */
const CONTEXT_TOO_SMALL =
  /^Workflow Advisor was skipped: the monitor model's \d{1,3}(?:,\d{3})*-token context window can't fit the run details with room for a reply\. Choose a model with a larger context window\.$/;

/** Whether a stored failure text may cross the daemon boundary as it is. */
export function isPublicAdvisorErrorMessage(message: string): boolean {
  return (
    PIPELINE_ADVISOR_FIXED_MESSAGES.has(message) ||
    CONTEXT_TOO_SMALL.test(message)
  );
}

/**
 * The snapshot with its stored failure text replaced by a fixed message
 * unless it is already one; everything else is unchanged.
 */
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

/** How long shutdown waits for aborted turns before recording them itself. */
export const PIPELINE_ADVISOR_CLOSE_GRACE_MS = 2_000;
/** A turn ends within this, whatever the provider does. */
export const PIPELINE_ADVISOR_TURN_TIMEOUT_MS = 10 * 60_000;
/** Periodic reviews back off as main's watcher does. */
export const PIPELINE_ADVISOR_BACKOFF_MS: readonly number[] = [
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
];
/** While waiting for the next review, how often the run is checked. */
export const PIPELINE_ADVISOR_STATE_POLL_MS = 30_000;
/** The snapshot file never grows past this, as its reader bounds it. */
const SNAPSHOT_BYTES = 4 * 1024 * 1024 - 4096;
const FILE_NAME = 'pipeline-advisor.json';
const EXECUTION_ID = /^[A-Za-z0-9_-]+$/;

export interface DaemonPipelineAdvisorOptions {
  /** The daemon's canonical data root. */
  readonly dataRoot: string;
  /**
   * The daemon's helper host, read at each turn. Production composes it
   * wherever the operation ledger is (`composeDaemonHelperRequests`), with
   * or without the agent host; absent, a turn fails on the route message.
   */
  readonly helpers: () =>
    | { readonly service: StructuredHelperService }
    | undefined;
  /** The daemon's typed preferences; absent where none are composed. */
  readonly preferences: () => Promise<PreferencesData | undefined>;
  /**
   * The daemon's own model facts (its package pins): the daemon process
   * hydrates no model catalog, so harness and thinking levels come from here.
   */
  readonly modelFacts?: Pick<
    PreferencesModelFacts,
    'executionHarness' | 'clampThinkingLevel'
  >;
  /** Tests only: the periodic backoff and the state check while waiting. */
  readonly timing?: {
    readonly backoffMs?: readonly number[];
    readonly statePollMs?: number;
  };
}

interface ActiveTurn {
  /** The snapshot as last written. */
  snapshot: PipelineAdvisorSnapshot;
  /**
   * The normalized text this turn last wrote, or that was stored when it
   * was admitted (null: none). Any other stored text means another writer.
   */
  written: string | null;
  /** The turn has written its snapshot once (its run folder exists). */
  started: boolean;
  /** The stored run when the turn was admitted. */
  readonly state: ExecutionState;
  readonly attempt: RunAttempt;
  readonly workOwner: WorkOwner;
  readonly abort: AbortController;
  /** Set while waiting for the next periodic review: ends the wait. */
  wake?: () => void;
  /** A request asked for the next review now. */
  wakeRequested: boolean;
  /** Why the turn stopped early: the daemon closed, or the run moved on. */
  stop?: 'closed' | 'fenced';
  /** The interruption was recorded. */
  interrupted?: boolean;
  /** The confined executions directory the turn writes in. */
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

/** The confined `pipeline-executions` directory, or null. */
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

/**
 * The run's own data directory; never a link. Only a turn's first write
 * creates it: a later write to a folder cleanup removed fails instead.
 */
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

/** Reads the stored snapshot, refusing links and oversized files. */
async function readStoredSnapshot(
  root: string,
  executionId: string,
): Promise<PipelineAdvisorSnapshot | null> {
  const dir = path.join(root, executionId);
  const file = path.join(dir, FILE_NAME);
  try {
    // The run folder itself is never a link or junction.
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

/** The snapshot's stored text: normalized, as both hosts write it. */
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

/** The stored snapshot's text as {@link snapshotText} gives it, or null. */
async function storedText(
  root: string,
  executionId: string,
): Promise<string | null> {
  const stored = await readStoredSnapshot(root, executionId);
  return stored ? snapshotText(stored) : null;
}

/** The write lost its authority: the run moved on or another host wrote. */
class AdvisorFencedError extends Error {
  constructor() {
    super('The advisor turn no longer owns this run.');
    this.name = 'AdvisorFencedError';
  }
}

/**
 * Atomically replaces the run's snapshot inside the confined run folder.
 * `authorized` runs before the temp file is created and again right before
 * the rename; a false answer abandons the write.
 */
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

/** The portable projection the protocol returns: no host paths. */
function portable(
  snapshot: PipelineAdvisorSnapshot,
): CorePipelineAdvisorSnapshot {
  return CorePipelineAdvisorSnapshotSchema.parse(snapshot);
}

/** Maps a helper failure to a fixed message: no route or provider text. */
function turnFailure(error: unknown): Error {
  if (error instanceof PipelineAdvisorContextTooSmallError) return error;
  if (error instanceof Error) {
    // This module's own fixed messages.
    if (PIPELINE_ADVISOR_FIXED_MESSAGES.has(error.message))
      return new Error(error.message);
    if (error instanceof HelperPolicyBlockedError)
      return new Error(PIPELINE_ADVISOR_MODEL_BLOCKED_MESSAGE);
    // The owner keeps proxy, gateway and AI Credits routes (CAN-9909 QR-4),
    // and any other owner refusal, to itself.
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

/**
 * The run attempt a turn reviews, from durable fields of the stored run: a
 * retry restarts `started_at`, a new owner takes another lease epoch, and a
 * resume (or any end) of a paused run closes its pause window.
 */
interface RunAttempt {
  readonly startedAt: string;
  readonly terminal: boolean;
  readonly leaseEpoch: number | undefined;
  /** The run was paused when the turn was admitted, in this pause. */
  readonly paused: boolean;
  readonly pausedAt: string | undefined;
  /** The run's banked pause time when the turn was admitted. */
  readonly pausedMs: number;
}

function attemptOf(state: ExecutionState): RunAttempt {
  return {
    startedAt: state.started_at,
    terminal: isTerminalPipelineStatus(state.status),
    leaseEpoch: state.owner_lease_epoch,
    paused: state.status === 'paused',
    pausedAt: state.paused_at,
    pausedMs: state.paused_ms ?? 0,
  };
}

/**
 * Whether a run admitted while paused ended straight from that pause (a
 * cancel): an end closes the pause window at `completed_at`, banking all of
 * it, while a resume closes it earlier, before the run works again. Such a
 * run is still the turn's attempt and gets its final review.
 */
function endedFromPause(attempt: RunAttempt, state: ExecutionState): boolean {
  if (!isTerminalPipelineStatus(state.status) || state.paused_at !== undefined)
    return false;
  const pausedAt = Date.parse(attempt.pausedAt ?? '');
  // An older run saved its pause without `paused_at`, so neither a cancel
  // nor a resume banks it. Only a cancel ends a run straight from its
  // pause, so only a cancel with the pause clock unchanged counts; a resume
  // that ends any other way stays fenced, however quickly it ends.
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

/** Whether the stored run is no longer the attempt the turn reviews. */
function attemptChanged(attempt: RunAttempt, state: ExecutionState): boolean {
  return (
    state.started_at !== attempt.startedAt ||
    state.owner_lease_epoch !== attempt.leaseEpoch ||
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
  /** Aborts every turn, records each as interrupted, and waits for the writes. */
  close(): Promise<void>;
}

/** Waits `ms`, or less once the signal aborts or the armed wake is called. */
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
  // One write at a time per run, in order.
  const writes = new Map<string, Promise<void>>();
  let closed = false;
  const backoffMs = options.timing?.backoffMs ?? PIPELINE_ADVISOR_BACKOFF_MS;
  const statePollMs =
    options.timing?.statePollMs ?? PIPELINE_ADVISOR_STATE_POLL_MS;

  /** The stored run; null once it is removed or unreadable. */
  const storedState = (
    root: string,
    executionId: string,
  ): Promise<ExecutionState | null> =>
    loadExecutionState(executionId, root)
      .then((state) => (state?.id === executionId ? state : null))
      .catch(() => null);

  /**
   * Whether the turn may still write: its run still exists, is the attempt
   * it was admitted for, and the stored snapshot is the one it last wrote,
   * so no other host wrote since.
   */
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

  /** Writes the turn's snapshot under its fence, in order per run. */
  /**
   * The release of a fenced turn: no other host wrote since this turn's
   * last write, and the run still exists. The run attempt may have moved on.
   */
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

  /**
   * A turn's write. A fenced write, or one into a run folder cleanup
   * removed, stops the turn: it never writes for that run again.
   */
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

  /**
   * What follows a non-final review, decided before its result is written
   * so the stored snapshot never reads settled while a review is still due:
   * the final review once the run ended, else periodic reviews while
   * automatic reviews cover every run, as main's one-shot turn did.
   */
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

  /** One review. Answers which review follows it, if any. */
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
    const preferences =
      (await options.preferences().catch(() => undefined)) ?? admitted;
    // A run that ended since the request gets its final review.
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
      const { snapshot } = turn;
      // Ultra fast is admitted only against the app's model catalog.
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
      // The route is resolved inside the helper host and the daemon hydrates
      // no model catalog, so the digest is cut to the input's conservative
      // fallback window: smaller, never too large for the route.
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
        // The run's speed, as main's advisor turn applied it.
        ...(state.model_config !== undefined && {
          modelConfig: state.model_config,
        }),
        // As main's advisor turn: no saved Claude session, and a retry
        // starts a new one with the whole bounded digest.
        ephemeralSession: true,
        // As main's advisor turn: a Codex answer that is not a schema-valid
        // JSON report is asked for again on a new thread.
        retryMalformedOutput: true,
        ...(state.project_id !== undefined && {
          workspaceId: state.project_id,
        }),
        // The run's own owner, never live navigation: policy and route both
        // bind to it.
        workOwner: turn.workOwner,
        cwd: executionDataDir,
        systemPrompt: PIPELINE_ADVISOR_SYSTEM_PROMPT,
        userMessage: buildPrompt(digest.text),
        schema: PIPELINE_ADVISOR_REPORT_SCHEMA,
        maxTurns: 2,
        timeoutMs: PIPELINE_ADVISOR_TURN_TIMEOUT_MS,
        localMemoryEnabled: preferences.localMemoryEnabled === true,
        // Unattended: never spends AI Credits on its own.
        routing: {
          onDeviceOnly: false,
          allowNoNativeAuthFallback: false,
        },
        policyRefusalMessage: PIPELINE_ADVISOR_MODEL_BLOCKED_MESSAGE,
        signal,
        // The digest is workflow output: no settings, plugin, MCP or tool.
        isolated: true,
        isResult: (value): value is Record<string, unknown> => {
          if (!isRecord(value)) return false;
          report = value;
          return true;
        },
      });
      if (signal.aborted) return null;
      if (report === null) throw new Error(PIPELINE_ADVISOR_NO_REPORT_MESSAGE);
      // A removed run fails the write below; its report is never stored.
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
        failure instanceof PipelineAdvisorContextTooSmallError;
      next = applyAdvisorFailure(
        turn.snapshot,
        failure,
        kind === 'final' || unrecoverable,
        !unrecoverable,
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

  /**
   * Waits for the next periodic review, checking the run meanwhile: one that
   * ended gets its final review now, and one that moved on (retry, resume,
   * removal) fences the turn. A request for a review runs it now.
   */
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

  /** The turn's reviews: the requested one, then any that follow it. */
  async function monitor(
    turn: ActiveTurn,
    kind: PipelineAdvisorTurnKind,
    preferences: PreferencesData,
  ): Promise<void> {
    // A retry, resume or removal fences the turn while a review runs too,
    // not only once the review ends, and a moved-on run is released at once:
    // never after a provider that may not see the abort.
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

  /**
   * A fenced turn hands the run on without a busy or scheduled snapshot,
   * so no view waits on a review nobody runs. Written once, and only while
   * the stored snapshot is still this turn's own: a write by main's watcher
   * (or any other host) wins, and a removed run is never recreated.
   */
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

  /** {@link release}'s write, once its caller has claimed the turn's end. */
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

  /**
   * A stopping daemon leaves no busy or scheduled snapshot behind: a busy
   * one reads as interrupted and can run again, a scheduled one loses its
   * next review time. Written once, under the turn's fence.
   */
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
    // The run moved on while the daemon stopped: released, not interrupted.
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

  /** The turn's starting snapshot, and the stored text it was built from. */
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
      // Stored paths are re-derived here: they never select files.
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

  /**
   * A request for a run whose turn is active joins it; one waiting for its
   * next periodic review runs that review now.
   */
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

  return {
    async run({ executionId, workOwner }) {
      if (closed) throw stopping();
      if (!EXECUTION_ID.test(executionId) || isWindowsDeviceName(executionId))
        throw pipelineExecutionNotFoundError();
      const running = active.get(executionId);
      if (running) return join(running);
      const root = await executionsRoot(options.dataRoot);
      if (!root) throw pipelineExecutionNotFoundError();
      const state = await storedState(root, executionId);
      if (!state) throw pipelineExecutionNotFoundError();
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
      // Rechecked after every wait: a closing daemon admits no turn, and a
      // turn that started while this request loaded wins.
      if (closed) throw stopping();
      const winner = active.get(executionId);
      if (winner) return join(winner);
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
        workOwner,
        abort: new AbortController(),
        done: new Promise<void>((resolve) => {
          finish = resolve;
        }),
      };
      active.set(executionId, turn);
      try {
        // Fenced as every write: the run must still be the admitted attempt
        // and its snapshot the one read above.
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
      // A turn waiting on its owner (a policy or route answer) may not see
      // the abort: shutdown never waits on it past a short grace.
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

/** The instruction this advisor serves on the daemon's pipelines module. */
export const DAEMON_PIPELINE_ADVISOR_DEFINITIONS =
  WORKER_PIPELINE_ADVISOR_INSTRUCTION_DEFINITIONS;
