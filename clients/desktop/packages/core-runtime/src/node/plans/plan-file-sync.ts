import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CORE_PLAN_FILE_INSTRUCTION_DEFINITIONS,
  CORE_PLAN_FILE_SYNC_STREAM_DEFINITIONS,
  type CorePlanFileEditedEvent,
  type CorePlanFileEvent,
  type CorePlanFileInstructionPurpose,
  type CorePlanFileUpdatedEvent,
  type CorePlanPendingSystemInstruction,
  type PlanFileCheckParams,
  type PlanFileCheckResult,
  type PlanFileVisibilityParams,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  canopyCancelledError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
} from '../../runtime/errors';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { isValidId } from '../identifiers';
import {
  createAutoDeleteFs,
  type AutoDeleteFs,
} from '../work-entries/auto-delete-fs';
import {
  worktreeIdForSavedReference,
  worktreeStorageKey,
} from '../w5/worktree-storage-keys';
import { isCoworkProject } from './daemon-detected-plans';

export const CORE_PLAN_FILE_OPERATIONS: readonly string[] = [
  'core.plan.fileSystemInstruction.prepare',
  'core.plan.file.materialize',
  'core.plan.file.turnLease.begin',
  'core.plan.file.turnLease.end',
  'core.plan.file.visibility.set',
  'core.plan.file.forget',
  'core.plan.file.events',
];

const PROJECT_IDS_WITHOUT_TRACKED_PLANS: ReadonlySet<string> = new Set([
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
]);

const PLAN_ID_SEGMENT_RE = /^[a-z0-9][a-z0-9-]*$/;
const REFRESH_DEBOUNCE_MS = 1_500;
const VISIBILITY_POLL_INTERVAL_MS = 25_000;
const PARKED = Symbol('parked');

export interface DaemonPlanFileScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonPlanFileRef extends DaemonPlanFileScope {
  readonly planId: string;
}

export interface DaemonMaterializedPlanFile {
  readonly filePath: string;
  readonly title: string;
  readonly latestRevisionNumber: number;
  readonly updatedPlan?: PlanRecord;
}

export interface DaemonPlanTurnLease {
  end(): void;
}

export interface DaemonPlanFileStoreHost {
  readonly dataRoot: string;
  readonly brandDisplayName: string;
  readonly platform?: string;
  readonly admit?: (scope: DaemonPlanFileScope) => () => void;
  readonly connectionForLease?: (leaseId: string) => string | null;
  checkFile?(sample: PlanFileCheckParams): Promise<PlanFileCheckResult>;
  watchFile?(params: PlanFileVisibilityParams, check: () => void): () => void;
  getPlan(
    scope: DaemonPlanFileScope,
    planId: string,
  ): Promise<PlanRecord | null>;
  updatePlanContent(
    scope: DaemonPlanFileScope,
    planId: string,
    content: string,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<PlanRecord | null>;
  onError?: (message: string, error: unknown) => void;
  readonly refreshDebounceMs?: number;
  readonly visibilityPollIntervalMs?: number;
}

interface PlanFileState {
  readonly ref: DaemonPlanFileRef;
  readonly scopeKey: string;
  generation: number;
  stopWatching?: () => void;
  baselineHash: string | null;
  debounce: ReturnType<typeof setTimeout> | null;
  readonly visibilityOwners: Map<string, string | null>;
}

interface TurnLeaseRecord {
  readonly leaseId: string;
  readonly turnKey: string;
  readonly scope: DaemonPlanFileScope;
  readonly scopeKey: string;
  readonly connectionKey: string | null;
  live: boolean;
}

const NOOP_LEASE: DaemonPlanTurnLease = { end: () => undefined };

class PlanFileReadError extends Error {
  declare readonly cause: unknown;

