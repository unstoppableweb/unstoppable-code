import {
  appErrorException,
  createAppErrorHandler,
  isExpectedCanopyProxyAppError,
  toAppError,
  type AppError,
  type AppErrorHandler,
  type AppErrorRecord,
  type AppErrorReport,
  type AppErrorReportOptions,
  type AppErrorSurface,
} from '@canopy/protocol/app-errors';
import {
  FeedbackSessionIdSchema,
  type FeedbackReportTelemetry,
} from '@canopy/protocol/feedback-report';
import { browserTelemetry } from './browser-telemetry';

let capturingComponentStack: string | undefined;

const MAX_COMPONENT_STACK_LENGTH = 4_000;

function captureInRum(record: AppErrorRecord, frames: readonly string[]): void {
  const context = {
    error_kind: record.error.kind,
    error_code: record.error.code,
    error_reference_id: record.error.referenceId,
    error_surface: record.surface,
    ...(record.error.source === undefined
      ? {}
      : { error_source: record.error.source }),
    error_repeat_count: record.occurrenceCount,
    is_repeat_summary: record.isRepeatSummary,
    is_retry_fixed: record.retryFixed,
    app_version: record.appVersion,
    ...(capturingComponentStack === undefined || record.isRepeatSummary
      ? {}
      : { component_stack: capturingComponentStack }),
  };
  if (isExpectedCanopyProxyAppError(record.error)) {
    browserTelemetry.addAction('app:operation_fail', context);
    return;
  }
  browserTelemetry.addError(appErrorException(record, frames), context);
}

let handler: AppErrorHandler | undefined;

function webAppErrorHandler(): AppErrorHandler {
  handler ??= createAppErrorHandler({
    host: 'web',
    appVersion: 'unknown',
    sinks: [],
    diagnosticSink: captureInRum,
  });
  return handler;
}

export function reportWebAppError(
  value: unknown,
  options?: AppErrorReportOptions,
): AppErrorReport | undefined {
  return webAppErrorHandler().report(value, options);
}

export function captureWebAppError(
  value: unknown,
  surface: AppErrorSurface = 'window',
  componentStack?: string | null,
): {
  appError: AppError | null;
  telemetry: FeedbackReportTelemetry | null;
} {
  let appError: AppError | null = null;
  capturingComponentStack =
    componentStack?.slice(0, MAX_COMPONENT_STACK_LENGTH) || undefined;
  try {
    appError = reportWebAppError(value, { surface })?.error ?? null;
  } catch {
    try {
      appError = toAppError(value) ?? null;
    } catch {
      return { appError: null, telemetry: null };
    }
  } finally {
    capturingComponentStack = undefined;
  }
  const session = FeedbackSessionIdSchema.safeParse(
    browserTelemetry.getSessionId(),
  );
  return {
    appError,
    telemetry: session.success ? { datadogSessionId: session.data } : null,
  };
}
