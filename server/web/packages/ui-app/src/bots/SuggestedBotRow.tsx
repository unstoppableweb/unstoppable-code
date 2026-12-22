'use client';

import { memo, useCallback, useId, type JSX } from 'react';
import {
  BotGlyph,
  FieldError,
  ListRow,
  RailIconButton,
  Tooltip,
} from '@canopy/ui-shared/components';
import { CheckIcon, EyeOffIcon } from '@canopy/ui-shared/icons/AppIcons';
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
  /**
   * Opens the Bot's preview (CAN-10751); omitted, the name is plain text.
   * Nothing runs or installs from it.
   */
  readonly onPreview?: (botId: string) => void;
  /** Omitted where the host can't hide; the row then offers only Turn on. */
  readonly onHide?: (botId: string) => void;
  readonly touch?: boolean;
}

/**
 * A muted one-line Bots-list row: the default glyph, the Bot's name, a Hide
 * icon revealed on hover or focus (always shown on touch) and a ✓ Turn on
 * icon (CAN-10647; + stays the Bots header's New Bot). Who suggests it is the
 * row's tooltip and screen-reader text. Clicking the glyph or name opens the
 * host's preview (CAN-10751). Nothing runs or installs from the row itself;
 * Turn on hands off to the host's Add dialog.
 */
export const SuggestedBotRow = memo(function SuggestedBotRow({
  bot,
  organizationName,
  hideState,
  onTurnOn,
  onPreview,
  onHide,
  touch = false,
}: SuggestedBotRowProps): JSX.Element {
  const turnOn = useCallback((): void => onTurnOn(bot.botId), [bot, onTurnOn]);
  const preview = useCallback(
    (): void => onPreview?.(bot.botId),
    [bot, onPreview],
  );
  const hide = useCallback((): void => onHide?.(bot.botId), [bot, onHide]);
  const testId = `sidebar-suggested-bot-${bot.botId}`;
  // "Turn on <name>" and "Hide suggestion <name>" read the name from its
  // masked text, so no attribute carries it into session replay.
  const nameId = useId();
  const turnOnId = useId();
  const hideId = useId();
  const sourceId = useId();
  const source = SUGGESTED_BOT_COPY.suggestedBy(organizationName);
  const glyph = (
    <span className="flex shrink-0 opacity-60" aria-hidden="true">
      <BotGlyph value={{ kind: 'default' }} size="xs" emojiTile={false} />
    </span>
  );
  const name = (
    <span
      id={nameId}
      className={`${REPLAY_MASK_CLASS} min-w-0 truncate text-s fg-tertiary`}
    >
      {bot.name}
    </span>
  );
  const sourceText = (
    <span id={sourceId} className="sr-only" data-testid={`${testId}-source`}>
      {source}
    </span>
  );
  const icons = (
    <>
      {onHide !== undefined && (
        <RailIconButton
          icon={EyeOffIcon}
          id={hideId}
          aria-label={SUGGESTED_BOT_COPY.hideSuggestion}
          aria-labelledby={`${hideId} ${nameId}`}
          title={SUGGESTED_BOT_COPY.hideSuggestion}
          data-testid={`${testId}-hide`}
          tone="neutral"
          coarsePointerTarget
          revealOnItemHover={!touch}
          disabled={hideState === 'pending'}
          onClick={hide}
        />
      )}
      <RailIconButton
        icon={CheckIcon}
        id={turnOnId}
        aria-label={SUGGESTED_BOT_COPY.turnOn}
        aria-labelledby={`${turnOnId} ${nameId}`}
        title={SUGGESTED_BOT_COPY.turnOnTooltip(source)}
        data-testid={`${testId}-turn-on`}
        tone="neutral"
        coarsePointerTarget
        onClick={turnOn}
      />
    </>
  );
  return (
    <div className="group/sidebar-item flex flex-col" data-testid={testId}>
      {onPreview === undefined ? (
        <div
          className={`flex min-w-0 items-center gap-2 pl-2 pr-1 ${
            touch ? 'min-h-11' : 'min-h-8'
          }`}
        >
          {glyph}
          {/* Who suggests it is the name's tooltip, not the row's, so the
              buttons show only their own. */}
          <Tooltip label={source} allowShrink className="min-w-0 flex-1">
            {name}
          </Tooltip>
          {sourceText}
          {icons}
        </div>
      ) : (
        // CAN-10751: the row opens the preview; the icons stay beside it.
        // It is named by the masked name, so no attribute carries it.
        <ListRow
          icon={glyph}
          aria-labelledby={nameId}
          aria-describedby={sourceId}
          data-testid={`${testId}-preview`}
          touchTarget={touch}
          actions={icons}
          actionsReveal={false}
          onClick={preview}
        >
          <Tooltip label={source} allowShrink className="min-w-0">
            {name}
          </Tooltip>
          {sourceText}
        </ListRow>
      )}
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