  public constructor(cause: unknown) {
    super('Could not read the plan file');
    this.name = 'PlanFileReadError';
    this.cause = cause;
  }
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function daemonPlanFileKey(ref: DaemonPlanFileRef): string {
  return JSON.stringify([
    ref.projectId,
    worktreeStorageKey(ref.projectId, ref.worktreeId),
    ref.planId,
  ]);
}

function planScopeKey(scope: DaemonPlanFileScope): string {
  return JSON.stringify([
    scope.projectId,
    worktreeStorageKey(scope.projectId, scope.worktreeId),
  ]);
}

export function sanitizePlanInstructionText(text: string): string {
  return text.replace(
    /<\/system_instruction>/gi,
    '[reserved-delimiter-removed]',
  );
}

function sanitizePlanTitleForInstruction(title: string): string {
  return sanitizePlanInstructionText(
    title.replace(/\s*[\r\n]+\s*/g, ' ').trim(),
  );
}

function buildActivePlanInstructionText(
  planId: string,
  materialized: DaemonMaterializedPlanFile,
  brandDisplayName: string,
  viewedRevisionNumber: number | undefined,
): string {
  const title = sanitizePlanTitleForInstruction(materialized.title);
  const lines = [
    `The user is working with the tracked plan "${title}" (plan ${planId}), now at revision ${String(materialized.latestRevisionNumber)}. Its latest content is at:`,
    `  ${materialized.filePath}`,
    `If the user asks you to change the plan, edit that file; ${brandDisplayName} saves each change as a new plan revision when your turn ends. Do not edit it otherwise. Discussing the plan does not by itself ask you to implement it.`,
  ];
  if (
    viewedRevisionNumber !== undefined &&
    viewedRevisionNumber !== materialized.latestRevisionNumber
  ) {
    lines.push(
      `The user was viewing revision ${String(viewedRevisionNumber)}, which is read-only; make any requested change in the file above, which holds revision ${String(materialized.latestRevisionNumber)}.`,
    );
  }
  return lines.join('\n');
}

function buildAuthoredPlanInstructionText(
  materialized: DaemonMaterializedPlanFile,
  brandDisplayName: string,
): string {
  return [
    `The implementation plan you previously prepared has been parsed by ${brandDisplayName} and is now persisted as a markdown file at:`,
    `  ${materialized.filePath}`,
    'For any future reads or updates to that plan, use that file as the source of truth instead of relying on the earlier chat transcript.',
  ].join('\n');
}

export function planExploreScopeDirUnder(
  dataRoot: string,
  scope: DaemonPlanFileScope,
): string {
  return join(
    dataRoot,
    'workspaces',
    scope.projectId,
    'worktree-data',
    worktreeStorageKey(scope.projectId, scope.worktreeId),
    'plan-explore',
  );
}

export function planExploreFilePathUnder(
  dataRoot: string,
  ref: DaemonPlanFileRef,
): string {
  return join(planExploreScopeDirUnder(dataRoot, ref), ref.planId, 'plan.md');
}

function isEditedWorkingCopy(
  baselineHash: string | null,
  plan: PlanRecord,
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
  plan: PlanRecord,
  updatedPlan?: PlanRecord,
): DaemonMaterializedPlanFile {
  return {
    filePath,
    title: plan.title,
    latestRevisionNumber: plan.latestRevisionNumber,
    ...(updatedPlan !== undefined && { updatedPlan }),
  };
}

export class DaemonPlanFileSyncService {
  private readonly states = new Map<string, PlanFileState>();
  private readonly planLocks = new Map<string, Promise<void>>();
  private readonly leasesByTurn = new Map<string, TurnLeaseRecord>();
  private readonly leasesById = new Map<string, TurnLeaseRecord>();
  private readonly liveLeaseCounts = new Map<string, number>();
  private readonly listeners = new Set<(event: CorePlanFileEvent) => void>();
  private editGates = 0;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private localLeaseSeq = 0;

  private confined?: { root: string; fs: AutoDeleteFs };

  public constructor(private readonly host: DaemonPlanFileStoreHost) {}

  private get files(): AutoDeleteFs {
    const root = this.host.dataRoot;
    if (this.confined?.root !== root) {
      this.confined = {
        root,
        fs: createAutoDeleteFs({
          dataRoot: root,
          platform: this.host.platform ?? null,
        }),
      };
    }
    return this.confined.fs;
  }

  public gateAutoApply(): () => void {
    this.editGates += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.editGates -= 1;
    };
  }

  public subscribe(listener: (event: CorePlanFileEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitPlanUpdated(scope: DaemonPlanFileScope, plan: PlanRecord): void {
    const event: CorePlanFileUpdatedEvent = {
      kind: 'plan_updated',
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      plan,
    };
    this.emit(event, scope);
  }

  private emitPlanEdited(ref: DaemonPlanFileRef): void {
    const event: CorePlanFileEditedEvent = {
      kind: 'plan_file_edited',
      projectId: ref.projectId,
      worktreeId: ref.worktreeId,
      planId: ref.planId,
    };
    this.emit(event, ref);
  }

  private emit(event: CorePlanFileEvent, scope: DaemonPlanFileScope): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch (error) {
        this.logFailure(error, scope);
      }
    }
  }

