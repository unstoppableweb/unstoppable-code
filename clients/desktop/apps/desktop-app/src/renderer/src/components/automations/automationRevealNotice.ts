import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';

export type AutomationRevealOutcome = 'installed' | 'updated';

export type AutomationRevealResolution =
  | { kind: 'shown'; enabled: boolean; runsInLabel: string | null }
  | { kind: 'unavailable' };

export interface AutomationRevealNoticeCopy {
  title: string;
  message: string;
  dismissLabel: string;
}

export const AUTOMATION_REVEAL_UNAVAILABLE_MESSAGE =
  "The workflow couldn't be shown. Refresh the list to find it.";

export function automationRevealRowCue(
  outcome: AutomationRevealOutcome,
): string {
  return outcome === 'installed' ? 'Newly installed' : 'Just updated';
}

export function automationRevealNoticeCopy(
  outcome: AutomationRevealOutcome,
  resolution: AutomationRevealResolution,
): AutomationRevealNoticeCopy {
  const title = `${WORKFLOW_ITEM_LABEL} ${outcome}`;
  const dismissLabel =
    outcome === 'installed'
      ? 'Dismiss installed workflow notice'
      : 'Dismiss updated workflow notice';
  if (resolution.kind === 'unavailable') {
    return {
      title,
      message: AUTOMATION_REVEAL_UNAVAILABLE_MESSAGE,
      dismissLabel,
    };
  }
  const state = !resolution.enabled
    ? "It's turned off until you enable it."
    : outcome === 'installed'
      ? "It's on."
      : "It's still on.";
  const message =
    resolution.runsInLabel === null
      ? state
      : `${state} ${resolution.runsInLabel}.`;
  return { title, message, dismissLabel };
}
