'use client';
import type { JSX } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type {
  ModelFallbackRow,
  ModelFallbackStatus,
} from '@canopy/protocol/preferences';
import { Notice, NoticeButton } from '../primitives/Notice';

export type ModelReplacedNoticeScope =
  | ModelFallbackRow
  | 'aiCredits'
  | 'thisChat';

export const MODEL_REPLACED_CHOOSE_MODEL_LABEL = 'Choose a model';

export interface ModelReplacedNoticeProps {
  readonly storedModelLabel: string;
  readonly inUseModelLabel: string | null;
  readonly status: ModelFallbackStatus;
  readonly localModel: boolean;
  readonly scope: ModelReplacedNoticeScope;
  readonly computerLabel?: string;
  readonly onChooseModel: () => void;
  readonly onDismiss?: () => void;
  readonly testId?: string;
  readonly className?: string;
}

function usesClause(scope: ModelReplacedNoticeScope): string {
  switch (scope) {
    case 'defaultModel':
      return 'new chats use';
    case 'aiCredits':
      return 'new chats on credits use';
    case 'smallTasks':
      return 'small tasks use';
    case 'codeReview':
      return 'code review uses';
    case 'gitWriting':
      return 'Git writing uses';
    case 'orchestrator':
      return `new ${ORCHESTRATOR_LABEL} chats use`;
    case 'defaultBot':
      return 'new Bot chats use';
    case 'workflowMonitor':
      return 'the workflow monitor uses';
    case 'thisChat':
      return 'this chat uses';
  }
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface ModelReplacedNoticeCopy {
  readonly title: string;
  readonly message: string;
}

export function modelReplacedNoticeCopy({
  storedModelLabel,
  inUseModelLabel,
  status,
  localModel,
  scope,
  computerLabel = 'this computer',
}: Omit<
  ModelReplacedNoticeProps,
  'onChooseModel' | 'onDismiss' | 'testId' | 'className'
>): ModelReplacedNoticeCopy {
  const replacement = inUseModelLabel ?? 'the automatic model';
  const uses = `${usesClause(scope)} ${replacement}`;
  if (status === 'checking') {
    return {
      title: `Checking whether ${storedModelLabel} is available…`,
      message: `Until then, ${uses}. You don't need to do anything.`,
    };
  }
  return {
    title: `${storedModelLabel} isn't available on ${computerLabel} right now`,
    message: localModel
      ? `${capitalized(uses)}. You don't need to do anything. To use ${storedModelLabel} again, start Ollama or choose another model.`
      : `${capitalized(uses)} instead. You don't need to do anything.`,
  };
}

export function ModelReplacedNotice({
  onChooseModel,
  onDismiss,
  testId = 'model-replaced-notice',
  className,
  ...facts
}: ModelReplacedNoticeProps): JSX.Element {
  const { title, message } = modelReplacedNoticeCopy(facts);
  return (
    <Notice
      intent={facts.status === 'checking' ? 'neutral' : 'attention'}
      title={title}
      data-testid={testId}
      data-status={facts.status}
      {...(className ? { className } : {})}
      {...(onDismiss ? { onDismiss } : {})}
      actions={
        <NoticeButton
          variant="secondary"
          onClick={onChooseModel}
          data-testid={`${testId}-choose-model`}
        >
          {MODEL_REPLACED_CHOOSE_MODEL_LABEL}
        </NoticeButton>
      }
    >
      {message}
    </Notice>
  );
}
