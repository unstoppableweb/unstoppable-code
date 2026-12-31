import { useEffect } from 'react';
import { subscribeTerminalActivityFeed } from '@canopy/app-state/terminal';
import '@/stores/terminalActivityStore';

export function useTerminalActivitySubscription(): void {
  useEffect(subscribeTerminalActivityFeed, []);
}
