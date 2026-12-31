'use client';

import { useRef, type JSX, type ReactNode } from 'react';
import { PencilIcon } from '../../icons/AppIcons';
import {
  COMPOSER_PROMPT_ROW_GLYPH_CLASS,
  COMPOSER_PROMPT_TEXT_ROW_CLASS,
  COMPOSER_PROMPT_TEXT_ROW_WITH_GLYPH_CLASS,
} from './ComposerPrompt';

export interface ComposerPromptTextRowProps {
  readonly plain?: boolean;
  readonly withPen: boolean;
  readonly children: ReactNode;
}

export function ComposerPromptTextRow({
  withPen,
  plain = false,
  children,
}: ComposerPromptTextRowProps): JSX.Element {
  const rowRef = useRef<HTMLDivElement | null>(null);
  return (
    <div
      ref={rowRef}
      className={
        plain
          ? 'contents'
          : withPen
            ? COMPOSER_PROMPT_TEXT_ROW_WITH_GLYPH_CLASS
            : COMPOSER_PROMPT_TEXT_ROW_CLASS
      }
    >
      {withPen && (
        <span
          aria-hidden
          data-testid="composer-prompt-pen"
          className={COMPOSER_PROMPT_ROW_GLYPH_CLASS}
          onMouseDown={(event): void => {
            const input = rowRef.current?.querySelector(
              '[contenteditable="true"], textarea',
            );
            if (!(input instanceof HTMLElement)) return;
            event.preventDefault();
            input.focus();
          }}
        >
          <PencilIcon size={16} />
        </span>
      )}
      {children}
    </div>
  );
}
