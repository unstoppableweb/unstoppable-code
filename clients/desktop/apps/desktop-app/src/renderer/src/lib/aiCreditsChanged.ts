import { invalidateAiCreditsAvailabilityCache } from '@/hooks/useAiCreditsAvailability';
import { announceCanopyCloudAccountChanged } from '@/lib/canopyCloudAccountChange';

export function announceAiCreditsChanged(): void {
  invalidateAiCreditsAvailabilityCache();
  announceCanopyCloudAccountChanged('same-account-refresh');
}