  public async hasTrackedPlanStorage(projectId: string): Promise<boolean> {
    if (
      !isValidId(projectId) ||
      isBotProjectId(projectId) ||
      PROJECT_IDS_WITHOUT_TRACKED_PLANS.has(projectId)
    ) {
      return false;
    }
    return !(await isCoworkProject(this.host.dataRoot, projectId));
  }

  private async resolvePlanFilePath(
    ref: DaemonPlanFileRef,
  ): Promise<string | null> {
    if (
      !isValidId(ref.worktreeId) ||
      !isValidId(ref.planId) ||
      !(await this.hasTrackedPlanStorage(ref.projectId))
    ) {
      return null;
    }
    try {
      return planExploreFilePathUnder(this.host.dataRoot, ref);
    } catch {
      return null;
    }
  }

  private async listScopePlanIds(
    scope: DaemonPlanFileScope,
  ): Promise<string[]> {
    if (
      !isValidId(scope.worktreeId) ||
      !(await this.hasTrackedPlanStorage(scope.projectId))
    ) {
      return [];
    }
    let scopeDir: string;
    try {
      scopeDir = planExploreScopeDirUnder(this.host.dataRoot, scope);
    } catch {
      return [];
    }
    try {
      await this.files.assertConfined(scopeDir);
      const names = await readdir(scopeDir);
      return names.filter((name) => PLAN_ID_SEGMENT_RE.test(name));
    } catch {
      return [];
    }
  }

  public isScopeActive(scope: DaemonPlanFileScope): boolean {
    return (this.liveLeaseCounts.get(planScopeKey(scope)) ?? 0) > 0;
  }

  public beginTurn(
    turnKey: string,
    scope: DaemonPlanFileScope,
  ): DaemonPlanTurnLease {
    if (
      this.disposed ||
      !isValidId(scope.projectId) ||
      !isValidId(scope.worktreeId) ||
      isBotProjectId(scope.projectId) ||
      PROJECT_IDS_WITHOUT_TRACKED_PLANS.has(scope.projectId)
    ) {
      return NOOP_LEASE;
    }
    const leaseId = `local:${String((this.localLeaseSeq += 1))}`;
    this.beginTurnLease(scope, turnKey, leaseId, null);
    return {
      end: () => {
        this.endTurnLease(leaseId);
      },
    };
  }

  public beginTurnLease(
    scope: DaemonPlanFileScope,
    turnKey: string,
    leaseId: string,
    connectionKey: string | null,
  ): boolean {
    if (
      this.disposed ||
      !isValidId(scope.projectId) ||
      !isValidId(scope.worktreeId) ||
      isBotProjectId(scope.projectId) ||
      PROJECT_IDS_WITHOUT_TRACKED_PLANS.has(scope.projectId)
    ) {
      return false;
    }
    const existingById = this.leasesById.get(leaseId);
    if (existingById?.live) {
      return (
        existingById.connectionKey === connectionKey &&
        existingById.turnKey === turnKey &&
        existingById.scopeKey === planScopeKey(scope)
      );
    }
    const scopeKey = planScopeKey(scope);
    const previous = this.leasesByTurn.get(turnKey);
    const record: TurnLeaseRecord = {
      leaseId,
      turnKey,
      scope,
      scopeKey,
      connectionKey,
      live: true,
    };
    this.leasesByTurn.set(turnKey, record);
    this.leasesById.set(leaseId, record);
    this.liveLeaseCounts.set(
      scopeKey,
      (this.liveLeaseCounts.get(scopeKey) ?? 0) + 1,
    );
    for (const state of Array.from(this.states.values())) {
      if (state.scopeKey === scopeKey) {
        state.generation++;
        this.clearDebounce(state);
      }
    }
    if (previous && previous.live) {
      previous.live = false;
      this.leasesById.delete(previous.leaseId);
      this.releaseScopeLease(previous);
    }
    return true;
  }

