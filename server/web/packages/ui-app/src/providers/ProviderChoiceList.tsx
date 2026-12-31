'use client';

import { Fragment, useId, type JSX, type ReactNode } from 'react';
import {
  PROVIDER_CHOICE_GROUP_ORDER,
  type ProviderChoiceModel,
  type ProviderChoiceRow,
  type ProviderSourceId,
} from '@canopy/app-state/provider-choice';
import {
  AI_CREDITS_REOPEN_BILLING_LABEL,
  Button,
  Heading,
  PROVIDER_CHOICE_ACTION_LABELS,
  PROVIDER_CHOICE_GROUP_HEADINGS,
  PROVIDER_CHOICE_RECONNECT_LABEL,
  PROVIDER_CHOICE_ROW_COPY,
  PROVIDER_CHOICE_SETUP_SUFFIXES,
  SettingsRowsGroup,
  staysOn,
  type SettingsRowsGroupProps,
  switchesTo,
  type ProviderChoiceOutcomeWords,
  type ProviderChoiceSetupStep,
  type ProviderStatusDotTone,
} from '@canopy/ui-shared/components';
import { ProviderSourceRow } from './ProviderSourceRow';

export interface ProviderChoicePresentation {
  readonly icon?: ReactNode;
  readonly name: ReactNode;
  readonly description?: ReactNode;
}

export type ProviderChoicePresentations = Readonly<
  Partial<Record<ProviderSourceId, ProviderChoicePresentation>>
>;

export interface ProviderChoiceActionContext {
  readonly recommended: boolean;
}

export interface ProviderChoiceRowError {
  readonly source: ProviderSourceId;
  readonly message: string;
}

export interface ProviderChoiceListProps<TModel extends ProviderChoiceModel> {
  readonly rows: readonly ProviderChoiceRow<TModel>[];
  readonly recommended: ProviderSourceId | null;
  readonly presentation: ProviderChoicePresentations;
  readonly renderAction: (
    row: ProviderChoiceRow<TModel>,
    context: ProviderChoiceActionContext,
  ) => ReactNode;
  readonly formatResetsAt?: (resetsAt: number) => string;
  readonly now?: () => number;
  readonly targetModelLabel?: string;
  readonly rowError?: ProviderChoiceRowError | null;
  readonly footer?: ReactNode;
  readonly ariaLabel?: string;
  readonly dataTestId?: string;
  readonly modelNotOfferedLabel?: string;
  readonly layout?: 'grouped' | 'flat';
  readonly surface?: SettingsRowsGroupProps['surface'];
  readonly rowChildren?: (row: ProviderChoiceRow<TModel>) => ReactNode;
  readonly renderRow?: (
    row: ProviderChoiceRow<TModel>,
    defaultRow: ReactNode,
  ) => ReactNode;
}

function statusTone(
  row: ProviderChoiceRow<ProviderChoiceModel>,
): ProviderStatusDotTone {
  switch (row.connection.kind) {
    case 'ready':
      return 'connected';
    case 'limited':
      return 'limited';
    case 'checking':
      return 'pending';
    case 'not-connected':
      return 'signed-out';
  }
}

export interface ProviderChoiceRowOutcome extends ProviderChoiceOutcomeWords {
  readonly suffix?: string;
}

function plainOutcome(lead: string): ProviderChoiceRowOutcome {
  return { lead };
}

export interface ProviderChoiceRowOutcomeOptions {
  readonly modelLabel?: string;
  readonly formatResetsAt?: (resetsAt: number) => string;
  readonly now?: () => number;
  readonly modelNotOfferedLabel?: string;
}

function setupStep(
  row: ProviderChoiceRow<ProviderChoiceModel>,
): ProviderChoiceSetupStep | undefined {
  switch (row.action) {
    case 'connect':
    case 'set-up':
      return row.isCurrent ? 'reconnect' : 'connect';
    case 'buy':
    case 'sign-in-to-buy':
      return 'add-credits';
    case 'check-again':
      return 'credits-arrive';
    case 'use':
    case 'ask-admin':
    case 'none':
      return undefined;
  }
}

