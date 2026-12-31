import { create } from 'zustand';
import type { OnboardingStepId } from './useOnboardingSteps';

export const useOnboardingReplayStore = create<{
  readonly replaying: boolean;
  readonly round: number;
  readonly startStep: OnboardingStepId;
}>(() => ({ replaying: false, round: 0, startStep: 'welcome' }));

export function replayOnboarding(
  startStep: OnboardingStepId = 'welcome',
): void {
  useOnboardingReplayStore.setState((state) => ({
    replaying: true,
    round: state.round + 1,
    startStep,
  }));
}

export function endOnboardingReplay(): void {
  useOnboardingReplayStore.setState({ replaying: false });
}

export function onboardingReplayAvailable(): boolean {
  if (__CANOPY_E2E__) return true;
  return window.devInfo?.isDev === true;
}
