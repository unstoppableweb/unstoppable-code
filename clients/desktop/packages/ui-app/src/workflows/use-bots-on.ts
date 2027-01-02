import { useSharedBotsSnapshot } from '@canopy/app-state/bots';

export function useBotsOn(): boolean {
  return useSharedBotsSnapshot().status !== 'unavailable';
}