  public endTurnLease(leaseId: string, connectionKey?: string): boolean {
    const record = this.leasesById.get(leaseId);
    if (
      !record ||
      (connectionKey !== undefined && record.connectionKey !== connectionKey)
    )
      return false;
    this.leasesById.delete(leaseId);
    if (!record.live) return false;
    this.endTurn(record);
    return true;
  }

  public async setVisibility(
    ref: DaemonPlanFileRef,
    ownerId: string,
    visible: boolean,
    connectionKey: string | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (
      this.disposed ||
      !isValidId(ref.worktreeId) ||
      !isValidId(ref.planId) ||
      !(await this.hasTrackedPlanStorage(ref.projectId))
    ) {
      return false;
    }
    if (signal?.aborted) throw canopyCancelledError();
    if (visible) {
      const state = this.stateFor(ref);
      state.visibilityOwners.set(ownerId, connectionKey);
      if (this.host.watchFile && !state.stopWatching) {
        state.stopWatching = this.host.watchFile(
          {
            scope: { projectId: ref.projectId, worktreeId: ref.worktreeId },
            planId: ref.planId,
          },
          () => this.runDetached(this.checkPlanFileForChange(ref), ref),
        );
        return true;
      }
      if (!this.host.watchFile) this.startPoll();
      this.runDetached(this.checkPlanFileForChange(ref), ref);
      return true;
    }
    const state = this.states.get(daemonPlanFileKey(ref));
    if (state?.visibilityOwners.get(ownerId) === connectionKey) {
      state.visibilityOwners.delete(ownerId);
    }
    this.stopPollIfIdle();
    return false;
  }

  public releaseConnection(connectionKey: string): void {
    for (const record of Array.from(this.leasesById.values())) {
      if (record.connectionKey === connectionKey) {
        this.endTurnLease(record.leaseId);
      }
    }
    for (const state of Array.from(this.states.values())) {
      for (const [ownerId, ownerConn] of Array.from(
        state.visibilityOwners.entries(),
      )) {
        if (ownerConn === connectionKey) {
          state.visibilityOwners.delete(ownerId);
        }
      }
    }
    this.stopPollIfIdle();
  }

  public forgetPlanFile(ref: DaemonPlanFileRef): boolean {
    const key = daemonPlanFileKey(ref);
    const state = this.states.get(key);
    if (!state) return false;
    this.clearDebounce(state);
    state.stopWatching?.();
    state.visibilityOwners.clear();
    this.states.delete(key);
    this.stopPollIfIdle();
    return true;
  }

  public forgetScope(scope: DaemonPlanFileScope): boolean {
    const scopeKey = planScopeKey(scope);
    let removed = false;
    for (const [key, state] of Array.from(this.states.entries())) {
      if (state.scopeKey === scopeKey) {
        state.generation++;
        this.clearDebounce(state);
        state.stopWatching?.();
        state.visibilityOwners.clear();
        this.states.delete(key);
        removed = true;
      }
    }
    this.stopPollIfIdle();
    return removed;
  }

