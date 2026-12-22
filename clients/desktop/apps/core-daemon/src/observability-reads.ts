import {
  buildAgentAuditTranscriptStorageKey,
  projectAuditTranscript,
  worktreeTranscriptScope,
} from '@canopy/core-runtime/node/audit-transcript';
import { assertNoSymlinkChain } from './chat-host-reads';
import {
  readConfinedWorkspaceManifest,
  UnservedSearchScopeError,
} from './chat-host-search';
import type {
  AgentAuditHistoryRequest,
  AgentAuditHistoryResponse,
  AgentAuditTranscriptRequest,
  AgentAuditTranscriptResponse,
} from '@canopy/protocol/observability';
import { worktreeSavedReferences } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  bucketEntries,
  buildAuditDayWindow,
  compareEntries,
  buildUsageMetricsResponse,
  computeCountsTimeseries,
  computeDistributionTimeseries,
  computeMetricsView,
  computeTabSummary,
  createAuditEventsStreamHandler,
  getRetentionCutoffTime,
  PublishedAuditFeed,
  isAuditFileInsideWindow,
  isStartedAtInsideRange,
  isUsageEventInsideRange,
  isUsageEventWithinRetention,
  matchesHistoryRequest,
  matchesUsageMetricsRequest,
  normalizeAuditEntry,
  normalizeUsageMetricEvent,
  safeJsonParse,
  toIsoDay,
  toDelegationStatisticsEvent,
  upsertUsageEventById,
  type StatisticsEvent,
} from '@canopy/core-runtime/observability';
import {
  CORE_OBSERVABILITY_AUDIT_FEED_INSTRUCTIONS,
  CORE_OBSERVABILITY_GRANTS,
  CORE_OBSERVABILITY_STREAMS,
  CORE_QUERY_DEFINITIONS,
  type ObservabilitySummaryGetParams,
  type ObservabilitySummaryGetResult,
  type ObservabilityUsageQueryParams,
  type ObservabilityUsageQueryResult,
} from '@canopy/protocol/canopy-core';
import type {
  AgentAuditEntry,
  UsageMetricEvent,
  UsageMetricsRequest,
  UsageMetricsResponse,
  UsageMetricsViewRequest,
  UsageMetricsViewResponse,
  UsageTabSummaryRequest,
  UsageTabSummaryResponse,
  UsageTimeseriesRequest,
  UsageTimeseriesResponse,
} from '@canopy/protocol/observability';

/*
 * CAN-9905: the daemon's read-only `core.observability.audit.list`,
 * `core.observability.usage.query` and
 * `core.observability.summary.get` (tab summary) over the data root's
 * persisted JSONL day files (`agent-observability/usage-events/*.jsonl` and
 * `agent-observability/audit/*.jsonl`). Electron main stays the single writer
 * of the observability stores. The daemon reads only files main has already
 * flushed and never writes, locks, repairs or prunes anything.
 *
 * `core.observability.summary.get` with `kind: 'overview'` returns the
 * retention and the newest retained persisted audit rows (CAN-9913), the same
 * rows an unfiltered first audit list page holds. Electron main projects
 * Vault-verified transcript availability and current worktree owners onto them
 * and applies workflow scope isolation (`withWorkflowScopeAccess`); it serves
 * the overview itself while it holds running or unflushed rows.
 *
 * The daemon owns the audit events feed (`core.observability.audit.events`).
 * Electron main writes the audit store and publishes each change it applies,
 * running and unflushed rows included, with
 * `core.observability.audit.publish`; the daemon holds the published overview,
 * journals the changes and serves every stream. Main never calls back.
 */

/**
 * The grants the launching desktop's proven peer holds: the observability
 * reads above and the audit events stream, and publishing its audit changes.
 */
export const CORE_OBSERVABILITY_READ_CALLER_GRANTS = [
  CORE_OBSERVABILITY_GRANTS.read,
  CORE_OBSERVABILITY_GRANTS.auditPublish,
] as const;

