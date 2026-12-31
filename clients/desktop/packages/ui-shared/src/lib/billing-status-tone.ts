import { BADGE_TONE_CLASS, type BadgeTone } from './badge';

export type BillingStatusTone =
  | 'neutral'
  | 'accent'
  | 'warning'
  | 'danger'
  | 'info';

export const BILLING_STATUS_BADGE_TONE: Readonly<
  Record<BillingStatusTone, BadgeTone>
> = {
  neutral: 'neutral',
  accent: 'info',
  warning: 'warning',
  danger: 'danger',
  info: 'info',
};

export const BILLING_STATUS_TONE_CLASSES: Readonly<
  Record<BillingStatusTone, string>
> = {
  neutral: BADGE_TONE_CLASS.neutral,
  accent: BADGE_TONE_CLASS.info,
  warning: BADGE_TONE_CLASS.warning,
  danger: BADGE_TONE_CLASS.danger,
  info: BADGE_TONE_CLASS.info,
};
