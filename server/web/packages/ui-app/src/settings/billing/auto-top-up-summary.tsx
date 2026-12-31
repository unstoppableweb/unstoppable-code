'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import {
  ErrorBanner,
  ProgressBar,
  SettingsRowsRow,
  Stack,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { formatMonthDay, formatUsd } from '@canopy/ui-shared/lib';
import {
  AI_CREDIT_AUTO_TOP_UP_DEFAULT_AMOUNT_USD,
  AI_CREDIT_AUTO_TOP_UP_DEFAULT_THRESHOLD_CREDITS,
} from '@canopy/protocol/settings/auto-top-up-defaults';
import type { SettingsPaymentOwner } from '@canopy/protocol/billing';
import type {
  CreditsAutoTopUpSettings,
  CreditsSummary,
} from '@canopy/protocol/settings/billing';
import { BillingTogglePanel } from './billing-toggle-panel';
import { useBillingSettingsSlots } from './billing-settings-slots';
import { PaymentAreaCta, usePaymentAreaMode } from './PaymentArea';

export function autoTopUpToggleSentence(
  brandName: string,
  orgVariant: boolean,
): string {
  return orgVariant
    ? `Automatically buy credits to keep your team using ${brandName} when you run low.`
    : `Automatically buy credits to keep using ${brandName} when you run low.`;
}

export function autoTopUpEffectiveTuning(settings: CreditsAutoTopUpSettings): {
  amountUsd: number;
  thresholdCredits: number;
} {
  return {
    amountUsd: settings.amountUsd ?? AI_CREDIT_AUTO_TOP_UP_DEFAULT_AMOUNT_USD,
    thresholdCredits:
      settings.thresholdCredits ??
      AI_CREDIT_AUTO_TOP_UP_DEFAULT_THRESHOLD_CREDITS,
  };
}

export interface AutoTopUpSettingsDetailsProps {
  readonly settings: CreditsAutoTopUpSettings;
  readonly monthlySpentUsd: number;
  readonly monthlyResetAt: string;
  readonly testIdPrefix?: string;
  readonly action?: ReactNode;
}

export function AutoTopUpSettingsDetails({
  settings,
  monthlySpentUsd,
  monthlyResetAt,
  testIdPrefix = '',
  action,
}: AutoTopUpSettingsDetailsProps): JSX.Element {
  const tid = (suffix: string): string => `${testIdPrefix}${suffix}`;
  const cap = settings.maxMonthlyUsd;
  const { amountUsd, thresholdCredits } = autoTopUpEffectiveTuning(settings);
  const pct =
    cap !== null && cap > 0
      ? Math.min(100, Math.round((monthlySpentUsd / cap) * 100))
      : 0;

  return (
    <div className="flex flex-col gap-4 pt-4">
      <Stack gap="tight" data-testid={tid('credits-auto-top-up-meter')}>
        <div className="flex items-center justify-between text-xs fg-secondary">
          <span>
            {formatUsd(monthlySpentUsd)} spent
            <span className="px-1">·</span>
            Resets {monthlyResetAt}
          </span>
          {cap !== null ? (
            <span>{pct}% used</span>
          ) : (
            <span>No monthly limit</span>
          )}
        </div>
        {cap !== null ? (
          <ProgressBar
            value={pct}
            label="Month-to-date auto top-up spend"
            hideLabel
          />
        ) : null}
      </Stack>

      <div className="flex items-center justify-between gap-3">
        <p
          className="min-w-0 text-s fg-secondary"
          data-testid={tid('credits-auto-top-up-summary')}
        >
          Buys{' '}
          <span className="font-medium fg-primary">{formatUsd(amountUsd)}</span>{' '}
          when your balance drops below{' '}
          <span className="font-medium fg-primary">
            {thresholdCredits} credits
          </span>
          {cap !== null ? (
            <>
              , up to{' '}
              <span className="font-medium fg-primary">{formatUsd(cap)}</span>
              /month.
            </>
          ) : (
            ', with no monthly limit.'
          )}
        </p>
        {action ?? null}
      </div>
    </div>
  );
}

type AutoTopUpLayout = 'panel' | 'row';

const AutoTopUpLayoutContext = createContext<AutoTopUpLayout>('panel');

export function AutoTopUpRowLayout({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <AutoTopUpLayoutContext.Provider value="row">
      {children}
    </AutoTopUpLayoutContext.Provider>
  );
}

function autoTopUpSummarySentence(settings: CreditsAutoTopUpSettings): string {
  const { amountUsd, thresholdCredits } = autoTopUpEffectiveTuning(settings);
  const cap = settings.maxMonthlyUsd;
  return `Buys ${formatUsd(amountUsd)} when your balance drops below ${thresholdCredits} credits${
    cap !== null
      ? `, up to ${formatUsd(cap)}/month.`
      : ', with no monthly limit.'
  }`;
}

export interface AutoTopUpToggle {
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly error: string | null;
}

export interface AutoTopUpSummaryProps {
  readonly settings: CreditsAutoTopUpSettings;
  readonly monthlySpentUsd: number;
  readonly monthlyResetAt: string;
  readonly brandName: string;
  readonly orgVariant?: boolean;
  readonly testIdPrefix?: string;
  readonly action?: ReactNode;
  readonly toggle?: AutoTopUpToggle;
  readonly learnMoreHref?: string;
  readonly children?: ReactNode;
}