const DEFAULT_AUDIT_RETENTION_DAYS = 7;
const MIN_AUDIT_RETENTION_DAYS = 1;
const MAX_AUDIT_RETENTION_DAYS = 90;

export interface DaemonObservabilityReadHostOptions {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
}

export interface DaemonObservabilityReadHost {
  readonly dataRoot: string;
  readonly auditDir: string;
  readonly usageEventsDir: string;
  readonly preferencesPath: string;
}

export function createDaemonObservabilityReadHost(
  options: DaemonObservabilityReadHostOptions,
): DaemonObservabilityReadHost {
  const observabilityDir = join(options.dataRoot, 'agent-observability');
  return {
    dataRoot: options.dataRoot,
    auditDir: join(observabilityDir, 'audit'),
    usageEventsDir: join(observabilityDir, 'usage-events'),
    preferencesPath: join(options.dataRoot, 'preferences.json'),
  };
}

function clampRetentionDays(value: number): number {
  const rounded = Math.round(value);
  if (rounded < MIN_AUDIT_RETENTION_DAYS) return MIN_AUDIT_RETENTION_DAYS;
  if (rounded > MAX_AUDIT_RETENTION_DAYS) return MAX_AUDIT_RETENTION_DAYS;
  return rounded;
}

/**
 * The audit retention in the preferences envelope (`preferences.json`, or
 * `preferences.last-good.json` when the primary is missing or unusable), as
 * Electron main's preference reader resolves it; the default otherwise.
 */
export async function readAuditRetentionDays(
  host: DaemonObservabilityReadHost,
): Promise<number> {
  for (const path of [
    host.preferencesPath,
    join(dirname(host.preferencesPath), 'preferences.last-good.json'),
  ]) {
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch {
      continue;
    }
    const record = readPreferencesEnvelopeRecord(safeJsonParse(raw));
    if (!record) continue;
    const value = record.auditRetentionDays;
    return typeof value === 'number' && Number.isFinite(value)
      ? clampRetentionDays(value)
      : DEFAULT_AUDIT_RETENTION_DAYS;
  }
  return DEFAULT_AUDIT_RETENTION_DAYS;
}

function isEntryWithinRetention(
  entry: AgentAuditEntry,
  retentionDays: number,
): boolean {
  return (
    new Date(entry.startedAt).getTime() >= getRetentionCutoffTime(retentionDays)
  );
}

async function readJsonlDayFilenames(
  directory: string,
  startDate?: string,
  endDate?: string,
): Promise<string[]> {
  let filenames: string[];
  try {
    filenames = await readdir(directory);
  } catch {
    return [];
  }
  const dayWindow = buildAuditDayWindow(startDate, endDate);
  return filenames
    .filter((name) => isAuditFileInsideWindow(name, dayWindow))
    .sort((left, right) => left.localeCompare(right));
}

async function loadAuditEntriesForChatTurnHydration(
  host: DaemonObservabilityReadHost,
  retentionDays: number,
  auditEntryIds: ReadonlySet<string>,
  startDate?: string,
  endDate?: string,
): Promise<Map<string, AgentAuditEntry>> {
  const entriesById = new Map<string, AgentAuditEntry>();
  const sortedFiles = await readJsonlDayFilenames(
    host.auditDir,
    startDate,
    endDate,
  );
  for (const filename of sortedFiles) {
    if (entriesById.size === auditEntryIds.size) {
      break;
    }
    try {
      const contents = await readFile(join(host.auditDir, filename), 'utf8');
      for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parsed = safeJsonParse(trimmed);
        if (!parsed) continue;
        const entry = normalizeAuditEntry(parsed);
        if (
          entry &&
          auditEntryIds.has(entry.id) &&
          isEntryWithinRetention(entry, retentionDays) &&
          isStartedAtInsideRange(entry.startedAt, startDate, endDate)
        ) {
          entriesById.set(entry.id, entry);
        }
      }
    } catch {
      // Ignore corrupt or disappearing day files.
    }
  }
  return entriesById;
}

