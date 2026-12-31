import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { PipelineExecutionInitiator } from '@canopy/execution-engine/types/pipeline';
import { writeStoreFileDurably } from '../lib/durable-store-write';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getAutomationRollbackHoldsFilePath } from '../lib/paths';

/**
 * CAN-9910: schedules and their owned/bundled workflows held off in this
 * process, honored before any run (due pass, Run now, sibling schedules,
 * manual workflow runs, webhooks, If Command gate setup, and worker launch),
 * without asking core-daemon.
 *
 * A failed shared update holds its schedule and workflows here for the whole
 * rollback, and keeps holding them when the package pin could not be put back,
 * until the schedule (and any enabled sibling schedules on the same workflow)
 * are saved off. Once saved off, the failed revision stays recorded here so
 * manual Run now, sibling schedules, and manual workflow runs stay refused
 * until the owner schedule is repaired, updated, re-enabled, or removed.
 */

const held = new Map<string, number>();
const heldPipelines = new Map<string, number>();

/**
 * A schedule saved off by a failed rollback, as kept on disk: the revision it
 * was saved off at, digests of its definition and of its last run (so a run
 * settling on it is not mistaken for an edit), and the workflows it holds.
 */
interface RollbackDisabledSchedule {
  readonly scheduleId: string;
  readonly updatedAt: string;
  readonly definitionDigest: string;
  readonly runDigest: string;
  readonly pipelineIds: ReadonlySet<string>;
  /**
   * Recorded before the schedule is saved off: it holds while the schedule is
   * still at this revision, enabled or not, so a restart before the save off
   * lands still refuses its runs.
   */
  readonly pending: boolean;
}

/** The saved-off schedules recorded in one data dir's file. */
interface RollbackDisabledRecords {
  readonly path: string;
  readonly entries: Map<string, RollbackDisabledSchedule>;
  /** Until the file is read, checks against these records fail closed. */
  loaded: boolean;
  /**
   * True when reading or parsing the file failed for any reason other than
   * ENOENT: every check fails closed and the file on disk is not overwritten.
   */
  readFailed: boolean;
  /** A read after a failed one is under way. */
  rereading: boolean;
  done: Promise<void>;
  writes: Promise<void>;
}

const recordsByPath = new Map<string, RollbackDisabledRecords>();

function scheduleDefinition(
  activity: ScheduledActivity,
): Record<string, unknown> {
  return {
    ...activity,
    // A form save returns a projection. Compare its original stored action
    // with the one from allActivities, without the display-only metadata.
    action: activity.ownedPipeline?.storedAction ?? activity.action,
    ownedPipeline: undefined,
    workflowSchedule: undefined,
    updatedAt: undefined,
    lastRunAt: undefined,
    lastScheduledFor: undefined,
    lastResult: undefined,
    failureCount: undefined,
    nextRunAt: undefined,
  };
}

// Settlement also advances updatedAt. Compare the saved schedule without
// the fields maintained by the scheduler, only after a run settled.
export function onlyRunSettled(
  saved: ScheduledActivity,
  current: ScheduledActivity,
): boolean {
  if (
    current.lastRunAt === saved.lastRunAt &&
    isDeepStrictEqual(current.lastResult, saved.lastResult)
  )
    return false;
  return isDeepStrictEqual(
    scheduleDefinition(saved),
    scheduleDefinition(current),
  );
}

/** JSON with sorted object keys and without undefined members. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item ?? null)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        ([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`,
      );
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function digestOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function definitionDigest(activity: ScheduledActivity): string {
  return digestOf(scheduleDefinition(activity));
}

/**
 * The definition without what its own save off changes (`enabled`, the reason
 * and the provenance log the edit appends): a pending hold outlives it.
 */
function pendingDefinitionDigest(activity: ScheduledActivity): string {
  return digestOf({
    ...scheduleDefinition(activity),
    enabled: undefined,
    disabledReason: undefined,
    workflowProvenance: undefined,
  });
}

function runDigest(activity: ScheduledActivity): string {
  return digestOf({
    lastRunAt: activity.lastRunAt,
    lastResult: activity.lastResult,
  });
}

