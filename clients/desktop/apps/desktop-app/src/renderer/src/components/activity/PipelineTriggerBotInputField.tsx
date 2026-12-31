import type { JSX } from 'react';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { BotPickerField } from '@/components/automations/form/AutomationFormBotField';
import { customBotOfInput } from '@/components/automations/form/automationFormState';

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
