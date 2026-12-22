import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  IPC_CHANNELS,
  type TrackedPlanData,
} from '@canopy/desktop-shared/types';
import {
  checkPlanFileOnDaemon,
  watchPlanFileOnDaemon,
} from './daemon-plan-read-route';
import { isMissingFileError } from './fs-utils';
import { logMainProcessError } from './main-process-logging';
import { getPlanExplorePlanFilePath, getPlanExploreScopeDir } from './paths';
import { getTrackedPlan, updateTrackedPlan } from './plan-persistence';
import { hasTrackedPlanStorage } from './tracked-plan-scope';
import { sendToWindow, type SendableBrowserWindow } from './window-send';

/** The real worktree scope that owns tracked plans and their plan files. */
export interface PlanFileScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

/** One tracked plan's materialized file, identified by its owning scope. */
export interface PlanFileRef extends PlanFileScope {
  readonly planId: string;
}

export type PlanFileWindowGetter = () => SendableBrowserWindow | null;

export interface MaterializePlanFileOptions {
  /**
   * Apply an edited working copy as a new plan revision before returning, when
   * no turn is running in the plan's scope. `false` never creates a revision.
   */
  readonly flush: boolean;
  /**
   * Checked right before plan.md is written or an edit is saved, after any
   * wait: a paired computer's build stops once it is unpaired (CAN-9406).
   */
  readonly canWrite?: () => boolean;
  /** Null instead of the saved plan when plan.md holds an unsaved edit. */
  readonly skipEdited?: boolean;
  /** Null, writing nothing, unless the latest revision is this (CAN-9449). */
  readonly revisionNumber?: number;
}

export interface MaterializedPlanFile {
  readonly filePath: string;
  readonly title: string;
  readonly latestRevisionNumber: number;
}

/** A running chat turn's exposure of its scope's plan files. */
export interface PlanTurnLease {
  /** End the turn. Idempotent; a no-op once a newer turn with the same key began. */
  end(): void;
}

/** Plan ids are path segments; mirrors `validateId`. */
const PLAN_ID_SEGMENT_RE = /^[a-z0-9][a-z0-9-]*$/;

const NOOP_LEASE: PlanTurnLease = { end: () => undefined };

/** An edit left in the working copy because a turn runs in its scope. */
const PARKED = Symbol('parked');

interface PlanFileState {
  readonly ref: PlanFileRef;
  readonly scopeKey: string;
  /**
   * Hash of the content last known to be in sync between `plan.md` and the
   * tracked plan (written or applied here). Null until known, e.g. after a
   * restart.
   */
  baselineHash: string | null;
  /** Pending debounced refresh, if any. */
  debounce: ReturnType<typeof setTimeout> | null;
  /** Visibility owners (`${sender.id}:${consumerId}`) currently showing the plan. */
  readonly visibilityOwners: Set<string>;
  stopWatching?: () => void;
}

interface TurnLeaseRecord {
  readonly turnKey: string;
  readonly scope: PlanFileScope;
  readonly scopeKey: string;
  live: boolean;
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function planFileKey(ref: PlanFileRef): string {
  return JSON.stringify([ref.projectId, ref.worktreeId, ref.planId]);
}

function planScopeKey(scope: PlanFileScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId]);
}

/** Lease key for one chat's turns, in the chat's own (possibly sentinel) scope. */
export function planChatTurnKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return JSON.stringify([projectId, worktreeId, chatId]);
}

/**
 * Real scope whose plan files a chat turn exposes: the chat's own worktree.
 * Null for scopes without tracked plans (Cowork, assistant and app-managed
 * sentinels, legacy plan chats, the shared-container viewer).
 */
export function resolvePlanTurnScope(
  projectId: string,
  worktreeId: string,
): PlanFileScope | null {
  return hasTrackedPlanStorage(projectId) ? { projectId, worktreeId } : null;
}

/** The plan file path, or null for scopes without plans and invalid ids. */
function resolvePlanFilePath(ref: PlanFileRef): string | null {
  if (!hasTrackedPlanStorage(ref.projectId)) {
    return null;
  }
  try {
    return getPlanExplorePlanFilePath(
      ref.projectId,
      ref.worktreeId,
      ref.planId,
    );
  } catch {
    return null;
  }
}

