'use client';

/**
 * Telegram in the New Bot setup's step 4 (CAN-10623): whether it is offered,
 * and its setup while its link can't reach this computer yet. Readiness is
 * the Triggers tab's own link read (`useBotTelegramTrigger`, with its
 * re-reads), and the setup is that tab's own step (`telegramStep`), so both
 * say the same thing. Offered unless the read says Telegram isn't offered
 * here; while the link is read again, only when already ticked, so a tick
 * never disappears.
 */
import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/components';
import type { BotStartSetup } from './BotStartOptions';
import { BOT_START_COPY, BOT_TRIGGERS_COPY } from './bots-copy';
import { telegramStep } from './triggers/BotTriggersPanel';
import type { BotTelegramTrigger } from './triggers/telegram-link';

export interface BotStartTelegram {
  readonly offered: boolean;
  /** Null when Telegram can start the Bot now. */
  readonly setup: BotStartSetup | null;
}

const NOT_OFFERED: BotStartTelegram = { offered: false, setup: null };

/** `telegram` is absent where the host has no link read (signed out). */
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
  // Step 4 gives no move or computer setup: those stay in the Triggers tab,
  // whose step then offers Manage in Connections or says what to do.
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
