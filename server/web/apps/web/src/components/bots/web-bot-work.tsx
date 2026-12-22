'use client';

/**
 * A Bot's Work panel on web Remote Control: the shared `BotWorkPanelConnected`
 * over the paired computer's `bots:work:read`, read only. The computer's
 * client offers no change (no `applyBotWork`, no `setBotCheckIns`), so the
 * panel shows no actions. The Bot's glyph and name in the page header open
 * it, as on desktop; a computer that doesn't announce the read (an older
 * one) shows no trigger.
 */
import { useState, type JSX, type ReactNode } from 'react';
import type { BotsClient } from '@canopy/app-core';
import {
  BotWorkPanelConnected,
  BotWorkTrigger,
  botWorkNeedsYou,
  useBotWorkRecord,
} from '@canopy/ui-app/bots/work';

const TEST_ID_PREFIX = 'remote-control-bot-work';

export interface WebBotWork {
  /** Wraps the header's glyph and name; undefined shows them as they are. */
  readonly wrapIdentity: ((identity: ReactNode) => ReactNode) | undefined;
  /** The panel beside the page while it is open. */
  readonly aside: ReactNode;
}

export function useWebBotWork(
  bots: BotsClient | undefined,
  botId: string,
  panelId: string,
): WebBotWork {
  const [open, setOpen] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const read = bots?.botWork === undefined ? undefined : bots;
  const { state } = useBotWorkRecord(read, botId);
  // The trigger shows once the computer has answered the read: never for one
  // that doesn't announce it, which reads as failed.
  if (read === undefined || (state.status !== 'ready' && !open))
    return { wrapIdentity: undefined, aside: null };
  const wrapIdentity = (identity: ReactNode): ReactNode => (
    <BotWorkTrigger
      open={open}
      needsYou={state.status === 'ready' && botWorkNeedsYou(state.items)}
      onToggle={(): void => {
        setSelectedItemId(null);
        setOpen((current) => !current);
      }}
      panelId={panelId}
      testId={`${TEST_ID_PREFIX}-trigger`}
    >
      {identity}
    </BotWorkTrigger>
  );
  const aside: JSX.Element | null = open ? (
    <div
      id={panelId}
      className="flex h-1/2 min-h-0 w-full shrink-0 flex-col @3xl:h-auto @3xl:w-80"
      data-testid={`${TEST_ID_PREFIX}-aside`}
    >
      <BotWorkPanelConnected
        key={botId}
        bots={read}
        botId={botId}
        selectedItemId={selectedItemId}
        onSelectItem={setSelectedItemId}
        onClose={(): void => {
          setOpen(false);
          setSelectedItemId(null);
        }}
        testIdPrefix={TEST_ID_PREFIX}
      />
    </div>
  ) : null;
  return { wrapIdentity, aside };
}