async function hydrateChatTurnAuditFields(
  host: DaemonObservabilityReadHost,
  retentionDays: number,
  eventsById: Map<string, UsageMetricEvent>,
  startDate: string | undefined,
  endDate: string | undefined,
  fields: { readonly tokens: boolean; readonly cost: boolean },
): Promise<void> {
  const missingAuditEntryIds = new Set<string>();
  for (const event of eventsById.values()) {
    if (event.type !== 'chat_turn_completed' || !event.auditEntryId) {
      continue;
    }
    if (fields.tokens && !event.tokens) {
      missingAuditEntryIds.add(event.auditEntryId);
    }
    if (
      fields.cost &&
      event.totalCostUsd === undefined &&
      event.observedCost?.totalUsd === undefined
    ) {
      missingAuditEntryIds.add(event.auditEntryId);
    }
  }
  if (missingAuditEntryIds.size === 0) {
    return;
  }

  const entriesById = await loadAuditEntriesForChatTurnHydration(
    host,
    retentionDays,
    missingAuditEntryIds,
    startDate,
    endDate,
  );

  for (const [eventId, event] of Array.from(eventsById.entries())) {
    if (event.type !== 'chat_turn_completed' || !event.auditEntryId) {
      continue;
    }
    const entry = entriesById.get(event.auditEntryId);
    if (!entry) continue;
    let next = event;
    if (fields.tokens && !next.tokens) {
      next = { ...next, tokens: entry.tokens };
    }
    if (
      fields.cost &&
      next.totalCostUsd === undefined &&
      next.observedCost?.totalUsd === undefined
    ) {
      const totalCostUsd = entry.totalCostUsd ?? entry.observedCost?.totalUsd;
      if (totalCostUsd !== undefined) {
        next = { ...next, totalCostUsd };
      }
    }
    if (next !== event) {
      eventsById.set(eventId, next);
    }
  }
}

async function loadUsageEventsInWindow(
  host: DaemonObservabilityReadHost,
  retentionDays: number,
  startDate?: string,
  endDate?: string,
  options: {
    readonly hydrateChatTurnTokens?: boolean;
    readonly hydrateChatTurnCost?: boolean;
  } = {},
): Promise<UsageMetricEvent[]> {
  const sortedFiles = await readJsonlDayFilenames(
    host.usageEventsDir,
    startDate,
    endDate,
  );
  const eventsById = new Map<string, UsageMetricEvent>();
  for (const filename of sortedFiles) {
    try {
      const contents = await readFile(
        join(host.usageEventsDir, filename),
        'utf8',
      );
      for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parsed = safeJsonParse(trimmed);
        const event = parsed ? normalizeUsageMetricEvent(parsed) : null;
        if (!event || !isUsageEventWithinRetention(event)) continue;
        upsertUsageEventById(eventsById, event);
      }
    } catch {
      // Ignore corrupt or disappearing day files.
    }
  }

  if (options.hydrateChatTurnTokens || options.hydrateChatTurnCost) {
    await hydrateChatTurnAuditFields(
      host,
      retentionDays,
      eventsById,
      startDate,
      endDate,
      {
        tokens: options.hydrateChatTurnTokens === true,
        cost: options.hydrateChatTurnCost === true,
      },
    );
  }

  return Array.from(eventsById.values());
}

