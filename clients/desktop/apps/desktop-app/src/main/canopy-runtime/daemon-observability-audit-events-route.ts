import { randomUUID } from 'node:crypto';

import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { CoreObservabilityHandlers } from '@canopy/core-runtime/observability';
import {
  CORE_OBSERVABILITY_GRANTS,
  OBSERVABILITY_AUDIT_PUBLISH_MAX_EVENTS,
  OBSERVABILITY_AUDIT_RESYNC_REQUIRED,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type ObservabilityAuditOverview,
  type ObservabilityAuditPublishEvent,
} from '@canopy/protocol/canopy-core';
import type { AgentObservabilityUpdateEvent } from '@canopy/protocol/observability';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_OBSERVABILITY_AUDIT_EVENTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const OP_PUBLISH = 'core.observability.audit.publish' as const;
const OP_EVENTS = 'core.observability.audit.events' as const;
const PUBLISH_MAX_BYTES = 4 * 1024 * 1024;
const PUBLISH_QUEUE_MAX_EVENTS = 2_000;
const PUBLISH_DEADLINE_MS = 15_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonAuditEvents(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_OBSERVABILITY_AUDIT_EVENTS_PLATFORMS[platform] === true
  );
}

function auditEventsUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

function notAdvertised(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: "This version of the app's background service has no audit feed.",
    retry: { kind: 'never' },
  });
}

function payloadOf(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function isResyncRequired(error: unknown): boolean {
  return payloadOf(error)?.code === OBSERVABILITY_AUDIT_RESYNC_REQUIRED;
}

function isPermanentRefusal(error: unknown): boolean {
  if (daemonUnreachableReason(error) !== null || isResyncRequired(error))
    return false;
  const kind = payloadOf(error)?.kind;
  return (
    kind === 'invalid_argument' ||
    kind === 'permission_denied' ||
    kind === 'capability_unavailable' ||
    kind === 'failed_precondition'
  );
}

export function isAuditEventsOutage(error: unknown): boolean {
  if (daemonUnreachableReason(error) !== null) return true;
  const kind = payloadOf(error)?.kind;
  return (
    kind === 'unavailable' ||
    kind === 'capability_unavailable' ||
    kind === 'resource_exhausted' ||
    kind === 'deadline_exceeded'
  );
}

const owner = new AbortController();

const CONNECTIONS = {
  publish: {
    clientInstanceId: 'electron-main:observability-audit-publish',
    grants: [CORE_OBSERVABILITY_GRANTS.auditPublish],
    kind: 'operations',
    operation: OP_PUBLISH,
  },
  events: {
    clientInstanceId: 'electron-main:observability-audit-events',
    grants: [CORE_OBSERVABILITY_GRANTS.read],
    kind: 'streams',
    operation: OP_EVENTS,
  },
} as const;

async function acquireSession(
  connection: keyof typeof CONNECTIONS,
): Promise<ElectronDaemonClient> {
  if (!selectDaemonAuditEvents()) throw auditEventsUnavailable();
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled('observability_reads', true);
  if (health.isLatched()) throw auditEventsUnavailable();
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const { clientInstanceId, grants, kind, operation } = CONNECTIONS[connection];
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has(kind, operation)) throw notAdvertised();
  return session;
}

export interface AuditPublisherSource {
  loadAuditOverview(): ObservabilityAuditOverview;
  subscribe(
    listener: (event: AgentObservabilityUpdateEvent) => void,
  ): () => void;
}

export interface AuditPublishBatch {
  readonly publisher: string;
  readonly sequence: number;
  readonly events: ObservabilityAuditPublishEvent[];
}

export interface AuditPublishTarget {
  readonly session: object;
  send(batch: AuditPublishBatch): Promise<void>;
}

async function daemonPublishTarget(): Promise<AuditPublishTarget> {
  const session = await acquireSession('publish');
  return {
    session,
    send: async (batch): Promise<void> => {
      try {
        await session.instruction(OP_PUBLISH, batch, {
          signal: AbortSignal.timeout(PUBLISH_DEADLINE_MS),
        });
      } catch (error) {
        throw session.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      }
    },
  };
}

function overviewEvent(
  overview: ObservabilityAuditOverview,
): ObservabilityAuditPublishEvent {
  return {
    kind: 'overview',
    overview: {
      version: overview.version,
      historicalMode: overview.historicalMode,
      retentionDays: overview.retentionDays,
      recentEntries: overview.recentEntries,
    },
  };
}

function eventBytes(event: ObservabilityAuditPublishEvent): number {
  return Buffer.byteLength(JSON.stringify(event) ?? '', 'utf8');
}

export class DaemonAuditPublisher {
  private readonly publisher = randomUUID();
  private sequence = 0;
  private queue: ObservabilityAuditPublishEvent[] = [];
  private overviewDue = true;
  private synced: object | null = null;
  private draining: Promise<void> | null = null;
  private held = false;
  private lastError: Error | null = null;
  private unsubscribe: (() => void) | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = RETRY_MIN_MS;

  constructor(private readonly source: AuditPublisherSource) {}

