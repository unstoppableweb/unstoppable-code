import {
  createCoreObservabilityHandlers,
  type CoreObservabilityHandlers,
  type ObservabilityReadModel,
} from '@canopy/core-runtime/observability';

import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  AgentAuditEntry,
  AgentAuditHistoryResponse,
} from '@canopy/protocol/observability';
import type {
  CanopyErrorPayload,
  CanopyStreamCursor,
} from '@canopy/protocol/canopy-core';
import {
  WorkflowChatScopeAccessError,
  resolveWorkflowScopeOwners,
  selectedWorkflowOwnerKeyNow,
  visibleWorkflowEntries,
  withoutHiddenWorkflowEntries,
} from '../pipeline-editor/workflow-scope-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  readAuditTranscriptOnDaemon,
  routeObservabilityReadsOnDaemon,
} from './daemon-observability-read-route';
import {
  isAuditEventsOutage,
  openAuditEventsOnDaemon,
  selectDaemonAuditEvents,
} from './daemon-observability-audit-events-route';

/*
 * Registers `core.observability.*` (CAN-4137) over the observability service
 * Electron main hosts, which is the single writer of the audit and usage
 * stores (CAN-4136, CAN-5078). Every client reads the same records through the
 * dispatcher. The service loads on the first call, never when the runtime is
 * built. The audit events stream is core-daemon's (CAN-9905): main publishes
 * its changes there and forwards the daemon's stream, keeping workflow scope
 * isolation and owner-bound cursors here; while the daemon can't serve it,
 * main's one in-process audit journal does.
 */

type ReadModelResolver = () => Promise<ObservabilityReadModel>;

async function loadObservabilityReadModel(): Promise<ObservabilityReadModel> {
  const { getObservabilityService } = await import('../observability');
  const service = getObservabilityService();
  return routeObservabilityReadsOnDaemon(
    service,
    () => service.readRouteState(),
    (page) => service.enrichHistoryPage(page),
  );
}

/** The most rows the service returns per history read. */
const HISTORY_READ_LIMIT = 200;

/**
 * CAN-8244 phase 01f2: every `core.observability.*` read leaves out the rows
 * of workflow assistant scopes the selected owner may not see. Transcript
 * reads are checked where the service resolves the row's scope. Updates pass
 * through unfiltered, because the audit journal they feed replays rows to
 * whoever is selected later; the audit events stream filters each item as
 * it is emitted instead.
 */
export function withWorkflowScopeAccess(
  model: ObservabilityReadModel,
): ObservabilityReadModel {
  return {
    loadAuditOverview: () => {
      const overview = model.loadAuditOverview();
      return {
        ...overview,
        recentEntries: withoutHiddenWorkflowEntries(overview.recentEntries),
      };
    },
    // The overview is filtered synchronously, so the pinned owners of its
    // workflow rows are looked up first, from the unfiltered rows: a cold
    // cache never hides the pinned owner's own rows. The lookup runs inside
    // the model's read, so rows a write or purge changes meanwhile are
    // read again rather than returned.
    readAuditOverview: async () => {
      const lookUpOwners = (
        overview: ReturnType<ObservabilityReadModel['loadAuditOverview']>,
      ): Promise<void> => resolveWorkflowScopeOwners(overview.recentEntries);
      let overview: ReturnType<ObservabilityReadModel['loadAuditOverview']>;
      if (model.readAuditOverview) {
        overview = await model.readAuditOverview(lookUpOwners);
      } else {
        await lookUpOwners(model.loadAuditOverview());
        overview = model.loadAuditOverview();
      }
      return {
        ...overview,
        recentEntries: withoutHiddenWorkflowEntries(overview.recentEntries),
      };
    },
    loadHistory: async (request): Promise<AgentAuditHistoryResponse> => {
      // Pages are picked and their cursor built from every row, so hidden
      // rows are skipped here: pages are filled from the following ones,
      // and the cursor names the last visible row, never a hidden one.
      const first = await model.loadHistory(request);
      const wanted = first.entries.length;
      const entries: AgentAuditEntry[] = await visibleWorkflowEntries(
        first.entries,
      );
      // A page filled from several reads is decided for one owner: a switch
      // between them refuses the page rather than mixing two owners' rows.
      const owner = selectedWorkflowOwnerKeyNow();
      let next = first.nextCursor;
      while (entries.length < wanted && next !== undefined) {
        // Each read scans the persisted audit files, so refills read the
        // largest page the service serves.
        const page = await model.loadHistory({
          ...request,
          cursor: next,
          limit: HISTORY_READ_LIMIT,
        });
        entries.push(...(await visibleWorkflowEntries(page.entries)));
        if (selectedWorkflowOwnerKeyNow() !== owner)
          throw new WorkflowChatScopeAccessError();
        next = page.nextCursor;
      }
      const kept = entries.slice(0, wanted);
      const more = entries.length > wanted || next !== undefined;
      const last = kept[kept.length - 1];
      return {
        ...first,
        entries: kept,
        nextCursor: more && last !== undefined ? last.id : undefined,
      };
    },
    loadTranscript: (request) => model.loadTranscript(request),
    loadUsageTimeseries: (request) => model.loadUsageTimeseries(request),
    loadUsageMetrics: (request) => model.loadUsageMetrics(request),
    loadUsageMetricsView: (request) => model.loadUsageMetricsView(request),
    loadUsageTabSummary: (request) => model.loadUsageTabSummary(request),
    getRetentionDays: () => model.getRetentionDays(),
    subscribe: (listener) => model.subscribe(listener),
  };
}

