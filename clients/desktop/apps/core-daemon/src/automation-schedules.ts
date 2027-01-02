import { join } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { AutomationStore } from '@canopy/core-runtime/node/automation/module';
import { firesLocally } from '@canopy/core-runtime/node/automation/occurrences';
import { readAutomationRunArchivePage } from '@canopy/core-runtime/node/automation/run-archive';
import {
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  readReceipts,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { DaemonWorkspaceContextStore } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  AutomationStateCommitSchema,
  CORE_AUTOMATION_SCHEDULE_ERROR_CODES as ERROR,
  CORE_AUTOMATION_SCHEDULE_MAX_ROWS,
  CORE_AUTOMATION_SCHEDULE_NAME_MAX,
  CORE_AUTOMATION_SCHEDULE_QUERY_DEFINITIONS,
  CORE_AUTOMATION_SCHEDULE_READ_GRANT,
  CoreAutomationScheduleLastRunSchema,
  CoreAutomationScheduleTimingSchema,
  StoredAutomationRunSchema,
  type CoreAutomationSchedule,
  type CoreAutomationScheduleLastRun,
  type CoreAutomationScheduleListResult,
  type CoreAutomationScheduleTiming,
} from '@canopy/protocol/canopy-core';
import {
  belongsReader,
  otherAccountUsedDataRoot,
  type ScheduleOwnershipScope,
} from './automation-schedule-ownership';
import {
  readSignedInViewer,
  type SignedInViewer,
} from './pipeline-definition-visibility';
import type { WorkAccount } from './resource-context-ports';
import type { PersonalOrgLinkResolver } from './telemetry-sync/data-root-readers';

export const CORE_AUTOMATION_SCHEDULE_READ_CALLER_GRANTS = [
  CORE_AUTOMATION_SCHEDULE_READ_GRANT,
] as const;

export interface DaemonAutomationSchedulesOptions {
  readonly dataRoot: string;
  readonly store: Pick<AutomationStore, 'get'>;
  readonly workspaceContext: () =>
    | Pick<DaemonWorkspaceContextStore, 'hold' | 'isCurrent'>
    | undefined;
  readonly account: () => Promise<WorkAccount>;
  readonly personalOrgLink: PersonalOrgLinkResolver;
}

const ActivitiesSchema = AutomationStateCommitSchema.shape.activities.element
  .pick({ id: true, name: true, enabled: true })
  .array();
type Activity = ReturnType<typeof ActivitiesSchema.parse>[number];

const RunSchema = StoredAutomationRunSchema.pick({
  activityId: true,
  status: true,
  startedAt: true,
  completedAt: true,
  skipReason: true,
});

function refuse(
  code: (typeof ERROR)[keyof typeof ERROR],
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind:
        code === ERROR.loggedOut || code === ERROR.organizationUnknown
          ? 'failed_precondition'
          : 'unavailable',
      code,
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

const organizationUnknown = (): CanopyOperationError =>
  refuse(
    ERROR.organizationUnknown,
    "Couldn't tell which organization is selected, so no schedules are shown.",
  );

function scopeOf(viewer: SignedInViewer): ScheduleOwnershipScope {
  const { stored, account, context, savedContext } = viewer;
  if (stored.status !== 'ok')
    throw refuse(
      ERROR.accountUnavailable,
      "Couldn't read the account, so no schedules are shown.",
    );
  const accountId = stored.entry?.accountId;
  if (!accountId || stored.credentialRefused === true)
    throw refuse(ERROR.loggedOut, 'Log in to see your schedules.');
  if (account.status !== 'ok' || context === null) throw organizationUnknown();
  const organizations = account.entry?.organizations;
  if (organizations === undefined && savedContext?.kind === 'organization')
    throw organizationUnknown();
  if (
    context.kind === 'organization' &&
    organizations?.some(
      ({ id }) => id.toLowerCase() === context.organizationId.toLowerCase(),
    ) !== true
  )
    throw organizationUnknown();
  return { accountId, context };
}

function instant(value: unknown): string | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) return undefined;
  const iso = new Date(at).toISOString();
  return iso.length === 24 ? iso : undefined;
}

async function readSaved(
  store: DaemonAutomationSchedulesOptions['store'],
  signal: AbortSignal,
): Promise<{
  readonly activities: readonly Activity[];
  readonly runs: readonly unknown[];
}> {
  try {
    const { state } = await store.get(signal);
    return {
      activities: ActivitiesSchema.parse(state?.activities ?? []),
      runs: state?.recentRuns ?? [],
    };
  } catch (error) {
    if (signal.aborted) throw error;
    throw refuse(ERROR.unreadable, "Couldn't read the saved schedules.", error);
  }
}

export function timingOf(schedule: unknown): CoreAutomationScheduleTiming {
  if (!isRecord(schedule)) return { kind: 'other' };
  const { kind, expression } = schedule;
  const parsed = CoreAutomationScheduleTimingSchema.safeParse(
    kind === 'one_time'
      ? { kind, runAt: instant(schedule.runAt) }
      : {
          kind,
          expression:
            typeof expression === 'string'
              ? expression.trim().replace(/\s+/g, ' ')
              : undefined,
        },
  );
  return parsed.success ? parsed.data : { kind: 'other' };
}

