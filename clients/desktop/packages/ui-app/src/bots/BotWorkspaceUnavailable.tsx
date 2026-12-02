'use client';

import type { JSX } from 'react';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import { Button, EmptyState } from '@canopy/ui-shared/components';
import { BotWorkspaceFrame } from './BotWorkspaceFrame';
import { BOTS_COPY } from './bots-copy';

export interface BotWorkspaceUnavailableProps {
  /** An active custom Bot (`findActiveCustomBot`). */
  readonly bot: BotRecord;
  /** Mobile full-screen treatment: the top bar's close button. */
  readonly mobile?: boolean;
  readonly onClose: () => void;
  /** Opens the Bots list focused on this Bot. */
  readonly onOpenBotsList: () => void;
  /** Opens the Bot's settings (BOTS-26); omitted, the top bar has none. */
  readonly onOpenSettings?: () => void;
  readonly testIdPrefix: string;
}

/**
 * A custom Bot's workspace on a host that cannot load its chats yet
 * (BOTS-09): the same top bar as on desktop, with the Bot's own glyph and
 * name, over a plain note instead of a transcript. It shows no chats, no
 * composer and no project chip, because the host has none of the Bot's.
 */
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
