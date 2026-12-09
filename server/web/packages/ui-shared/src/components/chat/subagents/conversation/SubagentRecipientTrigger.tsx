'use client';

import { useId, type JSX, type Ref } from 'react';
import type { SubagentRecipient } from '@canopy/agent-transcript';
import {
  PickerTrigger,
  PickerTriggerChevron,
} from '../../../../primitives/PickerParts';
import { ChatIcon } from '../../../../icons/AppIcons';
import { SubagentIcon } from '../../../../icons/SubagentIcon';
import {
  SUBAGENT_COMPOSER_TO_LABEL,
  SUBAGENT_COMPOSER_TO_MENU_LABEL,
} from '../subagent-copy';
import { REPLAY_MASK_CLASS } from '../../../../lib/replay-privacy';

export interface SubagentRecipientTriggerProps {
  readonly recipient: SubagentRecipient;
  readonly open: boolean;
  readonly onClick: () => void;
  readonly buttonRef?: Ref<HTMLButtonElement>;
}

/** The compact To capsule in the subagent composer. */
export function SubagentRecipientTrigger({
  recipient,
  open,
  onClick,
  buttonRef,
}: SubagentRecipientTriggerProps): JSX.Element {
  // Named "Send to <title>" from the masked title, so no attribute records it.
  const sendToId = useId();
  const titleId = useId();
  return (
    <PickerTrigger
      ref={buttonRef}
      variant="capsule"
      aria-labelledby={`${sendToId} ${titleId}`}
      aria-haspopup="menu"
      aria-expanded={open}
      data-testid="subagent-composer-to"
      onClick={onClick}
      className="min-w-0 max-w-72"
    >
      {recipient.kind === 'root' ? (
        <ChatIcon size={14} aria-hidden />
      ) : (
        <SubagentIcon size={14} />
      )}
      <span id={sendToId} className="sr-only">
        {SUBAGENT_COMPOSER_TO_MENU_LABEL}
      </span>
      <span className="shrink-0 fg-tertiary" aria-hidden>
        {SUBAGENT_COMPOSER_TO_LABEL}
      </span>
      <span id={titleId} className={`${REPLAY_MASK_CLASS} min-w-0 truncate`}>
        {recipient.title}
      </span>
      <PickerTriggerChevron open={open} />
    </PickerTrigger>
  );
}
