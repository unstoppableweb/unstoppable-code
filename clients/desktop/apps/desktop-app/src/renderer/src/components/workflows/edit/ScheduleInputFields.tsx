import type { JSX } from 'react';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import type { WorkflowBotInput } from '@canopy/desktop-shared/lib/shared-workflow-inputs';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { FormField, TextInput } from '@canopy/ui-shared/components';
import { BotPickerField } from '../../automations/form/AutomationFormBotField';
import {
  botPickerShown,
  customBotOfInput,
} from '../../automations/form/automationFormState';

/** A workflow input a step takes as its Bot, as `workflowBotInputs` reads it. */
export type ScheduleBotInput = WorkflowBotInput;

/**
 * Why a schedule's Bot can't change here, or undefined when it can. A
 * schedule that posts to an existing work entry keeps it in that entry's Bot.
 * A grouped schedule stays on the default Bot, since a custom Bot's tasks
 * can't join a sidebar group; one already on a custom Bot (a Raw YAML edit)
 * stays pickable so the default Bot can be picked back, and Save refuses it.
 */
function botLock(
  bot: ScheduleBotInput,
  customBotId: string | undefined,
): { readonly description: string; readonly locked: boolean } | undefined {
  if (!bot.createsEntry)
    return {
      description:
        'This schedule posts to an existing work entry, so its Bot stays the same.',
      locked: true,
    };
  if (bot.grouped)
    return {
      description: `This schedule adds its tasks to a sidebar group, which only ${ORCHESTRATOR_LABEL} tasks can join, so its Bot stays the same.`,
      locked: customBotId === undefined,
    };
  return undefined;
}

/**
 * The inputs a workflow schedule runs with (CAN-5782). A saved Bot schedule's
 * owned workflow takes its Bot as an input (CAN-7401): that input shows as
 * the Bot picker, or its notice, never as the raw id.
 */
export function ScheduleInputFields({
  keys,
  values,
  requiredInputs,
  botInputs,
  disabled,
  ownerDocument,
  onChange,
}: {
  readonly keys: readonly string[];
  readonly values: ReadonlyMap<string, string>;
  readonly requiredInputs: ReadonlySet<string>;
  readonly botInputs: ReadonlyMap<string, ScheduleBotInput>;
  readonly disabled: boolean;
  readonly ownerDocument?: Document;
  readonly onChange: (key: string, value: string) => void;
}): JSX.Element | null {
  const bots = deriveWorkflowTargetBots(useSharedBotsSnapshot());
  const shown = keys.filter(
    (key) =>
      !botInputs.has(key) ||
      botPickerShown(bots, customBotOfInput(values.get(key))),
  );
  if (shown.length === 0) return null;
  return (
    <div className="flex flex-col gap-3" data-testid="workflow-schedule-inputs">
      <p className="text-xs font-medium fg-secondary">Runs with</p>
      {shown.map((key) => {
        const bot = botInputs.get(key);
        if (bot !== undefined) {
          const customBotId = customBotOfInput(values.get(key));
          const lock = botLock(bot, customBotId);
          return (
            <BotPickerField
              key={key}
              bots={bots}
              customBotId={customBotId}
              disabled={disabled || lock?.locked === true}
              {...(lock !== undefined ? { description: lock.description } : {})}
              {...(ownerDocument !== undefined ? { ownerDocument } : {})}
              onPick={(botId): void => onChange(key, botId)}
              testId="workflow-schedule-bot"
            />
          );
        }
        return (
          <FormField
            key={key}
            label={requiredInputs.has(key) ? `${key} (required)` : key}
          >
            {(control) => (
              <TextInput
                {...control}
                value={values.get(key) ?? ''}
                disabled={disabled}
                onChange={(event): void => onChange(key, event.target.value)}
                data-testid={`workflow-schedule-input-${key}`}
              />
            )}
          </FormField>
        );
      })}
    </div>
  );
}
