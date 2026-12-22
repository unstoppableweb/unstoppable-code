import {
  ObservabilityAuditEntrySchema,
  OBSERVABILITY_AUDIT_PUBLISH_MAX_ENTRIES,
  OBSERVABILITY_AUDIT_RESYNC_REQUIRED,
  type ObservabilityAuditOverview,
  type ObservabilityAuditPublishEvent,
} from '@canopy/protocol/canopy-core';

import { CanopyOperationError } from '../runtime/errors';
import { compareEntries, getRetentionCutoffTime } from './audit-days';
import type { AuditFeedEvent } from './audit-event-journal';
import type { AuditEventSource } from './handlers';

export interface PublishedAuditBatch {
  readonly publisher: string;
  readonly sequence: number;
  readonly events: readonly ObservabilityAuditPublishEvent[];
}

function resyncRequired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: OBSERVABILITY_AUDIT_RESYNC_REQUIRED,
    message:
      'The audit changes do not follow the last ones applied. Publish the overview first.',
    retry: { kind: 'never' },
  });
}

function invalidEntry(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'A published audit entry is not a valid audit entry.',
    retry: { kind: 'never' },
  });
}

type AuditEntry = ObservabilityAuditOverview['recentEntries'][number];

/** Each published entry as the audit entry schema reads it, or a refusal. */
function parsedEntries(entries: readonly unknown[]): AuditEntry[] {
  return entries.map((entry) => {
    const parsed = ObservabilityAuditEntrySchema.safeParse(entry);
    if (!parsed.success) throw invalidEntry();
    return parsed.data;
  });
}

/** The event with its entries as parsed, so the core keeps what it checked. */
function parsedEvent(
  event: ObservabilityAuditPublishEvent,
): ObservabilityAuditPublishEvent {
  switch (event.kind) {
    case 'overview':
      return {
        ...event,
        overview: {
          ...event.overview,
          recentEntries: parsedEntries(event.overview.recentEntries),
        },
      };
    case 'entries':
      return { ...event, entries: parsedEntries(event.entries) };
    case 'retention':
      return event;
  }
}

function feedUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.observability.unavailable',
    message: 'The audit history has not reached this host yet.',
    retry: { kind: 'same_request' },
  });
}

/**
 * The audit changes one ingest host publishes to its core (CAN-9905), held as
 * the overview the audit events stream opens with. The ingest host (Electron
 * main) stays the single writer of the audit store; this core owns the feed:
 * it journals each change and serves every stream.
 *
 * Batches apply in order, each whole or not at all: an entry that is not a
 * valid audit entry refuses its batch, and entries are kept as the audit
 * entry schema parses them. A batch that opens with an overview starts the
 * publisher over; any other batch must come from the same publisher, with the
 * next sequence, or it is refused with `auditResyncRequired` and nothing is
 * applied, so a core that restarted or missed a batch never serves a gap.
 * Recent entries follow the host's own rule: an entry replaces the one with
 * its id, newest first, at most 200 kept.
 */
export class PublishedAuditFeed implements AuditEventSource {
  private publisher: { id: string; sequence: number } | null = null;
  private overview: ObservabilityAuditOverview | null = null;
  private readonly listeners = new Set<(event: AuditFeedEvent) => void>();

  /** Whether an overview has been published, so streams can open. */
  get ready(): boolean {
    return this.overview !== null;
  }

  /** Refuses with `unavailable` until the first overview is published. */
  assertReady(): void {
    if (this.overview === null) throw feedUnavailable();
  }

  loadAuditOverview(): ObservabilityAuditOverview {
    if (this.overview === null) throw feedUnavailable();
    return {
      ...this.overview,
      recentEntries: [...this.overview.recentEntries],
    };
  }

  getRetentionDays(): number {
    if (this.overview === null) throw feedUnavailable();
    return this.overview.retentionDays;
  }

  subscribe(listener: (event: AuditFeedEvent) => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /** Applies one batch, or refuses it whole. Returns how many changes applied. */
  publish(batch: PublishedAuditBatch): number {
    const startsOver = batch.events[0]?.kind === 'overview';
    if (
      !startsOver &&
      (this.overview === null ||
        this.publisher?.id !== batch.publisher ||
        batch.sequence !== this.publisher.sequence + 1)
    )
      throw resyncRequired();
    // The whole batch is checked before any of it applies, and the entries
    // are kept as parsed.
    const events = batch.events.map(parsedEvent);
    for (const event of events) this.apply(event);
    this.publisher = { id: batch.publisher, sequence: batch.sequence };
    return batch.events.length;
  }

  private apply(event: ObservabilityAuditPublishEvent): void {
    switch (event.kind) {
      case 'overview': {
        this.overview = {
          ...event.overview,
          recentEntries: [...event.overview.recentEntries]
            .sort(compareEntries)
            .slice(0, OBSERVABILITY_AUDIT_PUBLISH_MAX_ENTRIES),
        };
        this.emit({
          type: 'snapshot',
          snapshot: { retentionDays: event.overview.retentionDays },
        });
        return;
      }
      case 'entries': {
        const overview = this.overview;
        if (overview === null) return;
        // The latest state of each changed entry replaces the one held.
        const changed = new Map(
          event.entries.map((entry) => [entry.id, entry] as const),
        );
        this.overview = {
          ...overview,
          recentEntries: [
            ...overview.recentEntries.filter((entry) => !changed.has(entry.id)),
            ...changed.values(),
          ]
            .sort(compareEntries)
            .slice(0, OBSERVABILITY_AUDIT_PUBLISH_MAX_ENTRIES),
        };
        this.emit({ type: 'entries', entries: [...event.entries] });
        return;
      }
      case 'retention': {
        if (this.overview === null) return;
        // Entries outside the new window go, as the ingest host drops them.
        const cutoff = getRetentionCutoffTime(event.retentionDays);
        this.overview = {
          ...this.overview,
          retentionDays: event.retentionDays,
          recentEntries: this.overview.recentEntries.filter(
            (entry) => new Date(entry.startedAt).getTime() >= cutoff,
          ),
        };
        this.emit({ type: 'retention', retentionDays: event.retentionDays });
        return;
      }
    }
  }

  private emit(event: AuditFeedEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // One failing listener must not stop the others.
      }
    }
  }
}