async function loadManagedDelegationStatisticsEvents(
  host: DaemonObservabilityReadHost,
  retentionDays: number,
): Promise<StatisticsEvent[]> {
  const sortedFiles = await readJsonlDayFilenames(host.auditDir);
  const entriesById = new Map<string, AgentAuditEntry>();
  for (const filename of sortedFiles) {
    try {
      const contents = await readFile(join(host.auditDir, filename), 'utf8');
      for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parsed = safeJsonParse(trimmed);
        const entry = parsed ? normalizeAuditEntry(parsed) : null;
        if (
          entry?.eventType === 'managed_delegation' &&
          isEntryWithinRetention(entry, retentionDays)
        ) {
          entriesById.set(entry.id, entry);
        }
      }
    } catch {
      // Ignore corrupt or disappearing day files.
    }
  }

  const events: StatisticsEvent[] = [];
  for (const entry of entriesById.values()) {
    const projected = toDelegationStatisticsEvent(entry);
    if (projected !== null) {
      events.push(projected);
    }
  }
  return events;
}

async function readUsageTimeseries(
  host: DaemonObservabilityReadHost,
  request: UsageTimeseriesRequest,
): Promise<UsageTimeseriesResponse> {
  const retentionDays = await readAuditRetentionDays(host);
  const dataset = request.dataset ?? { kind: 'tokens' };
  if (dataset.kind === 'tokens') {
    const sortedFiles = await readJsonlDayFilenames(
      host.auditDir,
      request.startDate,
      request.endDate,
    );
    const entriesById = new Map<string, AgentAuditEntry>();
    for (const filename of sortedFiles) {
      try {
        const contents = await readFile(join(host.auditDir, filename), 'utf8');
        for (const line of contents.split('\n')) {
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          const parsed = safeJsonParse(trimmed);
          if (!parsed) continue;
          const entry = normalizeAuditEntry(parsed);
          if (
            entry &&
            isEntryWithinRetention(entry, retentionDays) &&
            isStartedAtInsideRange(
              entry.startedAt,
              request.startDate,
              request.endDate,
            )
          ) {
            entriesById.set(entry.id, entry);
          }
        }
      } catch {
        // Ignore corrupt day files.
      }
    }
    return {
      kind: 'tokens',
      buckets: bucketEntries(Array.from(entriesById.values()), request.bucket, {
        startDate: request.startDate,
        endDate: request.endDate,
      }),
    };
  }

  const usageEvents = await loadUsageEventsInWindow(
    host,
    retentionDays,
    request.startDate,
    request.endDate,
    {
      hydrateChatTurnTokens:
        dataset.kind === 'tab-counts' && dataset.tab === 'tokens',
      hydrateChatTurnCost:
        dataset.kind === 'tab-counts' && dataset.tab === 'cost',
    },
  );
  const events: StatisticsEvent[] =
    dataset.tab === 'cost' || dataset.tab === 'tokens'
      ? [
          ...usageEvents,
          ...(await loadManagedDelegationStatisticsEvents(host, retentionDays)),
        ]
      : usageEvents;

  if (dataset.kind === 'tab-counts') {
    return {
      kind: 'tab-counts',
      buckets: computeCountsTimeseries(
        {
          tab: dataset.tab,
          series: dataset.series,
          bucket: request.bucket,
          startDate: request.startDate,
          endDate: request.endDate,
        },
        events,
      ),
    };
  }

  return {
    kind: 'tab-distribution',
    buckets: computeDistributionTimeseries(
      {
        tab: dataset.tab,
        metric: dataset.metric,
        bucket: request.bucket,
        startDate: request.startDate,
        endDate: request.endDate,
      },
      events,
    ),
  };
}

async function readUsageMetrics(
  host: DaemonObservabilityReadHost,
  request: UsageMetricsRequest,
): Promise<UsageMetricsResponse> {
  const retentionDays = await readAuditRetentionDays(host);
  const sortedFiles = await readJsonlDayFilenames(
    host.usageEventsDir,
    request.startDate,
    request.endDate,
  );
  const eventsById = new Map<string, UsageMetricEvent>();
  for (const filename of sortedFiles) {
    try {
      const contents = await readFile(
        join(host.usageEventsDir, filename),
        'utf8',
      );
      for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parsed = safeJsonParse(trimmed);
        const event = parsed ? normalizeUsageMetricEvent(parsed) : null;
        if (
          !event ||
          !isUsageEventWithinRetention(event) ||
          !isUsageEventInsideRange(event, request.startDate, request.endDate) ||
          !matchesUsageMetricsRequest(event, request)
        ) {
          continue;
        }
        upsertUsageEventById(eventsById, event);
      }
    } catch {
      // Ignore corrupt or disappearing day files.
    }
  }
  return buildUsageMetricsResponse(
    Array.from(eventsById.values()),
    request,
    retentionDays,
  );
}

