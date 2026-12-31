import { z } from 'zod';
import {
  AppErrorOperationFailureSchema,
  normalizeAppErrorOperationFailure,
  type AppErrorOperationFailure,
} from './operation-failure';
import {
  appErrorNativeFrames,
  hasNativeErrorBrand,
  rememberAppErrorNativeFrames,
  rememberedAppErrorNativeFrames,
} from './native-frames';
import { toAppError, type ToAppErrorOptions } from './create';
import {
  AppErrorIdentifierSchema,
  AppErrorSurfaceSchema,
  AppErrorTimestampSchema,
  type AppErrorSurface,
} from './primitives';
import type { ErrorRandomBytes } from './reference-id';
import {
  attachOperationRetryAdvice,
  operationRetryAdviceFor,
} from './retry-advice';
import { AppErrorSchema, type AppError } from './types';

export interface AppErrorRecord {
  operationFailure?: AppErrorOperationFailure;
  error: AppError;
  disposition: 'recorded' | 'counted';
  occurrenceCount: number;
  isRepeatSummary: boolean;
  retryFixed: boolean;
  surface?: AppErrorSurface;
  appVersion: string;
}

export interface AppErrorReport {
  error: AppError;
  disposition: 'none' | AppErrorRecord['disposition'];
}

export type AppErrorSink = (record: AppErrorRecord) => void;
export interface AppErrorScheduler {
  schedule(callback: () => void, delayMs: number): () => void;
}

export type AppErrorThrownType =
  | 'undefined'
  | 'null'
  | 'boolean'
  | 'number'
  | 'bigint'
  | 'string'
  | 'symbol'
  | 'function'
  | 'object';

export function getAppErrorThrownType(
  value: unknown,
): AppErrorThrownType | undefined {
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  return hasNativeErrorBrand(value) ? undefined : 'object';
}

function getDirectReportThrownType(
  value: unknown,
): AppErrorThrownType | undefined {
  const type = getAppErrorThrownType(value);
  if (type !== 'object') return type;
  try {
    if (AppErrorSchema.safeParse(value).success) return undefined;
  } catch {}
  return type;
}

export interface AppErrorHandlerOptions {
  sinks: readonly AppErrorSink[];
  diagnosticSink?: (
    record: AppErrorRecord,
    frames: readonly string[],
    thrownType?: AppErrorThrownType,
  ) => void;
  host: string;
  appVersion: string;
  clock?: () => number;
  randomBytes?: ErrorRandomBytes;
  scheduler?: AppErrorScheduler;
  windowMs?: number;
  maxBuckets?: number;
}

export type AppErrorReportOptions = Pick<ToAppErrorOptions, 'signal'> & {
  nativeError?: Error;
  thrownType?: AppErrorThrownType | undefined;
  source?: string;
  surface?: AppErrorSurface;
  retryFixed?: boolean;
  operationFailure?: AppErrorOperationFailure;
  frames?: readonly string[];
};

export interface AppErrorHandler {
  report(
    value: unknown,
    options?: AppErrorReportOptions,
  ): AppErrorReport | undefined;
  flush(): void;
  dispose(): void;
}

interface Bucket {
  key: string;
  expiresAt: number;
  record: AppErrorRecord;
  cancel?: () => void;
}

const ConfigSchema = z
  .object({
    host: AppErrorIdentifierSchema,
    appVersion: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/)
      .refine((value) => value === value.trim()),
    windowMs: z.number().int().positive().max(2147483647),
    maxBuckets: z.number().int().positive().max(10000),
  })
  .strict();

const ReportOptionsSchema = z
  .object({
    source: AppErrorIdentifierSchema.optional(),
    surface: AppErrorSurfaceSchema.optional(),
    retryFixed: z.boolean().optional(),
    operationFailure: AppErrorOperationFailureSchema.optional(),
  })
  .strict();

function errorKey(error: AppError): string {
  if (error.kind !== 'defect')
    return JSON.stringify([error.kind, error.code, error.source ?? '']);
  const stack = error.detail.stack ?? '';
  const header = `${error.detail.name ?? 'Error'}: ${error.detail.message}`;
  const frames = stack.startsWith(header) ? stack.slice(header.length) : stack;
  const frame =
    frames.split('\n').find((line) => /^\s*at\s|@/.test(line)) ?? '';
  return JSON.stringify([
    error.kind,
    error.code,
    error.detail.name ?? '',
    error.detail.message,
    frame,
    error.source ?? '',
  ]);
}

function cloneRecord(record: AppErrorRecord): AppErrorRecord {
  return {
    ...record,
    error: AppErrorSchema.parse(record.error),
    ...(record.operationFailure === undefined
      ? {}
      : { operationFailure: { ...record.operationFailure } }),
  };
}

export { appErrorNativeFrames, rememberAppErrorNativeFrames };

const defaultScheduler: AppErrorScheduler = {
  schedule(callback, delayMs): () => void {
    const timer = setTimeout(callback, delayMs);
    return (): void => clearTimeout(timer);
  },
};

function withAdviceOf(source: AppError, copy: AppError): AppError {
  attachOperationRetryAdvice(copy, operationRetryAdviceFor(source));
  return copy;
}

