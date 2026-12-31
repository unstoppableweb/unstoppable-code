'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import type { BotStartSetup } from './BotStartOptions';
import { BOT_START_COPY, BOT_TRIGGERS_COPY } from './bots-copy';
import { telegramStep } from './triggers/BotTriggersPanel';
import type { BotTelegramTrigger } from './triggers/telegram-link';

export interface BotStartTelegram {
  readonly offered: boolean;
  readonly setup: BotStartSetup | null;
}

const NOT_OFFERED: BotStartTelegram = { offered: false, setup: null };

export function botStartTelegram(
  telegram: BotTelegramTrigger | undefined,
  botName: string,
  ticked: boolean,
): BotStartTelegram {
  if (telegram === undefined) return NOT_OFFERED;
  const { link } = telegram;
  if (link.kind === 'unavailable') return NOT_OFFERED;
  if (link.kind === 'loading')
    return ticked
      ? {
          offered: true,
          setup: { title: BOT_START_COPY.telegramChecking, line: null },
        }
      : NOT_OFFERED;
  if (link.kind === 'ready') return { offered: true, setup: null };
  const step = telegramStep(telegram, botName, null, '', () => undefined);
  const waiting = telegram.connect?.waiting === true;
  return {
    offered: true,
    setup: {
      title: step.title,
      line: step.line,
      action: (
        <TelegramSetupAction
          step={step}
          waiting={waiting}
          telegram={telegram}
        />
      ),
    },
  };
}

function TelegramSetupAction({
  step,
  waiting,
  telegram,
}: {
  readonly step: ReturnType<typeof telegramStep>;
  readonly waiting: boolean;
  readonly telegram: BotTelegramTrigger;
}): JSX.Element {
  return (
    <div className="flex flex-col items-center gap-2">
      {step.action === null ? null : (
        <Button
          variant="primary"
          size="compact"
          loading={step.action.busy}
          loadingLabel={step.action.busyLabel}
          disabled={step.action.busy}
          onClick={step.action.run}
          data-testid="bot-start-setup-telegram-action"
        >
          {step.action.label}
        </Button>
      )}
      {!waiting || telegram.connect === undefined ? null : (
        <Button
          variant="link"
          onClick={telegram.connect.cancel}
          data-testid="bot-start-setup-telegram-cancel"
        >
          {BOT_TRIGGERS_COPY.telegram.steps.cancel}
        </Button>
      )}
      {step.failure === null ? null : (
        <p
          className="text-xs fg-secondary"
          role="status"
          data-testid="bot-start-setup-telegram-failure"
        >
          {step.failure}
        </p>
      )}
    </div>
  );
}
