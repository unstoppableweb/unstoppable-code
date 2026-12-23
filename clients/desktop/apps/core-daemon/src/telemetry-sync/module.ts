import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyStreamSink,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ConfigCommitEvents } from '@canopy/core-runtime/node/preferences/commit-events';
import {
  CORE_CONFIG_COMMITTED_EVENT,
  CORE_CONFIG_TELEMETRY_SYNC_GRANTS,
  CORE_CONFIG_TELEMETRY_SYNC_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_TELEMETRY_SYNC_OPERATIONS,
  CORE_CONFIG_TELEMETRY_SYNC_QUERY_DEFINITIONS,
  CORE_CONFIG_TELEMETRY_SYNC_STREAM_DEFINITIONS,
  CoreOrgProjectLinksListResultSchema,
  type CanopyCallerDescriptor,
  type CoreConfigTelemetrySyncStatusSnapshot,
} from '@canopy/protocol/canopy-core';
import type { OrgProjectCatalogService } from '@canopy/core-runtime/node/org-projects/catalog-service';
import {
  isReadFailure,
  type PersonalOrgLinkResolver,
} from './data-root-readers';
import {
  DaemonTelemetrySyncService,
  type DaemonTelemetrySyncServiceOptions,
} from './service';

export { CORE_CONFIG_TELEMETRY_SYNC_OPERATIONS };
export { DaemonTelemetrySyncService, type DaemonTelemetrySyncServiceOptions };

/**
 * Grant added only to the launching desktop's proven peer connection when the
 * daemon serves `core.config.telemetrySync.*` (CAN-9905). Never granted to
 * ordinary same-user peers, renderer windows, or remote clients.
 */
export const DAEMON_TELEMETRY_SYNC_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_CONFIG_TELEMETRY_SYNC_GRANTS.access];

function closedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.invalidState',
    message: 'Telemetry sync is shutting down.',
    retry: { kind: 'never' },
  });
}

function followSnapshots(
  sink: CanopyStreamSink<CoreConfigTelemetrySyncStatusSnapshot>,
  epoch: string,
  nextSequence: () => number,
  service: DaemonTelemetrySyncService,
): Promise<() => void> {
  let unsubscribe = (): void => undefined;
  unsubscribe = service.subscribeSnapshot((snapshot) => {
    if (
      sink.emitAt(
        { daemonEpoch: epoch, sequence: nextSequence() },
        snapshot,
      ) === null
    ) {
      unsubscribe();
    }
  });
  return Promise.resolve(unsubscribe);
}

/**
 * Resolves whether a Personal single-repo workspace is linked to a given
 * organization using the daemon's own `orgProjectCatalog` + `orgProjectLinks`
 * modules (matching `main/services/workspace-target.ts`). Fails closed
 * (`'unknown'`) when catalog refresh or link resolution fails.
 */
export function createDaemonPersonalOrgLinkResolver(options: {
  readonly catalog: Pick<OrgProjectCatalogService, 'peek' | 'refresh'>;
  readonly linksModule: RuntimeModule;
}): PersonalOrgLinkResolver {
  return async (projectId, organizationId, onReadFailure) => {
    const context = {
      kind: 'organization' as const,
      organizationId,
    };
    const snapshot = options.catalog.peek(context);
    if (snapshot === null || snapshot.stale) {
      try {
        await options.catalog.refresh(context);
      } catch (error) {
        if (isReadFailure(error)) onReadFailure?.();
        return 'unknown';
      }
    }
    const handler =
      options.linksModule.handlers.queries['core.orgProject.links.list'];
    if (!handler) return 'unknown';
    try {
      const raw = await handler(
        { organizationId },
        {
          requestId: `telemetry-sync-org-link:${randomUUID()}`,
          caller: {
            principalId: 'daemon:telemetry-sync',
            clientInstanceId: 'daemon:telemetry-sync',
            authorityId: 'daemon:local',
            interfaceKind: 'daemon',
            grants: [],
          },
          metadata: {},
          signal: new AbortController().signal,
        },
      );
      const parsed = CoreOrgProjectLinksListResultSchema.safeParse(raw);
      if (!parsed.success) return 'unknown';
      if (parsed.data.status === 'unknown') {
        // An offline refresh can resolve with a stale catalog.
        onReadFailure?.();
        return 'unknown';
      }
      if (parsed.data.status !== 'resolved') return 'unlinked';
      return parsed.data.links.some(
        (link) => link.personalWorkspaceId === projectId,
      )
        ? 'linked'
        : 'unlinked';
    } catch (error) {
      if (isReadFailure(error)) onReadFailure?.();
      return 'unknown';
    }
  };
}

