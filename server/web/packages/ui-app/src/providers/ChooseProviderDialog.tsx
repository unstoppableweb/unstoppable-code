'use client';

import type { JSX, ReactNode, RefObject } from 'react';
import type {
  ProviderChoiceModel,
  ProviderChoiceRow,
  ProviderChoices,
  ProviderChoiceTarget,
} from '@canopy/app-state/provider-choice';
import {
  DialogModal,
  ErrorBanner,
  providerChoiceReason,
  switchProviderDialogTitle,
  usageLimitReasonAfterName,
  type ProviderChoiceConditionKey,
} from '@canopy/ui-shared/components';
import {
  ProviderChoiceList,
  type ProviderChoiceActionContext,
  type ProviderChoicePresentations,
  type ProviderChoiceRowError,
} from './ProviderChoiceList';

export interface ChooseProviderDialogProps<TModel extends ProviderChoiceModel> {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly choices: Pick<
    ProviderChoices<TModel>,
    'rows' | 'current' | 'recommended'
  >;
  readonly target: ProviderChoiceTarget<TModel>;
  readonly condition: ProviderChoiceConditionKey | null;
  readonly presentation: ProviderChoicePresentations;
  readonly renderAction: (
    row: ProviderChoiceRow<TModel>,
    context: ProviderChoiceActionContext,
  ) => ReactNode;
  readonly formatResetsAt?: (resetsAt: number) => string;
  readonly rowError?: ProviderChoiceRowError | null;
  readonly restoreFocusRef?: RefObject<HTMLElement | null>;
  readonly restoreFocusWhen?: () => boolean;
  readonly footer?: ReactNode;
  readonly dataTestId?: string;
  readonly now?: () => number;
  readonly rowChildren?: (row: ProviderChoiceRow<TModel>) => ReactNode;
  readonly renderRow?: (
    row: ProviderChoiceRow<TModel>,
    defaultRow: ReactNode,
  ) => ReactNode;
}

function dialogSubtitle<TModel extends ProviderChoiceModel>({
  target,
  condition,
  current,
  presentation,
  formatResetsAt,
  now,
}: {
  readonly target: ProviderChoiceTarget<TModel>;
  readonly condition: ProviderChoiceConditionKey | null;
  readonly current: ProviderChoiceRow<TModel> | null;
  readonly presentation: ProviderChoicePresentations;
  readonly formatResetsAt: ((resetsAt: number) => string) | undefined;
  readonly now: () => number;
}): ReactNode {
  if (target.kind === 'run-model' || target.kind === 'set-up') return undefined;
  if (
    condition === 'quota_limit' &&
    current !== null &&
    current.connection.kind === 'limited'
  ) {
    const { resetsAt } = current.connection;
    const resetsLabel =
      resetsAt != null && resetsAt > now() && formatResetsAt !== undefined
        ? formatResetsAt(resetsAt)
        : undefined;
    const name = presentation[current.source]?.name ?? current.source;
    return (
      <>
        {name} {usageLimitReasonAfterName(resetsLabel)}
      </>
    );
  }
  return providerChoiceReason(condition);
}

export function ChooseProviderDialog<TModel extends ProviderChoiceModel>({
  open,
  onClose,
  choices,
  target,
  condition,
  presentation,
  renderAction,
  formatResetsAt,
  rowError = null,
  restoreFocusRef,
  restoreFocusWhen,
  footer,
  dataTestId = 'switch-provider-dialog',
  now = Date.now,
  rowChildren,
  renderRow,
}: ChooseProviderDialogProps<TModel>): JSX.Element | null {
  if (!open) return null;
  const modelLabel =
    target.kind === 'run-model' ? target.model.label : undefined;
  const targetModelLabel =
    target.kind === 'continue-chat' ? target.model?.label : undefined;
  const subtitle = dialogSubtitle({
    target,
    condition,
    current: choices.current,
    presentation,
    formatResetsAt,
    now,
  });
  const errorHasRow =
    rowError !== null &&
    choices.rows.some((row) => row.source === rowError.source);
  return (
    <DialogModal
      title={switchProviderDialogTitle({
        condition: target.kind === 'set-up' ? null : condition,
        ...(modelLabel !== undefined ? { modelLabel } : {}),
      })}
      {...(subtitle !== undefined ? { subtitle } : {})}
      onClose={onClose}
      maxWidth="md"
      dataTestId={dataTestId}
      trapFocus
      {...(restoreFocusRef !== undefined ? { restoreFocusRef } : {})}
      {...(restoreFocusWhen !== undefined ? { restoreFocusWhen } : {})}
    >
      <div className="flex flex-col gap-3">
        <ProviderChoiceList
          rows={choices.rows}
          recommended={choices.recommended}
          presentation={presentation}
          renderAction={renderAction}
          {...(formatResetsAt !== undefined ? { formatResetsAt } : {})}
          now={now}
          {...(targetModelLabel !== undefined ? { targetModelLabel } : {})}
          {...(modelLabel !== undefined
            ? { modelNotOfferedLabel: modelLabel }
            : {})}
          rowError={errorHasRow ? rowError : null}
          {...(footer !== undefined ? { footer } : {})}
          dataTestId="provider-choice-list"
          {...(target.kind === 'set-up'
            ? { layout: 'flat' as const, surface: 'plain' as const }
            : {})}
          {...(rowChildren !== undefined ? { rowChildren } : {})}
          {...(renderRow !== undefined ? { renderRow } : {})}
        />
        <ErrorBanner
          error={rowError !== null && !errorHasRow ? rowError.message : null}
          errorSource="switch-provider-dialog"
          className=""
          testId={`${dataTestId}-error`}
        />
      </div>
    </DialogModal>
  );
}
