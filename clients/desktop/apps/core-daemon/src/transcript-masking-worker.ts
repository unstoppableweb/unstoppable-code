import { SecretDetector } from '@canopy/core-runtime/node/agent/secrets/secret-detector';
import { patchSides } from '@canopy/core-runtime/node/agent/secrets/patch-sides';
import { runTranscriptMaskingWorkerThread } from '@canopy/core-runtime/node/transcript-masking/worker';
import { redactSecretsForUpload } from '@canopy/protocol/secret-redaction/json';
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

export type ShareTextMaskingJob =
  | { readonly title: string }
  | {
      readonly patch: string;
      readonly groups: readonly Record<string, string>[];
    };

function isTextJob(request: unknown): request is ShareTextMaskingJob {
  if (typeof request !== 'object' || request === null) return false;
  return 'title' in request
    ? typeof request.title === 'string'
    : 'patch' in request &&
        typeof request.patch === 'string' &&
        'groups' in request &&
        Array.isArray(request.groups);
}

function holdsAgentSecret({
  patch,
  groups,
}: Extract<ShareTextMaskingJob, { readonly patch: string }>): boolean {
  if (groups.length === 0) return false;
  const detector = new SecretDetector([...groups]);
  const sides = patchSides(patch);
  return [patch, sides.old, sides.new].some((text) => detector.holds(text));
}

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
  if (isTextJob(request)) {
    if ('title' in request)
      return { body: redactSecretsForUpload(request.title), clipped: false };
    return {
      body: holdsAgentSecret(request)
        ? ''
        : redactSecretsForUpload(request.patch),
      clipped: false,
    };
  }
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
