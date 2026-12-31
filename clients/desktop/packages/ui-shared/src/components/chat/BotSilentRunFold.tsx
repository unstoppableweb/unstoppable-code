'use client';

import { memo, type JSX } from 'react';
import {
  DisclosureChevron,
  DisclosureToggle,
} from '../../primitives/Disclosure';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

interface BotSilentRunFoldProps {
  readonly count: number;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly bodyId?: string;
}

export function botSilentRunLabel(count: number): string {
  return count === 1
    ? '1 background update handled quietly'
    : `${count} background updates handled quietly`;
}

export const BotSilentRunFold = memo(function BotSilentRunFold({
  count,
  open,
  onToggle,
  bodyId,
}: BotSilentRunFoldProps): JSX.Element {
  return (
    <div className="px-3">
      <DisclosureToggle
        variant="tool-count"
        open={open}
        bodyId={bodyId}
        onClick={onToggle}
        data-testid="bot-silent-run-fold"
      >
        <span
          className={`inline-flex items-center gap-1 ${CHAT_META_TEXT_CLASS}`}
        >
          {botSilentRunLabel(count)}
          <DisclosureChevron direction={open ? 'down' : 'right'} size="xs" />
        </span>
      </DisclosureToggle>
    </div>
  );
});
