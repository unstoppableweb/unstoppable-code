'use client';

import type { JSX, ReactNode } from 'react';
import {
  resolveCreditsPrompt,
  type CreditsPromptOwner,
} from '@canopy/app-state/billing/credits';
import type { CreditsSummary } from '@canopy/protocol/settings/billing';
import {
  AI_CREDITS_LABEL,
  Button,
  EmptyState,
  SidebarAiCreditsMenuItem,
  UsageRow,
} from '@canopy/ui-shared/components';
import { formatCredits } from '@canopy/ui-shared/lib';
import {
  CreditsUsedThisPeriod,
  creditsUsedThisPeriodLabel,
} from '../settings/billing/credits-used-this-period';
import { BalanceSettingsRowLayout } from '../settings/billing/balance-settings-row-layout';
import { useCreditsPurchase } from './CreditsPurchaseProvider';

export interface BalanceSurfaceMenuRowProps {
  readonly density: 'row';
  readonly frame?: 'menu';
  readonly balanceCredits: number | null;
  readonly onSelect: () => void;
  readonly selected?: boolean;
  readonly otherBillingSourceReady?: boolean;
  readonly canPurchase?: boolean;
  readonly checking?: boolean;
  readonly 'data-testid'?: string;
}

export interface BalanceSurfaceListRowProps {
  readonly density: 'row';
  readonly frame: 'list';
  readonly detail: ReactNode;
  readonly onManage: (() => void) | null;
  readonly manageTestId?: string;
}

export interface BalanceSurfaceSettingsRowProps {
  readonly density: 'row';
  readonly frame: 'settings';
  readonly summary: CreditsSummary | null;
  readonly owner: BalanceSurfaceOwner;
  readonly purchase: ReactNode;
  readonly history?: ReactNode;
  readonly pending?: ReactNode;
  readonly testId?: string;
  readonly children?: ReactNode;
}

export type BalanceSurfaceOwner =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly canFund: boolean };

export interface BalanceSurfaceEmpty {
  readonly title: string;
  readonly subtitle: string;
}

export interface BalanceSurfaceCardProps {
  readonly density: 'card';
  readonly summary: CreditsSummary;
  readonly owner: BalanceSurfaceOwner;
  readonly purchase: ReactNode;
  readonly testIdPrefix: '' | 'team-';
  readonly empty?: BalanceSurfaceEmpty;
  readonly autoTopUp?: ReactNode;
  readonly children?: ReactNode;
}

export type BalanceSurfaceProps =
  | BalanceSurfaceMenuRowProps
  | BalanceSurfaceListRowProps
  | BalanceSurfaceSettingsRowProps
  | BalanceSurfaceCardProps;

export function BalanceSurface(props: BalanceSurfaceProps): JSX.Element | null {
  switch (props.density) {
    case 'card':
      return <BalanceCard {...props} />;
    case 'row':
      if (props.frame === 'settings') return <BalanceSettingsRow {...props} />;
      return props.frame === 'list' ? (
        <BalanceListRow {...props} />
      ) : (
        <SidebarAiCreditsMenuItem
          balanceCredits={props.balanceCredits}
          onSelect={props.onSelect}
          selected={props.selected}
          otherBillingSourceReady={props.otherBillingSourceReady}
          canPurchase={props.canPurchase}
          checking={props.checking}
          data-testid={props['data-testid']}
        />
      );
  }
}

function BalanceListRow({
  detail,
  onManage,
  manageTestId,
}: BalanceSurfaceListRowProps): JSX.Element {
  return (
    <UsageRow
      title={AI_CREDITS_LABEL}
      detail={detail}
      trailing={
        onManage ? (
          <Button
            variant="secondary"
            size="compact"
            onClick={onManage}
            data-testid={manageTestId}
          >
            Manage
          </Button>
        ) : null
      }
    />
  );
}

function BalanceSettingsRow({
  summary,
  owner,
  purchase,
  history,
  pending,
  testId,
  children,
}: BalanceSurfaceSettingsRowProps): JSX.Element {
  const canBuy = useCanBuy(owner);
  if (summary === null) {
    return (
      <div className="flex flex-col gap-3 pb-2" data-testid={testId}>
        <span className="text-caption fg-secondary">
          {pending ?? 'Your balance, and what you used in the last 30 days.'}
        </span>
        {children}
      </div>
    );
  }
  return (
    <BalanceSettingsRowLayout
      summary={summary}
      usedLabel={creditsUsedThisPeriodLabel(summary)}
      actions={
        <>
          {history}
          {canBuy ? purchase : null}
        </>
      }
      testId={testId}
    >
      {children}
    </BalanceSettingsRowLayout>
  );
}

function promptOwner(owner: BalanceSurfaceOwner): CreditsPromptOwner {
  return owner.kind === 'personal'
    ? owner
    : { kind: 'organization', canFund: owner.canFund, creditPool: true };
}

function useCanBuy(owner: BalanceSurfaceOwner): boolean {
  const { mode } = useCreditsPurchase(null);
  const prompt = resolveCreditsPrompt({
    billingEnabled: true,
    viewer: 'signed-in',
    owner: promptOwner(owner),
    condition: 'top_up',
    purchaseMode: mode === 'inline' ? 'inline' : 'handoff',
    pending: false,
  });
  return prompt.primary === 'buy';
}

function BalanceCard({
  summary,
  owner,
  purchase,
  testIdPrefix,
  empty,
  autoTopUp,
  children,
}: BalanceSurfaceCardProps): JSX.Element {
  const action = useCanBuy(owner) ? purchase : null;
  if (empty !== undefined) {
    return (
      <EmptyState
        title={empty.title}
        subtitle={empty.subtitle}
        action={action ?? undefined}
      />
    );
  }
  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-lg font-medium fg-primary">
            {`${formatCredits(summary.balanceCredits)} credits`}
          </p>
        </div>
        {action}
      </div>

      <CreditsUsedThisPeriod
        summary={summary}
        testId={`${testIdPrefix}billing-ai-credits-used`}
      />

      {autoTopUp}

      {children}
    </>
  );
}
