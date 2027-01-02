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

async function loadObservabilityReadModel(): Promise<ObservabilityReadModel> {
  const { getObservabilityService } = await import('../observability');
  const service = getObservabilityService();
  return routeObservabilityReadsOnDaemon(
    service,
    () => service.readRouteState(),
    (page) => service.enrichHistoryPage(page),
  );
}

const HISTORY_READ_LIMIT = 200;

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
      const first = await model.loadHistory(request);
      const wanted = first.entries.length;
      const entries: AgentAuditEntry[] = await visibleWorkflowEntries(
        first.entries,
      );
      const owner = selectedWorkflowOwnerKeyNow();
      let next = first.nextCursor;
      while (entries.length < wanted && next !== undefined) {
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

function ownerCursor(
  cursor: CanopyStreamCursor,
  owner: string,
): CanopyStreamCursor {
  return {
    ...cursor,
    daemonEpoch: `${cursor.daemonEpoch}${OWNER_EPOCH}${owner}`,
  };
}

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

export function createCoreObservabilityAdapter(): CoreObservabilityHandlers {
  let loaded: Promise<{
    service: ObservabilityReadModel;
    handlers: CoreObservabilityHandlers;
  }> | null = null;
  const load = (): Promise<{
    service: ObservabilityReadModel;
    handlers: CoreObservabilityHandlers;
  }> => {
    loaded ??= loadObservabilityReadModel().then((service) => ({
      service,
      handlers: createCoreObservabilityHandlers(
        withWorkflowScopeAccess(service),
      ),
    }));
    return loaded;
  };
  const resolve = async (): Promise<CoreObservabilityHandlers> =>
    (await load()).handlers;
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
        if (!(
          (caller.clientInstanceId === 'local-memory-usefulness' &&
            caller.principalId === 'local-desktop-user' &&
            caller.interfaceKind === 'desktop' &&
            caller.authorityId === LOCAL_DESKTOP_AUTHORITY_ID) ||
          isDaemonRoutableCaller(caller)
        ))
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
        if (selectDaemonAuditEvents()) {
          const { getObservabilityService } = await import('../observability');
          const service = getObservabilityService();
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
