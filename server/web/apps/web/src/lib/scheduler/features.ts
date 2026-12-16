/**
 * Whether each optional scheduled job's feature is configured (CAN-7962).
 * The scheduler reads these once at startup, so a configuration change needs
 * a restart. See docs/web-scheduled-jobs.md.
 *
 * The predicates reuse the services' own helpers, passed in as probes, so
 * this module and the plan stay free of service imports. The scheduler loads
 * the real probes with {@link loadScheduleFeatureProbes}.
 */
import type { EnvSource } from '@/lib/config/env';
import type { ScheduleFeature } from './schedules';

export type ScheduleFeatures = Readonly<Record<ScheduleFeature, boolean>>;

/** The digest publisher's configuration, as the digest jobs read it. */
export interface DigestPublisherSettings {
  enabled: boolean;
  projectId: string;
  topicName: string;
}

/** The service helpers each feature's predicate is built from. */
export interface ScheduleFeatureProbes {
  /** `lib/billing/config.ts`. */
  isStripeConfigured(): boolean;
  /** `lib/billing/config.ts`: the credit expiry kill switch. */
  isCreditExpiryDisabled(): boolean;
  /** `lib/push/push-service.ts`: FCM credentials. */
  isPushConfigured(): boolean;
  /** `lib/digests/digest-job-publisher.ts`. */
  readDigestJobPublisherConfig(env: EnvSource): DigestPublisherSettings;
  /**
   * `lib/telemetry/transcript-export-storage.ts`: the archive bucket, read
   * from the process environment as the transcript workers read it.
   */
  isTranscriptExportStorageConfigured(): boolean;
}

/**
 * Each feature's "configured" answer:
 *
 * - `billing`: Stripe is configured and the credit expiry kill switch is off.
 *   This is the scheduled job's only kill-switch guard.
 * - `push`: FCM is configured.
 * - `digests`: publishing is enabled with a project and a topic.
 * - `slack`: the Slack signing secret is set, so the events endpoint can
 *   record the rows the sweep drains.
 * - `linear-app`: the Linear app's client id and webhook secret are set, so
 *   the webhook can record the Bot trigger events the sweep delivers.
 * - `transcript-storage`: the transcript archive bucket is set, the gate both
 *   transcript workers apply.
 */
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

/** The real probes, loaded lazily so importing this module loads no service. */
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