export function createAppErrorHandler(
  options: AppErrorHandlerOptions,
): AppErrorHandler {
  const config = ConfigSchema.parse({
    host: options.host,
    appVersion: options.appVersion,
    windowMs: options.windowMs ?? 60000,
    maxBuckets: options.maxBuckets ?? 128,
  });
  const candidateSinks: unknown = options.sinks;
  if (
    !Array.isArray(candidateSinks) ||
    !candidateSinks.every((sink: unknown) => typeof sink === 'function')
  )
    throw new TypeError('Invalid error sinks');
  if (options.clock !== undefined && typeof options.clock !== 'function')
    throw new TypeError('Invalid error clock');
  if (
    options.randomBytes !== undefined &&
    typeof options.randomBytes !== 'function'
  )
    throw new TypeError('Invalid error randomness');
  if (
    options.scheduler !== undefined &&
    typeof options.scheduler.schedule !== 'function'
  )
    throw new TypeError('Invalid error scheduler');
  const sinks: readonly AppErrorSink[] = [...options.sinks];
  const diagnosticSink = options.diagnosticSink;
  const clock = options.clock ?? Date.now;
  const scheduler = options.scheduler ?? defaultScheduler;
  const buckets = new Map<string, Bucket>();
  let disposed = false;
  let dispatching = false;

  function emit(
    record: AppErrorRecord,
    frames: readonly string[] = [],
    thrownType?: AppErrorThrownType,
  ): void {
    const previous = dispatching;
    dispatching = true;
    try {
      for (const sink of sinks) {
        try {
          sink(cloneRecord(record));
        } catch {}
      }
      try {
        diagnosticSink?.(cloneRecord(record), frames, thrownType);
      } catch {}
    } finally {
      dispatching = previous;
    }
  }

  function close(bucket: Bucket): void {
    if (buckets.get(bucket.key) !== bucket) return;
    buckets.delete(bucket.key);
    bucket.cancel?.();
    bucket.cancel = undefined;
    if (bucket.record.occurrenceCount > 1)
      emit({ ...bucket.record, isRepeatSummary: true });
  }

  function flush(): void {
    for (const bucket of [...buckets.values()]) close(bucket);
  }

  function report(
    value: unknown,
    reportOptions: AppErrorReportOptions = {},
  ): AppErrorReport | undefined {
    const { signal, nativeError, thrownType } = reportOptions;
    let operationFailure: AppErrorOperationFailure | undefined;
    try {
      operationFailure = normalizeAppErrorOperationFailure(
        reportOptions.operationFailure,
      );
    } catch {}
    const metadata = {
      ...Object.fromEntries(
        Object.keys(reportOptions)
          .filter(
            (key) =>
              ![
                'signal',
                'nativeError',
                'thrownType',
                'operationFailure',
                'frames',
              ].includes(key),
          )
          .map((key) => [key, Reflect.get(reportOptions, key)]),
      ),
      operationFailure,
    };
    const original =
      thrownType === undefined ? (nativeError ?? value) : undefined;
    if (diagnosticSink && !disposed && !dispatching)
      rememberAppErrorNativeFrames(original);
    const now = AppErrorTimestampSchema.parse(clock());
    const classified = toAppError(value, {
      clock: () => now,
      randomBytes: options.randomBytes,
      signal,
    });
    if (!classified) return undefined;
    const presentation = ReportOptionsSchema.parse(metadata);
    const error =
      classified.source === undefined && presentation.source !== undefined
        ? withAdviceOf(classified, {
            ...classified,
            source: presentation.source,
          })
        : classified;
    if (
      disposed ||
      dispatching ||
      error.kind === 'input' ||
      error.recordedBy !== undefined
    )
      return { error, disposition: 'none' };
    for (const bucket of [...buckets.values()]) {
      if (now >= bucket.expiresAt) close(bucket);
    }
    if (disposed) return { error, disposition: 'none' };
    const suppliedFrame = reportOptions.frames?.[0];
    const key = JSON.stringify([
      errorKey(error),
      presentation.operationFailure?.status ?? null,
      presentation.operationFailure?.code ?? null,
      ...(typeof suppliedFrame === 'string' ? [suppliedFrame] : []),
    ]);
    const existing = buckets.get(key);
    const disposition = error.kind === 'defect' ? 'recorded' : 'counted';
    if (existing) {
      existing.record.occurrenceCount++;
      existing.record.retryFixed ||= presentation.retryFixed ?? false;
      const folded = withAdviceOf(error, {
        ...error,
        referenceId: existing.record.error.referenceId,
        recordedBy: config.host,
      });
      return { error: folded, disposition };
    }
    if (buckets.size >= config.maxBuckets) {
      const oldest = buckets.values().next().value;
      if (oldest) close(oldest);
    }
    if (disposed) return { error, disposition: 'none' };
    const frames =
      reportOptions.frames ??
      (diagnosticSink && original !== null && typeof original === 'object'
        ? (rememberedAppErrorNativeFrames(original) ?? [])
        : []);
    const marked = withAdviceOf(error, { ...error, recordedBy: config.host });
    const bucket: Bucket = {
      key,
      expiresAt: now + config.windowMs,
      record: {
        error:
          error.kind === 'external'
            ? { ...marked, detail: { message: error.code } }
            : marked,
        disposition,
        occurrenceCount: 1,
        isRepeatSummary: false,
        retryFixed: presentation.retryFixed ?? false,
        ...(presentation.surface === undefined
          ? {}
          : { surface: presentation.surface }),
        ...(presentation.operationFailure === undefined
          ? {}
          : { operationFailure: { ...presentation.operationFailure } }),
        appVersion: config.appVersion,
      },
    };
    buckets.set(key, bucket);
    const nonErrorType = diagnosticSink
      ? (thrownType ??
        (nativeError === undefined
          ? getDirectReportThrownType(value)
          : getAppErrorThrownType(nativeError)))
      : undefined;
    emit(bucket.record, frames, nonErrorType);
    if (buckets.get(key) === bucket) {
      bucket.cancel = scheduler.schedule(() => close(bucket), config.windowMs);
    }
    return { error: marked, disposition };
  }

  return {
    report,
    flush,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      flush();
    },
  };
}