function parseRollbackDisabledEntries(raw: string): RollbackDisabledSchedule[] {
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('version' in parsed) ||
    parsed.version !== 1 ||
    !('entries' in parsed) ||
    !Array.isArray(parsed.entries)
  )
    throw new Error('Unrecognized automation rollback holds file');
  const entries: RollbackDisabledSchedule[] = [];
  const items: unknown[] = parsed.entries;
  for (const item of items) {
    if (
      typeof item !== 'object' ||
      item === null ||
      !('scheduleId' in item) ||
      typeof item.scheduleId !== 'string' ||
      item.scheduleId.length === 0 ||
      !('updatedAt' in item) ||
      typeof item.updatedAt !== 'string' ||
      !('definitionDigest' in item) ||
      typeof item.definitionDigest !== 'string' ||
      !('runDigest' in item) ||
      typeof item.runDigest !== 'string' ||
      !('pipelineIds' in item) ||
      !Array.isArray(item.pipelineIds)
    )
      throw new Error('Unrecognized automation rollback holds entry');
    const pending = 'pending' in item && item.pending === true;
    const rawPipelineIds: unknown[] = item.pipelineIds;
    const pipelineIds = new Set<string>();
    for (const pid of rawPipelineIds) {
      if (typeof pid !== 'string' || pid.length === 0)
        throw new Error('Unrecognized automation rollback holds pipeline id');
      pipelineIds.add(pid);
    }
    entries.push({
      scheduleId: item.scheduleId,
      updatedAt: item.updatedAt,
      definitionDigest: item.definitionDigest,
      runDigest: item.runDigest,
      pipelineIds,
      pending,
    });
  }
  return entries;
}

/**
 * Reads `records` from their file, keeping entries this process already noted.
 * ENOENT means no holds; any other failure is logged and leaves `readFailed`
 * set, so every check fails closed until a later read succeeds (CAN-9910).
 */
function loadRecords(records: RollbackDisabledRecords): Promise<void> {
  return readFile(records.path, 'utf8')
    .then(
      (raw) => {
        for (const entry of parseRollbackDisabledEntries(raw))
          if (!records.entries.has(entry.scheduleId))
            records.entries.set(entry.scheduleId, entry);
      },
      (error: unknown) => {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        )
          return;
        throw error;
      },
    )
    .then(
      () => {
        records.readFailed = false;
      },
      (error: unknown) => {
        records.readFailed = true;
        logMainProcessWarn(
          '[automations] Could not read the schedules a failed update turned off',
          error,
        );
      },
    )
    .finally(() => {
      records.loaded = true;
    });
}

/**
 * The records of the current data dir, read from disk the first time they are
 * asked for in this process, so a restart keeps refusing their runs. ENOENT
 * means no holds; any other read or parse error is logged and fails closed.
 */
function currentRecords(): RollbackDisabledRecords {
  const filePath = getAutomationRollbackHoldsFilePath();
  const existing = recordsByPath.get(filePath);
  if (existing) return existing;
  const records: RollbackDisabledRecords = {
    path: filePath,
    entries: new Map(),
    loaded: false,
    readFailed: false,
    rereading: false,
    done: Promise.resolve(),
    writes: Promise.resolve(),
  };
  recordsByPath.set(filePath, records);
  records.done = loadRecords(records);
  return records;
}

/**
 * Resolves once the current data dir's records are read from disk. After a
 * failed read it reads again, so a holds file that becomes readable stops
 * refusing every run without a restart (CAN-9910).
 */
export function whenRollbackDisabledLoaded(): Promise<void> {
  const records = currentRecords();
  if (records.loaded && records.readFailed && !records.rereading) {
    records.rereading = true;
    records.done = loadRecords(records)
      .then(() => {
        // What this process noted while reads failed was never written.
        if (!records.readFailed && records.entries.size > 0)
          persistRollbackDisabledInBackground(records);
      })
      .finally(() => {
        records.rereading = false;
      });
  }
  return records.done;
}

/** Whether the current data dir's records are read (starts reading them if not). */
export function isRollbackDisabledLoaded(): boolean {
  return currentRecords().loaded;
}

