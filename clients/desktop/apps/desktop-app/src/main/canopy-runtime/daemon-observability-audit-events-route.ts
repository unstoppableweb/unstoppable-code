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

/**
 * The observability audit events feed on core-daemon (CAN-9905). Electron
 * main stays the single writer of the audit store; core-daemon owns the feed.
 * Main publishes each audit change its service applies, running and
 * unflushed rows included, as `core.observability.audit.publish`; the daemon
 * holds the published overview, journals the changes and serves
 * `core.observability.audit.events`. Main's dispatcher stream forwards to the
 * daemon's and keeps only what depends on main's own selection: workflow
 * scope isolation and owner-bound cursors (core-observability-adapter.ts).
 *
 * The feed is one way: the daemon never calls main back. A daemon that
 * restarted, or missed or could not confirm a batch, refuses the next one
 * with `auditResyncRequired` (or the session it came on is gone), and main
 * starts over with its current overview, so the daemon never serves a gap.
 *
 * While the daemon can't serve the stream (not started, latched, unreachable,
 * or a daemon from before this cutover), main's in-process journal serves it,
 * like the overview read (CAN-9913): a cursor from one never resumes on the
 * other, so a client reopens from an overview.
 */

/** Which hosts serve the audit events stream from the daemon. All desktop platforms do. */
export const DAEMON_OBSERVABILITY_AUDIT_EVENTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const OP_PUBLISH = 'core.observability.audit.publish' as const;
const OP_EVENTS = 'core.observability.audit.events' as const;
/** One publish carries about this many bytes of changes, at most. */
const PUBLISH_MAX_BYTES = 4 * 1024 * 1024;
/** Changes waiting past this many are replaced by one overview. */
const PUBLISH_QUEUE_MAX_EVENTS = 2_000;
const PUBLISH_DEADLINE_MS = 15_000;
/** A held feed retries after this long, doubling up to the maximum. */
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: whether this host is selected. */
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

/**
 * A daemon that refused main's changes outright: the same publish fails the
 * same way, so it waits for the next stream open. Anything else (an outage,
 * a timed-out or unconfirmed call) is retried with backoff.
 */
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

/**
 * A daemon that can't serve the stream now, so main's in-process journal
 * does: an outage, a refusal to admit the call, or a daemon without the feed.
 * A refusal of the request itself, such as a cursor from another stream, is
 * not one.
 */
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

/** The publish and stream connections; streams ride main's events session. */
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

/** What main publishes from: its observability service. */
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

/** The daemon session a batch went to, and the call that sends it. */
export interface AuditPublishTarget {
  /** Each new session is a daemon that may hold nothing of main's yet. */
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

/**
 * Main's audit changes on their way to the daemon, in the order applied, one
 * batch at a time. A batch opens with main's current overview whenever the
 * daemon may not hold the one before it: on the first publish, on a new
 * daemon session, after a batch that was refused or not confirmed, when the
 * service replaces its overview (a purge, a retention change, hydration), and
 * when more changes wait than one overview is worth. Provider usage is not
 * part of the audit feed and is never sent.
 */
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

  constructor(
    private readonly source: AuditPublisherSource,
    private readonly target: () => Promise<AuditPublishTarget> = daemonPublishTarget,
  ) {}

  /** Starts following the service; later changes are published as they apply. */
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

  /**
   * Resolves once the daemon holds main's overview and every change since,
   * on the session in use now; rejects when it can't take them.
   */
  async publishNow(): Promise<void> {
    this.start();
    this.held = false;
    // A change noted while a run finished is sent before this resolves.
    do {
      await this.drain();
      if (this.held) throw this.lastError ?? auditEventsUnavailable();
    } while (this.pending());
  }

  private pending(): boolean {
    return this.overviewDue || this.queue.length > 0;
  }

  /** The next batch must open with an overview (a new daemon session, say). */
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
    // While held, the retry timer (or the next stream open) sends it.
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
          // A daemon that refused the changes outright waits for the next
          // stream open instead of being sent the same overview every 30 s.
          if (!isPermanentRefusal(error)) this.scheduleRetry();
        },
      )
      .finally(() => {
        this.draining = null;
        // A change noted after the run's last check starts the next run.
        if (!this.held && this.unsubscribe !== null && this.pending())
          void this.drain();
      });
    return this.draining;
  }

  /** Retries a held feed with backoff, so open streams catch up. */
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
      // The overview covers every change before it, so those are dropped.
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
    // One refused resync is retried with a fresh overview; a second ends the run.
    let resyncs = 0;
    const target = await this.target();
    if (target.session !== this.synced) this.overviewDue = true;
    for (;;) {
      if (!this.overviewDue && this.queue.length === 0) return;
      const batch = this.nextBatch();
      try {
        await target.send(batch);
        this.synced = target.session;
      } catch (error) {
        // Refused or unconfirmed: the daemon may hold part of it or none.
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

/** Main's one publisher, made on first use from the service. */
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

/**
 * Opens `core.observability.audit.events` on the daemon, after main's
 * changes are published there, and forwards each frame to `sink` at the
 * daemon's cursor. `project` maps each item as main publishes it now (current
 * worktree owners). Returns the stream's stop. Throws an outage
 * ({@link isAuditEventsOutage}) when the daemon can't serve it, or the
 * daemon's refusal of the request.
 */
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
    // Whatever kept main's changes from the daemon (a refusal included), the
    // daemon can't serve the stream now, so main's journal does.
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
      // A daemon that has no overview yet (it restarted after the publish)
      // gets one on the next open.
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
      // The sink refuses items once the stream has ended or overflowed.
      if (sink.emitAt(frame.cursor, project(frame.item)) === null) close();
      return;
    }
    close();
    // A daemon that lost main's overview (it restarted after the publish)
    // ends the stream as unavailable; the client's retry publishes it again.
    if (frame.error?.kind === 'unavailable') feed.resync();
    sink.endAt(frame.cursor, frame.outcome, frame.error ?? undefined);
  });
  return close;
}