/**
 * A plan file that exists but could not be read (permissions, I/O). Its bytes
 * are unknown, so nothing may overwrite it or turn it into a revision.
 */
class PlanFileReadError extends Error {
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
  declare readonly cause: unknown;

  constructor(filePath: string, cause: unknown) {
    super(`Could not read the plan file at ${filePath}`);
    this.name = 'PlanFileReadError';
    this.cause = cause;
  }
}

/**
 * The working copy's text, or null when it does not exist yet (`ENOENT`).
 * Every other read failure throws {@link PlanFileReadError}.
 */
async function readPlanFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw new PlanFileReadError(filePath, error);
  }
}

/** Plan ids with a directory under the scope's plan-file root. */
async function listScopePlanIds(scope: PlanFileScope): Promise<string[]> {
  let scopeDir: string;
  try {
    scopeDir = getPlanExploreScopeDir(scope.projectId, scope.worktreeId);
  } catch {
    return [];
  }
  try {
    const names = await readdir(scopeDir);
    return names.filter((name) => PLAN_ID_SEGMENT_RE.test(name));
  } catch {
    return [];
  }
}

/**
 * Whether `fileText` is an edit that has not reached the tracked plan yet.
 * A file equal to the latest content is in sync; with a known baseline, any
 * other difference from what was last written or applied is an edit. After a
 * restart the baseline is unknown, so a file equal to a stored revision is a
 * stale working copy rather than an edit (an unapplied revert to an older
 * revision's exact bytes is therefore treated as stale).
 */
function isEditedWorkingCopy(
  baselineHash: string | null,
  plan: TrackedPlanData,
  fileText: string | null,
): fileText is string {
  if (fileText === null || fileText === plan.content) {
    return false;
  }
  if (baselineHash !== null) {
    return hash(fileText) !== baselineHash;
  }
  return !plan.revisions.some((revision) => revision.content === fileText);
}

function describePlanFile(
  filePath: string,
  plan: TrackedPlanData,
): MaterializedPlanFile {
  return {
    filePath,
    title: plan.title,
    latestRevisionNumber: plan.latestRevisionNumber,
  };
}

/**
 * Keeps each tracked plan's materialized `plan.md` working copy
 * (`worktree-data/<worktreeId>/plan-explore/<planId>/plan.md`) and the tracked
 * plan in step, by checksum comparison (no `fs.watch`). An edited working copy
 * reaches the plan through one {@link updateTrackedPlan} (revision snapshot,
 * stale diagrams, anchor re-evaluation) with `lastEditSource: 'agent'`, and
 * the renderer hears about it through `trackedPlansUpdated`.
 *
 * Everything is keyed by the owning `(projectId, worktreeId, planId)`; no path
 * here reads the plan-explore registry.
 *
 * - Turn exposure is per scope: while any {@link PlanTurnLease} in a scope is
 *   live, checks and flushes for its plans park (no timer is armed), and the
 *   last lease to end checks every known plan file in the scope.
 * - Materialization and applying are serialized per plan and never overwrite
 *   an edited working copy.
 * - A working copy that exists but cannot be read (anything but `ENOENT`) is
 *   left alone: nothing is written over it and no revision is created from
 *   it. Materialization resolves null and logs; background checks and
 *   refreshes log.
 * - Visibility owners keep one shared slow poll running for the plans they
 *   show.
 *
 * The daemon decides whether to park, debounce or apply each sample. A
 * turn starts synchronously before enqueue. Invalidate in-flight samples on
 * both acquisition and final release, even if an entire turn fits inside a
 * single read or round trip. The final validity check and revision request
 * share a synchronous step under the per-plan lock.
 *
 * Loop safety: every write or apply records the content's hash as the
 * baseline, so a later check of the same bytes is a no-op.
 */
export class PlanFileSyncService {
  private getWindow: PlanFileWindowGetter;
  private readonly states = new Map<string, PlanFileState>();
  private readonly leasesByTurn = new Map<string, TurnLeaseRecord>();
  private readonly liveLeaseCounts = new Map<string, number>();
  private readonly planLocks = new Map<string, Promise<void>>();
  // Only scopes with outstanding reads need a token. A new turn drops it
  // synchronously, without waiting for a daemon connection or touching I/O.
  private readonly samples = new Map<string, { pending: number }>();

