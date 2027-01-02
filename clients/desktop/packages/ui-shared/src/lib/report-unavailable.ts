import { createAppError } from '@canopy/protocol/app-errors';
import { recordSurfacedError } from './surfaced-error-port';

const UNREPORTABLE_REFERENCES = new Set<string>();
const MAX_UNREPORTABLE_REFERENCES = 256;

export function recordReportUnavailable(referenceId?: string): void {
  if (referenceId !== undefined) {
    if (UNREPORTABLE_REFERENCES.has(referenceId)) return;
    if (UNREPORTABLE_REFERENCES.size >= MAX_UNREPORTABLE_REFERENCES) {
      const oldest = UNREPORTABLE_REFERENCES.values().next();
      if (!oldest.done) UNREPORTABLE_REFERENCES.delete(oldest.value);
    }
    UNREPORTABLE_REFERENCES.add(referenceId);
  }
  recordSurfacedError({
    chokePoint: 'boundary',
    surface: 'inline',
    error: createAppError('app.unexpected', {
      source: 'feedback.report_unavailable',
    }),
  });
}
