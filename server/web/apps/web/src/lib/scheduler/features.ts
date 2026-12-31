import type { EnvSource } from '@/lib/config/env';
import type { ScheduleFeature } from './schedules';

export type ScheduleFeatures = Readonly<Record<ScheduleFeature, boolean>>;

export interface DigestPublisherSettings {
  enabled: boolean;
  projectId: string;
  topicName: string;
}

export interface ScheduleFeatureProbes {
  isStripeConfigured(): boolean;
  isCreditExpiryDisabled(): boolean;
  isPushConfigured(): boolean;
  readDigestJobPublisherConfig(env: EnvSource): DigestPublisherSettings;
  isTranscriptExportStorageConfigured(): boolean;
}

export function resolveScheduleFeatures(
  env: EnvSource,
  probes: ScheduleFeatureProbes,
): ScheduleFeatures {
  const digests = probes.readDigestJobPublisherConfig(env);
  return {
    billing: probes.isStripeConfigured() && !probes.isCreditExpiryDisabled(),
    push: probes.isPushConfigured(),
    digests:
      digests.enabled &&
      digests.projectId.trim() !== '' &&
      digests.topicName.trim() !== '',
    slack: (env.SLACK_APP_SIGNING_SECRET?.trim() ?? '') !== '',
    'linear-app':
      (env.LINEAR_APP_CLIENT_ID?.trim() ?? '') !== '' &&
      (env.LINEAR_APP_WEBHOOK_SECRET?.trim() ?? '') !== '',
    'transcript-storage': probes.isTranscriptExportStorageConfigured(),
  };
}

export async function loadScheduleFeatureProbes(): Promise<ScheduleFeatureProbes> {
  const [billing, push, digests, transcripts] = await Promise.all([
    import('@/lib/billing/config'),
    import('@/lib/push/push-service'),
    import('@/lib/digests/digest-job-publisher'),
    import('@/lib/telemetry/transcript-export-storage'),
  ]);
  return {
    isStripeConfigured: billing.isStripeConfigured,
    isCreditExpiryDisabled: billing.isCreditExpiryDisabled,
    isPushConfigured: push.isPushConfigured,
    readDigestJobPublisherConfig: digests.readDigestJobPublisherConfig,
    isTranscriptExportStorageConfigured: () =>
      transcripts.isTranscriptExportStorageConfigured(),
  };
}