type AuditEventsSink = Parameters<
  CoreObservabilityHandlers['streams']['core.observability.audit.events']
>[2];
type AuditEventsItem = Parameters<AuditEventsSink['emitAt']>[1];

/**
 * One audit events item without the workflow rows the selected owner may not
 * see. Overviews are filtered too: core-daemon's holds every row main
 * published (CAN-9905); main's own journal already reads a filtered one.
 */
export function visibleAuditEventsItem(item: AuditEventsItem): AuditEventsItem {
  switch (item.kind) {
    case 'entries':
      return { ...item, entries: withoutHiddenWorkflowEntries(item.entries) };
    case 'overview':
      return {
        ...item,
        overview: {
          ...item.overview,
          recentEntries: withoutHiddenWorkflowEntries(
            item.overview.recentEntries,
          ),
        },
      };
    case 'retention':
      return item;
  }
}

const OWNER_EPOCH = '~owner:';

const AUDIT_SNAPSHOT_REQUIRED: CanopyErrorPayload = {
  kind: 'failed_precondition',
  code: 'core.observability.snapshotRequired',
  message:
    'The audit cursor belongs to another stream. Reopen the stream without a cursor.',
  retry: {
    kind: 'after_refresh',
    resource: 'core.observability.audit.events',
  },
};

/** A journal cursor as the client sees it: bound to the selected owner. */
function ownerCursor(
  cursor: CanopyStreamCursor,
  owner: string,
): CanopyStreamCursor {
  return {
    ...cursor,
    daemonEpoch: `${cursor.daemonEpoch}${OWNER_EPOCH}${owner}`,
  };
}

/**
 * The journal cursor a client resumes from, or null when it was issued
 * under another owner and the client must start again from an overview.
 */
function journalCursor(
  cursor: CanopyStreamCursor,
  owner: string,
): CanopyStreamCursor | null {
  const suffix = `${OWNER_EPOCH}${owner}`;
  if (!cursor.daemonEpoch.endsWith(suffix)) return null;
  return {
    ...cursor,
    daemonEpoch: cursor.daemonEpoch.slice(0, -suffix.length),
  };
}

/**
 * The audit events sink for a stream opened under one owner. Each item's
 * hidden workflow rows are left out as it is emitted, live or replayed, and
 * an item left with no row is skipped. Cursors carry the owner, so a cursor
 * that skipped another owner's rows never resumes under that owner, and the
 * stream ends with snapshotRequired as soon as another owner is selected.
 */
function withVisibleAuditEvents(
  sink: AuditEventsSink,
  owner: string,
): AuditEventsSink {
  let ended = false;
  const ownerChanged = (): boolean => {
    if (ended) return true;
    if (selectedWorkflowOwnerKeyNow() === owner) return false;
    ended = true;
    sink.end('error', AUDIT_SNAPSHOT_REQUIRED);
    return true;
  };
  return {
    buffered: () => sink.buffered?.() ?? 0,
    emit: (item, onCursorAssigned) =>
      ownerChanged()
        ? null
        : sink.emit(visibleAuditEventsItem(item), onCursorAssigned),
    emitAt: (cursor, item) => {
      if (ownerChanged()) return null;
      const at = ownerCursor(cursor, owner);
      const visible = visibleAuditEventsItem(item);
      if (
        item.kind === 'entries' &&
        visible.kind === 'entries' &&
        item.entries.length > 0 &&
        visible.entries.length === 0
      )
        return at;
      return sink.emitAt(at, visible);
    },
    end: (outcome, error) => {
      ended = true;
      sink.end(outcome, error);
    },
    endAt: (cursor, outcome, error) => {
      ended = true;
      sink.endAt(ownerCursor(cursor, owner), outcome, error);
    },
  };
}