function unavailableLine<TModel extends ProviderChoiceModel>(
  outcome: Extract<
    ProviderChoiceRow<TModel>['outcome'],
    { kind: 'unavailable' }
  >,
  {
    formatResetsAt,
    now = Date.now,
    modelNotOfferedLabel,
    modelLabel,
  }: ProviderChoiceRowOutcomeOptions,
): string | undefined {
  switch (outcome.reason) {
    case 'desktop-only':
      return PROVIDER_CHOICE_ROW_COPY.desktopOnly;
    case 'cross-harness':
      return PROVIDER_CHOICE_ROW_COPY.crossHarness;
    case 'policy':
      return PROVIDER_CHOICE_ROW_COPY.policy;
    case 'limited':
      return PROVIDER_CHOICE_ROW_COPY.limited(
        outcome.resetsAt != null &&
          outcome.resetsAt > now() &&
          formatResetsAt !== undefined
          ? formatResetsAt(outcome.resetsAt)
          : undefined,
      );
    case 'blocked':
      return outcome.detail;
    case 'no-runnable-model':
      return PROVIDER_CHOICE_ROW_COPY.noRunnableModel;
    case 'model-not-offered': {
      const label = modelNotOfferedLabel ?? modelLabel;
      return label !== undefined
        ? PROVIDER_CHOICE_ROW_COPY.modelNotOffered(label)
        : undefined;
    }
  }
}

export function providerChoiceRowOutcome<TModel extends ProviderChoiceModel>(
  row: ProviderChoiceRow<TModel>,
  options: ProviderChoiceRowOutcomeOptions = {},
): ProviderChoiceRowOutcome {
  if (row.connection.kind === 'checking') {
    return plainOutcome(PROVIDER_CHOICE_ROW_COPY.checking);
  }
  if (row.action === 'ask-admin') {
    return plainOutcome(PROVIDER_CHOICE_ROW_COPY.askAdmin);
  }
  const { outcome } = row;
  if (outcome.kind === 'unavailable') {
    if (
      outcome.reason === 'no-runnable-model' &&
      (row.action === 'set-up' || row.action === 'connect')
    ) {
      return plainOutcome(PROVIDER_CHOICE_ROW_COPY.pickModelOnceConnected);
    }
    const line = unavailableLine(outcome, options);
    return plainOutcome(line ?? PROVIDER_CHOICE_ROW_COPY.notAvailableNow);
  }
  const words =
    outcome.kind === 'same-model'
      ? staysOn(outcome.model?.label ?? options.modelLabel)
      : switchesTo(outcome.target.label);
  const step = setupStep(row);
  if (step !== undefined) {
    return { ...words, suffix: PROVIDER_CHOICE_SETUP_SUFFIXES[step] };
  }
  const usableCurrent =
    row.isCurrent &&
    row.connection.kind === 'ready' &&
    outcome.kind === 'same-model';
  if (row.action === 'use' || usableCurrent) return words;
  return plainOutcome(PROVIDER_CHOICE_ROW_COPY.notAvailableNow);
}

function outcomeText(outcome: ProviderChoiceRowOutcome): ReactNode {
  return (
    <>
      {outcome.lead}
      {outcome.model !== undefined && (
        <>
          {' '}
          <span className="font-medium fg-primary">{outcome.model}</span>
        </>
      )}
      {outcome.suffix !== undefined && <> {outcome.suffix}</>}
    </>
  );
}

