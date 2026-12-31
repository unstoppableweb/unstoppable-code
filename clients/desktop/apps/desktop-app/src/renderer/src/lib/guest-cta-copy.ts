import { GUEST_WORK_PRESERVED_COPY } from '@canopy/ui-shared';
import { brandText } from './brand';

export const GUEST_SIGN_IN_CTA_LABEL: string = 'Log in';

export const GUEST_WORK_PRESERVED: string = GUEST_WORK_PRESERVED_COPY;

export const GUEST_UPGRADE_NUDGE_BODY: string =
  'Log in to sync your work across devices, and check on your agents from your phone or any browser. Your guest work comes with you.';

export function guestModelGateTitle(): string {
  return `Log in to ${brandText.appName} Cloud`;
}

export function guestModelGateToast(modelLabel: string): string {
  return `You're all set. ${modelLabel} is ready to use.`;
}
