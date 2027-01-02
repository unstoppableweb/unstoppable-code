import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const SCHEDULE_FAIL_CLOSED_RUN_MESSAGE =
  "This schedule is off until its update's package install is put back. Try again in a moment.";

export const SCHEDULE_UNDO_UNFINISHED_MESSAGE =
  "This schedule is stopped because an update to it or its workflow wasn't fully undone. Edit the updated schedule or install its update again.";

export interface RollbackHoldActivity {
  readonly id: string;
  readonly enabled?: unknown;
  readonly updatedAt?: unknown;
  readonly action?: unknown;
  readonly ownedPipeline?: unknown;
  readonly lastRunAt?: unknown;
  readonly lastResult?: unknown;
}

export interface RollbackDisabledSchedule {
  readonly scheduleId: string;
  readonly updatedAt: string;
  readonly definitionDigest: string;
  readonly undoneDigest?: string;
  readonly runDigest: string;
  readonly pipelineIds: ReadonlySet<string>;
  readonly pending: boolean;
}

function scheduleDefinition(
  activity: RollbackHoldActivity,
): Record<string, unknown> {
  const { ownedPipeline } = activity;
  const storedAction: unknown =
    typeof ownedPipeline === 'object' && ownedPipeline !== null
      ? Reflect.get(ownedPipeline, 'storedAction')
      : undefined;
  return {
    ...activity,
    action: storedAction ?? activity.action,
    ownedPipeline: undefined,
    workflowSchedule: undefined,
    updatedAt: undefined,
    lastRunAt: undefined,
    lastScheduledFor: undefined,
    lastResult: undefined,
    failureCount: undefined,
    failureStreakStartedAt: undefined,
    nextRunAt: undefined,
    usageLimitWait: undefined,
    memoryHold: undefined,
    workflowLimitWait: undefined,
  };
}

export function onlyRunSettled(
  saved: RollbackHoldActivity,
  current: RollbackHoldActivity,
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

export function definitionDigest(activity: RollbackHoldActivity): string {
  return digestOf(scheduleDefinition(activity));
}

export function pendingDefinitionDigest(
  activity: RollbackHoldActivity,
): string {
  return digestOf({
    ...scheduleDefinition(activity),
    enabled: undefined,
    disabledReason: undefined,
    workflowProvenance: undefined,
  });
}

export function runDigest(activity: RollbackHoldActivity): string {
  return digestOf({
    lastRunAt: activity.lastRunAt,
    lastResult: activity.lastResult,
  });
}

export function parseRollbackDisabledEntries(
  raw: string,
): RollbackDisabledSchedule[] {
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
    const undoneDigest = 'undoneDigest' in item ? item.undoneDigest : undefined;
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
      ...(typeof undoneDigest === 'string' && { undoneDigest }),
      runDigest: item.runDigest,
      pipelineIds,
      pending,
    });
  }
  return entries;
}

export function rollbackEntryInScope(
  entry: RollbackDisabledSchedule,
  scheduleIds: ReadonlySet<string>,
  pipelineIds: ReadonlySet<string>,
): boolean {
  if (scheduleIds.has(entry.scheduleId)) return true;
  for (const pid of entry.pipelineIds) if (pipelineIds.has(pid)) return true;
  return false;
}

export function stillDisabledByRollback(
  entry: RollbackDisabledSchedule,
  owner: RollbackHoldActivity | undefined,
): boolean {
  if (!owner) return false;
  if (entry.pending) {
    if (owner.updatedAt === entry.updatedAt) return true;
    const digest = pendingDefinitionDigest(owner);
    return digest === entry.definitionDigest || digest === entry.undoneDigest;
  }
  if (owner.enabled) return false;
  if (owner.updatedAt === entry.updatedAt) return true;
  return (
    runDigest(owner) !== entry.runDigest &&
    definitionDigest(owner) === entry.definitionDigest
  );
}

export function rollbackHoldsScope(
  entries: readonly RollbackDisabledSchedule[] | null,
  activities: readonly RollbackHoldActivity[],
  scope: {
    readonly scheduleIds: Iterable<string>;
    readonly pipelineIds: Iterable<string>;
  },
): boolean {
  if (entries === null) return true;
  const scheduleIds = new Set(scope.scheduleIds);
  const pipelineIds = new Set(scope.pipelineIds);
  return entries.some(
    (entry) =>
      rollbackEntryInScope(entry, scheduleIds, pipelineIds) &&
      stillDisabledByRollback(
        entry,
        activities.find((activity) => activity.id === entry.scheduleId),
      ),
  );
}
