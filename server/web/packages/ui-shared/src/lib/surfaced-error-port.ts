import {
  AppErrorSchema,
  toAppError,
  type AppError,
  type AppErrorReport,
  type SurfacedErrorInput,
} from '@canopy/protocol/app-errors';
import { rememberUserVisibleError } from './recent-user-visible-error';

export type SurfacedErrorSink = (
  input: SurfacedErrorInput,
) => AppErrorReport | undefined;

let registration: { readonly sink: SurfacedErrorSink } | null = null;

export function setSurfacedErrorRecorder(sink: SurfacedErrorSink): () => void {
  const own = { sink };
  registration = own;
  return (): void => {
    if (registration === own) registration = null;
  };
}

export function recordSurfacedError(
  input: SurfacedErrorInput,
): AppErrorReport | undefined {
  let report: AppErrorReport | undefined;
  try {
    report = registration?.sink(input);
  } catch {}
  return report;
}

export function recordUserVisibleError(
  input: SurfacedErrorInput,
): AppErrorReport | undefined {
  const report = recordSurfacedError(input);
  try {
    if (
      input.surface !== undefined &&
      Object.prototype.hasOwnProperty.call(input, 'error')
    ) {
      const error = report?.error ?? toAppError(input.error);
      if (error) rememberUserVisibleError(error);
    }
  } catch {}
  return report;
}

export function recordedErrorOf(error: unknown): AppError | undefined {
  if (!(error instanceof Error)) return undefined;
  const parsed = AppErrorSchema.safeParse(Reflect.get(error, 'appError'));
  return parsed.success && parsed.data.recordedBy !== undefined
    ? parsed.data
    : undefined;
}

export function linkRecordedAppError(
  appError: AppError | undefined,
  identifier: string,
): void {
  if (appError?.recordedBy === undefined) return;
  recordSurfacedError({
    chokePoint: 'notice',
    surface: 'inline',
    identifier,
    error: appError,
  });
}

export function linkRecordedError(error: unknown, identifier: string): void {
  linkRecordedAppError(recordedErrorOf(error), identifier);
}
