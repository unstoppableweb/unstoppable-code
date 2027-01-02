import {
  WORKER_PIPELINE_NOTIFICATION_BODY_MAX_LENGTH,
  WORKER_PIPELINE_NOTIFICATION_TITLE_MAX_LENGTH,
  WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH,
  type CanopyErrorPayload,
  type CanopyStreamCursor,
  type WorkerPipelineExecution,
  type WorkerPipelineExecutionEventsItem,
  type WorkerPipelineExecutionStartParams,
} from '@canopy/protocol/canopy-core';

import {
  createEventJournal,
  type EventJournal,
  type JournalEntry,
} from '../../../kernel/event-journal';
import {
  isTerminalPipelineExecution,
  pipelineSnapshotRequiredError,
  type PipelineExecutionNotification,
  type PipelineExecutionWorker,
} from './worker-pipelines';

export const PIPELINE_EVENT_JOURNAL_MAX_ENTRIES = 2_048;
export const PIPELINE_EVENT_JOURNAL_RETAIN_MS = 10 * 60_000;
const UNDELIVERED_NOTIFICATIONS_MAX = 32;

export type PipelineEventJournalExpiry = (
  expire: () => void,
  ms: number,
) => () => void;

function expireOnTimer(expire: () => void, ms: number): () => void {
  const timer = setTimeout(expire, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

export type PipelineEventJournalEntry =
  JournalEntry<WorkerPipelineExecutionEventsItem>;

export interface PipelineEventJournalListener {
  entry(entry: PipelineEventJournalEntry): void;
  end(error: CanopyErrorPayload | null): void;
}

export type PipelineEventJournalOpen =
  | {
      readonly kind: 'opened';
      readonly ended: { readonly error: CanopyErrorPayload | null } | null;
      readonly unsubscribe: () => void;
    }
  | { readonly kind: 'snapshot_required' }
  | { readonly kind: 'untracked' };

interface Tracked {
  readonly journal: EventJournal<WorkerPipelineExecutionEventsItem>;
  stop: (() => void) | null;
  latest: WorkerPipelineExecution;
  readonly undelivered: Map<string, PipelineEventJournalEntry>;
  readonly carried: Map<string, string>;
  sentWhileAppending: number | null;
  ended: { readonly error: CanopyErrorPayload | null } | null;
  streamed: boolean;
  readonly listeners: Set<PipelineEventJournalListener>;
  expiry?: () => void;
}

export interface PipelineEventJournalOptions {
  readonly epoch?: string;
  readonly maxEntries?: number;
  readonly retainMs?: number;
  readonly expireAfter?: PipelineEventJournalExpiry;
}

function cursorKey(cursor: CanopyStreamCursor): string {
  return `${cursor.daemonEpoch}:${cursor.sequence}`;
}

interface Orphan {
  readonly notification: PipelineExecutionNotification;
  readonly origins: readonly string[];
}

function itemOf(
  item: WorkerPipelineExecutionEventsItem,
): WorkerPipelineExecutionEventsItem {
  if (item.kind === 'output') {
    const truncated =
      item.truncated ||
      item.text.length > WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH;
    return {
      ...item,
      text: item.text.slice(0, WORKER_PIPELINE_OUTPUT_ITEM_MAX_LENGTH),
      truncated,
    };
  }
  if (item.kind === 'notification')
    return {
      ...item,
      title: item.title.slice(0, WORKER_PIPELINE_NOTIFICATION_TITLE_MAX_LENGTH),
      body: item.body.slice(0, WORKER_PIPELINE_NOTIFICATION_BODY_MAX_LENGTH),
    };
  return item;
}

export class PipelineEventJournal {
  public readonly epoch: string;

  private generation = 0;

  public readonly maxEntries: number;

  private readonly retainMs: number;

  private readonly expireAfter: PipelineEventJournalExpiry;

  private readonly runs = new Map<string, Tracked>();

  private readonly orphaned = new Map<string, Orphan[]>();

  public constructor(options: PipelineEventJournalOptions = {}) {
    this.epoch = options.epoch ?? crypto.randomUUID();
    this.maxEntries = options.maxEntries ?? PIPELINE_EVENT_JOURNAL_MAX_ENTRIES;
    this.retainMs = options.retainMs ?? PIPELINE_EVENT_JOURNAL_RETAIN_MS;
    this.expireAfter = options.expireAfter ?? expireOnTimer;
  }

  public track(
    worker: PipelineExecutionWorker,
    executionId: string,
    execution: WorkerPipelineExecution,
  ): void {
    const known = this.runs.get(executionId);
    if (known?.stop) return;
    if (known) this.retire(executionId, known);
    const tracked: Tracked = {
      journal: createEventJournal<WorkerPipelineExecutionEventsItem>({
        epoch: `${this.epoch}.${(this.generation += 1)}`,
        maxEntries: this.maxEntries,
      }),
      stop: null,
      latest: execution,
      undelivered: new Map(),
      carried: new Map(),
      sentWhileAppending: null,
      ended: null,
      streamed: false,
      listeners: new Set(),
    };
    this.runs.set(executionId, tracked);
    const append = (
      item: WorkerPipelineExecutionEventsItem,
    ): PipelineEventJournalEntry => {
      const entry = tracked.journal.append(itemOf(item));
      if (item.kind !== 'notification') return entry;
      const sent = tracked.sentWhileAppending === entry.cursor.sequence;
      tracked.sentWhileAppending = null;
      if (sent) return entry;
      tracked.undelivered.set(cursorKey(entry.cursor), entry);
      const oldest = tracked.undelivered.keys().next();
      if (
        tracked.undelivered.size > UNDELIVERED_NOTIFICATIONS_MAX &&
        !oldest.done
      )
        tracked.undelivered.delete(oldest.value);
      return entry;
    };
    let observed = false;
    tracked.stop = worker.observe(executionId, {
      onExecution: (event, next) => {
        observed = true;
        tracked.latest = next;
        append({ kind: 'execution', event, execution: next });
        if (next.status === 'paused') this.expireLater(executionId, tracked);
        else if (isTerminalPipelineExecution(next))
          this.end(executionId, tracked, null);
        else this.keep(tracked);
      },
      onOutput: (output) =>
        append({ kind: 'output', ...output, truncated: false }),
      onNotification: (notification) => {
        append({ kind: 'notification', ...notification });
        return true;
      },
      onChild: (event, execution) => {
        append({ kind: 'child', event, execution });
        this.keep(tracked);
      },
      onEnd: (error) => this.end(executionId, tracked, error),
    });
    for (const { notification, origins } of this.orphaned.get(executionId) ??
      []) {
      const key = cursorKey(
        append({ kind: 'notification', ...notification }).cursor,
      );
      for (const origin of origins) tracked.carried.set(origin, key);
    }
    this.orphaned.delete(executionId);
    for (const notification of worker.takeNotifications?.(executionId) ?? [])
      append({ kind: 'notification', ...notification });
    void this.reconcile(worker, executionId, tracked, () => observed);
  }

  private async reconcile(
    worker: PipelineExecutionWorker,
    executionId: string,
    tracked: Tracked,
    sawEvent: () => boolean,
  ): Promise<void> {
    let current: WorkerPipelineExecution | null = null;
    try {
      current = await worker.get(executionId);
    } catch {
      current = null;
    }
    if (this.runs.get(executionId) !== tracked || sawEvent()) return;
    const observing = tracked.stop !== null;
    if (current && JSON.stringify(current) !== JSON.stringify(tracked.latest)) {
      tracked.latest = current;
      tracked.journal.append({
        kind: 'execution',
        event: 'snapshot',
        execution: current,
      });
    }
    if (isTerminalPipelineExecution(tracked.latest)) {
      this.end(executionId, tracked, null);
      return;
    }
    if (!observing) {
      this.retire(executionId, tracked);
      return;
    }
    if (tracked.latest.status === 'paused')
      this.expireLater(executionId, tracked);
  }

  public open(
    executionId: string,
    cursor: CanopyStreamCursor | null,
    listener: PipelineEventJournalListener,
  ): PipelineEventJournalOpen {
    const tracked = this.runs.get(executionId);
    if (!tracked)
      return cursor === null
        ? { kind: 'untracked' }
        : { kind: 'snapshot_required' };
    let from = cursor;
    let replayEnd = 0;
    if (from === null) {
      const snapshot = tracked.journal.append({
        kind: 'execution',
        event: 'snapshot',
        execution: tracked.latest,
      });
      const { sequence } = snapshot.cursor;
      if (!tracked.streamed) replayEnd = sequence;
      const replayFrom = tracked.streamed
        ? sequence
        : sequence - tracked.journal.size + 1;
      from = { ...snapshot.cursor, sequence: replayFrom - 1 };
      for (const entry of this.undelivered(executionId))
        if (entry.cursor.sequence < replayFrom) listener.entry(entry);
    }
    const subscribed = tracked.journal.subscribe(from, (entry) => {
      if (
        entry.cursor.sequence < replayEnd &&
        entry.event.kind === 'notification' &&
        !tracked.undelivered.has(cursorKey(entry.cursor))
      )
        return;
      listener.entry(entry);
    });
    if (subscribed.kind === 'snapshot_required')
      return { kind: 'snapshot_required' };
    tracked.streamed = true;
    tracked.listeners.add(listener);
    return {
      kind: 'opened',
      ended: tracked.ended,
      unsubscribe: () => {
        tracked.listeners.delete(listener);
        subscribed.unsubscribe();
      },
    };
  }

  public undelivered(executionId: string): PipelineEventJournalEntry[] {
    const tracked = this.runs.get(executionId);
    if (!tracked) return [];
    return [...tracked.undelivered.values()].sort(
      (a, b) => a.cursor.sequence - b.cursor.sequence,
    );
  }

  public delivered(executionId: string, cursor: CanopyStreamCursor): void {
    const key = cursorKey(cursor);
    const orphans = this.orphaned.get(executionId);
    if (orphans) {
      const remaining = orphans.filter(({ origins }) => !origins.includes(key));
      if (remaining.length > 0) this.orphaned.set(executionId, remaining);
      else this.orphaned.delete(executionId);
    }
    const tracked = this.runs.get(executionId);
    if (!tracked) return;
    if (tracked.undelivered.delete(tracked.carried.get(key) ?? key)) return;
    const head = tracked.journal.head();
    if (
      head?.daemonEpoch === cursor.daemonEpoch &&
      head.sequence === cursor.sequence
    )
      tracked.sentWhileAppending = cursor.sequence;
  }

  public takeOrphaned(executionId: string): PipelineExecutionNotification[] {
    const kept = this.orphaned.get(executionId) ?? [];
    this.orphaned.delete(executionId);
    return kept.map(({ notification }) => notification);
  }

  public close(): void {
    for (const tracked of this.runs.values()) {
      tracked.stop?.();
      tracked.expiry?.();
    }
    this.runs.clear();
    this.orphaned.clear();
  }

  private keep(tracked: Tracked): void {
    tracked.expiry?.();
    tracked.expiry = undefined;
  }

  private end(
    executionId: string,
    tracked: Tracked,
    error: CanopyErrorPayload | null,
  ): void {
    const stop = tracked.stop;
    tracked.stop = null;
    stop?.();
    if (!tracked.ended) {
      tracked.ended = { error };
      for (const listener of [...tracked.listeners]) listener.end(error);
    }
    this.expireLater(executionId, tracked);
  }

  private expireLater(executionId: string, tracked: Tracked): void {
    this.keep(tracked);
    tracked.expiry = this.expireAfter(
      () => this.retire(executionId, tracked),
      this.retainMs,
    );
  }

  private retire(executionId: string, tracked: Tracked): void {
    this.keep(tracked);
    if (this.runs.get(executionId) === tracked) this.runs.delete(executionId);
    const originsOf = new Map<string, string[]>();
    for (const [origin, key] of tracked.carried)
      originsOf.set(key, [...(originsOf.get(key) ?? []), origin]);
    const unsent: Orphan[] = [];
    for (const [key, { event }] of tracked.undelivered)
      if (event.kind === 'notification')
        unsent.push({
          notification: {
            stepId: event.stepId,
            title: event.title,
            body: event.body,
          },
          origins: [key, ...(originsOf.get(key) ?? [])],
        });
    tracked.undelivered.clear();
    if (unsent.length > 0)
      this.orphaned.set(
        executionId,
        [...(this.orphaned.get(executionId) ?? []), ...unsent].slice(
          -UNDELIVERED_NOTIFICATIONS_MAX,
        ),
      );
    const stop = tracked.stop;
    tracked.stop = null;
    stop?.();
    const required = pipelineSnapshotRequiredError().payload;
    for (const listener of [...tracked.listeners]) listener.end(required);
    tracked.listeners.clear();
  }
}

export function withPipelineEventJournal(
  worker: PipelineExecutionWorker,
  journal: PipelineEventJournal,
): PipelineExecutionWorker {
  return {
    get portableLaunches(): boolean | undefined {
      return worker.portableLaunches;
    },
    takeNotifications: (executionId) => [
      ...journal.takeOrphaned(executionId),
      ...(worker.takeNotifications?.(executionId) ?? []),
    ],
    admitStart: (params, execution) =>
      worker.admitStart?.(params, execution) ?? Promise.resolve(null),
    ...(worker.adoptStart && {
      adoptStart: async (
        params: WorkerPipelineExecutionStartParams,
        stored: WorkerPipelineExecution,
      ): Promise<WorkerPipelineExecution> =>
        (await worker.adoptStart?.(params, stored)) ?? stored,
    }),
    async start(params, signal, secrets, execution) {
      const started = await worker.start(params, signal, secrets, execution);
      if (!isTerminalPipelineExecution(started))
        journal.track(worker, started.executionId, started);
      return started;
    },
    async control(request, signal, secrets) {
      const result = await worker.control(request, signal, secrets);
      if (
        result.outcome === 'started' &&
        !isTerminalPipelineExecution(result.execution)
      )
        journal.track(worker, result.execution.executionId, result.execution);
      return result;
    },
    sweep: (params) => worker.sweep(params),
    checkpoint: (params) => worker.checkpoint(params),
    get: (executionId) => worker.get(executionId),
    inspect: (executionId) => worker.inspect(executionId),
    list: (query) => worker.list(query),
    cancel: (executionId, mode) => worker.cancel(executionId, mode),
    observe: (executionId, observer) => worker.observe(executionId, observer),
  };
}
