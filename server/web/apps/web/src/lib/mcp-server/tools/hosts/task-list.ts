import { z } from 'zod';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import {
  describedForHosts,
  hostRouteRunner,
  requireHostArgument,
  type HostToolSpec,
} from '../../host-tool';
import { listHosts } from '../../hosts';
import { hostIdSchema } from '../../host-wire';
import {
  hostTaskListInputSchema,
  hostTaskListResultSchema,
  taskListToolInputSchema,
  taskListToolResultSchema,
  TASK_LIST_ALL_HOSTS,
  TASK_LIST_MAX_HOSTS,
  type HostTaskListInput,
  type HostTaskListItem,
  type HostTaskListResult,
  type TaskListHostReport,
  type TaskListToolInput,
  type TaskListToolResult,
} from '../../host-wire/task-chat';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import {
  toolError,
  toolSuccessResult,
  type ToolError,
} from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { managedTaskListRoute } from '../cloud/cloud-task-list';
import { connectedTaskListRoute } from '../remote/remote-task-list';

const metadata = {
  name: 'task_list',
  title: 'List tasks',
  description:
    'Lists tasks for one host, or for every host this connection can use with host "all". Filter by activity to find tasks with work running (active) or waiting on you (blocked); each row names those chats in activeChats. lifecycle is open (active) or archived, not whether work is running. Filters apply before paging, and cursor pages stay bound to the same filters. A page can hold fewer rows than limit, even none, while nextCursor is set; keep paging until it is null.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing tasks',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 50,
    maxLimit: 50,
    cursorType: 'UUID',
  },
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: true,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'pending',
    path: null,
    testCase: null,
  },
  shippingPreconditions: [],
  shippingSlice: 'S6',
} satisfies Omit<
  HostToolSpec<HostTaskListInput, HostTaskListResult>,
  'input' | 'output'
>;

const runOnHost = hostRouteRunner({
  ...metadata,
  input: hostTaskListInputSchema,
  output: hostTaskListResultSchema,
  ...managedTaskListRoute,
  ...connectedTaskListRoute,
} satisfies HostToolSpec<HostTaskListInput, HostTaskListResult>);

const HOST_READ_CONCURRENCY = 6;
const PAGE_TIME_BUDGET_MS = 10_000;

const allHostsCursorSchema = z.strictObject({
  hosts: z
    .array(z.strictObject({ host: hostIdSchema, cursor: z.uuid().nullable() }))
    .min(1)
    .max(TASK_LIST_MAX_HOSTS),
});
type PendingHost = z.infer<typeof allHostsCursorSchema>['hosts'][number];

function invalidCursor(): ToolServiceOutcome<TaskListToolResult> {
  return {
    ok: false,
    error: toolError(
      'invalid_argument',
      'This cursor is invalid or has expired.',
    ),
  };
}

function hostReportError(
  error: ToolError,
): NonNullable<TaskListHostReport['error']> {
  const { kind, code, message, retry, retryAfterSeconds, connectUrl } = error;
  return {
    kind,
    code,
    message,
    retry,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    ...(connectUrl === undefined ? {} : { connectUrl }),
    ...(error.lastSeenAt === undefined ? {} : { lastSeenAt: error.lastSeenAt }),
  };
}

function pageText(
  items: readonly HostTaskListItem[],
  reports: readonly TaskListHostReport[],
): string {
  const listed = reports.filter((report) => report.status === 'listed');
  const unavailable = reports.filter(
    (report) => report.status === 'unavailable',
  );
  const loaded = `Loaded ${items.length} ${items.length === 1 ? 'task' : 'tasks'} from ${listed.length} ${listed.length === 1 ? 'host' : 'hosts'}.`;
  const unread = listed.filter((report) => report.activityUnavailable === true);
  const notes = [loaded];
  if (unavailable.length > 0) {
    const named = unavailable
      .map(
        (report) => `${report.host} (${report.error?.code ?? 'unavailable'})`,
      )
      .join(', ');
    notes.push(
      `Could not read ${named}; later pages leave ${unavailable.length === 1 ? 'it' : 'them'} out, so call task_list with that host to retry. See hosts.`,
    );
  }
  if (unread.length > 0) {
    notes.push(
      `Chat activity could not be read from ${unread.map((report) => report.host).join(', ')}, so running work there can show as idle (activityUnavailable).`,
    );
  }
  return notes.join(' ');
}

function pageFits(
  items: readonly HostTaskListItem[],
  reports: readonly TaskListHostReport[],
): boolean {
  return !toolSuccessResult(
    {
      host: TASK_LIST_ALL_HOSTS,
      items,
      nextCursor: '00000000-0000-4000-8000-000000000000',
      hosts: reports,
    },
    pageText(items, reports),
  ).isError;
}

