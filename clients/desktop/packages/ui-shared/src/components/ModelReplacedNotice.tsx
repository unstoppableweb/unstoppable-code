'use client';
import type { JSX } from 'react';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type {
  ModelFallbackRow,
  ModelFallbackStatus,
} from '@canopy/protocol/preferences';
import { Notice, NoticeButton } from '../primitives/Notice';

/**
 * What runs on the replacement: a Settings, Models row, credits chats, or
 * (`thisChat`) the new chat a composer is about to start.
 */
export type ModelReplacedNoticeScope =
  | ModelFallbackRow
  | 'aiCredits'
  | 'thisChat';

export const MODEL_REPLACED_CHOOSE_MODEL_LABEL = 'Choose a model';

export interface ModelReplacedNoticeProps {
  /** The saved model, by display name. */
  readonly storedModelLabel: string;
  /** The model used instead, by display name; null for the automatic one. */
  readonly inUseModelLabel: string | null;
  readonly status: ModelFallbackStatus;
  /** An Ollama model: starting Ollama brings it back. */
  readonly localModel: boolean;
  readonly scope: ModelReplacedNoticeScope;
  /** The computer the choice is saved on. Defaults to this computer. */
  readonly computerLabel?: string;
  /** Opens the picker of the row the choice belongs to. */
  readonly onChooseModel: () => void;
  readonly onDismiss?: () => void;
  readonly testId?: string;
  /** For a host stack that takes pointer events only on its notices. */
  readonly className?: string;
}

/** The subject and verb of the sentence that names the replacement. */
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

/**
 * The notice's words (CAN-8111). It names both models, says that nothing
 * needs doing, and while the model's source has not answered says only that
 * it is being checked, never that the model is missing. Only an Ollama model
 * has a step that brings it back; for the others Choose a model is the step.
 */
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

/**
 * A saved model choice this computer replaces with another (CAN-8111),
 * shown where the choice lives: its Settings, Models row, the composer of a
 * new chat that starts on the replacement, and the Orchestrator settings.
 * Work carries on with the replacement; Choose a model opens that row's
 * picker.
 */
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