  constructor(options?: { getWindow?: PlanFileWindowGetter }) {
    this.getWindow = options?.getWindow ?? ((): null => null);
  }

  /** Supply the window that receives `trackedPlansUpdated` events. */
  configure(options: { getWindow: PlanFileWindowGetter }): void {
    this.getWindow = options.getWindow;
  }

  /**
   * Bring the plan's working copy up to date and describe it. A missing or
   * unedited file is (re)written from the latest content when its bytes
   * differ. An edited file is never overwritten: with `flush` and no turn
   * running in the scope it becomes a new revision first; otherwise it is left
   * for the scope's next check. Null when the scope has no tracked plans, the
   * plan does not exist, or the working copy exists but cannot be read (it is
   * left untouched and the failure is logged).
   */
  async materializePlanFile(
    ref: PlanFileRef,
    options: MaterializePlanFileOptions,
  ): Promise<MaterializedPlanFile | null> {
    const filePath = resolvePlanFilePath(ref);
    if (filePath === null) {
      return null;
    }
    try {
      return await this.withPlanLock(planFileKey(ref), () =>
        this.materializeLocked(
          ref,
          filePath,
          options.flush,
          options.canWrite ?? ((): boolean => true),
          options.skipEdited === true,
          options.revisionNumber,
        ),
      );
    } catch (error) {
      if (error instanceof PlanFileReadError) {
        this.logFailure(error, ref);
        return null;
      }
      throw error;
    }
  }

  /**
   * Begin a turn that exposes every plan file in `scope`. A lease already live
   * under `turnKey` is superseded (reload, resume, and queue pickup restarts);
   * its `end()` becomes a no-op. Scopes without tracked plans get a no-op
   * lease.
   */
  beginTurn(turnKey: string, scope: PlanFileScope): PlanTurnLease {
    if (!hasTrackedPlanStorage(scope.projectId)) {
      return NOOP_LEASE;
    }
    const record: TurnLeaseRecord = {
      turnKey,
      scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
      scopeKey: planScopeKey(scope),
      live: true,
    };
    this.samples.delete(record.scopeKey);
    const superseded = this.leasesByTurn.get(turnKey);
    this.leasesByTurn.set(turnKey, record);
    this.liveLeaseCounts.set(
      record.scopeKey,
      (this.liveLeaseCounts.get(record.scopeKey) ?? 0) + 1,
    );
    if (superseded?.live) {
      // Counted after the new lease so a same-scope restart never lets the
      // scope go idle in between.
      superseded.live = false;
      this.releaseScopeLease(superseded);
    }
    return { end: (): void => this.endTurn(record) };
  }

  /** Coalesce renderer consumers onto one daemon lease per plan. */
  acquireVisibility(ref: PlanFileRef, ownerId: string): void {
    if (resolvePlanFilePath(ref) === null) return;
    const state = this.stateFor(ref);
    state.visibilityOwners.add(ownerId);
    if (state.stopWatching) {
      this.runDetached(this.checkPlanFileForChange(ref), ref);
      return;
    }
    state.stopWatching = watchPlanFileOnDaemon(
      {
        scope: { projectId: ref.projectId, worktreeId: ref.worktreeId },
        planId: ref.planId,
      },
      () => this.runDetached(this.checkPlanFileForChange(ref), ref),
    );
  }

  releaseVisibility(ref: PlanFileRef, ownerId: string): void {
    const state = this.states.get(planFileKey(ref));
    if (!state) return;
    state.visibilityOwners.delete(ownerId);
    if (!state.visibilityOwners.size) {
      state.stopWatching?.();
      delete state.stopWatching;
    }
  }

  private checkPlanFileForChange(ref: PlanFileRef): Promise<void> {
    const key = planFileKey(ref);
    const state = this.stateFor(ref);
    return this.withPlanLock(key, () =>
      this.states.get(key) === state
        ? this.sampleFile(ref, 'observe')
        : Promise.resolve(),
    );
  }

  /** Forget one plan file: its pending refresh, baseline, and visibility. */
  forgetPlanFile(ref: PlanFileRef): void {
    const key = planFileKey(ref);
    const state = this.states.get(key);
    if (!state) {
      return;
    }
    this.clearDebounce(state);
    state.stopWatching?.();
    this.states.delete(key);
  }

