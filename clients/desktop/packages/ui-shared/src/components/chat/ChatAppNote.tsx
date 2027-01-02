import type { JSX } from 'react';
import { InfoIcon } from '../../icons/AppIcons';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

export function ChatAppNote({ text }: { text: string }): JSX.Element {
  return (
    <div
      data-testid="chat-app-note"
      className={`flex items-start gap-2 py-1 ${CHAT_META_TEXT_CLASS}`}
    >
      <span
        className="flex h-5 flex-shrink-0 items-center [&_svg]:size-3.5"
        aria-hidden="true"
      >
        <InfoIcon />
      </span>
      <span className="min-w-0 whitespace-pre-wrap break-words">{text}</span>
    </div>
  );
}
