import type { CrashDumpClassification } from '@canopy/desktop-instrumentation/node';
import type { AppDiagnosticRecord } from './service';

export function createCrashDumpClassificationRecorder(
  recordDiagnostic: (diagnostic: AppDiagnosticRecord) => void,
): (classification: CrashDumpClassification) => void {
  return (classification): void => {
    if (
      classification.verdict !== 'discard' &&
      classification.locationVerdict !== 'discard'
    ) {
      return;
    }
    recordDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'crash_dump_filter_verdict',
      crashDumpVerdict: classification.verdict,
      crashDumpVerdictReason: classification.reason,
      crashDumpLocationVerdict: classification.locationVerdict,
      ...(classification.executableName === undefined
        ? {}
        : { crashDumpExecutableName: classification.executableName }),
    });
  };
}
