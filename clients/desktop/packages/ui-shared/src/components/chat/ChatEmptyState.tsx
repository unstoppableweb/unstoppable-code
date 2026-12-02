import type { JSX } from 'react';
import { EmptyState } from '../../primitives/StatusBlocks';

/** The empty chat's heading, for specs that look for the empty transcript. */
export const CHAT_EMPTY_STATE_TITLE = 'What should we work on?';

/**
 * A chat with no messages yet, on desktop and on the web: the shared
 * `EmptyState`, words only. The chat is where the work starts, so there is
 * no glyph to explain it; the line under the heading names what a first
 * message can be and the `/` shortcut, which the composer below answers.
 */
export function ChatEmptyState({
  testId,
}: {
  readonly testId?: string;
}): JSX.Element {
  return (
    <EmptyState
      {...(testId === undefined ? {} : { testId })}
      inset="none"
      // Quieter than a page's empty state: the composer below is the
      // focus, so the hint steps back (Daniil, 2026-11-30).
      tone="subtle"
      title={CHAT_EMPTY_STATE_TITLE}
      subtitle="Describe a task or ask a question. Type / for skills and commands."
    />
  );
}
