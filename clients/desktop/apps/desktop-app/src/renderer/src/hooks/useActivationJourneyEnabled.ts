import { useCloudAccountAvailable } from '@/lib/cloud-account';

export function useActivationJourneyEnabled(): boolean {
  return useCloudAccountAvailable();
}