/** Writes `records` to their file; writes are applied in order. */
function persistRollbackDisabled(
  records: RollbackDisabledRecords,
): Promise<void> {
  const entries = Array.from(records.entries.values(), (entry) => ({
    scheduleId: entry.scheduleId,
    updatedAt: entry.updatedAt,
    definitionDigest: entry.definitionDigest,
    runDigest: entry.runDigest,
    pipelineIds: Array.from(entry.pipelineIds),
    ...(entry.pending ? { pending: true } : {}),
  }));
  const write = records.writes
    .catch(() => undefined)
    .then(() =>
      writeStoreFileDurably(
        records.path,
        `${JSON.stringify({ version: 1, entries }, null, 2)}\n`,
        { mode: 0o600 },
      ),
    );
  records.writes = write.catch(() => undefined);
  return write;
}

function persistRollbackDisabledInBackground(
  records: RollbackDisabledRecords,
): void {
  void persistRollbackDisabled(records).catch((error: unknown) => {
    logMainProcessWarn(
      '[automations] Could not save the schedules a failed update turned off',
      error,
    );
  });
}

// If the hold came and went while preparation awaited the daemon or secret
// bindings, the in-flight start still carries the old package. Invalidate just
// that start and notify any active gate listener to abort before launch.
interface PendingStart {
  readonly id: string;
  readonly relatedIds: Set<string>;
  readonly pipelineIds: Set<string>;
  invalidated: boolean;
  readonly onHold: Set<() => void>;
}
const preparing = new Set<PendingStart>();
const currentStart = new AsyncLocalStorage<PendingStart>();

function startMatchesHold(
  start: PendingStart,
  scheduleId: string,
  pipelineIds?: ReadonlySet<string>,
): boolean {
  if (start.id === scheduleId || start.relatedIds.has(scheduleId)) return true;
  if (pipelineIds) {
    for (const pid of pipelineIds) if (start.pipelineIds.has(pid)) return true;
  }
  return false;
}

export async function guardScheduleStart<T>(
  id: string,
  run: () => Promise<T>,
  scope?: {
    readonly relatedScheduleIds?: Iterable<string>;
    readonly pipelineIds?: Iterable<string>;
  },
): Promise<T> {
  const relatedIds = new Set<string>([id]);
  if (scope?.relatedScheduleIds) {
    for (const related of scope.relatedScheduleIds) relatedIds.add(related);
  }
  const pipelineIds = new Set<string>();
  if (scope?.pipelineIds) {
    for (const pid of scope.pipelineIds) pipelineIds.add(pid);
  }
  let invalidated = false;
  for (const related of relatedIds) {
    if (held.has(related)) {
      invalidated = true;
      break;
    }
  }
  if (!invalidated) {
    for (const pid of pipelineIds) {
      if (heldPipelines.has(pid)) {
        invalidated = true;
        break;
      }
    }
  }
  const start: PendingStart = {
    id,
    relatedIds,
    pipelineIds,
    invalidated,
    onHold: new Set(),
  };
  preparing.add(start);
  try {
    return await currentStart.run(start, run);
  } finally {
    preparing.delete(start);
  }
}

/**
 * Expands the active guarded start's scope once the schedule's workflow and
 * package owner are resolved, immediately invalidating it if any of them is
 * already held.
 */
export function scopeCurrentScheduleStart(scope: {
  readonly relatedScheduleIds?: Iterable<string>;
  readonly pipelineIds?: Iterable<string>;
}): void {
  const start = currentStart.getStore();
  if (!start) return;
  if (scope.relatedScheduleIds) {
    for (const related of scope.relatedScheduleIds) {
      start.relatedIds.add(related);
      if (held.has(related)) start.invalidated = true;
    }
  }
  if (scope.pipelineIds) {
    for (const pid of scope.pipelineIds) {
      start.pipelineIds.add(pid);
      if (heldPipelines.has(pid)) start.invalidated = true;
    }
  }
  if (start.invalidated) {
    for (const listener of start.onHold) listener();
  }
}

/**
 * Registers a callback invoked immediately if the active guarded start is
 * invalidated by a rollback hold (or immediately if it is already held).
 */
