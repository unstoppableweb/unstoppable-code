import { describeErrorForAppDiagnostic } from './app-diagnostic-privacy';
import type { AppDiagnosticRecord, SessionDiagnosticRecord } from './service';

export type MainProcessErrorKind =
  | 'main_unhandled_rejection'
  | 'main_uncaught_exception';

interface MainProcessErrorRecorder {
  recordAppDiagnostic(event: AppDiagnosticRecord): void;
  recordSessionDiagnostic(event: SessionDiagnosticRecord): void;
}

export function formatUnknownError(value: unknown): string {
  try {
    return value instanceof Error
      ? (value.stack ?? value.message)
      : String(value);
  } catch {
    return `[unformattable ${typeof value}]`;
  }
}

export function recordMainProcessError(
  recorder: MainProcessErrorRecorder,
  kind: MainProcessErrorKind,
  value: unknown,
): void {
  const timestamp = new Date().toISOString();
  recorder.recordAppDiagnostic({
    version: 1,
    timestamp,
    kind,
    error: describeErrorForAppDiagnostic(value, 'bounded'),
  });
  recorder.recordSessionDiagnostic({
    version: 1,
    timestamp,
    kind: 'main_error_detail',
    sessionKey: 'main-process',
    projectId: '',
    worktreeId: '',
    chatId: '',
    providerType: 'unknown',
    mainErrorKind: kind,
    error: formatUnknownError(value),
  });
}
