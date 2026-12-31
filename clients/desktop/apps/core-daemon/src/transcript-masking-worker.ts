import { runTranscriptMaskingWorkerThread } from '@canopy/core-runtime/node/transcript-masking/worker';
import {
  mapTrackedPlanToPlanPayload,
  prepareTelemetryBody,
  type StoredTrackedPlan,
} from './telemetry-sync/helpers';

export type ShareMaskingJob = { readonly maxBodyBytes: number } & (
  | { readonly transcript: string }
  | {
      readonly plan: StoredTrackedPlan;
      readonly clientChatId: string;
      readonly scrubBotMemory: boolean;
    }
);

function isMaskingJob(request: unknown): request is ShareMaskingJob {
  if (
    typeof request !== 'object' ||
    request === null ||
    !('maxBodyBytes' in request) ||
    typeof request.maxBodyBytes !== 'number'
  )
    return false;
  return 'transcript' in request
    ? typeof request.transcript === 'string'
    : 'plan' in request &&
        typeof request.plan === 'object' &&
        request.plan !== null &&
        'clientChatId' in request &&
        typeof request.clientChatId === 'string' &&
        'scrubBotMemory' in request &&
        typeof request.scrubBotMemory === 'boolean';
}

runTranscriptMaskingWorkerThread((request) => {
  if (!isMaskingJob(request)) throw new Error('Expected a masking job');
  const { maxBodyBytes } = request;
  let clipped = false;
  const onBodyClipped = (): void => {
    clipped = true;
  };
  if ('transcript' in request) {
    const body = prepareTelemetryBody(
      request.transcript,
      maxBodyBytes,
      onBodyClipped,
    );
    return { body, clipped };
  }
  const { clientChatId, scrubBotMemory } = request;
  const plan = mapTrackedPlanToPlanPayload(request.plan, {
    clientChatId,
    maxBodyBytes,
    scrubBotMemory,
    onBodyClipped,
  });
  return { ...plan, clipped };
});
