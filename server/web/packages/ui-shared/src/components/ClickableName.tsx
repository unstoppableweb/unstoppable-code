import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';

/**
 * Name + optional one-line description rendered as a click target, used by the
 * plugin detail component lists. The name underlines on hover.
 */
export function ClickableName({
  name,
  description,
  mono = false,
  privateName = false,
  onClick,
}: {
  name: string;
  description?: string;
  /** For identifiers people type, like a command. */
  mono?: boolean;
  /**
   * A name read from someone's files: session replay keeps a placeholder for
   * the text, never for the button itself.
   */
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
        // An inline block keeps the name's hover underline off this line.
        <span className="mt-0.5 inline-block w-full align-top text-xs font-normal fg-secondary">
          <span className="line-clamp-1" title={description}>
            {description}
          </span>
        </span>
      )}
    </ControlButton>
  );
}