async function listAllHosts(
  input: TaskListToolInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolServiceOutcome<TaskListToolResult>> {
  if (input.projectId !== undefined || input.organizationId !== undefined) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'projectId and organizationId apply to one host. Pass that host instead of "all".',
      ),
    };
  }
  const { limit, cursor } = input;
  const filters = {
    group: input.group,
    setup: input.setup,
    lifecycle: input.lifecycle,
    activity: input.activity,
    origin: input.origin,
    noCache: input.noCache,
  };
  const binding = {
    mode: 'all_hosts',
    group: filters.group,
    setup: filters.setup,
    lifecycle: filters.lifecycle ?? null,
    activity:
      filters.activity === undefined ? null : [...filters.activity].sort(),
    origin: filters.origin ?? 'all',
    noCache: filters.noCache ?? false,
    policy: context.policy,
  };

  let pending: PendingHost[];
  if (cursor === undefined) {
    pending = (await listHosts(context)).map((listed) => ({
      host: listed.host,
      cursor: null,
    }));
  } else {
    const parsed = allHostsCursorSchema.safeParse(
      await readToolCursor(context, {
        toolName: 'task_list',
        cursor,
        binding,
      }),
    );
    if (!parsed.success) return invalidCursor();
    pending = parsed.data.hosts;
  }

  const participants = pending.slice(0, limit);
  const share = Math.max(
    1,
    Math.floor(limit / Math.max(1, participants.length)),
  );

  const items: HostTaskListItem[] = [];
  const reports: TaskListHostReport[] = [];
  const remaining: PendingHost[] = [];
  let full = false;
  const pageDeadline = Date.now() + PAGE_TIME_BUDGET_MS;
  for (
    let start = 0;
    start < participants.length;
    start += HOST_READ_CONCURRENCY
  ) {
    const chunk = participants.slice(start, start + HOST_READ_CONCURRENCY);
    if (full || (start > 0 && Date.now() >= pageDeadline)) {
      remaining.push(...chunk);
      continue;
    }
    const outcomes = await Promise.all(
      chunk.map((entry) =>
        runOnHost(
          {
            ...filters,
            host: entry.host,
            limit: share,
            ...(entry.cursor === null ? {} : { cursor: entry.cursor }),
          },
          context,
        ),
      ),
    );
    for (const [index, outcome] of outcomes.entries()) {
      const entry = chunk[index];
      if (entry === undefined) continue;
      if (full) {
        remaining.push(entry);
        continue;
      }
      if (!outcome.ok) {
        const report: TaskListHostReport = {
          host: entry.host,
          status: 'unavailable',
          error: hostReportError(outcome.error),
        };
        if (!pageFits(items, [...reports, report])) {
          full = true;
          remaining.push(entry);
          continue;
        }
        reports.push(report);
        continue;
      }
      const report: TaskListHostReport = {
        host: entry.host,
        status: 'listed',
        ...(outcome.output.activityUnavailable === true
          ? { activityUnavailable: true as const }
          : {}),
      };
      if (
        !pageFits([...items, ...outcome.output.items], [...reports, report])
      ) {
        if (!pageFits(outcome.output.items, [report])) {
          const oversized: TaskListHostReport = {
            host: entry.host,
            status: 'unavailable',
            error: hostReportError(
              toolError(
                'resource_exhausted',
                'This host’s page is too large to list with other hosts. Call task_list with this host.',
              ),
            ),
          };
          if (pageFits(items, [...reports, oversized])) {
            reports.push(oversized);
            continue;
          }
        }
        full = true;
        remaining.push(entry);
        continue;
      }
      items.push(...outcome.output.items);
      reports.push(report);
      if (outcome.output.nextCursor !== null) {
        remaining.push({ host: entry.host, cursor: outcome.output.nextCursor });
      }
    }
  }
  remaining.push(...pending.slice(limit));

  const nextCursor =
    remaining.length === 0
      ? null
      : await createToolCursor(context, {
          toolName: 'task_list',
          binding,
          payload: { hosts: remaining },
        });
  return {
    ok: true,
    output: {
      host: TASK_LIST_ALL_HOSTS,
      items,
      nextCursor,
      hosts: reports,
    },
    text: pageText(items, reports),
  };
}

requireHostArgument(taskListToolInputSchema);

export const taskList = defineTool({
  ...metadata,
  description: describedForHosts(metadata.description, metadata.hostSupport),
  server: 'tasks',
  group: 'tasks',
  featureGates: [],
  input: taskListToolInputSchema,
  output: taskListToolResultSchema,
  run: (input, context) =>
    input.host === TASK_LIST_ALL_HOSTS
      ? listAllHosts(input, context)
      : runOnHost({ ...input, host: input.host }, context),
});
