// ---------------------------------------------------------------------------
// A cloud run's events, from its runner into the web core's event log
// (CAN-6170, plan CP-20).
//
// The web core is the only durable writer (ADR 31). It follows the runner's
// `worker.pipeline.execution.events` and appends every item to the CAN-6162
// execution event log through the lease fence:
//
// - Deduplicated by source runtime (the runner credential), lease epoch and
//   source event id, which the stream cursor names: the event log's unique
//   key skips anything recorded before, so a replay after a lost reply, or a
//   reopened stream that overlaps, never records an item twice.
// - Resumed with the cursor: a reopened stream starts after the last cursor
//   the log holds for this runtime and epoch. A cursor the runner cannot
//   serve ends the stream `worker.pipeline.snapshotRequired`; the web core
//   then reads the run, records the read, and reopens without a cursor, as
//   the binding prescribes (CAN-6161 Events after an outage).
// - Only the current epoch: an append the fence refuses (a newer incarnation
//   was granted, or this epoch was released) ends the follow and closes the
//   client, so a superseded runner's events never land.
// - The run's projection (CAN-6214): after each batch that carries a
//   lifecycle (`execution`) item, the web core reads the run with its detail
//   and records it as a `detail` event, as a `refresh` records its read, so
//   the run's reads still have its jobs, steps, pauses and reports once its
//   runner is gone.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import {
  CanopyJsonValueSchema,
  CanopyStreamCursorSchema,
  WorkerPipelineExecutionEventsItemSchema,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type CanopyStreamCursor,
  type WorkerPipelineExecutionEventsItem,
  type WorkerPipelineExecutionView,
} from '@canopy/protocol/canopy-core';
import { z } from 'zod';
import type {
  CloudRunChildRead,
  CloudRunChildRecorder,
  CloudRunChildReport,
} from './cloud-run-children';
import type { CloudRunnerClient } from './cloud-runner-client';
import {
  cloudRunTranscriptSteps,
  saveCloudRunTranscripts,
} from './cloud-run-transcripts';
import {
  CloudRunnerCallError,
  type CloudRunnerStreamHandle,
} from './cloud-runner-binding';
import {
  CloudRunRedactionError,
  NO_CLOUD_RUN_SECRETS,
  type CloudRunRedactionGuard,
} from './cloud-run-redaction';
import {
  trackCloudRunNotices,
  type CloudRunNotifier,
} from './cloud-run-notifications';
import {
  storeCloudRunObject,
  type CloudRunStorageDeps,
} from './cloud-run-storage';
import {
  WEB_CORE_EVENT_APPEND_MAX,
  WebCoreEventPayloadSchema,
  WebCoreStaleLeaseEpochError,
  appendWebCoreExecutionEvents,
  lastWebCoreExecutionEventFrom,
  maxWebCoreStepLogIndex,
  type WebCoreExecutionEventInput,
  type WebCoreLeaseFence,
} from './run-records';

/** A binding failure, not a runner's answer: the runner detached. */
function isLossPayload(error: CanopyErrorPayload): boolean {
  return error.kind === 'unavailable' && error.code === undefined;
}

function isBindingLoss(error: unknown): boolean {
  return error instanceof CloudRunnerCallError && isLossPayload(error.payload);
}

/** Source event ids of streamed items start with this; refreshes do not. */
const CURSOR_EVENT_PREFIX = 'cursor:';
const REFRESH_EVENT_PREFIX = 'refresh:';
const DETAIL_EVENT_PREFIX = 'detail:';
/** A child as its parent's detail named it and its runner read it. */
const CHILD_READ_EVENT_PREFIX = 'child-read:';
/** How deep the children of children a run's detail names are followed. */
const CHILD_RECONCILE_DEPTH = 8;

/**
 * The source event id of the item at `cursor`: its journal epoch, hashed to
 * fit the column, and its sequence.
 */
