'use client';

import { useSettingsCreditPoolSubscription } from '@canopy/app-state/settings';
import { useSettingsClient } from '../host';
import type { CreditPoolSubscriptionSlotProps } from './billing-settings-slots';

export function SettingsCreditPoolSubscription({
  organizationId,
  onSignal,
  onReconnect,
}: CreditPoolSubscriptionSlotProps): null {
  const client = useSettingsClient();
  useSettingsCreditPoolSubscription({
    client,
    ...(organizationId === undefined ? {} : { organizationId }),
    onSignal,
    onReconnect,
  });
  return null;
}