export interface DaemonTelemetrySyncModuleHandle {
  readonly module: RuntimeModule;
  readonly service: DaemonTelemetrySyncService;
  /**
   * Begin write-capable queue/sync-map hydration and background timers AFTER
   * the daemon wins endpoint publication (CAN-9905). A losing same-root daemon
   * never calls `start()` and leaves both files untouched.
   */
  readonly start: () => void;
  readonly settle: () => Promise<void>;
}

export interface DaemonTelemetrySyncModuleOptions extends DaemonTelemetrySyncServiceOptions {
  readonly commitEvents?: ConfigCommitEvents;
  /**
   * When true (production `startCanopyDaemon`), `services[0].start` stays
   * passive and handlers refuse calls until `handle.start()` runs after
   * endpoint publication succeeds.
   */
  readonly deferStartUntilPublished?: boolean;
}

/**
 * `core.config.telemetrySync.*` over core-daemon's single-writer
 * `DaemonTelemetrySyncService` (CAN-9905).
 */
export function createDaemonTelemetrySyncModule(
  options: DaemonTelemetrySyncModuleOptions,
): DaemonTelemetrySyncModuleHandle {
  const { commitEvents, deferStartUntilPublished, ...serviceOptions } = options;
  const service = new DaemonTelemetrySyncService(serviceOptions);
  const epoch = randomUUID();
  let sequence = 0;
  let disposed = false;
  let activated = deferStartUntilPublished !== true;
  let unsubscribeCommitEvents: (() => void) | null = null;

  const ensureOpen = (): void => {
    if (disposed) throw closedError();
    if (!activated) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        code: 'core.config.invalidState',
        message: 'Telemetry sync is waiting for daemon publication.',
        retry: { kind: 'same_request', delayMs: 250 },
      });
    }
  };

  const subscribeCommitEvents = (): void => {
    if (!commitEvents || unsubscribeCommitEvents !== null || disposed) return;
    const sub = commitEvents.journal.subscribe(undefined, ({ event }) => {
      if (
        event.name !== CORE_CONFIG_COMMITTED_EVENT ||
        disposed ||
        !activated
      ) {
        return;
      }
      // Synchronously close upload admission and abort any in-flight ambient
      // send before the async preference/enforcement refresh resolves so a
      // committed opt-out cannot race a subsequent POST.
      service.triggerPolicyInvalidationAndRefresh();
    });
    if (sub.kind === 'subscribed') {
      unsubscribeCommitEvents = (): void => sub.unsubscribe();
    }
  };

  const start = (): void => {
    if (disposed) return;
    activated = true;
    subscribeCommitEvents();
    void service.ensureStarted().catch(() => undefined);
  };

  const module = defineRuntimeModule({
    name: 'core.config.telemetrySync',
    plane: 'core',
    definitions: {
      queries: CORE_CONFIG_TELEMETRY_SYNC_QUERY_DEFINITIONS,
      instructions: CORE_CONFIG_TELEMETRY_SYNC_INSTRUCTION_DEFINITIONS,
      streams: CORE_CONFIG_TELEMETRY_SYNC_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.config.telemetrySync.status.get': async () => {
          ensureOpen();
          await service.ensureStarted();
          return service.getSnapshot();
        },
        'core.config.telemetrySync.reconcile.getState': async (params) => {
          ensureOpen();
          return service.getReconcileState(params.projectId);
        },
        'core.config.telemetrySync.session.shareEligibility': async (
          params,
          context,
        ) => {
          ensureOpen();
          return service.getShareEligibility(
            {
              projectId: params.projectId,
              worktreeId: params.worktreeId,
              chatId: params.chatId,
              ...(params.useSelectedContext !== undefined
                ? { useSelectedContext: params.useSelectedContext }
                : {}),
              ...(params.selectedOrganizationId !== undefined
                ? { selectedOrganizationId: params.selectedOrganizationId }
                : {}),
            },
            context.signal,
          );
        },
      },
      instructions: {
        'core.config.telemetrySync.syncNow': async (params, context) => {
          ensureOpen();
          await service.flushAll({
            userInitiated: params.userInitiated ?? true,
            signal: context.signal,
          });
          return service.getSnapshot();
        },
        'core.config.telemetrySync.activity.record': async (params) => {
          ensureOpen();
          const recorded = await service.recordUserActivity(
            params.projectId,
            params.worktreeId,
            params.at,
          );
          return { recorded };
        },
        'core.config.telemetrySync.worktree.flush': async (params, context) => {
          ensureOpen();
          await service.flushWorktreeNow(
            params.projectId,
            params.worktreeId,
            context.signal,
          );
          return { flushed: true as const };
        },
        'core.config.telemetrySync.worktree.refreshMetadata': async (
          params,
        ) => {
          ensureOpen();
          const queued = await service.refreshWorktreeMetadata(
            params.projectId,
            params.worktreeId,
            params.targetOrganizationId,
          );
          return { queued };
        },
        'core.config.telemetrySync.worktree.drainForDeletion': async (
          params,
          context,
        ) => {
          ensureOpen();
          await service.drainWorktreeForDeletion(
            params.projectId,
            params.worktreeId,
            {
              signal: context.signal,
              ...(params.fenceOnly === true ? { fenceOnly: true } : {}),
            },
          );
          return { drained: true as const };
        },
        'core.config.telemetrySync.attention.record': async (params) => {
          ensureOpen();
          const queued = await service.recordAttention({
            projectId: params.projectId,
            worktreeId: params.worktreeId,
            chatId: params.chatId,
            state: params.state,
            reason: params.reason,
            ...(params.since !== undefined ? { since: params.since } : {}),
            ...(params.detail !== undefined ? { detail: params.detail } : {}),
          });
          return { queued };
        },
        'core.config.telemetrySync.preferences.refresh': async () => {
          ensureOpen();
          return service.refreshPreferencesAndEnforcement();
        },
        'core.config.telemetrySync.session.ingestForShare': async (
          params,
          context,
        ) => {
          ensureOpen();
          return service.ingestSessionForShare(
            {
              projectId: params.projectId,
              worktreeId: params.worktreeId,
              chatId: params.chatId,
              ...(params.useSelectedContext !== undefined
                ? { useSelectedContext: params.useSelectedContext }
                : {}),
              ...(params.selectedOrganizationId !== undefined
                ? { selectedOrganizationId: params.selectedOrganizationId }
                : {}),
            },
            context.signal,
          );
        },
        'core.config.telemetrySync.ingest.event': async (params) => {
          ensureOpen();
          const accepted = await service.ingestEvent(params);
          return { accepted };
        },
        'core.config.telemetrySync.reconcile.enqueue': async (params) => {
          ensureOpen();
          return service.enqueueReconciledPullRequests(
            params.projectId,
            params.payloads,
            { stateUpdate: params.stateUpdate === true },
          );
        },
      },
      streams: {
        'core.config.telemetrySync.status.events': async (
          _params,
          _context,
          sink,
        ) => {
          ensureOpen();
          await service.ensureStarted();
          return followSnapshots(
            sink,
            epoch,
            () => {
              sequence += 1;
              return sequence;
            },
            service,
          );
        },
      },
    },
    services: [
      {
        name: 'core.config.telemetrySync',
        plane: 'core',
        start: async (): Promise<void> => {
          if (disposed || !activated) return;
          subscribeCommitEvents();
          await service.ensureStarted();
        },
        stop: {
          3: async (signal?: AbortSignal): Promise<void> => {
            disposed = true;
            unsubscribeCommitEvents?.();
            unsubscribeCommitEvents = null;
            await service.dispose(signal);
          },
        },
      },
    ],
  });

  return {
    module,
    service,
    start,
    settle: (): Promise<void> => {
      disposed = true;
      unsubscribeCommitEvents?.();
      unsubscribeCommitEvents = null;
      return service.settle();
    },
  };
}
