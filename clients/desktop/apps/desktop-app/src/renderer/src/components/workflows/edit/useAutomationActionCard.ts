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