export function onCurrentScheduleStartHold(listener: () => void): () => void {
  const start = currentStart.getStore();
  if (!start) return () => undefined;
  if (start.invalidated || isCurrentStartHeld(start)) {
    start.invalidated = true;
    listener();
    return () => undefined;
  }
  start.onHold.add(listener);
  return () => {
    start.onHold.delete(listener);
  };
}

function isCurrentStartHeld(start: PendingStart): boolean {
  if (start.invalidated) return true;
  for (const related of start.relatedIds) if (held.has(related)) return true;
  for (const pid of start.pipelineIds) if (heldPipelines.has(pid)) return true;
  return false;
}

/**
 * Throws `SCHEDULE_FAIL_CLOSED_RUN_MESSAGE` if the active guarded start (or
 * `id`, when provided) is currently held or was invalidated by a rollback hold
 * since preparation began.
 */
export function assertCurrentScheduleStartAllowed(id?: string): void {
  if (id !== undefined && isScheduleHeldFailClosed(id))
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
  const start = currentStart.getStore();
  if (start && isCurrentStartHeld(start))
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
  if (
    (id !== undefined || start !== undefined) &&
    isRollbackBlocked(
      [...(id !== undefined ? [id] : []), ...(start ? start.relatedIds : [])],
      start ? start.pipelineIds : [],
    )
  )
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
}

export function assertScheduleLaunchAllowed(
  initiator: PipelineExecutionInitiator | undefined,
  pipelineId?: string,
): void {
  if (
    initiator?.kind === 'automation' &&
    isScheduleHeldFailClosed(initiator.automationId)
  )
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
  if (pipelineId !== undefined && isPipelineHeldFailClosed(pipelineId))
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
  const start = currentStart.getStore();
  if (start && isCurrentStartHeld(start))
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
  // A failed rollback can save a schedule off while the start prepared.
  if (
    isRollbackBlocked(
      [
        ...(initiator?.kind === 'automation' ? [initiator.automationId] : []),
        ...(start ? start.relatedIds : []),
      ],
      [
        ...(pipelineId !== undefined ? [pipelineId] : []),
        ...(start ? start.pipelineIds : []),
      ],
    )
  )
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
}

