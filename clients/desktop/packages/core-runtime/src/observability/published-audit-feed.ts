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

function parsedEntries(entries: readonly unknown[]): AuditEntry[] {
  return entries.map((entry) => {
    const parsed = ObservabilityAuditEntrySchema.safeParse(entry);
    if (!parsed.success) throw invalidEntry();
    return parsed.data;
  });
}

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

export class PublishedAuditFeed implements AuditEventSource {
  private publisher: { id: string; sequence: number } | null = null;
  private overview: ObservabilityAuditOverview | null = null;
  private readonly listeners = new Set<(event: AuditFeedEvent) => void>();

  get ready(): boolean {
    return this.overview !== null;
  }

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

  publish(batch: PublishedAuditBatch): number {
    const startsOver = batch.events[0]?.kind === 'overview';
    if (
      !startsOver &&
      (this.overview === null ||
        this.publisher?.id !== batch.publisher ||
        batch.sequence !== this.publisher.sequence + 1)
    )
      throw resyncRequired();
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
      } catch {}
    }
  }
}
