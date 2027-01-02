import type { JSX, ReactNode } from 'react';
import {
  deriveWorkflowTargetBots,
  useSharedBotsSnapshot,
} from '@canopy/app-state/bots';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import { OrchestratorGlyph } from '@canopy/ui-app/orchestrator/OrchestratorGlyph';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { BotGlyph, FormField, Notice } from '@canopy/ui-shared';
import { SearchableSelect } from '@/components/shared/SearchableSelect';
import {
  automationFormCustomBotId,
  botPickerShown,
  type BotPickerBots,
  type FormState,
} from './automationFormState';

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
  const orchestratorName = useOrchestratorName();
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
              value={customBotId ?? APP_ADVISOR_BOT_ID}
              ownerDocument={ownerDocument}
              options={[
                {
                  id: APP_ADVISOR_BOT_ID,
                  label: orchestratorName,
                  maskInReplay: orchestratorName !== ORCHESTRATOR_LABEL,
                  badge: (
                    <OrchestratorGlyph
                      size="xs"
                      fallback={
                        <BotGlyph value={{ kind: 'default' }} size="xs" />
                      }
                    />
                  ),
                },
                ...bots.map((bot) => ({
                  id: bot.botId,
                  label: bot.name,
                  badge: (
                    <BotGlyph value={bot.glyph} botId={bot.botId} size="xs" />
                  ),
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
            ? "This workflow runs in a Bot, and Bots aren't available, so its runs stop."
            : 'The Bot this workflow runs in is archived or deleted, so its runs stop. Pick another Bot.'}
        </Notice>
      ) : null}
    </>
  );
}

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
