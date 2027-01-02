'use client';
import { useState, type JSX } from 'react';
import { Notice, NoticeButton } from '../primitives/Notice';
import { FIRST_SEND_FAILED_CHOOSE_MODEL_LABEL } from './chat/FirstSendFailedNotice';

export interface ModelUnavailableNoticeAction {
  readonly label: string;
  readonly onClick: () => void;
  readonly testId?: string;
}

export interface ModelUnavailableNoticeProps {
  readonly modelLabel: string;
  readonly reason: string;
  readonly onChooseModel?: () => void;
  readonly primaryAction?: ModelUnavailableNoticeAction;
  readonly secondaryAction?: ModelUnavailableNoticeAction;
  readonly testId?: string;
}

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
