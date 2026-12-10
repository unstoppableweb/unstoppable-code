'use client';

import type { JSX } from 'react';
import {
  Button,
  Heading,
  Skeleton,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_ROW_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import type { SubscriptionPlanPricingRow } from '@canopy/protocol/telemetry';
import { formatUsd } from '../statistics/format';
import { formatProviderLabel } from '../statistics/run-display';

/**
 * The plan pricing card's row and loading state, light so the organization
 * Settings route skeleton can draw them before the page's sections load.
 */

export const PLAN_PRICING_TITLE = 'AI provider plan pricing';
export const PLAN_PRICING_SUBTITLE =
  'Monthly prices for your AI provider plans, used in Statistics estimates.';

export interface PlanRowViewProps {
  readonly plan: SubscriptionPlanPricingRow;
  /** The override being typed. */
  readonly draft: string;
  readonly canEdit: boolean;
  readonly saving: boolean;
  readonly onDraftChange: (draft: string) => void;
  readonly onSave: () => void;
  readonly onClear: () => void;
}

/** One plan: what it is, its prices, and its override field. */
export function PlanRowView({
  plan,
  draft,
  canEdit,
  saving,
  onDraftChange,
  onSave,
  onClear,
}: PlanRowViewProps): JSX.Element {
  const effectiveLabel =
    plan.effectiveMonthlyUsd === null
      ? 'Unpriced'
      : formatUsd(plan.effectiveMonthlyUsd);
  const defaultLabel =
    plan.defaultMonthlyUsd === null
      ? 'No default'
      : `${formatUsd(plan.defaultMonthlyUsd)}/mo default`;

  return (
    <li
      className={`${SETTINGS_CARD_ROW_CLASS} flex-wrap`}
      data-testid={`subscription-plan-row-${plan.planKey}`}
    >
      <div className="min-w-0">
        <p className="text-s font-medium fg-primary">
          {plan.label}{' '}
          <span className="text-xs font-normal fg-secondary">
            {formatProviderLabel(plan.provider)}
          </span>
        </p>
        <p className="text-xs fg-secondary">
          {plan.accountCount} account{plan.accountCount === 1 ? '' : 's'} ·{' '}
          {defaultLabel} · effective {effectiveLabel}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <div className="w-28">
          <TextInput
            density="settings"
            leading="$"
            type="number"
            min={0}
            step="0.01"
            inputMode="decimal"
            value={draft}
            disabled={!canEdit || saving}
            aria-label={`Monthly price override for ${plan.label}`}
            data-testid={`subscription-plan-price-input-${plan.planKey}`}
            placeholder={
              plan.defaultMonthlyUsd === null
                ? '0.00'
                : plan.defaultMonthlyUsd.toFixed(2)
            }
            onChange={(event) => onDraftChange(event.target.value)}
          />
        </div>
        {canEdit ? (
          <>
            <Button
              variant="secondary"
              size="compact"
              disabled={saving}
              data-testid={`subscription-plan-price-save-${plan.planKey}`}
              onClick={onSave}
            >
              Save
            </Button>
            {plan.overrideMonthlyUsd !== null ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={saving}
                data-testid={`subscription-plan-price-clear-${plan.planKey}`}
                onClick={onClear}
              >
                Clear
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
    </li>
  );
}

const noop = (): void => undefined;

/** Sample plans for the loading state: plain, of the loaded shape. */
const SAMPLE_PLANS: readonly SubscriptionPlanPricingRow[] = [
  {
    planKey: 'sample-plan-1',
    provider: 'claude',
    label: 'Sample plan',
    rawPlanTypes: [],
    accountCount: 2,
    defaultMonthlyUsd: 100,
    overrideMonthlyUsd: null,
    effectiveMonthlyUsd: 100,
  },
  {
    planKey: 'sample-plan-2',
    provider: 'codex',
    label: 'Another plan',
    rawPlanTypes: [],
    accountCount: 1,
    defaultMonthlyUsd: 20,
    overrideMonthlyUsd: null,
    effectiveMonthlyUsd: 20,
  },
];

/** The plans while they load: the real rows with sample plans. */
export function PlanPricingSkeleton(): JSX.Element {
  return (
    <Skeleton
      loading
      label="Loading plan pricing"
      testId="settings-skeleton-form"
      className="w-full"
    >
      <ul className="flex flex-col">
        {SAMPLE_PLANS.map((plan) => (
          <PlanRowView
            key={plan.planKey}
            plan={plan}
            draft=""
            canEdit={false}
            saving={false}
            onDraftChange={noop}
            onSave={noop}
            onClear={noop}
          />
        ))}
      </ul>
    </Skeleton>
  );
}

/** The whole card before the page loads. */
export function PlanPricingCardSkeleton(): JSX.Element {
  return (
    <section className={SETTINGS_CARD_CLASS}>
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          {PLAN_PRICING_TITLE}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>{PLAN_PRICING_SUBTITLE}</p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <PlanPricingSkeleton />
      </div>
    </section>
  );
}
