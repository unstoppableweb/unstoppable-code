'use client';
import { useState, type JSX } from 'react';
import { Notice, NoticeButton } from '../primitives/Notice';
import { FIRST_SEND_FAILED_CHOOSE_MODEL_LABEL } from './chat/FirstSendFailedNotice';

/** A button on the notice. */
export interface ModelUnavailableNoticeAction {
  readonly label: string;
  readonly onClick: () => void;
  readonly testId?: string;
}

export interface ModelUnavailableNoticeProps {
  /** The composer's current model, by display name. */
  readonly modelLabel: string;
  /** Why it can't run, as the picker row and chip say it. */
  readonly reason: string;
  /**
   * Open the composer's model picker, as **Choose a model**: the primary
   * button, or the secondary one when {@link primaryAction} is given.
   */
  readonly onChooseModel?: () => void;
  /** Takes the primary button from **Choose a model**. */
  readonly primaryAction?: ModelUnavailableNoticeAction;
  /** A secondary button, before the primary one, instead of **Choose a model**. */
  readonly secondaryAction?: ModelUnavailableNoticeAction;
  readonly testId?: string;
}

/**
 * The composer's model can't run for this account (CAN-6444), or its local
 * runtime can't reach it (CAN-8293). Shown before send, in the composer notice
 * stack. By default its button opens the model picker beside it; a caller may
 * replace that button and add a secondary one. Closing it hides it until the
 * model changes.
 */
export function ModelUnavailableNotice({
  modelLabel,
  reason,
  onChooseModel,
  primaryAction,
  secondaryAction,
  testId = 'model-unavailable-notice',
}: ModelUnavailableNoticeProps): JSX.Element | null {
  const [dismissedModel, setDismissedModel] = useState<string | null>(null);
  if (dismissedModel === modelLabel) return null;
  const chooseModel: ModelUnavailableNoticeAction | undefined = onChooseModel
    ? {
        label: FIRST_SEND_FAILED_CHOOSE_MODEL_LABEL,
        onClick: onChooseModel,
        testId: `${testId}-choose-model`,
      }
    : undefined;
  const primary = primaryAction ?? chooseModel;
  const secondary = primaryAction
    ? (secondaryAction ?? chooseModel)
    : secondaryAction;
  const actions =
    primary || secondary ? (
      <>
        {secondary ? (
          <NoticeButton
            onClick={secondary.onClick}
            data-testid={secondary.testId}
          >
            {secondary.label}
          </NoticeButton>
        ) : null}
        {primary ? (
          <NoticeButton
            variant="primary"
            onClick={primary.onClick}
            data-testid={primary.testId}
          >
            {primary.label}
          </NoticeButton>
        ) : null}
      </>
    ) : undefined;
  return (
    <Notice
      intent="attention"
      title={`Can’t use ${modelLabel}`}
      data-testid={testId}
      onDismiss={(): void => setDismissedModel(modelLabel)}
      actions={actions}
    >
      {reason}
    </Notice>
  );
}
