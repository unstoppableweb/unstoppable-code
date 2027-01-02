import {
  readClientErrorTelemetry,
  reportClientAppError,
} from '@canopy/desktop-instrumentation/client';
import {
  presentAppError,
  toAppError,
  type AppError,
  type AppErrorDisplayPolicy,
  type AppErrorPresentation,
  type AppErrorSurface,
  type AppErrorThrownType,
} from '@canopy/protocol/app-errors';
import type { FeedbackReportTelemetry } from '@canopy/protocol/feedback-report';
import { rememberUserVisibleError } from '@canopy/ui-shared/lib';
import {
  recordBoundaryError,
  recordToastError,
  type RendererErrorBoundaryId,
} from './surfaced-error-recording';

export interface CapturedRendererAppError {
  appError: AppError | null;
  telemetry: FeedbackReportTelemetry | null;
}

function normalize(
  error: unknown,
  surface: AppErrorSurface,
  boundary?: RendererErrorBoundaryId,
  thrownType?: AppErrorThrownType,
): AppError | null {
  const reported = boundary
    ? recordBoundaryError(boundary, surface, error, thrownType)
    : reportClientAppError(error, { surface, thrownType });
  if (reported) return reported.error;
  try {
    return toAppError(error) ?? null;
  } catch (failure) {
    reportClientAppError(failure, { surface });
    return null;
  }
}

export function captureRendererAppError(
  error: unknown,
  surface: AppErrorSurface,
  boundary?: RendererErrorBoundaryId,
  thrownType?: AppErrorThrownType,
): CapturedRendererAppError {
  const appError = normalize(error, surface, boundary, thrownType);
  if (!appError) return { appError: null, telemetry: null };
  rememberUserVisibleError(appError);
  try {
    return { appError, telemetry: readClientErrorTelemetry() };
  } catch (failure) {
    reportClientAppError(failure, { surface });
    return { appError, telemetry: null };
  }
}

export const rendererAppErrorDisplayPolicy: AppErrorDisplayPolicy = {
  releaseFlavor: __CANOPY_RELEASE_FLAVOR__,
  isDevelopment: process.env.NODE_ENV === 'development',
};

export interface CapturedToastFailure {
  error: AppError;
  telemetry?: FeedbackReportTelemetry;
}

export function captureToastFailure(
  error: AppError,
  identifier: string,
  shown: boolean,
): CapturedToastFailure {
  if (error.kind === 'input') return { error };
  const recorded = recordToastError(identifier, shown, error)?.error ?? error;
  if (shown) rememberUserVisibleError(recorded);
  if (recorded.kind !== 'defect') return { error: recorded };
  try {
    return { error: recorded, telemetry: readClientErrorTelemetry() };
  } catch (failure) {
    reportClientAppError(failure, { surface: 'toast' });
    return { error: recorded };
  }
}

export function readRecordedToastFailure(
  error: AppError,
): CapturedToastFailure {
  rememberUserVisibleError(error);
  if (error.kind !== 'defect') return { error };
  try {
    return { error, telemetry: readClientErrorTelemetry() };
  } catch (failure) {
    reportClientAppError(failure, { surface: 'toast' });
    return { error };
  }
}

export function presentRendererAppError(error: AppError): AppErrorPresentation {
  return presentAppError(error, rendererAppErrorDisplayPolicy);
}