export function cloudRunEventSourceId(cursor: CanopyStreamCursor): string {
  const epoch = createHash('sha256')
    .update(cursor.daemonEpoch, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `${CURSOR_EVENT_PREFIX}${epoch}:${String(cursor.sequence)}`;
}

/** Where a run's events are recorded; the CAN-6162 event log by default. */
export interface CloudRunEventLog {
  append(
    fence: WebCoreLeaseFence,
    sourceRuntime: string,
    events: readonly WebCoreExecutionEventInput[],
  ): Promise<{ readonly duplicates: readonly string[] }>;
  /** The cursor of the last streamed item recorded for this runtime and epoch. */
  lastCursor(
    fence: WebCoreLeaseFence,
    sourceRuntime: string,
  ): Promise<CanopyStreamCursor | null>;
}

const RecordedCursorSchema = z.object({ cursor: CanopyStreamCursorSchema });

export const WEB_CORE_CLOUD_RUN_EVENT_LOG: CloudRunEventLog = {
  append: appendWebCoreExecutionEvents,
  lastCursor: async (fence, sourceRuntime) => {
    const last = await lastWebCoreExecutionEventFrom(
      fence,
      sourceRuntime,
      CURSOR_EVENT_PREFIX,
    );
    const recorded = RecordedCursorSchema.safeParse(last?.payload);
    return recorded.success ? recorded.data.cursor : null;
  },
};

function json(value: unknown): CanopyJsonValue {
  return CanopyJsonValueSchema.parse(value);
}

/**
 * A recorded read of the run: with its detail as `type` when it fits an
 * event, its summary alone as `<type>.summary` otherwise, so a huge detail
 * never costs the read itself and never hides an older full one.
 */
function viewEvent(
  type: 'refresh' | 'detail',
  view: WorkerPipelineExecutionView,
): { readonly type: string; readonly payload: CanopyJsonValue } {
  const whole = WebCoreEventPayloadSchema.safeParse({ view });
  return whole.success
    ? { type, payload: whole.data }
    : {
        type: `${type}.summary`,
        payload: WebCoreEventPayloadSchema.parse({
          view: { execution: view.execution },
        }),
      };
}

/** An item as the event log keeps it: output without its text. */
function recordedItemOf(item: WorkerPipelineExecutionEventsItem): unknown {
  if (item.kind !== 'output') return item;
  const { text, ...described } = item;
  return { ...described, textLength: text.length };
}

/** The event type recorded, without content, for what the guard refused. */
export const REDACTION_REJECTED_TYPE = 'redaction.rejected';

/** How long the read of a run's detail after a lifecycle item may take. */
const DETAIL_READ_TIMEOUT_MS = 5_000;

/** The source event id of a recorded read: its detail revision, else a digest. */
function readSourceId(
  prefix: string,
  view: WorkerPipelineExecutionView,
): string {
  return `${prefix}${
    view.detail?.revision ??
    createHash('sha256').update(JSON.stringify(view), 'utf8').digest('hex')
  }`;
}

/**
 * Reads a child from its run's runner with its detail (CAN-6868), and the
 * event its detail is kept as: refused when it carries a secret value, its
 * summary alone when the whole doesn't fit an event. Null when the read
 * fails or times out.
 */
export function cloudRunChildReader(
  client: Pick<CloudRunnerClient, 'get'>,
  guard: CloudRunRedactionGuard,
  signal: AbortSignal | undefined,
): (childId: string) => Promise<CloudRunChildRead | null> {
  return async (childId) => {
    let view: WorkerPipelineExecutionView;
    try {
      view = await client.get(
        childId,
        AbortSignal.any([
          AbortSignal.timeout(DETAIL_READ_TIMEOUT_MS),
          ...(signal === undefined ? [] : [signal]),
        ]),
        { detail: true },
      );
    } catch {
      return null;
    }
    const contentHash = view.detail?.definition.contentHash ?? null;
    return {
      view,
      contentHash:
        contentHash !== null &&
        SHA256_HEX.test(contentHash) &&
        !guard.carriesSecret(contentHash)
          ? contentHash
          : null,
      event: guard.carriesSecret(view)
        ? { type: REDACTION_REJECTED_TYPE, payload: { kind: 'detail' } }
        : viewEvent('detail', view),
    };
  };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Keeps an ended child's step transcripts as the child's own artifacts,
 * through its fence (CAN-6868). Throws when one could not be kept.
 */
export function cloudRunChildTranscripts(
  client: Pick<CloudRunnerClient, 'exportTranscript'>,
  sourceRuntime: string,
  guard: CloudRunRedactionGuard,
  save: typeof saveCloudRunTranscripts = saveCloudRunTranscripts,
): NonNullable<CloudRunChildReport['saveTranscripts']> {
  return async (fence, executionId, view) => {
    if (view.detail === undefined) return;
    await save(
      {
        fence,
        exportTranscript: (params, key) =>
          withDeadline(
            DETAIL_READ_TIMEOUT_MS,
            client.exportTranscript(params, key),
          ),
      },
      executionId,
      cloudRunTranscriptSteps(view.detail),
      { sourceRuntime },
      { guard },
    );
  };
}

/** Settles `work`, or rejects once `ms` passed. */
function withDeadline<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('The runner did not answer in time.')),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The child execution ids a run's detail names, in step order. */
function childIdsOf(view: WorkerPipelineExecutionView): string[] {
  const ids: string[] = [];
  for (const job of view.detail?.jobs ?? [])
    for (const variant of job.variants)
      for (const step of variant.steps)
        if (
          step.childExecutionId !== null &&
          !ids.includes(step.childExecutionId)
        )
          ids.push(step.childExecutionId);
  return ids;
}

/**
 * Records each child a run's detail names, and theirs in turn, as the
 * runner reads it now (CAN-6868). Each is recorded under a source event id
 * of what was read, so a read already recorded adds nothing. A child whose
 * read fails, or whose execution carries a secret value, is left for the
 * next read; recording never fails the run's own follow.
 */
export async function reconcileCloudRunChildren(input: {
  readonly runId: string;
  readonly view: WorkerPipelineExecutionView;
  readonly sourceRuntime: string;
  readonly runEpoch: string;
  readonly recorder: CloudRunChildRecorder;
  readonly read: (childId: string) => Promise<CloudRunChildRead | null>;
  readonly saveTranscripts?: CloudRunChildReport['saveTranscripts'];
  readonly guard: CloudRunRedactionGuard;
  readonly now: () => Date;
}): Promise<void> {
  const seen = new Set<string>([input.runId]);
  let level: WorkerPipelineExecutionView[] = [input.view];
  for (
    let depth = 0;
    depth < CHILD_RECONCILE_DEPTH && level.length > 0;
    depth++
  ) {
    const next: WorkerPipelineExecutionView[] = [];
    for (const parent of level)
      for (const childId of childIdsOf(parent)) {
        if (seen.has(childId)) continue;
        seen.add(childId);
        // A child that ended with its detail kept is not read again, but its
        // own children are walked from that detail, so none it missed is lost.
        const kept = (await input.recorder.kept?.(childId)) ?? null;
        if (kept !== null) {
          next.push(kept);
          continue;
        }
        const read = await input.read(childId);
        if (read === null) continue;
        const { execution } = read.view;
        if (
          execution.executionId !== childId ||
          execution.parentExecutionId !== parent.execution.executionId
        )
          continue;
        if (!input.guard.carriesSecret(execution))
          await input.recorder.record({
            runId: input.runId,
            sourceRuntime: input.sourceRuntime,
            runEpoch: input.runEpoch,
            sourceEventId: readSourceId(
              `${CHILD_READ_EVENT_PREFIX}${childId}:`,
              read.view,
            ),
            event: 'updated',
            execution,
            read: () => Promise.resolve(read),
            ...(input.saveTranscripts === undefined
              ? {}
              : { saveTranscripts: input.saveTranscripts }),
            now: input.now(),
          });
        next.push(read.view);
      }
    level = next;
  }
}

interface StreamedItem {
  readonly item: WorkerPipelineExecutionEventsItem;
  readonly cursor: CanopyStreamCursor;
  /** When the web core received it, for the event lag (CAN-6918). */
  readonly receivedAt?: number;
}

type OutputItem = Extract<
  WorkerPipelineExecutionEventsItem,
  { kind: 'output' }
>;

/** Where a step's log index continues; the run records by default. */
export type StepLogIndexSource = (
  fence: WebCoreLeaseFence,
  jobId: string,
  stepId: string,
) => Promise<number | null>;

interface BatchRecorder {
  /** The events a batch of streamed items is recorded as, in order. */
  eventsOf(
    batch: readonly StreamedItem[],
  ): Promise<WebCoreExecutionEventInput[]>;
}

function stepIdOf(item: WorkerPipelineExecutionEventsItem): string | null {
  return item.kind === 'output' || item.kind === 'notification'
    ? item.stepId
    : null;
}

/**
 * Turns streamed items into events. An item that carries a known secret is
 * recorded as `redaction.rejected` without its content. Output text goes to
 * the step's log in object storage, one chunk per step per batch; each
 * output event names its chunk and line and takes the next index in its
 * step's log. A batch whose append fails is recorded again from the stream,
 * which can leave a chunk no event names, kept under the run's retention.
 */
function createBatchRecorder(input: {
  readonly fence: WebCoreLeaseFence;
  readonly log: CloudRunEventLog;
  readonly guard: CloudRunRedactionGuard;
  readonly storage: CloudRunStorageDeps & {
    readonly stepLogIndex?: StepLogIndexSource;
  };
  readonly now: () => Date;
}): BatchRecorder {
  const { fence, guard, now } = input;
  const nextIndex = new Map<string, number>();
  const stepLogIndex = input.storage.stepLogIndex ?? maxWebCoreStepLogIndex;
  const reserve = async (
    jobId: string,
    stepId: string,
    count: number,
  ): Promise<number> => {
    const key = `${jobId}\u0000${stepId}`;
    let start = nextIndex.get(key);
    if (start === undefined)
      start = ((await stepLogIndex(fence, jobId, stepId)) ?? -1) + 1;
    nextIndex.set(key, start + count);
    return start;
  };
  return {
    eventsOf: async (batch) => {
      const occurredAt = now();
      const events: WebCoreExecutionEventInput[] = batch.map(
        ({ item, cursor }) => {
          const rejected = guard.carriesSecret(item);
          return {
            sourceEventId: cloudRunEventSourceId(cursor),
            type: rejected ? REDACTION_REJECTED_TYPE : item.kind,
            // A rejected item keeps nothing it carried, its ids included.
            jobId: !rejected && item.kind === 'output' ? item.jobId : null,
            stepId: rejected ? null : stepIdOf(item),
            // Output text goes to its step log chunk only, so its escaped
            // size never counts against the event's payload.
            payload: rejected
              ? json({ cursor, kind: item.kind })
              : json({ cursor, item: recordedItemOf(item) }),
            occurredAt,
          };
        },
      );
      const steps = new Map<
        string,
        { jobId: string; stepId: string; at: number[] }
      >();
      batch.forEach(({ item }, index) => {
        if (item.kind !== 'output' || events[index]?.type !== 'output') return;
        const key = `${item.jobId}\u0000${item.stepId}`;
        const step = steps.get(key) ?? {
          jobId: item.jobId,
          stepId: item.stepId,
          at: [],
        };
        step.at.push(index);
        steps.set(key, step);
      });
      for (const { jobId, stepId, at } of steps.values()) {
        const outputs = at.flatMap((index) => {
          const entry = batch[index];
          return entry?.item.kind === 'output'
            ? [{ index, cursor: entry.cursor, item: entry.item }]
            : [];
        });
        const start = await reserve(jobId, stepId, outputs.length);
        const lines = outputs
          .map(
            ({ cursor, item }) =>
              `${JSON.stringify(logLineOf(cursor, item))}\n`,
          )
          .join('');
        let artifactId: string | null;
        try {
          ({ artifactId } = await storeCloudRunObject(
            fence,
            {
              kind: 'step_log',
              jobId,
              stepId,
              name: `${String(start)}-${String(start + outputs.length - 1)}`,
              contentType: 'application/x-ndjson',
              bytes: Buffer.from(lines, 'utf8'),
            },
            input.storage,
          ));
        } catch (error) {
          // The chunk as a whole carries a secret: refuse every line of it.
          if (!(error instanceof CloudRunRedactionError)) throw error;
          artifactId = null;
        }
        outputs.forEach(({ index, cursor, item }, line) => {
          const event = events[index];
          if (event === undefined) return;
          events[index] =
            artifactId === null
              ? {
                  ...event,
                  type: REDACTION_REJECTED_TYPE,
                  payload: json({ cursor, kind: item.kind }),
                }
              : {
                  ...event,
                  stepLogIndex: start + line,
                  payload: json({
                    cursor,
                    item: recordedItemOf(item),
                    log: { artifactId, line },
                  }),
                };
        });
      }
      return events;
    },
  };
}

/** One output item as its step log chunk holds it. */
function logLineOf(
  cursor: CanopyStreamCursor,
  item: OutputItem,
): Record<string, unknown> {
  return {
    cursor,
    stream: item.stream,
    text: item.text,
    truncated: item.truncated,
    ...(item.attempt === undefined ? {} : { attempt: item.attempt }),
    ...(item.iteration === undefined ? {} : { iteration: item.iteration }),
  };
}

export type CloudRunEventsOutcome =
  /** The run ended and its stream finished. */
  | { readonly outcome: 'completed' }
  /** The fence refused a write: this epoch is no longer the run's. */
  | {
      readonly outcome: 'fenced';
      readonly reason: WebCoreStaleLeaseEpochError['reason'];
    }
  /** The client closed, or the caller stopped following. */
  | { readonly outcome: 'closed' }
  /** The runner ended the stream with an error the web core cannot recover. */
  | { readonly outcome: 'error'; readonly error: CanopyErrorPayload };

export interface IngestCloudRunEventsOptions {
  readonly client: CloudRunnerClient;
  readonly executionId: string;
  /** The runner incarnation the events come from: its credential id. */
  readonly sourceRuntime: string;
  readonly log?: CloudRunEventLog;
  /** The run's known secret values: nothing carrying one is recorded. */
  readonly guard?: CloudRunRedactionGuard;
  /** Where step log chunks are stored; object storage by default. */
  readonly storage?: Omit<CloudRunStorageDeps, 'guard' | 'now'> & {
    readonly stepLogIndex?: StepLogIndexSource;
  };
  /** Stops following; the outcome is then `closed`. */
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
  /**
   * Records the run with its detail after each batch with a lifecycle item
   * (CAN-6214). On unless a caller records the run's projection itself.
   */
  readonly recordDetail?: boolean;
  /**
   * Who is told when what this records moves the run into needing its
   * person or ending, and of each step's notification (CAN-6355). The
   * account's push and email with the production log; none by default for a
   * caller that names its own log.
   */
  readonly notifier?: CloudRunNotifier | null;
  /**
   * Records each child workflow the stream reports as the run's child run
   * (CAN-6868), with the web core instance granting its lease. None are
   * recorded without it.
   */
  readonly children?: {
    readonly recorder: CloudRunChildRecorder;
    readonly runEpoch: string;
  } | null;
  /**
   * Told of each batch once its append landed: how many items, and the
   * longest any waited from its receipt to its record (CAN-6918).
   */
  readonly onRecorded?: (batch: {
    readonly items: number;
    readonly lagMs: number;
  }) => void;
}

type StreamEnd =
  | {
      readonly kind: 'end';
      readonly outcome: string;
      readonly error: CanopyErrorPayload | null;
    }
  | { readonly kind: 'fenced'; readonly error: WebCoreStaleLeaseEpochError }
  /**
   * An append failed: what the stream delivered and the log may not hold,
   * the failed batch first, to record again after reopening past it.
   */
  /**
   * A cursor carried a known secret value. Every event keeps its cursor to
   * resume from, so the stream is refused rather than recorded.
   */
  | { readonly kind: 'cursor_refused' }
  | {
      readonly kind: 'append_failed';
      readonly pending: StreamedItem[];
      /** Whether an earlier append on this stream succeeded. */
      readonly appended: boolean;
    };

/** How long to wait before reopening after the nth failed append in a row. */
function appendBackoffMs(failures: number): number {
  return Math.min(250 * 2 ** Math.max(0, failures - 1), 30_000);
}

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Follows one run's events into the log until the run ends, the fence
 * refuses a write, the client closes or `signal` aborts. Reattaches and
 * reopens with the last recorded cursor after a relay outage. Settles once
 * every notice from what it recorded is delivered.
 */
export async function ingestCloudRunEvents(
  options: IngestCloudRunEventsOptions,
): Promise<CloudRunEventsOutcome> {
  const log = options.log ?? WEB_CORE_CLOUD_RUN_EVENT_LOG;
  // Loaded on first use: delivery brings the push and email services.
  const notifier =
    options.notifier === undefined
      ? options.log === undefined
        ? (await import('./cloud-run-notice-delivery'))
            .WEB_CORE_CLOUD_RUN_NOTIFIER
        : null
      : options.notifier;
  if (notifier === null) return followCloudRunEvents({ ...options, log });
  const notices = trackCloudRunNotices(options.executionId, log, notifier);
  try {
    return await followCloudRunEvents({ ...options, log: notices.log });
  } finally {
    await notices.settled();
  }
}

async function followCloudRunEvents(
  options: IngestCloudRunEventsOptions & { readonly log: CloudRunEventLog },
): Promise<CloudRunEventsOutcome> {
  const { client, executionId, sourceRuntime, signal, log } = options;
  const { fence } = client;
  const now = options.now ?? ((): Date => new Date());
  const guard = options.guard ?? NO_CLOUD_RUN_SECRETS;
  const recorder = createBatchRecorder({
    fence,
    log,
    guard,
    storage: { ...options.storage, guard, now },
    now,
  });
  // Read each time: the signal aborts while a stream is open.
  const aborted = (): boolean => signal?.aborted === true;
  // After snapshotRequired the next stream opens without a cursor, even
  // though the log still holds the one the runner could not serve.
  let fresh = false;
  // Delivered but maybe not recorded: replayed first, and the stream reopens
  // past it, so nothing received before a failed append is lost.
  let carried: StreamedItem[] = [];
  let appendFailures = 0;
  while (!client.closed && !aborted()) {
    const lastCarried = carried.at(-1)?.cursor;
    const cursor = fresh
      ? undefined
      : (lastCarried ??
        (await log.lastCursor(fence, sourceRuntime)) ??
        undefined);
    fresh = false;
    const pending = carried;
    carried = [];
    let end: StreamEnd;
    try {
      end = await follow({
        client,
        executionId,
        sourceRuntime,
        log,
        recorder,
        guard,
        now,
        recordDetail: options.recordDetail ?? true,
        children: options.children ?? null,
        onRecorded: options.onRecorded,
        cursor,
        pending,
        signal,
      });
    } catch (error) {
      // Detached while opening: the next open waits for the runner again.
      if (isBindingLoss(error)) continue;
      if (error instanceof CloudRunnerCallError)
        return { outcome: 'error', error: error.payload };
      throw error;
    }
    if (end.kind === 'fenced') {
      client.close();
      return { outcome: 'fenced', reason: end.error.reason };
    }
    // An append failed: back off, then record what it held and reopen past it.
    if (end.kind === 'append_failed') {
      carried = end.pending;
      appendFailures = end.appended ? 1 : appendFailures + 1;
      await wait(appendBackoffMs(appendFailures), signal);
      continue;
    }
    appendFailures = 0;
    if (end.kind === 'cursor_refused')
      return {
        outcome: 'error',
        error: {
          kind: 'failed_precondition',
          message:
            "The cloud runner's event cursor carries a secret value, so its events are not recorded.",
          retry: { kind: 'never' },
        },
      };
    if (end.outcome === 'completed') return { outcome: 'completed' };
    if (end.outcome === 'cancelled' && aborted()) break;
    const { error } = end;
    if (error?.code === 'worker.pipeline.snapshotRequired') {
      fresh = true;
      let refused: WebCoreStaleLeaseEpochError | null;
      try {
        refused = await refresh({
          client,
          executionId,
          sourceRuntime,
          log,
          guard,
          now,
          children: options.children ?? null,
          signal,
        });
      } catch (refreshError) {
        // Detached before the read: reopen fresh once the runner is back.
        if (isBindingLoss(refreshError)) continue;
        // Stopped while it waited for the runner.
        if (aborted()) break;
        throw refreshError;
      }
      if (refused !== null) {
        client.close();
        return { outcome: 'fenced', reason: refused.reason };
      }
      continue;
    }
    // The runner detached mid-stream: the next open waits for it.
    if (error !== null && isLossPayload(error)) continue;
    if (error !== null) return { outcome: 'error', error };
  }
  return { outcome: 'closed' };
}

/**
 * Records the run as `execution.get` reads it after `snapshotRequired`, so
 * the log holds what the lost items would have told. Null when recorded;
 * the fence's error when it refused.
 */
async function refresh(input: {
  readonly client: CloudRunnerClient;
  readonly executionId: string;
  readonly sourceRuntime: string;
  readonly log: CloudRunEventLog;
  readonly guard: CloudRunRedactionGuard;
  readonly now: () => Date;
  readonly children: IngestCloudRunEventsOptions['children'];
  readonly signal: AbortSignal | undefined;
}): Promise<WebCoreStaleLeaseEpochError | null> {
  const view = await input.client.get(input.executionId, input.signal, {
    detail: true,
  });
  const rejected = input.guard.carriesSecret(view);
  try {
    await input.log.append(input.client.fence, input.sourceRuntime, [
      {
        sourceEventId: `${REFRESH_EVENT_PREFIX}${randomUUID()}`,
        ...(rejected
          ? { type: REDACTION_REJECTED_TYPE, payload: { kind: 'refresh' } }
          : viewEvent('refresh', view)),
        occurredAt: input.now(),
      },
    ]);
  } catch (error) {
    if (error instanceof WebCoreStaleLeaseEpochError) return error;
    throw error;
  }
  // Only once the run's fence admitted the read (CAN-6868).
  if (input.children !== null && input.children !== undefined)
    await reconcileCloudRunChildren({
      runId: input.executionId,
      view,
      sourceRuntime: input.sourceRuntime,
      runEpoch: input.children.runEpoch,
      recorder: input.children.recorder,
      read: cloudRunChildReader(input.client, input.guard, input.signal),
      saveTranscripts: cloudRunChildTranscripts(
        input.client,
        input.sourceRuntime,
        input.guard,
      ),
      guard: input.guard,
      now: input.now,
    });
  return null;
}

/** One stream, from open to end, with its items appended in order. */
async function follow(input: {
  readonly client: CloudRunnerClient;
  readonly executionId: string;
  readonly sourceRuntime: string;
  readonly log: CloudRunEventLog;
  readonly recorder: BatchRecorder;
  readonly guard: CloudRunRedactionGuard;
  readonly now: () => Date;
  readonly recordDetail: boolean;
  readonly children: IngestCloudRunEventsOptions['children'];
  readonly onRecorded: IngestCloudRunEventsOptions['onRecorded'];
  readonly cursor: CanopyStreamCursor | undefined;
  /** Items an earlier stream delivered that are recorded first. */
  readonly pending: StreamedItem[];
  readonly signal: AbortSignal | undefined;
}): Promise<StreamEnd> {
  const { client, log, sourceRuntime } = input;
  const queue: StreamedItem[] = [...input.pending];
  let writing: Promise<void> = Promise.resolve();
  let appended = false;
  let cursorRefused = false;
  let stopped: StreamEnd | null = null;
  let handle: CloudRunnerStreamHandle | null = null;
  let resolveEnd: (end: StreamEnd) => void = () => undefined;
  const ended = new Promise<StreamEnd>((resolve) => {
    resolveEnd = resolve;
  });
  const stop = (end: StreamEnd): void => {
    if (stopped !== null) return;
    stopped = end;
    handle?.close();
    resolveEnd(end);
  };
  const reportRecorded = (batch: readonly StreamedItem[]): void => {
    if (input.onRecorded === undefined) return;
    const at = input.now().getTime();
    let lagMs = 0;
    for (const { receivedAt } of batch)
      if (receivedAt !== undefined) lagMs = Math.max(lagMs, at - receivedAt);
    try {
      input.onRecorded({ items: batch.length, lagMs });
    } catch {
      // Telemetry never stops the record.
    }
  };
  const flush = (): void => {
    writing = writing.then(async () => {
      if (stopped !== null) return;
      const batch = queue.splice(0, WEB_CORE_EVENT_APPEND_MAX);
      if (batch.length === 0) return;
      try {
        await log.append(
          client.fence,
          sourceRuntime,
          await input.recorder.eventsOf(batch),
        );
        appended = true;
        reportRecorded(batch);
        // Children first: a child's own requests wait on its record, never
        // on a read of the run's detail.
        await recordChildren(batch);
        if (
          input.recordDetail &&
          batch.some(({ item }) => item.kind === 'execution')
        )
          await recordDetail();
      } catch (error) {
        stop(
          error instanceof WebCoreStaleLeaseEpochError
            ? { kind: 'fenced', error }
            : {
                kind: 'append_failed',
                pending: [...batch, ...queue],
                appended,
              },
        );
      }
    });
  };
  /**
   * Records the run as its runner reads it now, with its detail. A read that
   * fails or times out records nothing: the next lifecycle item reads again.
   */
  const recordDetail = async (): Promise<void> => {
    const signal = AbortSignal.any([
      AbortSignal.timeout(DETAIL_READ_TIMEOUT_MS),
      ...(input.signal === undefined ? [] : [input.signal]),
    ]);
    let view: WorkerPipelineExecutionView;
    try {
      view = await client.get(input.executionId, signal, { detail: true });
    } catch {
      return;
    }
    const rejected = input.guard.carriesSecret(view);
    try {
      await log.append(client.fence, sourceRuntime, [
        {
          sourceEventId: readSourceId(DETAIL_EVENT_PREFIX, view),
          ...(rejected
            ? { type: REDACTION_REJECTED_TYPE, payload: { kind: 'detail' } }
            : viewEvent('detail', view)),
          occurredAt: input.now(),
        },
      ]);
    } catch (error) {
      // Only the fence ends the follow; the stream's items are recorded.
      if (error instanceof WebCoreStaleLeaseEpochError) throw error;
      return;
    }
    // Only once the run's fence admitted the read: a runner that no longer
    // holds the run records nothing of its children.
    await reconcile(view);
  };
  const childReader = (): ((
    childId: string,
  ) => Promise<CloudRunChildRead | null>) =>
    cloudRunChildReader(client, input.guard, input.signal);
  const childTranscripts = cloudRunChildTranscripts(
    client,
    sourceRuntime,
    input.guard,
  );
  /**
   * Records each child the batch reported, in order (CAN-6868), once the
   * run's log holds it: the run's lease fence admitted it, so no
   * superseded runner's report of a child is recorded.
   */
  const recordChildren = async (
    batch: readonly StreamedItem[],
  ): Promise<void> => {
    const children = input.children;
    if (children === null || children === undefined) return;
    for (const { item, cursor } of batch) {
      if (item.kind !== 'child' || input.guard.carriesSecret(item)) continue;
      await children.recorder.record({
        runId: input.executionId,
        sourceRuntime,
        runEpoch: children.runEpoch,
        cursor,
        sourceEventId: cloudRunEventSourceId(cursor),
        event: item.event,
        execution: item.execution,
        read: childReader(),
        saveTranscripts: childTranscripts,
        now: input.now(),
      });
    }
  };
  /**
   * Records each child the run's detail names as its runner reads it now
   * (CAN-6868), so a child report the stream lost, or one whose recording
   * failed, is recorded from the run's authority on its next read.
   */
  const reconcile = async (
    view: WorkerPipelineExecutionView,
  ): Promise<void> => {
    const children = input.children;
    if (children === null || children === undefined) return;
    await reconcileCloudRunChildren({
      runId: input.executionId,
      view,
      sourceRuntime,
      runEpoch: children.runEpoch,
      recorder: children.recorder,
      read: childReader(),
      saveTranscripts: childTranscripts,
      guard: input.guard,
      now: input.now,
    });
  };
  const abort = (): void =>
    stop({ kind: 'end', outcome: 'cancelled', error: null });
  input.signal?.addEventListener('abort', abort, { once: true });
  if (input.signal?.aborted === true) abort();
  try {
    // Record what an earlier stream delivered before asking for more, so a
    // failure here carries it again and nothing opens past it.
    for (let at = 0; at < queue.length; at += WEB_CORE_EVENT_APPEND_MAX)
      flush();
    await writing;
    if (stopped !== null) return stopped;
    // The open waits for a runner to attach; an abort meanwhile ends the
    // follow, and closes the stream should it still open.
    const opening = client.events(
      input.executionId,
      input.cursor,
      {
        onItem: (raw, cursor) => {
          if (stopped !== null || cursorRefused) return;
          // The cursor is recorded with every event, so it is guarded too.
          // What arrived before it is still written.
          if (input.guard.carriesSecret(cursor)) {
            cursorRefused = true;
            void writing.then(() => stop({ kind: 'cursor_refused' }));
            return;
          }
          const item = WorkerPipelineExecutionEventsItemSchema.safeParse(raw);
          if (!item.success) return;
          queue.push({
            item: item.data,
            cursor,
            receivedAt: input.now().getTime(),
          });
          flush();
        },
        onEnd: ({ outcome, error }) => {
          // Everything the stream carried is written before it counts as ended.
          void writing.then(() => stop({ kind: 'end', outcome, error }));
        },
      },
      input.signal,
    );
    const first = await Promise.race([
      opening.then((opened) => ({ opened })),
      ended.then((end) => ({ end })),
    ]);
    if ('end' in first) {
      void opening.then(
        (opened) => opened.close(),
        () => undefined,
      );
      return first.end;
    }
    handle = first.opened;
    if (stopped !== null) handle.close();
    return await ended;
  } finally {
    input.signal?.removeEventListener('abort', abort);
  }
}
