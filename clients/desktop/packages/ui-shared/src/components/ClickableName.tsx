import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';

export function ClickableName({
  name,
  description,
  mono = false,
  privateName = false,
  onClick,
}: {
  name: string;
  description?: string;
  mono?: boolean;
  privateName?: boolean;
  onClick: () => void;
}): JSX.Element {
  return (
    <ControlButton
      type="button"
      onClick={onClick}
      presentation="mcp-card-title"
      appearance={{ text: 'medium', touch: 'tall' }}
    >
      <span
        className={`${mono ? 'font-mono text-xs' : ''}${
          privateName ? ` ${REPLAY_BLOCK_CLASS}` : ''
        }`}
      >
        {name}
      </span>
      {description && (
        <span className="mt-0.5 inline-block w-full align-top text-xs font-normal fg-secondary">
          <span className="line-clamp-1" title={description}>
            {description}
          </span>
        </span>
      )}
    </ControlButton>
  );
}
