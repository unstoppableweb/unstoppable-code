import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import {
  SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
  definitionDigest,
  parseRollbackDisabledEntries,
  pendingDefinitionDigest,
  rollbackEntryInScope,
  runDigest,
  stillDisabledByRollback,
  type RollbackDisabledSchedule,
} from '@canopy/core-runtime/node/automation/rollback-holds';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { PipelineExecutionInitiator } from '@canopy/execution-engine/types/pipeline';
import { writeStoreFileDurably } from '../lib/durable-store-write';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getAutomationRollbackHoldsFilePath } from '../lib/paths';

export { SCHEDULE_FAIL_CLOSED_RUN_MESSAGE };

const held = new Map<string, number>();
const heldPipelines = new Map<string, number>();

interface RollbackDisabledRecords {
  readonly path: string;
  readonly entries: Map<string, RollbackDisabledSchedule>;
  readonly undoing: Map<string, RollbackDisabledSchedule>;
  loaded: boolean;
  readFailed: boolean;
  rereading: boolean;
  savingAgain: boolean;
  done: Promise<void>;
  writes: Promise<void>;
}

const recordsByPath = new Map<string, RollbackDisabledRecords>();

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

function currentRecords(): RollbackDisabledRecords {
  const filePath = getAutomationRollbackHoldsFilePath();
  const existing = recordsByPath.get(filePath);
  if (existing) return existing;
  const records: RollbackDisabledRecords = {
    path: filePath,
    entries: new Map(),
    undoing: new Map(),
    loaded: false,
    readFailed: false,
    rereading: false,
    savingAgain: false,
    done: Promise.resolve(),
    writes: Promise.resolve(),
  };
  recordsByPath.set(filePath, records);
  records.done = loadRecords(records);
  return records;
}

export function whenRollbackDisabledLoaded(): Promise<void> {
  const records = currentRecords();
  if (records.loaded && records.readFailed && !records.rereading) {
    records.rereading = true;
    records.done = loadRecords(records)
      .then(() => {
        if (
          !records.readFailed &&
          records.entries.size + records.undoing.size > 0
        )
          void persistOrSaveAgain(records);
      })
      .finally(() => {
        records.rereading = false;
      });
  }
  return records.done;
}

export function isRollbackDisabledLoaded(): boolean {
  return currentRecords().loaded;
}

