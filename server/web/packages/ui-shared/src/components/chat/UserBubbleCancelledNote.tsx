import type { JSX } from 'react';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

export function UserBubbleCancelledNote(): JSX.Element {
  return (
    <div className={`pt-0.5 ${CHAT_META_TEXT_CLASS}`}>
      <span>Cancelled</span>
    </div>
  );
}
