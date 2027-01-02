'use client';

import { useEffect, useState, type JSX } from 'react';
import type { BotDecisionView } from '@canopy/protocol/canopy-core';
import { Button, Inline } from '@canopy/ui-shared/components';
import { DECISIONS_COPY } from './decisions-copy';
import { latestAnswer } from './decisions-model';
import type {
  DecisionSendOutcome,
  PendingDecisionAnswer,
} from './decisions-store';

function secondsUntil(sendsAt: number): number {
  return Math.max(1, Math.ceil((sendsAt - Date.now()) / 1000));
}

function HoldCountdown({ sendsAt }: { readonly sendsAt: number }): JSX.Element {
  const [seconds, setSeconds] = useState(() => secondsUntil(sendsAt));
  useEffect(() => {
    setSeconds(secondsUntil(sendsAt));
    const timer = setInterval(() => setSeconds(secondsUntil(sendsAt)), 1_000);
    return (): void => clearInterval(timer);
  }, [sendsAt]);
  return (
    <span className="text-s tabular-nums fg-secondary">
      {DECISIONS_COPY.sendingIn(seconds)}
    </span>
  );
}

export function DecisionDeliveryLine({
  decision,
  pending,
  outcome,
  botName,
  actionsFirst = false,
  onUndo,
  onSendNow,
}: {
  readonly decision: BotDecisionView;
  readonly pending: PendingDecisionAnswer | undefined;
  readonly outcome: DecisionSendOutcome | undefined;
  readonly botName: string;
  readonly actionsFirst?: boolean;
  readonly onUndo: () => void;
  readonly onSendNow: () => void;
}): JSX.Element | null {
  if (pending !== undefined) {
    return (
      <Inline
        gap="inline"
        align="center"
        wrap
        data-testid="decisions-delivery-holding"
      >
        {actionsFirst ? null : <HoldCountdown sendsAt={pending.sendsAt} />}
        <Button
          variant="secondary"
          size="sm"
          onClick={onUndo}
          data-testid="decisions-undo"
        >
          {DECISIONS_COPY.undo}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={onSendNow}
          data-testid="decisions-send-now"
        >
          {DECISIONS_COPY.sendNow}
        </Button>
        {actionsFirst ? <HoldCountdown sendsAt={pending.sendsAt} /> : null}
      </Inline>
    );
  }
  if (outcome?.kind === 'sending')
    return (
      <span
        className="text-s fg-secondary"
        role="status"
        data-testid="decisions-delivery-sending"
      >
        {DECISIONS_COPY.delivery.sending}
      </span>
    );
  const entry = latestAnswer(decision);
  if (entry === null) return null;
  const state = entry.delivery.state;
  return (
    <span
      className={`text-s ${state === 'undeliverable' ? 'fg-warning' : 'fg-secondary'}`}
      data-testid={`decisions-delivery-${state}`}
    >
      {state === 'delivered'
        ? DECISIONS_COPY.delivery.delivered(botName)
        : state === 'pending'
          ? DECISIONS_COPY.delivery.pending(botName)
          : DECISIONS_COPY.delivery.undeliverable(botName)}
    </span>
  );
}
