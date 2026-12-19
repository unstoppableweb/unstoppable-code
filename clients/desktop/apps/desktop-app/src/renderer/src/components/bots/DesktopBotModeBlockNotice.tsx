import type { JSX } from 'react';
import type { BotModeStepBlock } from '@canopy/protocol/bots/bot-mode-step-block';
import { BotModeBlockNotice } from '@canopy/ui-app/bots';
import { requestBotModeReview } from '@/lib/bots/bot-mode-review';
import { useBotDisplayName } from '@/lib/bots/useBotDisplayName';

/**
 * CAN-10162 R5: a step a Bot's mode stopped, in its run's detail on
 * desktop; Review Bot mode opens that Bot's own mode dialog.
 */
export function DesktopBotModeBlockNotice({
  block,
  details,
  workflowName,
}: {
  readonly block: BotModeStepBlock;
  readonly details?: string;
  readonly workflowName?: string;
}): JSX.Element {
  const { botId } = block;
  const botName = useBotDisplayName(botId ?? '');
  return (
    <BotModeBlockNotice
      block={block}
      botName={botId === null ? null : botName}
      {...(details === undefined ? {} : { details })}
      {...(botId === null
        ? {}
        : {
            onReview: (): void =>
              requestBotModeReview({
                botId,
                ...(workflowName === undefined ? {} : { workflowName }),
              }),
          })}
    />
  );
}
