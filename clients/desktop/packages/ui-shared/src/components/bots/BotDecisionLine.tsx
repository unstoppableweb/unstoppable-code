import { memo, type JSX, type ReactNode } from 'react';
import { Button } from '../../primitives/Button';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';
import { SparkleIcon } from '../../icons/AppIcons';

export interface BotDecisionLineProps {
  readonly what: string;
  readonly reason: string;
  readonly icon?: ReactNode;
  readonly overriddenLabel: string | null;
  readonly pending: boolean;
  readonly problem: string | null;
  readonly onOverride?: () => void;
  readonly testId?: string;
}

function BotDecisionLineComponent({
  what,
  reason,
  icon,
  overriddenLabel,
  pending,
  problem,
  onOverride,
  testId = 'bot-decision-line',
}: BotDecisionLineProps): JSX.Element {
  return (
    <div
      data-testid={testId}
      className={`flex min-w-0 items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`}
    >
      <span aria-hidden="true" className="inline-flex shrink-0">
        {icon ?? <SparkleIcon size={12} />}
      </span>
      <span
        className={`min-w-0 truncate ${REPLAY_BLOCK_CLASS}`}
        title={`${what} · ${reason}`}
      >
        <span className="fg-secondary">Decided: {what}</span>
        <span> · {reason}</span>
      </span>
      {overriddenLabel !== null ? (
        <span className="shrink-0" data-testid={`${testId}-overridden`}>
          · {overriddenLabel}
        </span>
      ) : onOverride ? (
        <span className="shrink-0">
          ·{' '}
          <Button
            variant="link"
            disabled={pending}
            onClick={onOverride}
            data-testid={`${testId}-override`}
          >
            {pending ? 'Overriding…' : 'Override'}
          </Button>
        </span>
      ) : null}
      {problem !== null ? (
        <span className="shrink-0" role="status">
          · {problem}
        </span>
      ) : null}
    </div>
  );
}

export const BotDecisionLine = memo(BotDecisionLineComponent);
