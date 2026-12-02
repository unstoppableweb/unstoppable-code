import type { JSX } from 'react';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { BotPickerField } from '@/components/automations/form/AutomationFormBotField';
import { customBotOfInput } from '@/components/automations/form/automationFormState';

/**
 * A workflow input a step takes as its Bot (`workflowBotInputs`) in the Run
 * dialog (CAN-8615): the Bot picker the schedule's Runs with shows, never a
 * raw `bot_id` text field. The value holds the picked Bot's id, the
 * Orchestrator's included.
 */
export function PipelineTriggerBotInputField({
  name,
  value,
  onChange,
  disabled,
}: {
  readonly name: string;
  readonly value: string;
  readonly onChange: (name: string, value: string) => void;
  readonly disabled: boolean;
}): JSX.Element | null {
  const bots = deriveWorkflowTargetBots(useSharedBotsSnapshot());
  return (
    <BotPickerField
      bots={bots}
      customBotId={customBotOfInput(value)}
      disabled={disabled}
      onPick={(botId): void => onChange(name, botId)}
      testId={`trigger-input-bot-${name}`}
    />
  );
}