async function readUsageMetricsView(
  host: DaemonObservabilityReadHost,
  request: UsageMetricsViewRequest,
): Promise<UsageMetricsViewResponse> {
  const retentionDays = await readAuditRetentionDays(host);
  const usageEvents = await loadUsageEventsInWindow(
    host,
    retentionDays,
    undefined,
    undefined,
    {
      hydrateChatTurnTokens: request.tab === 'tokens',
      hydrateChatTurnCost: request.tab === 'cost',
    },
  );
  const events: StatisticsEvent[] =
    request.tab === 'cost' || request.tab === 'tokens'
      ? [
          ...usageEvents,
          ...(await loadManagedDelegationStatisticsEvents(host, retentionDays)),
        ]
      : usageEvents;
  return computeMetricsView(request, events);
}

async function readUsageTabSummary(
  host: DaemonObservabilityReadHost,
  request: UsageTabSummaryRequest,
): Promise<UsageTabSummaryResponse> {
  const retentionDays = await readAuditRetentionDays(host);
  const usageEvents = await loadUsageEventsInWindow(
    host,
    retentionDays,
    undefined,
    undefined,
    {
      hydrateChatTurnTokens: request.tab === 'tokens',
      hydrateChatTurnCost: request.tab === 'cost',
    },
  );
  const events: StatisticsEvent[] =
    request.tab === 'cost' || request.tab === 'tokens'
      ? [
          ...usageEvents,
          ...(await loadManagedDelegationStatisticsEvents(host, retentionDays)),
        ]
      : usageEvents;
  return computeTabSummary(request.tab, events);
}

/** The most audit rows one list page returns, and the default page size. */
const AUDIT_LIST_MAX_LIMIT = 200;
const AUDIT_LIST_DEFAULT_LIMIT = 50;
/** The recent audit rows the overview holds, as many as main keeps live. */
const AUDIT_OVERVIEW_ENTRY_LIMIT = 200;

/**
 * `core.observability.audit.list` over the persisted audit day files: the
 * retained rows that match the history filters, newest first, one page from
 * the cursor. A worktree filter also matches rows saved under the worktree's
 * older ID. Rows are returned as stored: Electron main projects workflow
 * transcript availability (Vault, CAN-9055), the context workspace and current
 * worktree owners onto the page, and serves the list itself while it holds
 * running or unflushed rows.
 */
export async function readDaemonObservabilityAuditList(
  host: DaemonObservabilityReadHost,
  request: AgentAuditHistoryRequest,
): Promise<AgentAuditHistoryResponse> {
  return readAuditListPage(host, request, await readAuditRetentionDays(host));
}

