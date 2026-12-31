import type { JSX } from 'react';
import {
  Button,
  SegmentedControl,
  Surface,
} from '@canopy/ui-shared/components';
import { replayOnboarding } from './onboardingReplay';
import { ONBOARDING_STEPS, type OnboardingStepId } from './useOnboardingSteps';

const STEP_LABELS: Readonly<Record<OnboardingStepId, string>> = {
  welcome: 'Welcome',
  role: 'Role',
  agents: 'Agents',
  bot: 'Bot',
  job: 'First job',
  projects: 'Projects',
};

/**
 * Development only: a small panel in the window's bottom-left corner while
 * onboarding is open. Restart opens the flow again from its first step with
 * nothing kept; a step opens the flow again on that step. While the terms
 * are still owed only the first step can be opened, since it records them,
 * and Close is off: the app behind the flow is not there until they are.
 * Close ends the run as finishing would, without adding projects.
 *
 * Fixed above the dialog's layer (`z-toast`) and outside it, so pressing it
 * never counts as a press on the dialog's backdrop.
 */
export function OnboardingDebugger({
  step,
  termsOwed,
  close,
}: {
  readonly step: OnboardingStepId;
  readonly termsOwed: boolean;
  readonly close: () => void;
}): JSX.Element {
  return (
    <div
      className="electron-no-drag fixed bottom-3 left-3 z-toast"
      data-testid="onboarding-debugger"
    >
      <Surface variant="elevated" corner="16" padding="compact">
        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium fg-tertiary">
            Onboarding debugger
          </span>
          <SegmentedControl
            label="Open onboarding on a step"
            value={step}
            options={ONBOARDING_STEPS.map((id) => ({
              value: id,
              label: STEP_LABELS[id],
              dataTestId: `onboarding-debugger-step-${id}`,
            }))}
            onChange={(next): void => replayOnboarding(next)}
            disabled={termsOwed}
            width="content"
          />
          <div className="flex gap-2">
            <Button
              size="compact"
              variant="secondary"
              onClick={(): void => replayOnboarding()}
              data-testid="onboarding-debugger-restart"
            >
              Restart
            </Button>
            <Button
              size="compact"
              variant="ghost"
              onClick={close}
              disabled={termsOwed}
              data-testid="onboarding-debugger-close"
            >
              Close
            </Button>
          </div>
        </div>
      </Surface>
    </div>
  );
}
