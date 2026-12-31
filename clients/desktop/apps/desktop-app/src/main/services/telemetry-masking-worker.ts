import { runTranscriptMaskingWorkerThread } from '@canopy/core-runtime/node/transcript-masking/worker';
import {
  mapTrackedPlanToPlanPayload,
  prepareTelemetryBody,
} from '@canopy/desktop-shared/lib/telemetry-mapping';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';

export type TelemetryMaskingJob =
  | { readonly transcript: string }
  | { readonly plan: TrackedPlanData };

function isMaskingJob(request: unknown): request is TelemetryMaskingJob {
  if (typeof request !== 'object' || request === null) return false;
  return 'transcript' in request
    ? typeof request.transcript === 'string'
    : 'plan' in request &&
        typeof request.plan === 'object' &&
        request.plan !== null;
}

runTranscriptMaskingWorkerThread((request) => {
  if (!isMaskingJob(request)) throw new Error('Expected a masking job');
  return 'transcript' in request
    ? { body: prepareTelemetryBody(request.transcript) }
    : mapTrackedPlanToPlanPayload(request.plan);
});
