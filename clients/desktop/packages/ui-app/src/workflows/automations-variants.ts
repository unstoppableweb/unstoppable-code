import {
  isAutomationsPanelVariant,
  type AutomationsPanelVariant,
} from '@canopy/protocol/panels';

export {
  AUTOMATIONS_PANEL_VARIANTS,
  isAutomationsPanelVariant,
  type AutomationsPanelVariant,
} from '@canopy/protocol/panels';

export const AUTOMATIONS_PANEL_VARIANT_LABELS: Readonly<
  Record<AutomationsPanelVariant, string>
> = {
  full: 'Workflows',
  upcoming: 'Workflows (Schedule)',
  overview: 'Workflows (Library)',
  completed: 'Workflows (Runs)',
};

const FORMER_AUTOMATIONS_PANEL_VARIANT_LABELS: Readonly<
  Record<AutomationsPanelVariant, string>
> = {
  full: 'Automations',
  upcoming: 'Automations (Upcoming)',
  overview: 'Automations (Overview)',
  completed: 'Automations (Completed)',
};

export function automationsPanelTabTitle(
  title: string,
  variant: string | undefined,
): string | undefined {
  const resolved = isAutomationsPanelVariant(variant) ? variant : 'full';
  const label = AUTOMATIONS_PANEL_VARIANT_LABELS[resolved];
  return title === '' ||
    title === 'automations' ||
    title === label ||
    title === FORMER_AUTOMATIONS_PANEL_VARIANT_LABELS[resolved]
    ? label
    : undefined;
}
