import {
  useOnboardingActiveStore,
  type Readiness,
} from '@/components/onboarding/split-steps/onboardingActive';
import type { WindowsGitGateState } from './useWindowsGitRequirement';

export interface ShellInputs {
  startupUnlockReady: boolean;
  hasHydratedProjects: boolean;
  shellLocked: boolean;
  git: WindowsGitGateState['kind'];
  revealed: boolean;
  home: boolean;
  split: boolean;
  replaying: boolean;
}

export function useShellReadiness(inputs: ShellInputs): Readiness {
  return useOnboardingActiveStore((state) => {
    const home = inputs.home && !inputs.split ? state.home : 'ready';
    const split = inputs.split || inputs.replaying ? state.split : 'ready';
    if (
      inputs.shellLocked ||
      inputs.replaying ||
      (inputs.git !== 'checking' && inputs.git !== 'not-required') ||
      home === 'blocked' ||
      split === 'blocked'
    )
      return 'blocked';
    return inputs.startupUnlockReady &&
      inputs.hasHydratedProjects &&
      inputs.git === 'not-required' &&
      inputs.revealed &&
      home === 'ready' &&
      split === 'ready'
      ? 'ready'
      : 'unresolved';
  });
}
