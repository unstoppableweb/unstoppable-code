import type { NavigationPage, SettingsSection } from '../types';

export const ACTIVATION_CAMPAIGN_IDS = [
  'activation-first-task',
  'activation-role-branch',
  'activation-marketplace',
  'activation-mobile',
] as const;

export type ActivationCampaignId = (typeof ACTIVATION_CAMPAIGN_IDS)[number];

export type PromotionalCampaignId = ActivationCampaignId;

export const CAMPAIGN_SUPPRESSION_REASONS = [
  'campaign-disabled',
  'already-sent',
  'holdout',
  'notifications-disabled',
  'category-disabled',
  'app-focused',
  'quiet-hours',
  'already-activated',
  'not-eligible',
  'no-anchor',
  'not-yet-due',
  'frequency-capped',
  'delivery-failed',
  'probe-failed',
  'expired',
  'variant-unavailable',
  'role-unknown',
  'role-not-mapped',
] as const;

export type CampaignSuppressionReason =
  (typeof CAMPAIGN_SUPPRESSION_REASONS)[number];

export type CampaignDestination =
  | { kind: 'page'; page: NavigationPage }
  | { kind: 'canopy-portal' }
  | { kind: 'add-workspace' }
  | {
      kind: 'settings';
      section: SettingsSection;
      target?: 'integrations';
    }
  | { kind: 'plugins-discovery' };

export interface ActivationCampaignRecord {
  sentAt?: string;
  suppressedAt?: string;
  suppressedReason?: CampaignSuppressionReason;
  clickedAt?: string;
}

export const ACTIVATION_SIGNAL_NAMES = [
  'first-task-submitted',
  'mobile-paired',
  'tool-connected',
  'capability-installed',
] as const;

export type ActivationSignalName = (typeof ACTIVATION_SIGNAL_NAMES)[number];

export interface LegacyPromotionalSendHistory {
  steps: Partial<
    Record<
      'start-chat' | 'connect-accounts' | 'add-capability' | 'create-account',
      { sentAt: string }
    >
  >;
}

export interface ActivationJourneyPersistedState {
  firstOpenAt: string | null;
  lastActiveAt: string | null;
  holdout: boolean | null;
  campaigns: Partial<Record<ActivationCampaignId, ActivationCampaignRecord>>;
  signals: Partial<Record<ActivationSignalName, string>>;
  gettingStarted?: LegacyPromotionalSendHistory;
  legacyChecklistMigrationVersion?: 1;
}

export interface ActivationCampaignNavigateEvent {
  campaignId: PromotionalCampaignId;
  destination: CampaignDestination;
}

export interface ActivationJourneyMutationResult {
  state: ActivationJourneyPersistedState;
  changed: boolean;
}
