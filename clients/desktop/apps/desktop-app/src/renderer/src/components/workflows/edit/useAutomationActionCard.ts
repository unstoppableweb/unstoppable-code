import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { botTargetName } from '@canopy/protocol';
import { useBotIdentity } from '@canopy/ui-shared';
import {
  automationFormCustomBotId,
  type FormState,
} from '../../automations/form/automationFormState';
import {
  automationActionCard,
  type AutomationActionCardModel,
} from './automationDesignerModel';

/**
 * The Designer's action card for the draft (CAN-8715). An Orchestrator prompt
 * sent to a custom Bot names that Bot, read from the window's Bot directory
 * as the form's Runs in line reads it, and follows the pick as it changes.
 * The default Bot stays the Orchestrator; a Bot the window cannot name
 * (Bots off, or deleted) is "a Bot".
 */
export function useAutomationActionCard(
  state: FormState,
  activity: ScheduledActivity | null,
  projects: Parameters<typeof automationActionCard>[2],
): AutomationActionCardModel {
  const customBotId = automationFormCustomBotId(state);
  const customBot = useBotIdentity(customBotId);
  return automationActionCard(
    state,
    activity,
    projects,
    botTargetName(customBotId, () => customBot?.name),
  );
}