function lastRunFrom(
  status: unknown,
  at: string | undefined,
  skipReason?: unknown,
): CoreAutomationScheduleLastRun | undefined {
  const parsed = CoreAutomationScheduleLastRunSchema.safeParse({
    status,
    at,
    ...(status === 'skipped' && skipReason !== undefined && { skipReason }),
  });
  return parsed.success ? parsed.data : undefined;
}

function lastRunOfRow(row: unknown): CoreAutomationScheduleLastRun | undefined {
  const run = RunSchema.safeParse(row);
  return run.success
    ? lastRunFrom(
        run.data.status,
        instant(run.data.completedAt) ?? instant(run.data.startedAt),
        run.data.skipReason,
      )
    : undefined;
}

function latestRuns(rows: readonly unknown[]): ReadonlyMap<string, unknown> {
  const latest = new Map<
    string,
    { readonly at: number; readonly row: unknown }
  >();
  for (const row of rows) {
    const run = RunSchema.safeParse(row);
    if (!run.success) continue;
    const { activityId, startedAt } = run.data;
    const at = Date.parse(startedAt);
    const known = latest.get(activityId);
    if (Number.isFinite(at) && (known === undefined || at > known.at))
      latest.set(activityId, { at, row });
  }
  return new Map([...latest].map(([id, { row }]) => [id, row]));
}

async function lastRunOf(
  dataRoot: string,
  activity: Activity,
  recent: ReadonlyMap<string, unknown>,
): Promise<CoreAutomationScheduleLastRun | undefined> {
  const kept = lastRunOfRow(recent.get(activity.id));
  if (kept) return kept;
  const { lastResult } = activity;
  if (activity.lastRunAt === undefined && !isRecord(lastResult))
    return undefined;
  const archived = await readAutomationRunArchivePage(dataRoot, {
    activityId: activity.id,
    limit: 1,
  }).catch(() => undefined);
  const found = lastRunOfRow(archived?.runs[0]);
  if (found) return found;
  return isRecord(lastResult)
    ? lastRunFrom(lastResult.status, instant(lastResult.completedAt))
    : undefined;
}

async function scheduleRow(
  dataRoot: string,
  activity: Activity,
  recent: ReadonlyMap<string, unknown>,
): Promise<CoreAutomationSchedule> {
  const nextRunAt = activity.enabled ? instant(activity.nextRunAt) : undefined;
  const lastRun = await lastRunOf(dataRoot, activity, recent);
  return {
    id: activity.id,
    name: activity.name
      .slice(0, CORE_AUTOMATION_SCHEDULE_NAME_MAX)
      .replace(/[\uD800-\uDBFF]$/, ''),
    enabled: activity.enabled,
    timing: timingOf(activity.schedule),
    ...(nextRunAt !== undefined && { nextRunAt }),
    ...(lastRun !== undefined && { lastRun }),
  };
}

async function listFor(
  options: DaemonAutomationSchedulesOptions,
  scope: ScheduleOwnershipScope,
  signal: AbortSignal,
): Promise<CoreAutomationScheduleListResult> {
  const { dataRoot } = options;
  const saved = await readSaved(options.store, signal);
  if (saved.activities.length === 0) return { schedules: [], leftOut: [] };
  const receipts = await readReceipts(
    join(dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME),
  ).catch(() => null);
  if (receipts === null) return { schedules: [], leftOut: ['owner_unknown'] };
  const belongs = belongsReader(
    options,
    scope,
    receipts,
    await otherAccountUsedDataRoot(
      dataRoot,
      scope.accountId,
      receipts,
      saved.activities,
    ),
  );
  const recent = latestRuns(saved.runs);
  const schedules: CoreAutomationSchedule[] = [];
  const leftOut = new Set<
    CoreAutomationScheduleListResult['leftOut'][number]
  >();
  for (const activity of saved.activities.slice(
    0,
    CORE_AUTOMATION_SCHEDULE_MAX_ROWS,
  )) {
    signal.throwIfAborted();
    const verdict = await belongs(activity);
    if (verdict === 'theirs') continue;
    if (verdict === 'unknown') leftOut.add('owner_unknown');
    else if (!firesLocally({ executionLocation: activity.executionLocation }))
      leftOut.add('cloud');
    else schedules.push(await scheduleRow(dataRoot, activity, recent));
  }
  return { schedules, leftOut: [...leftOut].sort() };
}

export function createDaemonAutomationSchedulesModule(
  options: DaemonAutomationSchedulesOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.automation.schedules',
    plane: 'core',
    definitions: {
      queries: CORE_AUTOMATION_SCHEDULE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.automation.schedule.list': async (_params, { signal }) => {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const viewer = await readSignedInViewer(options);
            if (viewer.fence === null) continue;
            const listed = await listFor(options, scopeOf(viewer), signal);
            const after = await readSignedInViewer(options);
            if (after.fence === viewer.fence) return listed;
          }
          throw organizationUnknown();
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
