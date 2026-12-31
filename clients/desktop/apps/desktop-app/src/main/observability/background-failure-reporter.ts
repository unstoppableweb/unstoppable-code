import { createAppError } from '@canopy/protocol/app-errors';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';

class BackgroundFailure extends Error {
  constructor(source: string) {
    super(source);
    this.name = 'BackgroundFailure';
  }
}

const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const reportedThisSession = new Set<string>();

export function backgroundFailureCode(error: unknown): string {
  return error instanceof Error && CODE_PATTERN.test(error.name)
    ? error.name
    : 'unknown';
}

export function reportBackgroundFailure(source: string, code: string): void {
  const safeCode = CODE_PATTERN.test(code) ? code : 'unknown';
  const key = `${source}:${safeCode}`;
  if (reportedThisSession.has(key)) return;
  reportedThisSession.add(key);
  try {
    const nativeError = new BackgroundFailure(key);
    reportMainAppError(
      createAppError('app.unexpected', {
        source: key,
        detail: {
          name: nativeError.name,
          message: nativeError.message,
          status: safeCode,
        },
      }),
      { nativeError },
    );
  } catch {}
}
