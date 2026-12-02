import type { JSX, ReactNode } from 'react';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { BotGlyph, FormField, Notice } from '@canopy/ui-shared';
import { SearchableSelect } from '@/components/shared/SearchableSelect';
import {
  automationFormCustomBotId,
  botPickerShown,
  type BotPickerBots,
  type FormState,
} from './automationFormState';

/**
 * The Bot a prompt or workflow schedule runs in (BOTS-15): the default Bot,
 * then every active custom Bot. Shown only while Bots are on in Labs, so
 * with Bots off the form reads as it did before. A saved custom Bot that is
 * no longer active (Bots off, archived or deleted) gets a notice instead of
 * being swapped for another Bot. `customBotId` is undefined for the default
 * Bot; a pick of the default Bot calls `onPick` with its id.
 */
export function BotPickerField({
  bots,
  customBotId,
  disabled,
  description,
  ownerDocument,
  onPick,
  testId,
}: {
  readonly bots: BotPickerBots;
  readonly customBotId: string | undefined;
  readonly disabled: boolean;
  readonly description?: ReactNode;
  readonly ownerDocument?: Document;
  readonly onPick: (botId: string) => void;
  readonly testId: string;
}): JSX.Element | null {
  const missing =
    customBotId !== undefined &&
    !(bots ?? []).some((bot) => bot.botId === customBotId);
  if (!botPickerShown(bots, customBotId)) return null;
  return (
    <>
      {bots !== null ? (
        <FormField label="Bot" description={description}>
          {(control) => (
            <SearchableSelect
              id={control.id}
              // The default Bot's option has its own id, so the field shows
              // it when it is picked and search finds it.
              value={customBotId ?? APP_ADVISOR_BOT_ID}
              ownerDocument={ownerDocument}
              options={[
                {
                  id: APP_ADVISOR_BOT_ID,
                  label: ORCHESTRATOR_LABEL,
                  badge: <BotGlyph value={{ kind: 'default' }} size="xs" />,
                },
                ...bots.map((bot) => ({
                  id: bot.botId,
                  label: bot.name,
                  badge: <BotGlyph value={bot.glyph} size="xs" />,
                  // A Bot's name is user-authored.
                  maskInReplay: true,
                })),
              ]}
              {...(missing && customBotId !== undefined
                ? {
                    selectedFallback: {
                      id: customBotId,
                      label: 'Unavailable Bot',
                    },
                  }
                : {})}
              onChange={onPick}
              placeholder="Pick a Bot"
              searchPlaceholder="Search Bots"
              emptyListMessage="No matching Bots"
              disabled={disabled}
              testId={testId}
            />
          )}
        </FormField>
      ) : null}
      {missing ? (
        <Notice intent="attention" data-testid={`${testId}-missing`}>
          {bots === null
            ? 'This automation runs in a Bot, and Bots are off in Labs, so its runs stop.'
            : 'The Bot this automation runs in is archived or deleted, so its runs stop. Pick another Bot.'}
        </Notice>
      ) : null}
    </>
  );
}

/**
 * The automation form's Bot field for an Orchestrator-target prompt: the
 * form stores the default Bot as an empty `botId`.
 */
export function AutomationFormBotField({
  state,
  disabled,
  ownerDocument,
  onPick,
}: {
  readonly state: FormState;
  readonly disabled: boolean;
  readonly ownerDocument?: Document;
  readonly onPick: (botId: string) => void;
}): JSX.Element | null {
  const bots = deriveWorkflowTargetBots(useSharedBotsSnapshot());
  return (
    <BotPickerField
      bots={bots}
      customBotId={automationFormCustomBotId(state)}
      disabled={disabled}
      {...(ownerDocument !== undefined ? { ownerDocument } : {})}
      onPick={onPick}
      testId="automations-form-bot"
    />
  );
}
