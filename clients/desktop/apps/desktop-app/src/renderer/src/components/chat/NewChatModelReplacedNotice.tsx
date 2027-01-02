import type { JSX } from 'react';
import { ModelReplacedNotice } from '@canopy/ui-shared/components';
import { modelReplacedNoticeFacts } from '@/stores/modelFallbacksStore';
import type { NewChatModelReplacement } from './useNewChatModelReplacement';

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
