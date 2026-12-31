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

function isLossPayload(error: CanopyErrorPayload): boolean {
  return error.kind === 'unavailable' && error.code === undefined;
}

function isBindingLoss(error: unknown): boolean {
  return error instanceof CloudRunnerCallError && isLossPayload(error.payload);
}

const CURSOR_EVENT_PREFIX = 'cursor:';
const REFRESH_EVENT_PREFIX = 'refresh:';
const DETAIL_EVENT_PREFIX = 'detail:';
const CHILD_READ_EVENT_PREFIX = 'child-read:';
const CHILD_RECONCILE_DEPTH = 8;

export function cloudRunEventSourceId(cursor: CanopyStreamCursor): string {
  const epoch = createHash('sha256')
    .update(cursor.daemonEpoch, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `${CURSOR_EVENT_PREFIX}${epoch}:${String(cursor.sequence)}`;
}

export interface CloudRunEventLog {
  append(
    fence: WebCoreLeaseFence,
    sourceRuntime: string,
    events: readonly WebCoreExecutionEventInput[],
  ): Promise<{ readonly duplicates: readonly string[] }>;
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

function recordedItemOf(item: WorkerPipelineExecutionEventsItem): unknown {
  if (item.kind !== 'output') return item;
  const { text, ...described } = item;
  return { ...described, textLength: text.length };
}

export const REDACTION_REJECTED_TYPE = 'redaction.rejected';

const DETAIL_READ_TIMEOUT_MS = 5_000;

function readSourceId(
  prefix: string,
  view: WorkerPipelineExecutionView,
): string {
  return `${prefix}${
    view.detail?.revision ??
    createHash('sha256').update(JSON.stringify(view), 'utf8').digest('hex')
  }`;
}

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
  readonly receivedAt?: number;
}

type OutputItem = Extract<
  WorkerPipelineExecutionEventsItem,
  { kind: 'output' }
>;

export type StepLogIndexSource = (
  fence: WebCoreLeaseFence,
  jobId: string,
  stepId: string,
) => Promise<number | null>;

interface BatchRecorder {
  eventsOf(
    batch: readonly StreamedItem[],
  ): Promise<WebCoreExecutionEventInput[]>;
}

function stepIdOf(item: WorkerPipelineExecutionEventsItem): string | null {
  return item.kind === 'output' || item.kind === 'notification'
    ? item.stepId
    : null;
}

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
            jobId: !rejected && item.kind === 'output' ? item.jobId : null,
            stepId: rejected ? null : stepIdOf(item),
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
  | { readonly outcome: 'completed' }
  | {
      readonly outcome: 'fenced';
      readonly reason: WebCoreStaleLeaseEpochError['reason'];
    }
  | { readonly outcome: 'closed' }
  | { readonly outcome: 'error'; readonly error: CanopyErrorPayload };

export interface IngestCloudRunEventsOptions {
  readonly client: CloudRunnerClient;
  readonly executionId: string;
  readonly sourceRuntime: string;
  readonly log?: CloudRunEventLog;
  readonly guard?: CloudRunRedactionGuard;
  readonly storage?: Omit<CloudRunStorageDeps, 'guard' | 'now'> & {
    readonly stepLogIndex?: StepLogIndexSource;
  };
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
  readonly recordDetail?: boolean;
  readonly notifier?: CloudRunNotifier | null;
  readonly children?: {
    readonly recorder: CloudRunChildRecorder;
    readonly runEpoch: string;
  } | null;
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
  | { readonly kind: 'cursor_refused' }
  | {
      readonly kind: 'append_failed';
      readonly pending: StreamedItem[];
      readonly appended: boolean;
    };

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

export async function ingestCloudRunEvents(
  options: IngestCloudRunEventsOptions,
): Promise<CloudRunEventsOutcome> {
  const log = options.log ?? WEB_CORE_CLOUD_RUN_EVENT_LOG;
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
  const aborted = (): boolean => signal?.aborted === true;
  let fresh = false;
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
      if (isBindingLoss(error)) continue;
      if (error instanceof CloudRunnerCallError)
        return { outcome: 'error', error: error.payload };
      throw error;
    }
    if (end.kind === 'fenced') {
      client.close();
      return { outcome: 'fenced', reason: end.error.reason };
    }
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
        if (isBindingLoss(refreshError)) continue;
        if (aborted()) break;
        throw refreshError;
      }
      if (refused !== null) {
        client.close();
        return { outcome: 'fenced', reason: refused.reason };
      }
      continue;
    }
    if (error !== null && isLossPayload(error)) continue;
    if (error !== null) return { outcome: 'error', error };
  }
  return { outcome: 'closed' };
}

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
    } catch {}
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
      if (error instanceof WebCoreStaleLeaseEpochError) throw error;
      return;
    }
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
    for (let at = 0; at < queue.length; at += WEB_CORE_EVENT_APPEND_MAX)
      flush();
    await writing;
    if (stopped !== null) return stopped;
    const opening = client.events(
      input.executionId,
      input.cursor,
      {
        onItem: (raw, cursor) => {
          if (stopped !== null || cursorRefused) return;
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