/** Holds `id` (and any owned/bundled `pipelineIds`) off; each hold is released by its own `release`. */
export function holdScheduleFailClosed(
  id: string,
  pipelineIds?: Iterable<string>,
): () => void {
  const heldPids = new Set<string>();
  if (pipelineIds) {
    for (const pid of pipelineIds) if (pid.length > 0) heldPids.add(pid);
  }
  for (const start of preparing) {
    if (startMatchesHold(start, id, heldPids)) {
      start.invalidated = true;
      for (const listener of start.onHold) listener();
    }
  }
  held.set(id, (held.get(id) ?? 0) + 1);
  for (const pid of heldPids)
    heldPipelines.set(pid, (heldPipelines.get(pid) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (held.get(id) ?? 1) - 1;
    if (count <= 0) held.delete(id);
    else held.set(id, count);
    for (const pid of heldPids) {
      const pidCount = (heldPipelines.get(pid) ?? 1) - 1;
      if (pidCount <= 0) heldPipelines.delete(pid);
      else heldPipelines.set(pid, pidCount);
    }
  };
}

/** True while some hold keeps `id` (or any of `pipelineIds`) from running. */
export function isScheduleHeldFailClosed(
  id: string,
  pipelineIds?: Iterable<string>,
): boolean {
  if (held.has(id)) return true;
  if (pipelineIds) {
    for (const pid of pipelineIds) if (heldPipelines.has(pid)) return true;
  }
  const start = currentStart.getStore();
  return (
    start !== undefined &&
    (start.id === id || start.relatedIds.has(id)) &&
    isCurrentStartHeld(start)
  );
}

/** True while some active rollback hold keeps `pipelineId` from running. */
export function isPipelineHeldFailClosed(pipelineId: string): boolean {
  if (heldPipelines.has(pipelineId)) return true;
  const start = currentStart.getStore();
  return (
    start !== undefined &&
    start.pipelineIds.has(pipelineId) &&
    isCurrentStartHeld(start)
  );
}

/**
 * Records, durably, that `scheduleId` was saved off because its failed shared
 * update's package pin could not be put back. Keeps manual runs, sibling
 * schedules, and manual workflow runs blocked, across restarts, until the
 * owner schedule is repaired, updated, re-enabled, or removed. Rejects when
 * the record could not be saved; it is still honored in this process.
 */
export async function noteScheduleDisabledByFailedRollback(
  disabledSnapshot: ScheduledActivity,
  pipelineIds?: Iterable<string>,
  /** Recorded before the save off: holds the revision even while enabled. */
  options: { readonly pending?: boolean } = {},
): Promise<void> {
  const records = currentRecords();
  await records.done;
  const pids = new Set<string>();
  if (pipelineIds) {
    for (const pid of pipelineIds) if (pid.length > 0) pids.add(pid);
  }
  records.entries.set(disabledSnapshot.id, {
    scheduleId: disabledSnapshot.id,
    updatedAt: disabledSnapshot.updatedAt,
    definitionDigest:
      options.pending === true
        ? pendingDefinitionDigest(disabledSnapshot)
        : definitionDigest(disabledSnapshot),
    runDigest: runDigest(disabledSnapshot),
    pipelineIds: pids,
    pending: options.pending === true,
  });
  if (records.readFailed)
    throw new Error(
      'Could not update the automation rollback holds file because reading it failed.',
    );
  await persistRollbackDisabled(records);
}

export async function clearScheduleDisabledByFailedRollback(
  scheduleId: string,
): Promise<void> {
  const records = currentRecords();
  await records.done;
  if (records.readFailed) return;
  if (records.entries.delete(scheduleId))
    persistRollbackDisabledInBackground(records);
}

function stillDisabledByRollback(
  entry: RollbackDisabledSchedule,
  owner: ScheduledActivity | undefined,
): boolean {
  if (!owner) return false;
  // A pending hold was recorded before the save off: it holds while the
  // definition is unchanged apart from being turned off (or a run settling),
  // so a restart before the final record is written still refuses runs.
  if (entry.pending)
    return (
      owner.updatedAt === entry.updatedAt ||
      pendingDefinitionDigest(owner) === entry.definitionDigest
    );
  if (owner.enabled) return false;
  if (owner.updatedAt === entry.updatedAt) return true;
  // Only a run settling on the saved-off revision keeps it.
  return (
    runDigest(owner) !== entry.runDigest &&
    definitionDigest(owner) === entry.definitionDigest
  );
}

/**
 * True while any matching failed-rollback disabled entry is still active on
 * `activities` (its owner schedule still exists, is still disabled, and has
 * not been edited beyond a run settling). Stale entries are pruned.
 */
export function isRollbackDisabledActive(
  activities: readonly ScheduledActivity[],
  scheduleIds: Iterable<string>,
  pipelineIds?: Iterable<string>,
): boolean {
  const records = currentRecords();
  // Not loaded yet (callers await `whenRollbackDisabledLoaded` first), or
  // reading the file failed: refuse (fail closed).
  if (!records.loaded || records.readFailed) return true;
  if (records.entries.size === 0) return false;
  const wantedSchedules = new Set(scheduleIds);
  const wantedPipelines = new Set(pipelineIds ?? []);
  let pruned = false;
  let active = false;
  for (const entry of Array.from(records.entries.values())) {
    let matches = wantedSchedules.has(entry.scheduleId);
    if (!matches) {
      for (const pid of entry.pipelineIds) {
        if (wantedPipelines.has(pid)) {
          matches = true;
          break;
        }
      }
    }
    if (!matches) continue;
    const owner = activities.find((a) => a.id === entry.scheduleId);
    if (!stillDisabledByRollback(entry, owner)) {
      records.entries.delete(entry.scheduleId);
      pruned = true;
      continue;
    }
    active = true;
    break;
  }
  if (pruned) persistRollbackDisabledInBackground(records);
  return active;
}

export function hasRollbackDisabledForPipeline(pipelineId: string): boolean {
  const records = currentRecords();
  if (!records.loaded || records.readFailed) return true;
  for (const entry of records.entries.values()) {
    if (entry.pipelineIds.has(pipelineId)) return true;
  }
  return false;
}

/**
 * True when a failed-rollback record names any of `scheduleIds` (as its owner)
 * or `pipelineIds`, without pruning. The last check before a start dispatches:
 * its earlier, pruning check (`isRollbackDisabledActive`) let stale records go,
 * so one still here was recorded since and refuses the start (fail closed).
 */
export function isRollbackBlocked(
  scheduleIds: Iterable<string>,
  pipelineIds: Iterable<string> = [],
): boolean {
  const records = currentRecords();
  if (!records.loaded || records.readFailed) return true;
  if (records.entries.size === 0) return false;
  for (const id of scheduleIds) if (records.entries.has(id)) return true;
  for (const pid of pipelineIds)
    if (hasRollbackDisabledForPipeline(pid)) return true;
  return false;
}

/**
 * Whether a run of `pipelineId` (started by `initiator`) is refused right now,
 * without awaiting: a live hold, or a failed-rollback record naming either
 * (fail closed while the records are unread or unreadable). The last check
 * before a start dispatches, after {@link assertWorkflowRunNotHeldByRollback}
 * pruned the stale records.
 */
export function isWorkflowRunHeldNow(
  pipelineId: string | undefined,
  initiator?: PipelineExecutionInitiator,
): boolean {
  const scheduleIds =
    initiator?.kind === 'automation' ? [initiator.automationId] : [];
  const pipelineIds = pipelineId !== undefined ? [pipelineId] : [];
  return (
    scheduleIds.some((id) => isScheduleHeldFailClosed(id)) ||
    pipelineIds.some((id) => isPipelineHeldFailClosed(id)) ||
    isRollbackBlocked(scheduleIds, pipelineIds)
  );
}

/**
 * CAN-9910: the synchronous last check right before work of a saved run
 * commits (an executor resume or retry call, or each daemon send), after
 * every awaited preparation: nothing can yield between it and the commit.
 */
export function assertWorkflowRunNotHeldNow(
  pipelineId: string | undefined,
  initiator?: PipelineExecutionInitiator,
): void {
  if (isWorkflowRunHeldNow(pipelineId, initiator))
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
}

/**
 * CAN-9910: refuses a run of `pipelineId` (started by `initiator`) while a
 * rollback holds it or a schedule a failed rollback saved off still names it.
 * Used where work starts outside the schedule launch guards: a child
 * workflow, and a resume, retry or start over of a saved run. Fails closed
 * while the records are unreadable or the schedules cannot be listed.
 */
export async function assertWorkflowRunNotHeldByRollback(
  pipelineId: string | undefined,
  initiator?: PipelineExecutionInitiator,
): Promise<void> {
  const scheduleIds =
    initiator?.kind === 'automation' ? [initiator.automationId] : [];
  const pipelineIds = pipelineId !== undefined ? [pipelineId] : [];
  if (
    scheduleIds.some((id) => isScheduleHeldFailClosed(id)) ||
    pipelineIds.some((id) => isPipelineHeldFailClosed(id))
  )
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
  await whenRollbackDisabledLoaded();
  if (isRollbackBlocked(scheduleIds, pipelineIds)) {
    const { getAutomationsService } = await import('./service');
    const activities = await getAutomationsService()
      .allActivities()
      .catch(() => undefined);
    if (
      activities === undefined ||
      isRollbackDisabledActive(activities, scheduleIds, pipelineIds)
    )
      throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
  }
  // A hold taken while the schedules were listed refuses too.
  if (isWorkflowRunHeldNow(pipelineId, initiator))
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
}

/** Forgets the in-memory failed-rollback records (test helper to simulate a restart). */
export function resetRollbackDisabledForTests(): void {
  recordsByPath.clear();
}

/** Waits for queued failed-rollback record writes (test helper). */
export async function rollbackDisabledWritesSettledForTests(): Promise<void> {
  await Promise.all(Array.from(recordsByPath.values(), ({ writes }) => writes));
}

export const SCHEDULE_FAIL_CLOSED_RUN_MESSAGE =
  "This schedule is off until its update's package install is put back. Try again in a moment.";
