import { memo, type JSX } from 'react';
import { Button } from '../../primitives/Button';
import { StatusGlyph } from '../../primitives/StatusGlyph';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

export interface BotWorkLineProps {
  /** "Tracking" when the call created the item, "Updated" otherwise. */
  readonly created: boolean;
  /** The item's title, as plain text. */
  readonly title: string;
  /** Opens the item in the Work panel; absent where there is no panel. */
  readonly onOpen?: () => void;
  readonly testId?: string;
}

/**
 * One quiet line for a TrackWork call: "Tracking" or "Updated", the item's
 * title, and Open. Pure display: the title renders as text only.
 */
function BotWorkLineComponent({
  created,
  title,
  onOpen,
  testId = 'bot-work-line',
}: BotWorkLineProps): JSX.Element {
  return (
    <div
      data-testid={testId}
      className={`flex min-w-0 items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`}
    >
      <StatusGlyph state="running" size={12} />
      <span className="shrink-0">{created ? 'Tracking' : 'Updated'}</span>
      <span className={`min-w-0 truncate fg-primary ${REPLAY_BLOCK_CLASS}`}>
        {title}
      </span>
      {onOpen ? (
        <Button variant="link" onClick={onOpen} data-testid={`${testId}-open`}>
          Open
        </Button>
      ) : null}
    </div>
  );
}

export const BotWorkLine = memo(BotWorkLineComponent);

/** The label a granted Suggest call draws above the Bot's offer. */
export const BotSuggestionLine = memo(function BotSuggestionLine({
  testId = 'bot-suggestion-line',
}: {
  readonly testId?: string;
}): JSX.Element {
  return (
    <div data-testid={testId} className={CHAT_META_TEXT_CLASS}>
      Suggestion
    </div>
  );
});
