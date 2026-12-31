'use client';

import type { JSX } from 'react';
import type { BotsClient } from '@canopy/app-core';
import { Button } from '@canopy/ui-shared/components';
import { RaisedHandIcon } from '@canopy/ui-shared/icons/AppIcons';
import { DECISIONS_COPY } from './decisions-copy';
import { useWaitingDecisionsByBot } from './decision-entry-hooks';

export interface DecisionsWaitingButtonProps {
  readonly bots: BotsClient | undefined;
  readonly botId: string;
  readonly onOpen: (botId: string) => void;
}

export function DecisionsWaitingButton({
  bots,
  botId,
  onOpen,
}: DecisionsWaitingButtonProps): JSX.Element | null {
  const count = useWaitingDecisionsByBot(bots)?.get(botId) ?? 0;
  if (count === 0) return null;
  return (
    <Button
      variant="ghost"
      size="compact"
      ink="warning"
      onClick={(): void => onOpen(botId)}
      data-testid="decisions-waiting-chip"
    >
      <RaisedHandIcon size={14} aria-hidden="true" />
      {DECISIONS_COPY.waitingShort(count)}
    </Button>
  );
}