export function AutoTopUpSummary({
  settings,
  monthlySpentUsd,
  monthlyResetAt,
  brandName,
  orgVariant = false,
  testIdPrefix = '',
  action,
  toggle,
  learnMoreHref,
  children,
}: AutoTopUpSummaryProps): JSX.Element {
  const layout = useContext(AutoTopUpLayoutContext);
  const tid = (suffix: string): string => `${testIdPrefix}${suffix}`;
  if (layout === 'row') {
    return (
      <AutoTopUpRow
        settings={settings}
        monthlySpentUsd={monthlySpentUsd}
        monthlyResetAt={monthlyResetAt}
        tid={tid}
        action={action}
        toggle={toggle}
      >
        {children}
      </AutoTopUpRow>
    );
  }
  return (
    <BillingTogglePanel
      testId={tid('credits-auto-top-up')}
      toggleTestId={tid('credits-auto-top-up-toggle')}
      title="Automatic top-up"
      description={autoTopUpToggleSentence(brandName, orgVariant)}
      learnMoreHref={learnMoreHref}
      checked={settings.enabled}
      ariaLabel="Toggle automatic credit top-up"
      disabled={toggle?.disabled ?? true}
      onToggle={toggle?.onToggle ?? (() => undefined)}
      error={toggle?.error ?? null}
    >
      {settings.enabled ? (
        <AutoTopUpSettingsDetails
          settings={settings}
          monthlySpentUsd={monthlySpentUsd}
          monthlyResetAt={monthlyResetAt}
          testIdPrefix={testIdPrefix}
          action={action}
        />
      ) : action ? (
        <div className="pt-4 flex justify-end">{action}</div>
      ) : null}
      {children}
    </BillingTogglePanel>
  );
}

function AutoTopUpRow({
  settings,
  monthlySpentUsd,
  monthlyResetAt,
  tid,
  action,
  toggle,
  children,
}: {
  readonly settings: CreditsAutoTopUpSettings;
  readonly monthlySpentUsd: number;
  readonly monthlyResetAt: string;
  readonly tid: (suffix: string) => string;
  readonly action?: ReactNode;
  readonly toggle?: AutoTopUpToggle;
  readonly children?: ReactNode;
}): JSX.Element {
  const cap = settings.maxMonthlyUsd;
  return (
    <SettingsRowsRow
      label="Automatic top-up"
      description={
        settings.enabled ? (
          <span data-testid={tid('credits-auto-top-up-summary')}>
            {autoTopUpSummarySentence(settings)}
          </span>
        ) : (
          'Buy more credits when the balance runs low.'
        )
      }
      dataTestId={tid('credits-auto-top-up')}
      control={
        <>
          {toggle === undefined || settings.enabled ? action : null}
          {toggle !== undefined ? (
            <ToggleSwitch
              checked={settings.enabled}
              label="Toggle automatic credit top-up"
              disabled={toggle.disabled}
              onChange={() => toggle.onToggle()}
              dataTestId={tid('credits-auto-top-up-toggle')}
            />
          ) : null}
        </>
      }
    >
      {settings.enabled ? (
        <p
          className="text-xs fg-secondary"
          data-testid={tid('credits-auto-top-up-meter')}
        >
          {cap !== null
            ? `${formatUsd(monthlySpentUsd)} of ${formatUsd(cap)} spent this month. Resets ${monthlyResetAt}.`
            : `${formatUsd(monthlySpentUsd)} spent this month. Resets ${monthlyResetAt}.`}
        </p>
      ) : null}
      {toggle?.error ? (
        <ErrorBanner
          errorSource="billing-toggle-panel"
          className=""
          error={toggle.error}
        />
      ) : null}
      {children}
    </SettingsRowsRow>
  );
}

export interface WalletAutoTopUpProps {
  readonly owner: SettingsPaymentOwner;
  readonly summary: CreditsSummary;
  readonly canManage: boolean;
  readonly onSaved: () => Promise<void>;
  readonly brandName: string;
  readonly orgVariant?: boolean;
  readonly testIdPrefix?: '' | 'team-';
  readonly openAdjustRequestId: string | null;
  readonly manageLabel?: string;
}

export function WalletAutoTopUp({
  owner,
  summary,
  canManage,
  onSaved,
  brandName,
  orgVariant,
  testIdPrefix,
  openAdjustRequestId,
  manageLabel,
}: WalletAutoTopUpProps): JSX.Element | null {
  const slots = useBillingSettingsSlots();
  const handoff = usePaymentAreaMode().kind === 'handoff';
  const monthlyResetAt = formatMonthDay(summary.monthlyResetAt, {
    timeZone: 'UTC',
  });
  if (slots !== null) {
    return (
      <slots.AutoTopUpControls
        owner={owner}
        settings={summary.autoTopUp}
        monthlySpentUsd={summary.monthlySpentUsd}
        monthlyResetAt={monthlyResetAt}
        canManage={canManage}
        onSaved={onSaved}
        brandName={brandName}
        orgVariant={orgVariant}
        testIdPrefix={testIdPrefix}
        openAdjustRequestId={openAdjustRequestId}
      />
    );
  }
  if (!handoff) return null;
  return (
    <AutoTopUpSummary
      settings={summary.autoTopUp}
      monthlySpentUsd={summary.monthlySpentUsd}
      monthlyResetAt={monthlyResetAt}
      brandName={brandName}
      orgVariant={orgVariant}
      testIdPrefix={testIdPrefix}
      action={
        canManage ? (
          <PaymentAreaCta
            action="auto-top-up"
            label={manageLabel}
            testId={`${testIdPrefix ?? ''}billing-manage-auto-top-up`}
          />
        ) : null
      }
    />
  );
}