export function ProviderChoiceList<TModel extends ProviderChoiceModel>({
  rows,
  recommended,
  presentation,
  renderAction,
  formatResetsAt,
  now,
  targetModelLabel,
  rowError = null,
  footer,
  ariaLabel,
  dataTestId,
  modelNotOfferedLabel,
  layout = 'grouped',
  surface,
  rowChildren,
  renderRow,
}: ProviderChoiceListProps<TModel>): JSX.Element {
  const idPrefix = useId();
  const flat = layout === 'flat';
  const outcomeOptions: ProviderChoiceRowOutcomeOptions = {
    ...(targetModelLabel !== undefined ? { modelLabel: targetModelLabel } : {}),
    ...(formatResetsAt !== undefined ? { formatResetsAt } : {}),
    ...(now !== undefined ? { now } : {}),
    ...(modelNotOfferedLabel !== undefined ? { modelNotOfferedLabel } : {}),
  };
  const renderOne = (row: ProviderChoiceRow<TModel>): ReactNode => {
    const shown = presentation[row.source];
    const outcome = providerChoiceRowOutcome(row, outcomeOptions);
    const error =
      rowError !== null && rowError.source === row.source
        ? rowError.message
        : undefined;
    const defaultRow = (
      <ProviderSourceRow
        key={row.source}
        icon={shown?.icon}
        name={shown?.name ?? row.source}
        {...(flat && row.connection.kind === 'checking'
          ? {}
          : { status: statusTone(row) })}
        unavailable={
          flat
            ? row.outcome.kind === 'unavailable'
            : row.group === 'unavailable' && row.connection.kind !== 'checking'
        }
        {...(row.isCurrent ? { badge: PROVIDER_CHOICE_ROW_COPY.current } : {})}
        description={shown?.description}
        {...(flat
          ? {}
          : {
              outcome: {
                text: outcomeText(outcome),
                testId: `provider-choice-detail-${row.source}`,
              },
            })}
        {...(error !== undefined
          ? {
              error,
              errorTestId: `switch-provider-dialog-error-${row.source}`,
            }
          : {})}
        control={renderAction(row, {
          recommended: row.source === recommended,
        })}
        dataTestId={`provider-choice-row-${row.source}`}
      >
        {rowChildren?.(row)}
      </ProviderSourceRow>
    );
    const custom = renderRow?.(row, defaultRow);
    return custom === undefined ? (
      defaultRow
    ) : (
      <Fragment key={row.source}>{custom}</Fragment>
    );
  };
  if (flat) {
    return (
      <div className="flex flex-col gap-3">
        <SettingsRowsGroup
          {...(surface !== undefined ? { surface } : {})}
          {...(ariaLabel !== undefined ? { ariaLabel } : {})}
          {...(dataTestId !== undefined ? { dataTestId } : {})}
        >
          {rows.map(renderOne)}
        </SettingsRowsGroup>
        {footer}
      </div>
    );
  }
  const groups = PROVIDER_CHOICE_GROUP_ORDER.map((group) => ({
    group,
    rows: rows.filter((row) => row.group === group),
  })).filter((entry) => entry.rows.length > 0);
  return (
    <div className="flex flex-col gap-3">
      <div
        className="flex flex-col gap-4"
        {...(ariaLabel !== undefined
          ? { role: 'group', 'aria-label': ariaLabel }
          : {})}
        {...(dataTestId !== undefined ? { 'data-testid': dataTestId } : {})}
      >
        {groups.map(({ group, rows: groupRows }) => {
          const headingId = `${idPrefix}-${group}`;
          return (
            <div
              key={group}
              role="group"
              aria-labelledby={headingId}
              className="flex flex-col gap-1"
              data-testid={`provider-choice-group-${group}`}
            >
              <Heading level={3} variant="label" id={headingId}>
                {PROVIDER_CHOICE_GROUP_HEADINGS[group]}
              </Heading>
              <SettingsRowsGroup surface={surface ?? 'plain'}>
                {groupRows.map(renderOne)}
              </SettingsRowsGroup>
            </div>
          );
        })}
      </div>
      {footer}
    </div>
  );
}

export interface CreditsRowPendingActionProps {
  readonly row: ProviderChoiceRow<ProviderChoiceModel>;
  readonly onReopenBilling?: () => void;
  readonly reopenPending?: boolean;
  readonly onCheckAgain?: () => void;
  readonly checking?: boolean;
}

export function CreditsRowPendingAction({
  row,
  onReopenBilling,
  reopenPending = false,
  onCheckAgain,
  checking = false,
}: CreditsRowPendingActionProps): JSX.Element {
  if (row.creditsPrompt?.secondary === 'reopen-billing') {
    return (
      <Button
        variant="secondary"
        size="sm"
        onClick={(): void => onReopenBilling?.()}
        aria-busy={reopenPending || undefined}
        disabled={onReopenBilling === undefined || reopenPending}
        data-testid={`provider-choice-action-${row.source}`}
      >
        {AI_CREDITS_REOPEN_BILLING_LABEL}
      </Button>
    );
  }
  return (
    <Button
      variant="secondary"
      size="sm"
      onClick={(): void => onCheckAgain?.()}
      aria-busy={checking || undefined}
      disabled={onCheckAgain === undefined || checking}
      data-testid={`provider-choice-action-${row.source}`}
    >
      {PROVIDER_CHOICE_ACTION_LABELS['check-again']}
    </Button>
  );
}

export interface ProviderChoiceActionButtonProps {
  readonly source: ProviderSourceId;
  readonly action: ProviderChoiceRow<ProviderChoiceModel>['action'];
  readonly onClick: () => void;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly recommended?: boolean;
  readonly isCurrent?: boolean;
}

export function ProviderChoiceActionButton({
  source,
  action,
  onClick,
  busy = false,
  disabled = false,
  recommended = false,
  isCurrent = false,
}: ProviderChoiceActionButtonProps): JSX.Element | null {
  if (action === 'none' || action === 'ask-admin') return null;
  const reconnect = isCurrent && (action === 'connect' || action === 'set-up');
  return (
    <Button
      variant={recommended ? 'primary' : 'secondary'}
      size="sm"
      onClick={onClick}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      data-testid={`provider-choice-action-${source}`}
      {...(recommended ? { 'data-recommended': 'true' } : {})}
    >
      {reconnect
        ? PROVIDER_CHOICE_RECONNECT_LABEL
        : PROVIDER_CHOICE_ACTION_LABELS[action]}
    </Button>
  );
}
