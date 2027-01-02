import type { JSX } from 'react';
import { EmptyState } from '../../primitives/StatusBlocks';

export const CHAT_EMPTY_STATE_TITLE = 'What should we work on?';

export function ChatEmptyState({
  testId,
}: {
  readonly testId?: string;
}): JSX.Element {
  return (
    <EmptyState
      {...(testId === undefined ? {} : { testId })}
      inset="none"
      tone="subtle"
      title={CHAT_EMPTY_STATE_TITLE}
      subtitle="Describe a task or ask a question. Type / for skills and commands."
    />
  );
}
