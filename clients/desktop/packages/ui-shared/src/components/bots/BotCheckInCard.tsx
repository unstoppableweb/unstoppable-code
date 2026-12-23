import { memo, type JSX } from 'react';
import { NoticeButton, NoticeShapeProvider } from '../../primitives/Notice';
import { Surface } from '../../primitives/Surface';

export interface BotCheckInCardProps {
  /** When the Bot may check in, as a sentence: `Weekdays, 9:00 AM to 6:00 PM.` */
  readonly hoursLabel: string;
  readonly busy: boolean;
  /** One line after a failed save, or null. */
  readonly problem: string | null;
  readonly onNotNow: () => void;
  readonly onTurnOn: () => void;
  readonly testId?: string;
}

/**
 * The one-time offer under a tracking line: check in on open work? The host
 * draws it from the tool's result; the Bot can never turn check-ins on.
 * Drawn as the Bot proposal card is, the transcript's card for a Bot's offer
 * the person answers: the outline level at corner 16, its title over a quiet
 * line, and the answers as compact notice buttons at the end.
 */
function BotCheckInCardComponent({
  hoursLabel,
  busy,
  problem,
  onNotNow,
  onTurnOn,
  testId = 'bot-check-in-card',
}: BotCheckInCardProps): JSX.Element {
  return (
    <div className="pt-1">
      <Surface
        variant="outline"
        corner="16"
        padding="compact"
        className="max-w-xl"
        data-testid={testId}
        data-chat-notice=""
      >
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="text-s font-medium fg-primary">
            Check in on open work?
          </div>
          <p className="text-xs fg-secondary">
            When a piece of work is due for a check, this Bot picks it up and
            moves it along. {hoursLabel}
          </p>
          {/* Always mounted, so a failed save is announced. */}
          <p role="status" className="text-xs empty:hidden fg-warning">
            {problem}
          </p>
          <NoticeShapeProvider shape="default" actionSize="compact">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <NoticeButton
                variant="secondary"
                disabled={busy}
                onClick={onNotNow}
                data-testid={`${testId}-not-now`}
              >
                Not now
              </NoticeButton>
              <NoticeButton
                variant="primary"
                disabled={busy}
                onClick={onTurnOn}
                data-testid={`${testId}-turn-on`}
              >
                Turn on check-ins
              </NoticeButton>
            </div>
          </NoticeShapeProvider>
        </div>
      </Surface>
    </div>
  );
}

export const BotCheckInCard = memo(BotCheckInCardComponent);
