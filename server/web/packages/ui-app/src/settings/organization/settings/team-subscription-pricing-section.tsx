'use client';
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_GROUP_CLASS,
  SETTINGS_CARD_SUBTITLE_CLASS,
} from '@canopy/ui-shared/components/settings/SettingsCard';
import { useCallback, useEffect, useState, type JSX } from 'react';
import {
  DelayedLoadingPlaceholder,
  EmptyState,
  ErrorBanner,
  Heading,
} from '@canopy/ui-shared/components';
import type { SubscriptionPlanPricingRow } from '@canopy/protocol/telemetry';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { OrganizationDetail } from '@canopy/protocol/settings/organization';
import { useSettingsClient } from '../../host';
import { useSettingsErrorCopy, useSettingsLoadFailure } from '../../errors';
import {
  getSubscriptionPlanPricing,
  setSubscriptionPlanPriceOverride,
} from '../team-api';
import { USAGE_KNOWN_LOAD_ERRORS } from '../statistics/usage-error-copy';

import type { SettingsFailure } from '../../errors';
import {
  PLAN_PRICING_SUBTITLE,
  PLAN_PRICING_TITLE,
  PlanPricingSkeleton,
  PlanRowView,
} from './team-subscription-pricing-skeleton';

const PRICING_ERROR_SCOPE = 'settings.organization.plan-pricing';

interface TeamSubscriptionPricingSectionProps {
  detail: OrganizationDetail;
}

export function TeamSubscriptionPricingSection({
  detail,
}: TeamSubscriptionPricingSectionProps): JSX.Element | null {
  const client = useSettingsClient();
  const loadErrorCopy = useSettingsLoadFailure(PRICING_ERROR_SCOPE);
  const orgId = detail.id;
  const [plans, setPlans] = useState<SubscriptionPlanPricingRow[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);

  const applyResponse = useCallback(
    (response: { plans: SubscriptionPlanPricingRow[]; canEdit: boolean }) => {
      setPlans(response.plans);
      setCanEdit(response.canEdit);
    },
    [],
  );

  const loadPricing = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    setError(null);
    try {
      applyResponse(await getSubscriptionPlanPricing(client, orgId));
    } catch (err: unknown) {
      setLoadError(loadErrorCopy(err, USAGE_KNOWN_LOAD_ERRORS));
    } finally {
      setLoading(false);
    }
  }, [client, orgId, applyResponse, loadErrorCopy]);

  useEffect(() => {
    void loadPricing();
  }, [loadPricing]);

  if (!detail.canViewUsageStats) {
    return null;
  }

  return (
    <section
      className={SETTINGS_CARD_CLASS}
      data-testid="team-subscription-pricing-section"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <Heading level={2} variant="section">
          {PLAN_PRICING_TITLE}
        </Heading>
        <p className={SETTINGS_CARD_SUBTITLE_CLASS}>{PLAN_PRICING_SUBTITLE}</p>
      </div>
      <div className={SETTINGS_CARD_GROUP_CLASS}>
        <div className="pt-3 empty:hidden">
          <ErrorBanner
            errorSource="team-subscription-pricing-section-load"
            className=""
            error={loadError?.copy}
            details={loadError?.details}
            onRetry={() => void loadPricing()}
          />
        </div>
        <div className="pt-3 empty:hidden">
          <ErrorBanner
            errorSource="team-subscription-pricing-section"
            className=""
            error={error?.copy}
            details={error?.details}
          />
        </div>

        {loading ? (
          <DelayedLoadingPlaceholder>
            <PlanPricingSkeleton />
          </DelayedLoadingPlaceholder>
        ) : loadError ? null : plans.length === 0 ? (
          <EmptyState
            testId="subscription-pricing-empty"
            title="No AI provider plans observed yet"
            subtitle="Plans appear here once your team drives agent work through an AI provider plan."
          />
        ) : (
          <ul className="flex flex-col">
            {plans.map((plan) => (
              <PlanRow
                key={plan.planKey}
                client={client}
                orgId={orgId}
                plan={plan}
                canEdit={canEdit}
                onSaved={applyResponse}
                onError={setError}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

interface PlanRowProps {
  client: AccountOrganizationSettingsClient;
  orgId: string;
  plan: SubscriptionPlanPricingRow;
  canEdit: boolean;
  onSaved: (response: {
    plans: SubscriptionPlanPricingRow[];
    canEdit: boolean;
  }) => void;
  onError: (failure: SettingsFailure | null) => void;
}

function PlanRow({
  client,
  orgId,
  plan,
  canEdit,
  onSaved,
  onError,
}: PlanRowProps): JSX.Element {
  const [draft, setDraft] = useState<string>(
    plan.overrideMonthlyUsd === null ? '' : String(plan.overrideMonthlyUsd),
  );
  const [saving, setSaving] = useState(false);
  const errorCopy = useSettingsErrorCopy(PRICING_ERROR_SCOPE);

  const commit = async (monthlyPriceUsd: number | null): Promise<void> => {
    try {
      setSaving(true);
      onError(null);
      const response = await setSubscriptionPlanPriceOverride(
        client,
        orgId,
        plan.planKey,
        monthlyPriceUsd,
      );
      onSaved(response);
    } catch (err: unknown) {
      onError(errorCopy.actionFailure(err, { action: 'save the plan price' }));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = (): void => {
    const trimmed = draft.trim();
    if (trimmed === '') {
      void commit(null);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      onError({ copy: 'Enter a valid non-negative monthly price.' });
      return;
    }
    void commit(parsed);
  };

  const handleClear = (): void => {
    setDraft('');
    void commit(null);
  };

  return (
    <PlanRowView
      plan={plan}
      draft={draft}
      canEdit={canEdit}
      saving={saving}
      onDraftChange={setDraft}
      onSave={handleSave}
      onClear={handleClear}
    />
  );
}
