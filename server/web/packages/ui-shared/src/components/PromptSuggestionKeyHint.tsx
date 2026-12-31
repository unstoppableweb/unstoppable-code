import type { JSX } from 'react';
import { Kbd } from '../primitives/Kbd';

export function PromptSuggestionKeyHint(): JSX.Element {
  return (
    <span className="inline-flex" data-testid="prompt-suggestion-key-hint">
      <Kbd shortcut={['Tab']} aria-hidden />
      <span className="sr-only">Press Tab to use this suggestion</span>
    </span>
  );
}