  public async materializePlanFile(
    ref: DaemonPlanFileRef,
    options: {
      readonly flush: boolean;
      readonly allowWrite?: boolean;
      readonly skipEdited?: boolean;
      readonly revisionNumber?: number;
      readonly applyEditOnly?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<DaemonMaterializedPlanFile | null> {
    if (options.signal?.aborted) throw canopyCancelledError();
    if (
      !isValidId(ref.projectId) ||
      !isValidId(ref.worktreeId) ||
      !isValidId(ref.planId)
    )
      return null;
    ref = {
      ...ref,
      worktreeId: worktreeIdForSavedReference(ref.projectId, ref.worktreeId),
    };
    const allowWrite = options.allowWrite ?? true;
    const skipEdited = options.skipEdited ?? false;
    const release = allowWrite ? this.host.admit?.(ref) : undefined;
    try {
      const filePath = await this.resolvePlanFilePath(ref);
      if (filePath === null) return null;
      return await this.withPlanLock(daemonPlanFileKey(ref), () =>
        this.materializeLocked(
          ref,
          filePath,
          options.flush,
          allowWrite,
          skipEdited,
          options.revisionNumber,
          options.applyEditOnly ?? false,
          options.signal,
        ),
      );
    } catch (error) {
      if (error instanceof PlanFileReadError) {
        this.logFailure(error, ref);
        return null;
      }
      throw error;
    } finally {
      release?.();
    }
  }

  public async preparePlanFileSystemInstruction(options: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly planId: string;
    readonly purpose?: CorePlanFileInstructionPurpose;
    readonly viewedRevisionNumber?: number;
    readonly flush?: boolean;
    readonly allowWrite?: boolean;
    readonly skipEdited?: boolean;
    readonly revisionNumber?: number;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly instruction?: CorePlanPendingSystemInstruction;
    readonly updatedPlan?: PlanRecord;
  }> {
    const purpose: CorePlanFileInstructionPurpose =
      options.purpose ?? 'authored-plan';
    const materialized = await this.materializePlanFile(
      {
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        planId: options.planId,
      },
      {
        flush: options.flush ?? true,
        allowWrite: options.allowWrite ?? true,
        skipEdited: options.skipEdited ?? purpose === 'authored-plan',
        revisionNumber: options.revisionNumber,
        signal: options.signal,
      },
    );
    if (
      !materialized ||
      (options.revisionNumber !== undefined &&
        materialized.latestRevisionNumber !== options.revisionNumber)
    ) {
      return {};
    }

    const instruction: CorePlanPendingSystemInstruction =
      purpose === 'active-plan'
        ? {
            id: `active-plan:${options.planId}`,
            text: buildActivePlanInstructionText(
              options.planId,
              materialized,
              this.host.brandDisplayName,
              options.viewedRevisionNumber,
            ),
          }
        : {
            id: `plan-file-location:${options.planId}`,
            text: buildAuthoredPlanInstructionText(
              materialized,
              this.host.brandDisplayName,
            ),
          };

    return {
      instruction,
      ...(materialized.updatedPlan !== undefined && {
        updatedPlan: materialized.updatedPlan,
      }),
    };
  }

  public async checkPlanFileForChange(ref: DaemonPlanFileRef): Promise<void> {
    if (this.disposed) return;
    const filePath = await this.resolvePlanFilePath(ref);
    if (filePath === null || this.isScopeActive(ref)) {
      return;
    }
    await this.withPlanLock(daemonPlanFileKey(ref), async () => {
      if (this.disposed || this.isScopeActive(ref)) {
        return;
      }
      const fileText = await this.readPlanFile(filePath);
      if (fileText === null) {
        return;
      }
      const plan = await this.host.getPlan(ref, ref.planId);
      if (!plan) {
        return;
      }
      const state = this.stateFor(ref);
      if (isEditedWorkingCopy(state.baselineHash, plan, fileText)) {
        if (!this.isScopeActive(ref)) {
          this.scheduleRefresh(state);
        }
        return;
      }
      state.baselineHash = hash(fileText);
    });
  }

  public dispose(): void {
    this.disposed = true;
    for (const state of Array.from(this.states.values())) {
      this.clearDebounce(state);
      state.stopWatching?.();
      state.visibilityOwners.clear();
    }
    this.states.clear();
    this.leasesByTurn.clear();
    this.leasesById.clear();
    this.liveLeaseCounts.clear();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.listeners.clear();
  }

  private stateFor(ref: DaemonPlanFileRef): PlanFileState {
    const key = daemonPlanFileKey(ref);
    let state = this.states.get(key);
    if (!state) {
      state = {
        ref,
        scopeKey: planScopeKey(ref),
        generation: 0,
        baselineHash: null,
        debounce: null,
        visibilityOwners: new Map(),
      };
      this.states.set(key, state);
    }
    return state;
  }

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
    ref: DaemonPlanFileRef,
    filePath: string,
    flush: boolean,
    allowWrite: boolean,
    skipEdited: boolean,
    revisionNumber: number | undefined,
    applyEditOnly: boolean,
    signal: AbortSignal | undefined,
  ): Promise<DaemonMaterializedPlanFile | null> {
    if (signal?.aborted) throw canopyCancelledError();
    const plan = await this.host.getPlan(ref, ref.planId);
    if (
      !plan ||
      (revisionNumber !== undefined &&
        plan.latestRevisionNumber !== revisionNumber)
    ) {
      return null;
    }
    const state = this.stateFor(ref);
    const generation = state.generation;
    const fileText = await this.readPlanFile(filePath);
    if (isEditedWorkingCopy(state.baselineHash, plan, fileText)) {
      const applied = flush
        ? await this.applyEditUnlessTurnRunning(
            ref,
            state,
            fileText,
            generation,
            plan.latestRevisionNumber,
            allowWrite,
            signal,
          )
        : PARKED;
      if (applied === PARKED) {
        return skipEdited ? null : describePlanFile(filePath, plan);
      }
      return applied ? describePlanFile(filePath, applied, applied) : null;
    }
    if (applyEditOnly) return null;
    if (fileText !== plan.content) {
      if (!allowWrite) return null;
      if (signal?.aborted) throw canopyCancelledError();
      await this.files.writeAtomically(filePath, plan.content, {
        signal,
        checkLease: () => {
          if (signal?.aborted || this.disposed) throw canopyCancelledError();
        },
      });
    }
    state.baselineHash = hash(plan.content);
    this.clearDebounce(state);
    return describePlanFile(filePath, plan);
  }

  private async refreshLocked(ref: DaemonPlanFileRef): Promise<void> {
    const state = this.states.get(daemonPlanFileKey(ref));
    const filePath = await this.resolvePlanFilePath(ref);
    if (
      this.disposed ||
      !state ||
      filePath === null ||
      this.isScopeActive(ref)
    ) {
      return;
    }
    const generation = state.generation;
    const fileText = await this.readPlanFile(filePath);
    if (fileText === null) {
      return;
    }
    const plan = await this.host.getPlan(ref, ref.planId);
    if (!plan) {
      return;
    }
    if (isEditedWorkingCopy(state.baselineHash, plan, fileText)) {
      if (this.editGates > 0) {
        this.emitPlanEdited(ref);
        return;
      }
      await this.applyEditUnlessTurnRunning(
        ref,
        state,
        fileText,
        generation,
        plan.latestRevisionNumber,
        true,
      );
      return;
    }
    state.baselineHash = hash(fileText);
  }

  private async applyEditUnlessTurnRunning(
    ref: DaemonPlanFileRef,
    state: PlanFileState,
    content: string,
    generation: number,
    expectedRevision: number,
    allowWrite: boolean,
    signal?: AbortSignal,
  ): Promise<PlanRecord | null | typeof PARKED> {
    if (this.isScopeActive(ref)) {
      return PARKED;
    }
    if (!allowWrite) return null;
    if (signal?.aborted) throw canopyCancelledError();
    if (this.host.checkFile) {
      const decision = await this.host.checkFile({
        scope: { projectId: ref.projectId, worktreeId: ref.worktreeId },
        planId: ref.planId,
        phase: 'refresh',
        fileHash: hash(content),
        baselineHash: state.baselineHash,
        activeTurns: this.liveLeaseCounts.get(state.scopeKey) ?? 0,
      });
      if (decision.action !== 'apply') return PARKED;
      if (decision.expectedRevision !== expectedRevision) return null;
    }
    if (
      generation !== state.generation ||
      this.isScopeActive(ref) ||
      this.states.get(daemonPlanFileKey(ref)) !== state
    )
      return PARKED;
    if (signal?.aborted) throw canopyCancelledError();
    const updated = await this.host.updatePlanContent(
      ref,
      ref.planId,
      content,
      expectedRevision,
      signal,
    );
    state.baselineHash = hash(content);
    this.clearDebounce(state);
    if (updated && updated.latestRevisionNumber > expectedRevision) {
      this.emitPlanUpdated(updated, updated);
    }
    return updated;
  }

  private async readPlanFile(filePath: string): Promise<string | null> {
    try {
      return await this.files.readConfinedUtf8(filePath);
    } catch (error) {
      throw new PlanFileReadError(error);
    }
  }

  private scheduleRefresh(state: PlanFileState): void {
    this.clearDebounce(state);
    const delayMs = this.host.refreshDebounceMs ?? REFRESH_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      if (state.debounce === timer) {
        state.debounce = null;
      }
      this.runDetached(
        this.withPlanLock(daemonPlanFileKey(state.ref), () =>
          this.refreshLocked(state.ref),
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
    if (!record.live) return;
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
    for (const state of this.states.values()) {
      if (state.scopeKey === record.scopeKey) state.generation++;
    }
    this.liveLeaseCounts.delete(record.scopeKey);
    if (!this.disposed) {
      this.runDetached(this.checkScope(record.scope), record.scope);
    }
  }

  private async checkScope(scope: DaemonPlanFileScope): Promise<void> {
    const scopeKey = planScopeKey(scope);
    const planIds = new Set<string>();
    for (const state of Array.from(this.states.values())) {
      if (state.scopeKey === scopeKey) {
        planIds.add(state.ref.planId);
      }
    }
    for (const planId of await this.listScopePlanIds(scope)) {
      planIds.add(planId);
    }
    await Promise.all(
      Array.from(planIds, (planId) => {
        const ref: DaemonPlanFileRef = { ...scope, planId };
        return this.checkPlanFileForChange(ref).catch((error: unknown) => {
          this.logFailure(error, ref);
        });
      }),
    );
  }

  private startPoll(): void {
    if (this.pollTimer || this.disposed) return;
    const intervalMs =
      this.host.visibilityPollIntervalMs ?? VISIBILITY_POLL_INTERVAL_MS;
    this.pollTimer = setInterval(() => {
      for (const state of Array.from(this.states.values())) {
        if (state.visibilityOwners.size > 0) {
          this.runDetached(this.checkPlanFileForChange(state.ref), state.ref);
        }
      }
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  private stopPollIfIdle(): void {
    for (const state of this.states.values()) {
      if (!state.visibilityOwners.size && state.stopWatching) {
        state.stopWatching();
        delete state.stopWatching;
      }
    }
    const anyVisible = Array.from(this.states.values()).some(
      (state) => state.visibilityOwners.size > 0,
    );
    if (!anyVisible && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private runDetached(
    operation: Promise<unknown>,
    scope: DaemonPlanFileScope | DaemonPlanFileRef,
  ): void {
    void operation.catch((error: unknown) => {
      this.logFailure(error, scope);
    });
  }

  private logFailure(
    error: unknown,
    scope: DaemonPlanFileScope | DaemonPlanFileRef,
  ): void {
    const planId = 'planId' in scope ? ` plan ${scope.planId}` : '';
    this.host.onError?.(
      `Plan file sync failed for ${scope.worktreeId}${planId}`,
      error,
    );
  }
}

function requireDesktopPeer(context: CanopyHandlerContext): void {
  if (!isDesktopPeerCaller(context.caller)) {
    throw canopyPermissionDeniedError(
      'Plan file sync operations are restricted to the desktop peer.',
    );
  }
}

export interface CorePlanFileSyncModuleHandle {
  readonly module: RuntimeModule;
  readonly service: DaemonPlanFileSyncService;
  readonly reconcileConnections: () => void;
  readonly dispose: () => void;
}

export function createCorePlanFileSyncModule(
  host: DaemonPlanFileStoreHost,
): CorePlanFileSyncModuleHandle {
  const service = new DaemonPlanFileSyncService(host);
  const holders = new Map<string, string>();
  function connectionKeyOf(context: CanopyHandlerContext): string {
    const id = context.lease?.leaseId;
    const holder = id && host.connectionForLease?.(id);
    if (!id || !holder || context.signal.aborted) throw canopyCancelledError();
    holders.set(id, holder);
    return holder;
  }
  function reconcileConnections(): void {
    for (const [id, holder] of holders) {
      if (host.connectionForLease?.(id) !== holder) {
        holders.delete(id);
        service.releaseConnection(holder);
      }
    }
  }
  const daemonEpoch = randomUUID();
  let cursorSeq = 0;
  const recent: { sequence: number; event: CorePlanFileEvent }[] = [];
  service.subscribe((event) => {
    recent.push({ sequence: ++cursorSeq, event });
    if (recent.length > 32) recent.shift();
  });

  const module = defineRuntimeModule({
    name: 'core.plan.file',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_PLAN_FILE_INSTRUCTION_DEFINITIONS,
      streams: CORE_PLAN_FILE_SYNC_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: {
        'core.plan.fileSystemInstruction.prepare': async (params, context) => {
          requireDesktopPeer(context);
          if (!isValidId(params.planId)) {
            throw canopyInvalidArgumentError('Invalid planId.');
          }
          if (!isValidId(params.worktreeId)) {
            throw canopyInvalidArgumentError('Invalid worktreeId.');
          }
          return service.preparePlanFileSystemInstruction({
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            planId: params.planId,
            ...(params.purpose !== undefined && { purpose: params.purpose }),
            ...(params.viewedRevisionNumber !== undefined && {
              viewedRevisionNumber: params.viewedRevisionNumber,
            }),
            ...(params.flush !== undefined && { flush: params.flush }),
            ...(params.allowWrite !== undefined && {
              allowWrite: params.allowWrite,
            }),
            ...(params.skipEdited !== undefined && {
              skipEdited: params.skipEdited,
            }),
            ...(params.revisionNumber !== undefined && {
              revisionNumber: params.revisionNumber,
            }),
            signal: context.signal,
          });
        },
        'core.plan.file.materialize': async (params, context) => {
          requireDesktopPeer(context);
          if (!isValidId(params.planId)) {
            throw canopyInvalidArgumentError('Invalid planId.');
          }
          if (!isValidId(params.worktreeId)) {
            throw canopyInvalidArgumentError('Invalid worktreeId.');
          }
          const materialized = await service.materializePlanFile(
            {
              projectId: params.projectId,
              worktreeId: params.worktreeId,
              planId: params.planId,
            },
            {
              flush: params.flush,
              allowWrite: params.allowWrite,
              skipEdited: params.skipEdited,
              revisionNumber: params.revisionNumber,
              applyEditOnly: params.applyEditOnly,
              signal: context.signal,
            },
          );
          if (!materialized) return {};
          return {
            materialized: {
              title: materialized.title,
              latestRevisionNumber: materialized.latestRevisionNumber,
            },
            ...(materialized.updatedPlan !== undefined && {
              updatedPlan: materialized.updatedPlan,
            }),
          };
        },
        'core.plan.file.turnLease.begin': (params, context) => {
          requireDesktopPeer(context);
          const active = service.beginTurnLease(
            { projectId: params.projectId, worktreeId: params.worktreeId },
            params.turnKey,
            params.leaseId,
            connectionKeyOf(context),
          );
          return Promise.resolve({ active });
        },
        'core.plan.file.turnLease.end': (params, context) => {
          requireDesktopPeer(context);
          const ended = service.endTurnLease(
            params.leaseId,
            connectionKeyOf(context),
          );
          return Promise.resolve({ ended });
        },
        'core.plan.file.visibility.set': async (params, context) => {
          requireDesktopPeer(context);
          const visible = await service.setVisibility(
            {
              projectId: params.projectId,
              worktreeId: params.worktreeId,
              planId: params.planId,
            },
            params.ownerId,
            params.visible,
            connectionKeyOf(context),
            context.signal,
          );
          return { visible };
        },
        'core.plan.file.forget': (params, context) => {
          requireDesktopPeer(context);
          if (!isValidId(params.worktreeId)) {
            throw canopyInvalidArgumentError('Invalid worktreeId.');
          }
          if (params.planId !== undefined && !isValidId(params.planId)) {
            throw canopyInvalidArgumentError('Invalid planId.');
          }
          const scope = {
            projectId: params.projectId,
            worktreeId: params.worktreeId,
          };
          const forgotten =
            params.planId !== undefined
              ? service.forgetPlanFile({ ...scope, planId: params.planId })
              : service.forgetScope(scope);
          return Promise.resolve({ forgotten });
        },
      },
      streams: {
        'core.plan.file.events': (
          params,
          context,
          sink,
        ): Promise<() => void> => {
          requireDesktopPeer(context);
          if (context.signal.aborted) {
            return Promise.resolve((): void => undefined);
          }
          let open = true;
          const releaseGate = service.gateAutoApply();
          const cleanup = (): void => {
            open = false;
            context.signal.removeEventListener('abort', cleanup);
            unsubscribe();
            releaseGate();
          };
          const unsubscribe = service.subscribe((event) => {
            if (!open) return;
            const cursor = { daemonEpoch, sequence: cursorSeq };
            if (sink.emitAt(cursor, event) === null) {
              cleanup();
            }
          });
          const resume = params.cursor;
          if (resume?.daemonEpoch === daemonEpoch) {
            for (const { sequence, event } of recent) {
              if (
                sequence > resume.sequence &&
                sink.emitAt({ daemonEpoch, sequence }, event) === null
              ) {
                cleanup();
                break;
              }
            }
          }
          if (open)
            context.signal.addEventListener('abort', cleanup, { once: true });
          return Promise.resolve(cleanup);
        },
      },
    },
  });

  return {
    module,
    service,
    reconcileConnections,
    dispose: () => {
      holders.clear();
      recent.length = 0;
      service.dispose();
    },
  };
}