  start(): void {
    this.unsubscribe ??= this.source.subscribe((event) => this.note(event));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.queue = [];
    this.overviewDue = true;
    this.synced = null;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  async publishNow(): Promise<void> {
    this.start();
    this.held = false;
    do {
      await this.drain();
      if (this.held) throw this.lastError ?? auditEventsUnavailable();
    } while (this.pending());
  }

  private pending(): boolean {
    return this.overviewDue || this.queue.length > 0;
  }

  resync(): void {
    this.overviewDue = true;
  }

  private note(event: AgentObservabilityUpdateEvent): void {
    switch (event.type) {
      case 'usage':
        return;
      case 'snapshot':
        this.overviewDue = true;
        break;
      case 'entries':
        if (event.entries.length === 0) return;
        this.queue.push({ kind: 'entries', entries: [...event.entries] });
        break;
      case 'retention':
        this.queue.push({
          kind: 'retention',
          retentionDays: event.retentionDays,
        });
        break;
    }
    if (this.queue.length > PUBLISH_QUEUE_MAX_EVENTS) this.overviewDue = true;
    if (this.overviewDue) this.queue = [];
    void this.drain();
  }

  private drain(): Promise<void> {
    if (this.held) return Promise.resolve();
    this.draining ??= this.run()
      .then(
        () => {
          this.retryDelayMs = RETRY_MIN_MS;
          if (this.retryTimer !== null) clearTimeout(this.retryTimer);
          this.retryTimer = null;
        },
        (error: unknown) => {
          this.held = true;
          this.lastError =
            error instanceof Error ? error : auditEventsUnavailable();
          if (!isPermanentRefusal(error)) this.scheduleRetry();
        },
      )
      .finally(() => {
        this.draining = null;
        if (!this.held && this.unsubscribe !== null && this.pending())
          void this.drain();
      });
    return this.draining;
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null || this.unsubscribe === null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.held = false;
      void this.drain();
    }, this.retryDelayMs);
    this.retryTimer.unref?.();
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_MAX_MS);
  }

  private nextBatch(): AuditPublishBatch {
    this.sequence += 1;
    if (this.overviewDue) {
      this.queue = [];
      this.overviewDue = false;
      return {
        publisher: this.publisher,
        sequence: this.sequence,
        events: [overviewEvent(this.source.loadAuditOverview())],
      };
    }
    const events: ObservabilityAuditPublishEvent[] = [];
    let bytes = 0;
    for (const event of this.queue) {
      if (events.length >= OBSERVABILITY_AUDIT_PUBLISH_MAX_EVENTS) break;
      const size = eventBytes(event);
      if (events.length > 0 && bytes + size > PUBLISH_MAX_BYTES) break;
      events.push(event);
      bytes += size;
    }
    this.queue = this.queue.slice(events.length);
    return { publisher: this.publisher, sequence: this.sequence, events };
  }

  private async run(): Promise<void> {
    let resyncs = 0;
    const target = await daemonPublishTarget();
    if (target.session !== this.synced) this.overviewDue = true;
    for (;;) {
      if (!this.overviewDue && this.queue.length === 0) return;
      const batch = this.nextBatch();
      try {
        await target.send(batch);
        this.synced = target.session;
      } catch (error) {
        this.synced = null;
        this.overviewDue = true;
        if (isResyncRequired(error) && resyncs++ === 0) continue;
        if (!isAuditEventsOutage(error))
          logMainProcessWarn('Audit changes not confirmed by the daemon', {
            error: error instanceof Error ? error.message : String(error),
          });
        throw error;
      }
    }
  }
}

let publisher: DaemonAuditPublisher | null = null;

export function daemonAuditPublisher(
  source: AuditPublisherSource,
): DaemonAuditPublisher {
  publisher ??= new DaemonAuditPublisher(source);
  return publisher;
}

type AuditEventsStream =
  CoreObservabilityHandlers['streams']['core.observability.audit.events'];
type AuditEventsParams = Parameters<AuditEventsStream>[0];
type AuditEventsSink = Parameters<AuditEventsStream>[2];
type AuditEventsItem = Parameters<AuditEventsSink['emitAt']>[1];

const DAEMON_STREAM_LOST: CanopyErrorPayload = {
  kind: 'unavailable',
  message:
    "The app's background service is unavailable. Try again in a moment.",
  retry: { kind: 'same_request' },
};

export async function openAuditEventsOnDaemon(
  source: AuditPublisherSource,
  params: AuditEventsParams,
  sink: AuditEventsSink,
  project: (item: AuditEventsItem) => AuditEventsItem = (item) => item,
): Promise<() => void> {
  const feed = daemonAuditPublisher(source);
  try {
    await feed.publishNow();
  } catch (error) {
    throw isAuditEventsOutage(error)
      ? error
      : new CanopyOperationError(
          {
            kind: 'unavailable',
            message:
              "The app's background service is unavailable. Try again in a moment.",
            retry: { kind: 'same_request' },
          },
          error,
        );
  }
  const session = await acquireSession('events');
  const handle = await session
    .openStream(OP_EVENTS, { cursor: params.cursor ?? null })
    .catch((error: unknown) => {
      if (payloadOf(error)?.kind === 'unavailable') feed.resync();
      throw error instanceof CanopyClientError
        ? session.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : new CanopyOperationError(error.payload, error)
        : error;
    });
  let open = true;
  let unsubscribe = (): void => undefined;
  const close = (): void => {
    if (!open) return;
    open = false;
    session.signal.removeEventListener('abort', onAbort);
    unsubscribe();
    handle.close();
  };
  function onAbort(): void {
    if (!open) return;
    close();
    sink.end('error', DAEMON_STREAM_LOST);
  }
  session.signal.addEventListener('abort', onAbort, { once: true });
  unsubscribe = handle.onFrame((frame) => {
    if (!open) return;
    if (frame.kind === 'item') {
      if (sink.emitAt(frame.cursor, project(frame.item)) === null) close();
      return;
    }
    close();
    if (frame.error?.kind === 'unavailable') feed.resync();
    sink.endAt(frame.cursor, frame.outcome, frame.error ?? undefined);
  });
  return close;
}
