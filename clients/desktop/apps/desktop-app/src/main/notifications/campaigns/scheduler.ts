import type {
  ActivationCampaignId,
  ActivationQuietHours,
  CampaignDestination,
  CampaignSuppressionReason,
  OsNotificationShowRequest,
  PromotionalCampaignId,
} from '@canopy/desktop-shared/types';
import {
  PROMOTIONAL_SEND_INTERVAL_MS,
  resolveDueAt,
  resolvePromotionalCapLiftsAt,
} from './campaign-config';
import { getActiveCampaigns } from './served-config-sync';
import { buildCampaignNotificationId } from './click-router';
import { isWithinQuietHours } from './quiet-hours';
import type { VariantResolution } from './variant-resolver';
import { evaluateCampaign } from './eligibility';
import {
  releaseDeliveryFailures,
  latchCampaignSent,
  latchCampaignSuppressed,
  readActivationJourneyState,
  unlatchCampaignDeliveryFailure,
} from './journey-state';

export const POWER_RESUME_SETTLE_MS = 30_000;

export const TRANSIENT_SUPPRESSION_REASONS: ReadonlySet<CampaignSuppressionReason> =
  new Set<CampaignSuppressionReason>([
    'no-anchor',
    'not-yet-due',
    'frequency-capped',
    'app-focused',
    'quiet-hours',
    'probe-failed',
  ]);

const TRANSIENT_RETRY_MS = 5 * 60_000;

export interface ActivationNotificationPreferences {
  enabled: boolean;
  skipWhenFocused: boolean;
  activationCategoryEnabled: boolean;
  quietHours: ActivationQuietHours;
}

export type CampaignOutcome =
  | {
      campaignId: PromotionalCampaignId;
      outcome: 'delivered';
      destination: string;
      variant: string;
    }
  | {
      campaignId: PromotionalCampaignId;
      outcome: 'suppressed';
      reason: CampaignSuppressionReason;
    };

export interface ActivationJourneyDeps {
  now: () => number;
  showNotification: (
    request: OsNotificationShowRequest,
    onFailed: (error: Error) => void,
  ) => void;
  recordOutcome: (outcome: CampaignOutcome) => void;
  isCampaignFlagEnabled: () => boolean;
  readNotificationPreferences: () => Promise<ActivationNotificationPreferences>;
  isAppFocused: () => boolean;
  hasActivated: (campaignId: ActivationCampaignId) => Promise<boolean>;
  isCampaignEligible: (id: ActivationCampaignId) => Promise<boolean>;
  resolveVariantKey: (id: ActivationCampaignId) => Promise<VariantResolution>;
  onPowerResume: (handler: () => void) => () => void;
}

let nextTimer: ReturnType<typeof setTimeout> | null = null;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribePower: (() => void) | null = null;

let evaluationChain: Promise<void> = Promise.resolve();

function describeDestination(destination: CampaignDestination): string {
  return destination.kind === 'page' ? destination.page : destination.kind;
}

