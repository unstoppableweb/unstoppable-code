import { create } from 'zustand';
import type { OnboardingStepId } from './useOnboardingSteps';

/**
 * Development only: replays split-step onboarding, whatever first run's own
 * state says and whether or not its flag is on (`DevPagesShell`'s Replay
 * onboarding, and the onboarding debugger). `round` changes on each replay,
 * so the dialog starts over with nothing left from the last time through;
 * `startStep` is the step it opens on. Finishing or closing ends the replay.
 */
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

/** Development and E2E builds, where the replay and its debugger exist. */
export function onboardingReplayAvailable(): boolean {
  if (__CANOPY_E2E__) return true;
  return window.devInfo?.isDev === true;
}
