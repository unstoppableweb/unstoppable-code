import { ACTIVATION_CAMPAIGN_IDS } from '@canopy/desktop-shared/types';
import type {
  ActivationCampaignId,
  CampaignDestination,
  PromotionalCampaignId,
} from '@canopy/desktop-shared/types';
import { DEFAULT_VARIANT_KEY } from './campaign-config';
import { getCampaignVariant } from './served-config-sync';

export const NOTIFICATION_ID_PREFIX = 'activation-campaign:';

export interface CampaignClickPayload {
  campaignId: PromotionalCampaignId;
  destination: CampaignDestination;
}

interface ParsedNotificationId {
  campaignId: PromotionalCampaignId;
  variantKey: string;
}

export type CampaignClickSender = (payload: CampaignClickPayload) => boolean;

export type CampaignClickObserver = (campaignId: PromotionalCampaignId) => void;

interface ClickRouterState {
  pending: CampaignClickPayload | null;
  unlocked: boolean;
  sender: CampaignClickSender | null;
  observer: CampaignClickObserver | null;
}

const state: ClickRouterState = {
  pending: null,
  unlocked: false,
  sender: null,
  observer: null,
};

export function buildCampaignNotificationId(
  id: PromotionalCampaignId,
  variantKey: string = DEFAULT_VARIANT_KEY,
): string {
  return `${NOTIFICATION_ID_PREFIX}${id}:${variantKey}`;
}

export function parseCampaignNotificationId(
  notificationId: string,
): ParsedNotificationId | null {
  if (!notificationId.startsWith(NOTIFICATION_ID_PREFIX)) return null;
  const rest = notificationId.slice(NOTIFICATION_ID_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator <= 0) return null;
  const campaignId = rest.slice(0, separator);
  const variantKey = rest.slice(separator + 1);
  if (variantKey.length === 0) return null;
  if (!isActivationCampaignId(campaignId)) return null;
  if (getCampaignVariant(campaignId, variantKey) === undefined) return null;
  return { campaignId, variantKey };
}

function isActivationCampaignId(value: string): value is ActivationCampaignId {
  return (ACTIVATION_CAMPAIGN_IDS as readonly string[]).includes(value);
}

function flushPendingClick(): void {
  if (!state.unlocked || state.pending === null || state.sender === null) {
    return;
  }
  const payload = state.pending;
  if (state.sender(payload) && state.pending === payload) {
    state.pending = null;
  }
}

export function handleCampaignNotificationClick(notificationId: string): void {
  const parsed = parseCampaignNotificationId(notificationId);
  if (parsed === null) return;

  const variant = getCampaignVariant(parsed.campaignId, parsed.variantKey);
  if (variant === undefined) return;

  state.observer?.(parsed.campaignId);
  state.pending = {
    campaignId: parsed.campaignId,
    destination: variant.destination,
  };
  flushPendingClick();
}

export function setCampaignClickSender(sender: CampaignClickSender): void {
  state.sender = sender;
  flushPendingClick();
}

export function setCampaignClickObserver(
  observer: CampaignClickObserver,
): void {
  state.observer = observer;
}

export function notifyCampaignClickStartupUnlocked(): void {
  state.unlocked = true;
  flushPendingClick();
}