export function createCoreObservabilityAdapter(
  readModel: ReadModelResolver = loadObservabilityReadModel,
): CoreObservabilityHandlers {
  // The handlers read through the workflow scope wrapper; the service's own
  // model is kept for the owner lookups below.
  let loaded: Promise<{
    service: ObservabilityReadModel;
    handlers: CoreObservabilityHandlers;
  }> | null = null;
  const load = (): Promise<{
    service: ObservabilityReadModel;
    handlers: CoreObservabilityHandlers;
  }> => {
    loaded ??= readModel().then((service) => ({
      service,
      handlers: createCoreObservabilityHandlers(
        withWorkflowScopeAccess(service),
      ),
    }));
    return loaded;
  };
  const resolve = async (): Promise<CoreObservabilityHandlers> =>
    (await load()).handlers;
  // The stream's opening overview is filtered synchronously, so the pinned
  // owners of its workflow rows are looked up first, from the unfiltered
  // rows: a cold cache never hides the pinned owner's own rows from an
  // overview it then has no reason to read again.
  const resolveWithOverviewOwners =
    async (): Promise<CoreObservabilityHandlers> => {
      const { service, handlers } = await load();
      await resolveWorkflowScopeOwners(
        service.loadAuditOverview().recentEntries,
      );
      return handlers;
    };
  return {
    queries: {
      'core.observability.audit.list': async (params, context) =>
        (await resolve()).queries['core.observability.audit.list'](
          params,
          context,
        ),
      'core.observability.audit.transcript.get': async (params, context) => {
        const local = async (): ReturnType<
          ObservabilityReadModel['loadTranscript']
        > =>
          (await resolve()).queries['core.observability.audit.transcript.get'](
            params,
            context,
          );
        const { caller } = context;
        if (
          readModel !== loadObservabilityReadModel ||
          !(
            (caller.clientInstanceId === 'local-memory-usefulness' &&
              caller.principalId === 'local-desktop-user' &&
              caller.interfaceKind === 'desktop' &&
              caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID) ||
            isDaemonRoutableCaller(caller)
          )
        )
          return local();
        const { getObservabilityService } = await import('../observability');
        return readAuditTranscriptOnDaemon(
          params,
          () => getObservabilityService().readRouteState(),
          local,
        );
      },
      'core.observability.usage.query': async (params, context) =>
        (await resolve()).queries['core.observability.usage.query'](
          params,
          context,
        ),
      // The overview's owners are looked up on the rows it reads.
      'core.observability.summary.get': async (params, context) =>
        (await resolve()).queries['core.observability.summary.get'](
          params,
          context,
        ),
    },
    streams: {
      'core.observability.audit.events': async (params, context, sink) => {
        const owner = selectedWorkflowOwnerKeyNow();
        const cursor = params.cursor ?? null;
        const resumed = cursor === null ? null : journalCursor(cursor, owner);
        if (cursor !== null && resumed === null)
          throw new CanopyOperationError(AUDIT_SNAPSHOT_REQUIRED);
        const journalParams = { ...params, cursor: resumed };
        const visible = withVisibleAuditEvents(sink, owner);
        if (
          readModel === loadObservabilityReadModel &&
          selectDaemonAuditEvents()
        ) {
          const { getObservabilityService } = await import('../observability');
          const service = getObservabilityService();
          // The daemon holds the rows main published, so their owners are
          // looked up from main's own overview before it is filtered.
          await resolveWorkflowScopeOwners(
            service.loadAuditOverview().recentEntries,
          );
          try {
            return await openAuditEventsOnDaemon(
              service,
              journalParams,
              visible,
              (item) => service.projectFeedItem(item),
            );
          } catch (error) {
            if (!isAuditEventsOutage(error)) throw error;
          }
        }
        const stream = (await resolveWithOverviewOwners()).streams[
          'core.observability.audit.events'
        ];
        return stream(journalParams, context, visible);
      },
    },
  };
}