async function evaluateAllCampaigns(
  deps: ActivationJourneyDeps,
): Promise<number | null> {
  if (!deps.isCampaignFlagEnabled()) return null;

  let state = await readActivationJourneyState();
  const nowMs = deps.now();
  const preferences = await deps.readNotificationPreferences();
  let nextDueAt: number | null = null;

  for (const definition of getActiveCampaigns()) {
    const record = state.campaigns[definition.id];
    if (record?.sentAt !== undefined) continue;

    const decision = await evaluateCampaign(definition, {
      state,
      nowMs,
      campaignFlagEnabled: deps.isCampaignFlagEnabled(),
      osNotificationsEnabled: preferences.enabled,
      activationCategoryEnabled: preferences.activationCategoryEnabled,
      skipWhenFocused: preferences.skipWhenFocused,
      appFocused: deps.isAppFocused(),
      inQuietHours: isWithinQuietHours(new Date(nowMs), preferences.quietHours),
      hasActivated: () => deps.hasActivated(definition.id),
      isEligible: () => deps.isCampaignEligible(definition.id),
    });

    if (decision.send) {
      const resolution = await deps
        .resolveVariantKey(definition.id)
        .catch((): VariantResolution => ({
          variantKey: null,
          reason: 'variant-unavailable',
        }));
      const variantKey = resolution.variantKey;
      const variant =
        variantKey === null ? undefined : definition.variants[variantKey];
      if (variant === undefined || variantKey === null) {
        const reason =
          variantKey === null ? resolution.reason : 'variant-unavailable';
        const noVariant = await latchCampaignSuppressed(
          definition.id,
          reason,
          new Date(nowMs).toISOString(),
        );
        if (noVariant.changed) {
          deps.recordOutcome({
            campaignId: definition.id,
            outcome: 'suppressed',
            reason,
          });
        }
        continue;
      }
      const campaignId = definition.id;
      deps.showNotification(
        {
          id: buildCampaignNotificationId(campaignId, variantKey),
          title: variant.title,
          body: variant.body,
        },
        () => {
          void unlatchCampaignDeliveryFailure(
            campaignId,
            new Date(deps.now()).toISOString(),
          )
            .then((result) => {
              if (!result.changed) return;
              deps.recordOutcome({
                campaignId,
                outcome: 'suppressed',
                reason: 'delivery-failed',
              });
            })
            .catch(() => undefined);
        },
      );
      const sent = await latchCampaignSent(
        campaignId,
        new Date(nowMs).toISOString(),
      );
      state = sent.state;
      deps.recordOutcome({
        campaignId,
        outcome: 'delivered',
        destination: describeDestination(variant.destination),
        variant: variantKey,
      });
      continue;
    }

    if (decision.reason === 'no-anchor') {
      const firstOpenMs =
        state.firstOpenAt === null ? NaN : Date.parse(state.firstOpenAt);
      const ceiling = Number.isNaN(firstOpenMs)
        ? null
        : firstOpenMs + definition.offsetMs + definition.maxLatenessMs;
      if (ceiling !== null && nowMs <= ceiling) {
        const retryAt = nowMs + TRANSIENT_RETRY_MS;
        nextDueAt = nextDueAt === null ? retryAt : Math.min(nextDueAt, retryAt);
      }
      continue;
    }

    if (decision.reason === 'not-yet-due') {
      const dueAt = resolveDueAt(definition, state);
      if (dueAt !== null) {
        nextDueAt = nextDueAt === null ? dueAt : Math.min(nextDueAt, dueAt);
      }
      continue;
    }

    if (decision.reason === 'frequency-capped') {
      const liftsAt = resolvePromotionalCapLiftsAt(state);
      const dueAt = resolveDueAt(definition, state);
      const stillDeliverable =
        dueAt === null || liftsAt === null
          ? false
          : liftsAt <= dueAt + definition.maxLatenessMs;
      if (liftsAt !== null && stillDeliverable) {
        nextDueAt = nextDueAt === null ? liftsAt : Math.min(nextDueAt, liftsAt);
      }
      continue;
    }

    if (TRANSIENT_SUPPRESSION_REASONS.has(decision.reason)) {
      const dueAt = resolveDueAt(definition, state);
      const stillDeliverable =
        dueAt === null || nowMs <= dueAt + definition.maxLatenessMs;
      if (stillDeliverable) {
        const retryAt = nowMs + TRANSIENT_RETRY_MS;
        nextDueAt = nextDueAt === null ? retryAt : Math.min(nextDueAt, retryAt);
      }
    }

    const latched = await latchCampaignSuppressed(
      definition.id,
      decision.reason,
      new Date(nowMs).toISOString(),
    );
    if (latched.changed) {
      deps.recordOutcome({
        campaignId: definition.id,
        outcome: 'suppressed',
        reason: decision.reason,
      });
    }
  }

  return nextDueAt;
}

let stopped = false;

let activeDeps: ActivationJourneyDeps | null = null;

export function requestActivationRecompute(): void {
  if (activeDeps === null) return;
  void recomputeActivationSchedule(activeDeps, { event: true });
}

export function drainActivationEvaluations(): Promise<void> {
  return evaluationChain.catch(() => undefined);
}

function clearNextTimer(): void {
  if (nextTimer !== null) {
    clearTimeout(nextTimer);
    nextTimer = null;
  }
}

interface RecomputeOptions {
  event?: boolean;
}

export function recomputeActivationSchedule(
  deps: ActivationJourneyDeps,
  options: RecomputeOptions = {},
): Promise<void> {
  const run = async (): Promise<void> => {
    if (options.event === true) {
      await releaseDeliveryFailures(
        new Date(deps.now()).toISOString(),
        PROMOTIONAL_SEND_INTERVAL_MS,
      );
    }
    const nextDueAt = await evaluateAllCampaigns(deps);
    clearNextTimer();
    if (stopped) return;
    if (nextDueAt === null) return;
    const delay = Math.min(
      Math.max(nextDueAt - deps.now(), 0),
      24 * 60 * 60 * 1000,
    );
    nextTimer = setTimeout(() => {
      void recomputeActivationSchedule(deps);
    }, delay);
  };
  const step = evaluationChain.then(run, run);
  evaluationChain = step.catch(() => undefined);
  return step;
}

export async function startActivationJourney(
  deps: ActivationJourneyDeps,
): Promise<void> {
  stopActivationJourney();
  stopped = false;
  activeDeps = deps;
  unsubscribePower = deps.onPowerResume(() => {
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      void recomputeActivationSchedule(deps, { event: true });
    }, POWER_RESUME_SETTLE_MS);
  });
  await recomputeActivationSchedule(deps, { event: true });
}

export function stopActivationJourney(): void {
  stopped = true;
  activeDeps = null;
  clearNextTimer();
  if (settleTimer !== null) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  if (unsubscribePower !== null) {
    unsubscribePower();
    unsubscribePower = null;
  }
}