function persistRollbackDisabled(
  records: RollbackDisabledRecords,
): Promise<void> {
  const saved = new Map([...records.entries, ...records.undoing]);
  const entries = Array.from(saved.values(), (entry) => ({
    scheduleId: entry.scheduleId,
    updatedAt: entry.updatedAt,
    definitionDigest: entry.definitionDigest,
    ...(entry.undoneDigest !== undefined && {
      undoneDigest: entry.undoneDigest,
    }),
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

const SAVE_AGAIN_MS = [1_000, 5_000, 15_000, 60_000] as const;

function saveAgain(records: RollbackDisabledRecords, tries = 0): void {
  if (tries === 0 && records.savingAgain) return;
  records.savingAgain = true;
  const wait = SAVE_AGAIN_MS[Math.min(tries, SAVE_AGAIN_MS.length - 1)];
  setTimeout(() => {
    void persistRollbackDisabled(records).then(
      () => {
        records.savingAgain = false;
      },
      () => saveAgain(records, tries + 1),
    );
  }, wait).unref?.();
}

async function persistOrSaveAgain(
  records: RollbackDisabledRecords,
): Promise<void> {
  await persistRollbackDisabled(records).catch((error: unknown) => {
    logMainProcessWarn(
      '[automations] Could not save the schedules a failed update turned off; trying again',
      error,
    );
    saveAgain(records);
  });
}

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
): Promise<T> {
  const start: PendingStart = {
    id,
    relatedIds: new Set([id]),
    pipelineIds: new Set(),
    invalidated: held.has(id),
    onHold: new Set(),
  };
  preparing.add(start);
  try {
    return await currentStart.run(start, run);
  } finally {
    preparing.delete(start);
  }
}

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

export interface ScheduleUndo {
  readonly current: ScheduledActivity;
  readonly undone?: ScheduledActivity;
}

function noUnreadFile(records: RollbackDisabledRecords): void {
  if (records.readFailed)
    throw new Error(
      'Could not update the automation rollback holds file because reading it failed.',
    );
}

export async function saveScheduleUndoHolds(
  undos: readonly ScheduleUndo[],
  pipelineIds: Iterable<string>,
): Promise<void> {
  if (undos.length === 0) return;
  const records = currentRecords();
  await records.done;
  const pids = [...pipelineIds].filter((pid) => pid.length > 0);
  for (const { current, undone } of undos)
    records.undoing.set(current.id, {
      scheduleId: current.id,
      updatedAt: current.updatedAt,
      definitionDigest: pendingDefinitionDigest(current),
      ...(undone && { undoneDigest: pendingDefinitionDigest(undone) }),
      runDigest: runDigest(current),
      pipelineIds: new Set([
        ...pids,
        ...(records.entries.get(current.id)?.pipelineIds ?? []),
      ]),
      pending: true,
    });
  noUnreadFile(records);
  await persistRollbackDisabled(records);
}

export function keepScheduleUndoHold(
  id: string,
  current: ScheduledActivity | undefined,
): void {
  const { entries, undoing } = currentRecords();
  const hold = undoing.get(id);
  if (hold)
    entries.set(id, {
      ...hold,
      ...(current && {
        updatedAt: current.updatedAt,
        definitionDigest: pendingDefinitionDigest(current),
      }),
    });
}

export async function removeScheduleUndoHold(id: string): Promise<void> {
  const records = currentRecords();
  if (!records.undoing.delete(id) || records.readFailed) return;
  await persistOrSaveAgain(records);
}

export type EarlierRollbackHold = Pick<
  RollbackDisabledSchedule,
  'pending' | 'pipelineIds'
>;

export async function earlierRollbackHold(
  schedule: ScheduledActivity,
): Promise<EarlierRollbackHold | undefined> {
  const records = currentRecords();
  await records.done;
  const entry = records.entries.get(schedule.id);
  return entry && stillDisabledByRollback(entry, schedule) ? entry : undefined;
}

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

export function isPipelineHeldFailClosed(pipelineId: string): boolean {
  if (heldPipelines.has(pipelineId)) return true;
  const start = currentStart.getStore();
  return (
    start !== undefined &&
    start.pipelineIds.has(pipelineId) &&
    isCurrentStartHeld(start)
  );
}

export async function noteScheduleDisabledByFailedRollback(
  disabledSnapshot: ScheduledActivity,
  pipelineIds?: Iterable<string>,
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
  noUnreadFile(records);
  await persistRollbackDisabled(records);
}

export async function clearScheduleDisabledByFailedRollback(
  scheduleId: string,
): Promise<void> {
  const records = currentRecords();
  await records.done;
  if (records.readFailed) return;
  if (records.entries.delete(scheduleId)) await persistOrSaveAgain(records);
}

export function isRollbackDisabledActive(
  activities: readonly ScheduledActivity[],
  scheduleIds: Iterable<string>,
  pipelineIds?: Iterable<string>,
): boolean {
  const records = currentRecords();
  if (!records.loaded || records.readFailed) return true;
  if (records.entries.size === 0) return false;
  const wantedSchedules = new Set(scheduleIds);
  const wantedPipelines = new Set(pipelineIds ?? []);
  let pruned = false;
  let active = false;
  for (const entry of Array.from(records.entries.values())) {
    if (!rollbackEntryInScope(entry, wantedSchedules, wantedPipelines))
      continue;
    const owner = activities.find((a) => a.id === entry.scheduleId);
    if (!stillDisabledByRollback(entry, owner)) {
      records.entries.delete(entry.scheduleId);
      pruned = true;
      continue;
    }
    active = true;
    break;
  }
  if (pruned) void persistOrSaveAgain(records);
  return active;
}

export function isHeldByUnfinishedUndo(
  activities: readonly ScheduledActivity[],
  scheduleIds: readonly string[],
  pipelineIds: readonly string[],
): boolean {
  const records = currentRecords();
  return (
    records.loaded &&
    !records.readFailed &&
    !scheduleIds.some((id) => isScheduleHeldFailClosed(id, pipelineIds)) &&
    isRollbackDisabledActive(activities, scheduleIds, pipelineIds)
  );
}

export function dropEndedRollbackHolds(
  activities: readonly ScheduledActivity[],
): void {
  const records = currentRecords();
  if (!records.loaded || records.readFailed || records.entries.size === 0)
    return;
  const byId = new Map(activities.map((activity) => [activity.id, activity]));
  let dropped = false;
  for (const [id, entry] of [...records.entries])
    if (!stillDisabledByRollback(entry, byId.get(id)))
      dropped = records.entries.delete(id) || dropped;
  if (dropped) void persistOrSaveAgain(records);
}

export function hasRollbackDisabledForPipeline(pipelineId: string): boolean {
  const records = currentRecords();
  if (!records.loaded || records.readFailed) return true;
  for (const entry of records.entries.values()) {
    if (entry.pipelineIds.has(pipelineId)) return true;
  }
  return false;
}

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

export function assertWorkflowRunNotHeldNow(
  pipelineId: string | undefined,
  initiator?: PipelineExecutionInitiator,
): void {
  if (isWorkflowRunHeldNow(pipelineId, initiator))
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
}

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
  if (isWorkflowRunHeldNow(pipelineId, initiator))
    throw new Error(SCHEDULE_FAIL_CLOSED_RUN_MESSAGE);
}
