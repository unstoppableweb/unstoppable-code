'use client';

import { memo, useCallback, useId, type JSX } from 'react';
import {
  BotGlyph,
  Button,
  FieldError,
  RailIconButton,
} from '@canopy/ui-shared/components';
import { EyeOffIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { SUGGESTED_BOT_COPY } from './bots-copy';

/**
 * One organization-suggested Bot the member has not added (CAN-9818). The host
 * decides which suggestions show (rule V lives in the host, not here); the row
 * only presents one and reports Turn on and Hide.
 */
export interface SuggestedBotRowItem {
  readonly botId: string;
  readonly name: string;
}

/** A suggestion's Hide, while it is answered or after it failed. */
export type SuggestedBotHideState = 'pending' | 'failed';

export interface SuggestedBotRowProps {
  readonly bot: SuggestedBotRowItem;
  /** The suggesting organization's name; null reads "your organization". */
  readonly organizationName: string | null;
  readonly hideState?: SuggestedBotHideState;
  readonly onTurnOn: (botId: string) => void;
  /** Omitted where the host can't hide; the row then offers only Turn on. */
  readonly onHide?: (botId: string) => void;
  readonly touch?: boolean;
}

/**
 * A muted Bots-list row: the default glyph, the Bot's name, who suggests it,
 * a compact Turn on and a Hide icon. Nothing runs or installs from the row
 * itself; Turn on hands off to the host's Add dialog.
 */
export const SuggestedBotRow = memo(function SuggestedBotRow({
  bot,
  organizationName,
  hideState,
  onTurnOn,
  onHide,
  touch = false,
}: SuggestedBotRowProps): JSX.Element {
  const turnOn = useCallback((): void => onTurnOn(bot.botId), [bot, onTurnOn]);
  const hide = useCallback((): void => onHide?.(bot.botId), [bot, onHide]);
  const testId = `sidebar-suggested-bot-${bot.botId}`;
  // "Turn on <name>" and "Hide suggestion <name>" read the name from its
  // masked text, so no attribute carries it into session replay.
  const nameId = useId();
  const turnOnId = useId();
  const hideId = useId();
  return (
    <div className="flex flex-col" data-testid={testId}>
      <div
        className={`flex min-w-0 items-center gap-2 px-2 ${
          touch ? 'min-h-11' : 'min-h-8'
        }`}
      >
        <span className="flex shrink-0 opacity-60" aria-hidden="true">
          <BotGlyph value={{ kind: 'default' }} size="xs" emojiTile={false} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span
            id={nameId}
            className={`${REPLAY_MASK_CLASS} min-w-0 truncate text-s fg-secondary`}
          >
            {bot.name}
          </span>
          <span
            className="min-w-0 truncate text-xs fg-tertiary"
            data-testid={`${testId}-source`}
          >
            {SUGGESTED_BOT_COPY.suggestedBy(organizationName)}
          </span>
        </span>
        <Button
          variant="ghost"
          size="compact"
          id={turnOnId}
          aria-labelledby={`${turnOnId} ${nameId}`}
          data-testid={`${testId}-turn-on`}
          onClick={turnOn}
        >
          {SUGGESTED_BOT_COPY.turnOn}
        </Button>
        {onHide !== undefined && (
          <RailIconButton
            icon={EyeOffIcon}
            id={hideId}
            aria-label={SUGGESTED_BOT_COPY.hideSuggestion}
            aria-labelledby={`${hideId} ${nameId}`}
            title={SUGGESTED_BOT_COPY.hide}
            data-testid={`${testId}-hide`}
            tone="neutral"
            coarsePointerTarget
            disabled={hideState === 'pending'}
            onClick={hide}
          />
        )}
      </div>
      {hideState === 'failed' && (
        <div className="px-2 pb-1">
          <FieldError
            id={`${testId}-hide-failed`}
            announce
            data-testid={`${testId}-hide-failed`}
          >
            {SUGGESTED_BOT_COPY.hideFailed}
          </FieldError>
        </div>
      )}
    </div>
  );
});
