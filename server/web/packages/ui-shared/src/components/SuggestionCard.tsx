'use client';

import { useState, type JSX, type MouseEvent, type ReactNode } from 'react';
import { Button, type ButtonVariant } from '../primitives/Button';
import { Notice } from '../primitives/Notice';

export interface SuggestionCardAction {
  label: ReactNode;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  busy?: boolean;
  busyLabel?: ReactNode;
  testId?: string;
}

export interface SuggestionCardProps {
  title: ReactNode;
  body: ReactNode;
  icon?: ReactNode;
  detail?: { text: ReactNode; testId?: string };
  primaryAction: SuggestionCardAction;
  secondaryAction: SuggestionCardAction;
  permanentDismiss?: SuggestionCardAction;
  attributes?: Readonly<Record<`data-${string}`, string>>;
  testId: string;
}

export function SuggestionCard({
  title,
  body,
  icon,
  detail,
  primaryAction,
  secondaryAction,
  permanentDismiss,
  attributes,
  testId,
}: SuggestionCardProps): JSX.Element {
  return (
    <div
      data-testid={testId}
      className="pointer-events-auto rounded-2xl bg-quaternary shadow-xl"
      {...attributes}
    >
      <Notice
        shape="toast"
        surface="none"
        titleLayout="stacked"
        actionsPlacement="below"
        {...(icon === undefined ? {} : { icon })}
        title={title}
        detail={
          detail === undefined ? undefined : (
            <span data-testid={detail.testId}>{detail.text}</span>
          )
        }
        actions={
          <>
            <SuggestionActionButton
              variant="secondary"
              action={secondaryAction}
            />
            <SuggestionActionButton variant="primary" action={primaryAction} />
            {permanentDismiss ? (
              <div className="basis-full">
                <SuggestionActionButton
                  variant="secondary"
                  action={permanentDismiss}
                />
              </div>
            ) : null}
          </>
        }
      >
        {body}
      </Notice>
    </div>
  );
}

function SuggestionActionButton({
  variant,
  action,
}: {
  readonly variant: ButtonVariant;
  readonly action: SuggestionCardAction;
}): JSX.Element {
  const busy = action.busy === true;
  const [restingLabel, setRestingLabel] = useState<ReactNode>(action.label);
  if (!busy && restingLabel !== action.label) {
    setRestingLabel(action.label);
  }
  return (
    <Button
      variant={variant}
      size="sm"
      disabled={action.disabled}
      loading={busy}
      loadingLabel={action.busyLabel}
      loadingSpinnerOnly
      busyAppearance="preserved"
      onClick={action.onClick}
      data-testid={action.testId}
    >
      {busy ? restingLabel : action.label}
    </Button>
  );
}