async function readAuditListPage(
  host: DaemonObservabilityReadHost,
  request: AgentAuditHistoryRequest,
  retentionDays: number,
  signal?: AbortSignal,
): Promise<AgentAuditHistoryResponse> {
  const savedReferences =
    request.projectId && request.worktreeId
      ? worktreeSavedReferences(request.projectId, request.worktreeId)
      : undefined;
  const anyWorktreeRequest = { ...request, worktreeId: undefined };
  const matchesRequest = (entry: AgentAuditEntry): boolean =>
    savedReferences
      ? entry.worktreeId !== undefined &&
        savedReferences.includes(entry.worktreeId) &&
        matchesHistoryRequest(entry, anyWorktreeRequest)
      : matchesHistoryRequest(entry, request);
  const limit = Math.min(
    AUDIT_LIST_MAX_LIMIT,
    Math.max(1, request.limit ?? AUDIT_LIST_DEFAULT_LIMIT),
  );
  const cursor = request.cursor;
  const sortedFiles = (
    await readJsonlDayFilenames(
      host.auditDir,
      request.startDate,
      request.endDate,
    )
  ).reverse();
  const persisted = new Map<string, AgentAuditEntry>();
  for (const filename of sortedFiles) {
    // A cancelled or expired call stops scanning between day files.
    signal?.throwIfAborted();
    try {
      const contents = await readFile(join(host.auditDir, filename), 'utf8');
      for (const line of contents.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parsed = safeJsonParse(trimmed);
        const entry = parsed
          ? normalizeAuditEntry(parsed, { complete: true })
          : null;
        if (entry && isEntryWithinRetention(entry, retentionDays))
          persisted.set(entry.id, entry);
      }
    } catch {
      // Ignore corrupt or disappearing day files.
    }
    // Newer days are read first: stop once the page and its cursor are in.
    let matches = 0;
    for (const entry of persisted.values())
      if (matchesRequest(entry)) matches++;
    const needed = cursor === undefined ? limit : limit + persisted.size;
    if (matches >= needed && (cursor === undefined || persisted.has(cursor)))
      break;
  }
  const filtered = Array.from(persisted.values())
    .filter(matchesRequest)
    .sort(compareEntries);
  const startIndex =
    cursor === undefined
      ? 0
      : Math.max(0, filtered.findIndex((entry) => entry.id === cursor) + 1);
  const entries = filtered.slice(startIndex, startIndex + limit);
  return startIndex + limit < filtered.length
    ? { entries, nextCursor: filtered[startIndex + limit - 1]?.id }
    : { entries };
}

export async function readDaemonObservabilityUsageQuery(
  host: DaemonObservabilityReadHost,
  params: ObservabilityUsageQueryParams,
): Promise<ObservabilityUsageQueryResult> {
  switch (params.kind) {
    case 'timeseries':
      return {
        kind: 'timeseries',
        result: await readUsageTimeseries(host, params.request),
      };
    case 'metrics':
      return {
        kind: 'metrics',
        result: await readUsageMetrics(host, params.request),
      };
    case 'view':
      return {
        kind: 'view',
        result: await readUsageMetricsView(host, params.request),
      };
  }
}

export async function readDaemonObservabilitySummaryGet(
  host: DaemonObservabilityReadHost,
  params: ObservabilitySummaryGetParams,
  signal?: AbortSignal,
): Promise<ObservabilitySummaryGetResult> {
  if (params.kind === 'overview') {
    // One retention read, so the rows match the retention reported.
    const retentionDays = await readAuditRetentionDays(host);
    const page = await readAuditListPage(
      host,
      { limit: AUDIT_OVERVIEW_ENTRY_LIMIT },
      retentionDays,
      signal,
    );
    return {
      kind: 'overview',
      overview: {
        version: 1,
        historicalMode: 'forward-only',
        retentionDays,
        recentEntries: page.entries,
      },
    };
  }
  return {
    kind: 'tab',
    result: await readUsageTabSummary(host, params.request),
  };
}

