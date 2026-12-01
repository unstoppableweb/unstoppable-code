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

/**
 * React's component stack for the boundary capture in progress. The handler
 * calls its sinks synchronously from `report`, so the sink reads it there.
 */
let capturingComponentStack: string | undefined;

/**
 * Enough innermost frames to name the failing component; a deep tree's full
 * stack runs to tens of kilobytes. React builds it from component names and
 * source locations only, never props or rendered text.
 */
const MAX_COMPONENT_STACK_LENGTH = 4_000;

/** The web SDK adapter for CAN-3684's central routing and reference IDs. */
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
    // A boundary capture's component stack belongs only to its own record.
    ...(capturingComponentStack === undefined || record.isRepeatSummary
      ? {}
      : { component_stack: capturingComponentStack }),
  };
  if (isExpectedCanopyProxyAppError(record.error)) {
    browserTelemetry.addAction('app:operation_fail', context);
    return;
  }
  // Catalog summary and code only; raw detail text stays local.
  browserTelemetry.addError(appErrorException(record, frames), context);
}

let handler: AppErrorHandler | undefined;

/** One handler for the document: direct captures and surfaced sightings fold together. */
function webAppErrorHandler(): AppErrorHandler {
  handler ??= createAppErrorHandler({
    host: 'web',
    appVersion: 'unknown',
    sinks: [],
    diagnosticSink: captureInRum,
  });
  return handler;
}

/** The shared handler's `report`, for adapters such as the surfaced-error recorder. */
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
    // Recovery must remain available when monitoring cannot normalize a crash.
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
  // Web has no PostHog recorder. Never infer a replay from a session alone.
  return {
    appError,
    telemetry: session.success ? { datadogSessionId: session.data } : null,
  };
}
