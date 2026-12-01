import type { JSX } from 'react';
import { ModelReplacedNotice } from '@canopy/ui-shared/components';
import { modelReplacedNoticeFacts } from '@/stores/modelFallbacksStore';
import type { NewChatModelReplacement } from './useNewChatModelReplacement';

/**
 * The composer's warning that the chat it starts runs on a replacement for
 * the saved default (`useNewChatModelReplacement`, CAN-8111). It speaks of
 * this chat, and Choose a model opens this composer's model picker.
 */
export function NewChatModelReplacedNotice({
  replacement,
  onChooseModel,
  testId,
  className,
}: {
  readonly replacement: NewChatModelReplacement;
  readonly onChooseModel: () => void;
  readonly testId: string;
  readonly className?: string;
}): JSX.Element {
  return (
    <ModelReplacedNotice
      {...modelReplacedNoticeFacts(replacement.facts)}
      scope="thisChat"
      onChooseModel={onChooseModel}
      onDismiss={replacement.dismiss}
      testId={testId}
      {...(className ? { className } : {})}
    />
  );
}