  /** Forget every plan file in `scope`. Live turn leases stay with their chats. */
  forgetScope(scope: PlanFileScope): void {
    const scopeKey = planScopeKey(scope);
    for (const state of Array.from(this.states.values())) {
      if (state.scopeKey === scopeKey) {
        this.forgetPlanFile(state.ref);
      }
    }
  }

  private stateFor(ref: PlanFileRef): PlanFileState {
    const key = planFileKey(ref);
    let state = this.states.get(key);
    if (!state) {
      state = {
        ref: {
          projectId: ref.projectId,
          worktreeId: ref.worktreeId,
          planId: ref.planId,
        },
        scopeKey: planScopeKey(ref),
        baselineHash: null,
        debounce: null,
        visibilityOwners: new Set(),
      };
      this.states.set(key, state);
    }
    return state;
  }

  /** Run `operation` after every earlier operation on the same plan settles. */
  private withPlanLock<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.planLocks.get(key) ?? Promise.resolve();
    const run = previous.then(operation);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.planLocks.set(key, settled);
    void settled.then(() => {
      if (this.planLocks.get(key) === settled) {
        this.planLocks.delete(key);
      }
    });
    return run;
  }

  private async materializeLocked(
    ref: PlanFileRef,
    filePath: string,
    flush: boolean,
    canWrite: () => boolean,
    skipEdited: boolean,
    revisionNumber: number | undefined,
  ): Promise<MaterializedPlanFile | null> {
    const plan = await getTrackedPlan(
      ref.projectId,
      ref.worktreeId,
      ref.planId,
    );
    if (
      !plan ||
      (revisionNumber !== undefined &&
        plan.latestRevisionNumber !== revisionNumber)
    ) {
      return null;
    }
    const state = this.stateFor(ref);
    const sample = this.startSample(state);
    try {
      const fileText = await readPlanFile(filePath);
      if (isEditedWorkingCopy(state.baselineHash, plan, fileText)) {
        const applied = flush
          ? await this.reconcile(
              state,
              fileText,
              'refresh',
              sample.current,
              canWrite,
              plan.latestRevisionNumber,
            )
          : PARKED;
        if (applied === PARKED) {
          // The working copy keeps the edit until the scope's next check.
          return skipEdited ? null : describePlanFile(filePath, plan);
        }
        return applied ? describePlanFile(filePath, applied) : null;
      }
      if (fileText !== plan.content) {
        await mkdir(dirname(filePath), { recursive: true });
        if (!canWrite()) return null;
        await writeFile(filePath, plan.content, 'utf8');
      }
      state.baselineHash = hash(plan.content);
      this.clearDebounce(state);
      return describePlanFile(filePath, plan);
    } finally {
      sample.finish();
    }
  }

  private startSample(state: PlanFileState): {
    current: () => boolean;
    finish: () => void;
  } {
    const { scopeKey, ref } = state;
    const token = this.samples.get(scopeKey) ?? { pending: 0 };
    this.samples.set(scopeKey, token);
    token.pending++;
    return {
      current: () =>
        this.samples.get(scopeKey) === token &&
        this.states.get(planFileKey(ref)) === state,
      finish: () => {
        if (--token.pending === 0 && this.samples.get(scopeKey) === token)
          this.samples.delete(scopeKey);
      },
    };
  }

  private async sampleFile(
    ref: PlanFileRef,
    phase: 'observe' | 'refresh',
  ): Promise<void> {
    const filePath = resolvePlanFilePath(ref);
    if (!filePath) return;
    const state = this.stateFor(ref);
    const sample = this.startSample(state);
    try {
      const content = await readPlanFile(filePath);
      if (content !== null)
        await this.reconcile(state, content, phase, sample.current);
    } finally {
      sample.finish();
    }
  }

  private async reconcile(
    state: PlanFileState,
    content: string,
    phase: 'observe' | 'refresh',
    current: () => boolean,
    canWrite: () => boolean = (): boolean => true,
    revisionNumber?: number,
  ): Promise<TrackedPlanData | null | typeof PARKED> {
    const { ref } = state;
    const fileHash = hash(content);
    const decision = await checkPlanFileOnDaemon({
      scope: { projectId: ref.projectId, worktreeId: ref.worktreeId },
      planId: ref.planId,
      phase,
      fileHash,
      baselineHash: state.baselineHash,
      activeTurns: this.liveLeaseCounts.get(state.scopeKey) ?? 0,
    });
    if (!current()) return PARKED;
    switch (decision.action) {
      case 'ignore':
        return PARKED;
      case 'park':
        this.clearDebounce(state);
        return PARKED;
      case 'baseline':
        state.baselineHash = fileHash;
        return PARKED;
      case 'debounce':
        this.scheduleRefresh(state, decision.delayMs);
        return PARKED;
      case 'apply':
        if (
          revisionNumber !== undefined &&
          decision.expectedRevision !== revisionNumber
        )
          return null;
        break;
    }
    if (!canWrite()) return null;
    const updated = await updateTrackedPlan({
      projectId: ref.projectId,
      worktreeId: ref.worktreeId,
      planId: ref.planId,
      content,
      expectedRevision: decision.expectedRevision,
      lastEditSource: 'agent',
    });
    state.baselineHash = fileHash;
    this.clearDebounce(state);
    if (updated) {
      sendToWindow(this.getWindow(), IPC_CHANNELS.trackedPlansUpdated, {
        projectId: ref.projectId,
        worktreeId: ref.worktreeId,
        plan: updated,
      });
    }
    return updated;
  }

  private scheduleRefresh(state: PlanFileState, delayMs: number): void {
    this.clearDebounce(state);
    const timer = setTimeout(() => {
      if (state.debounce === timer) {
        state.debounce = null;
      }
      this.runDetached(
        this.withPlanLock(planFileKey(state.ref), () =>
          this.states.get(planFileKey(state.ref)) === state
            ? this.sampleFile(state.ref, 'refresh')
            : Promise.resolve(),
        ),
        state.ref,
      );
    }, delayMs);
    timer.unref?.();
    state.debounce = timer;
  }

  private clearDebounce(state: PlanFileState): void {
    if (state.debounce) {
      clearTimeout(state.debounce);
      state.debounce = null;
    }
  }

  private endTurn(record: TurnLeaseRecord): void {
    if (!record.live) {
      return;
    }
    record.live = false;
    if (this.leasesByTurn.get(record.turnKey) === record) {
      this.leasesByTurn.delete(record.turnKey);
    }
    this.releaseScopeLease(record);
  }

  private releaseScopeLease(record: TurnLeaseRecord): void {
    const remaining = (this.liveLeaseCounts.get(record.scopeKey) ?? 1) - 1;
    if (remaining > 0) {
      this.liveLeaseCounts.set(record.scopeKey, remaining);
      return;
    }
    this.samples.delete(record.scopeKey);
    this.liveLeaseCounts.delete(record.scopeKey);
    this.runDetached(this.checkScope(record.scope), record.scope);
  }

  /**
   * Check every known plan file in `scope`: plans with in-memory state plus
   * every plan directory under the scope's plan-file root.
   */
  private async checkScope(scope: PlanFileScope): Promise<void> {
    const scopeKey = planScopeKey(scope);
    const planIds = new Set<string>();
    for (const state of Array.from(this.states.values())) {
      if (state.scopeKey === scopeKey) {
        planIds.add(state.ref.planId);
      }
    }
    for (const planId of await listScopePlanIds(scope)) {
      planIds.add(planId);
    }
    // One unreadable plan file must not hide a failure, or skip a check, of
    // another.
    await Promise.all(
      Array.from(planIds, (planId) => {
        const ref: PlanFileRef = { ...scope, planId };
        return this.checkPlanFileForChange(ref).catch((error: unknown) => {
          this.logFailure(error, ref);
        });
      }),
    );
  }

  private runDetached(
    operation: Promise<unknown>,
    scope: PlanFileScope | PlanFileRef,
  ): void {
    void operation.catch((error: unknown) => {
      this.logFailure(error, scope);
    });
  }

  private logFailure(error: unknown, scope: PlanFileScope | PlanFileRef): void {
    const planId = 'planId' in scope ? ` plan ${scope.planId}` : '';
    logMainProcessError(
      `Plan file sync failed for ${scope.worktreeId}${planId}`,
      error,
    );
  }
}

let service: PlanFileSyncService | null = null;

export function getPlanFileSyncService(): PlanFileSyncService {
  if (!service) {
    service = new PlanFileSyncService();
  }
  return service;
}