// Only completed, attributable, ordinary worktree turns are eligible. Never
// open a plaintext sidecar on the strength of the requested ID alone.
async function readWorktreeTranscript(
  host: DaemonObservabilityReadHost,
  request: AgentAuditTranscriptRequest,
): Promise<AgentAuditTranscriptResponse> {
  const scope = worktreeTranscriptScope(request);
  const unsupported = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This transcript requires the desktop history service.',
      retry: { kind: 'never' },
    });
  if (!scope) throw unsupported();
  const transcriptDay = request.startedAt.slice(0, 10);
  const root = host.dataRoot;
  async function read(parts: string[]): Promise<string> {
    const segments = ['agent-observability', ...parts];
    if (
      !(await assertNoSymlinkChain(
        root,
        segments,
        'file',
        await realpath(root),
      ))
    )
      throw unsupported();
    const path = join(root, ...segments);
    // Allow room for the transcript truncation marker. Day files aggregate turns.
    const maxBytes =
      parts[0] === 'audit' ? 64 * 1024 * 1024 : 8 * 1024 * 1024 + 64 * 1024;
    if ((await stat(path)).size > maxBytes) throw unsupported();
    return readFile(path, 'utf8');
  }
  try {
    const audit = await read(['audit', toIsoDay(request.startedAt) + '.jsonl']);
    let retained: AgentAuditEntry | undefined;
    for (const line of audit.split('\n')) {
      const row = safeJsonParse(line);
      const entry = row && normalizeAuditEntry(row);
      if (
        !entry ||
        entry.id !== request.id ||
        entry.eventType !== request.eventType ||
        entry.startedAt !== request.startedAt
      )
        continue;
      if (
        entry.projectId !== scope.projectId ||
        entry.worktreeId !== scope.worktreeId ||
        entry.chatId !== scope.chatId
      )
        throw new CanopyOperationError({
          kind: 'permission_denied',
          message: 'The transcript scope could not be verified.',
          retry: { kind: 'never' },
        });
      retained = entry;
    }
    if (!retained || retained.status === 'running' || !retained.completedAt)
      throw unsupported();
    await readConfinedWorkspaceManifest(root, scope.projectId);
    const text = await read([
      'transcripts',
      transcriptDay,
      buildAgentAuditTranscriptStorageKey(request) + '.jsonl',
    ]);
    return projectAuditTranscript(text, 8 * 1024 * 1024, retained.provider);
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (error instanceof UnservedSearchScopeError) throw unsupported();
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'The transcript could not be read.',
      retry: { kind: 'same_request' },
    });
  }
}

/**
 * `core.observability.audit.list`, `core.observability.usage.query` and
 * `core.observability.summary.get` (overview and tab) over the daemon's host,
 * and the audit events feed: `core.observability.audit.publish` from the
 * ingest host and the `core.observability.audit.events` stream it feeds.
 */
export function createCoreObservabilityReadModule(
  host: DaemonObservabilityReadHost,
  feed: PublishedAuditFeed = new PublishedAuditFeed(),
): RuntimeModule {
  const auditEvents = createAuditEventsStreamHandler(feed);
  return defineRuntimeModule({
    name: 'core.observability.read',
    plane: 'core',
    definitions: {
      queries: {
        'core.observability.audit.list':
          CORE_QUERY_DEFINITIONS['core.observability.audit.list'],
        'core.observability.audit.transcript.get':
          CORE_QUERY_DEFINITIONS['core.observability.audit.transcript.get'],
        'core.observability.usage.query':
          CORE_QUERY_DEFINITIONS['core.observability.usage.query'],
        'core.observability.summary.get':
          CORE_QUERY_DEFINITIONS['core.observability.summary.get'],
      },
      instructions: CORE_OBSERVABILITY_AUDIT_FEED_INSTRUCTIONS,
      streams: CORE_OBSERVABILITY_STREAMS,
    },
    handlers: {
      queries: {
        'core.observability.audit.list': (params) =>
          readDaemonObservabilityAuditList(host, params),
        'core.observability.audit.transcript.get': (params) =>
          readWorktreeTranscript(host, params),
        'core.observability.usage.query': (params) =>
          readDaemonObservabilityUsageQuery(host, params),
        'core.observability.summary.get': (params, context) =>
          readDaemonObservabilitySummaryGet(host, params, context.signal),
      },
      instructions: {
        'core.observability.audit.publish': (params) => ({
          applied: feed.publish(params),
        }),
      },
      streams: {
        // No stream opens before the ingest host's first overview arrives.
        'core.observability.audit.events': async (params, context, sink) => {
          feed.assertReady();
          return auditEvents(params, context, sink);
        },
      },
    },
  });
}
