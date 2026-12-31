'use client';

import type { JSX } from 'react';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { Button, EmptyState } from '@canopy/ui-shared/components';
import { BotWorkspaceFrame } from './BotWorkspaceFrame';
import { BOTS_COPY } from './bots-copy';

export interface BotWorkspaceUnavailableProps {
  readonly bot: BotRecord;
  readonly mobile?: boolean;
  readonly onClose: () => void;
  readonly onOpenBotsList: () => void;
  readonly onOpenSettings?: () => void;
  readonly testIdPrefix: string;
}

export function BotWorkspaceUnavailable({
  bot,
  mobile = false,
  onClose,
  onOpenBotsList,
  onOpenSettings,
  testIdPrefix,
}: BotWorkspaceUnavailableProps): JSX.Element {
  return (
    <BotWorkspaceFrame
      bot={bot}
      mobile={mobile}
      onClose={onClose}
      onOpenSettings={onOpenSettings}
      testIdPrefix={testIdPrefix}
    >
      <EmptyState
        testId={`${testIdPrefix}-unavailable`}
        title={BOTS_COPY.chatsUnavailableTitle}
        subtitle={BOTS_COPY.chatsUnavailableBody}
        action={
          <Button
            type="button"
            variant="secondary"
            onClick={onOpenBotsList}
            data-testid={`${testIdPrefix}-open-list`}
          >
            {BOTS_COPY.showInList}
          </Button>
        }
      />
    </BotWorkspaceFrame>
  );
}
