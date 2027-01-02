import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { createAppError } from '@canopy/protocol/app-errors';
import { canopyErrorDiagnostic } from '@canopy/protocol/canopy-core';

export function reportContainedFailure(source: string, error: unknown): void {
  try {
    const { name, code, frames } = canopyErrorDiagnostic(error);
    reportMainAppError(
      createAppError('app.unexpected', {
        source,
        detail: {
          name,
          message: source,
          ...(code === undefined ? {} : { errno: code }),
        },
      }),
      { frames },
    );
  } catch {}
}
