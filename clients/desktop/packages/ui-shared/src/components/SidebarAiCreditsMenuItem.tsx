import { type JSX } from 'react';
import { CreditCard } from '../icons/AppIcons';
import { AI_CREDITS_LABEL } from './aiCreditsLabel';
import {
  AI_CREDITS_BALANCE_CHECKING_LABEL,
  AI_CREDITS_PURCHASE_LABEL,
} from './creditsPromptCopy';
import {
  MenuItem,
  MenuItemIcon,
  MenuItemTrailing,
} from '../primitives/MenuItem';

export { AI_CREDITS_LABEL } from './aiCreditsLabel';

const WHOLE_FORMAT = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 0,
});

const COMPACT_FORMAT = new Intl.NumberFormat(undefined, {
  notation: 'compact',
});

const COMPACT_THRESHOLD = 999.5;

function normalizeBalance(balanceCredits: number | null): number | null {
  if (balanceCredits === null || !Number.isFinite(balanceCredits)) {
    return null;
  }
  return Math.abs(balanceCredits) < 0.5 ? 0 : balanceCredits;
}

function formatHumanizedBalance(balance: number): string {
  return Math.abs(balance) < COMPACT_THRESHOLD
    ? WHOLE_FORMAT.format(balance)
    : COMPACT_FORMAT.format(balance);
}

export type AiCreditsBalanceTone = 'healthy' | 'low' | 'critical';

export function aiCreditsBalanceTone(
  balanceCredits: number,
): AiCreditsBalanceTone {
  if (balanceCredits > 10) return 'healthy';
  if (balanceCredits > 5) return 'low';
  return 'critical';
}

const TONE_CLASSES: Record<AiCreditsBalanceTone, string> = {
  healthy: 'bg-success-subtle fg-success-strong',
  low: 'bg-warning-subtle fg-warning-strong',
  critical: 'bg-destructive-subtle fg-destructive-strong',
};

interface AiCreditsBalancePillProps {
  balance: number;
  'data-testid': string;
}

function AiCreditsBalancePill({
  balance,
  'data-testid': dataTestId,
}: AiCreditsBalancePillProps): JSX.Element {
  const tone = aiCreditsBalanceTone(balance);
  const display = formatHumanizedBalance(balance);
  const whole = WHOLE_FORMAT.format(balance);
  return (
    <span
      className={`ml-auto inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium tabular-nums ${TONE_CLASSES[tone]}`}
      title={display === whole ? undefined : whole}
      data-tone={tone}
      data-testid={dataTestId}
    >
      {display}
    </span>
  );
}

export interface SidebarAiCreditsMenuItemProps {
  balanceCredits: number | null;
  onSelect: () => void;
  selected?: boolean;
  otherBillingSourceReady?: boolean;
  canPurchase?: boolean;
  checking?: boolean;
  'data-testid'?: string;
}

export function SidebarAiCreditsMenuItem({
  balanceCredits,
  onSelect,
  selected = false,
  otherBillingSourceReady = false,
  canPurchase = false,
  checking = false,
  'data-testid': dataTestId = 'sidebar-account-menu-item-ai-credits',
}: SidebarAiCreditsMenuItemProps): JSX.Element | null {
  const balance = normalizeBalance(balanceCredits);
  const label = AI_CREDITS_LABEL;
  const zero = balance === 0;
  const showChecking = checking && (balance === null || balance <= 0);
  if (zero && otherBillingSourceReady && !showChecking) return null;
  const offerPurchase = zero && canPurchase && !showChecking;
  return (
    <MenuItem
      onClick={onSelect}
      selected={selected}
      aria-label={
        showChecking
          ? `${label}, checking balance`
          : balance === null
            ? label
            : `${label}, ${WHOLE_FORMAT.format(balance)} available`
      }
      data-testid={dataTestId}
    >
      <MenuItemIcon>
        <CreditCard size="xl" aria-hidden="true" />
      </MenuItemIcon>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {showChecking ? (
        <MenuItemTrailing data-testid={`${dataTestId}-checking`}>
          {AI_CREDITS_BALANCE_CHECKING_LABEL}
        </MenuItemTrailing>
      ) : offerPurchase ? (
        <MenuItemTrailing data-testid={`${dataTestId}-buy`}>
          {AI_CREDITS_PURCHASE_LABEL}
        </MenuItemTrailing>
      ) : (
        balance !== null && (
          <AiCreditsBalancePill
            balance={balance}
            data-testid={`${dataTestId}-balance`}
          />
        )
      )}
    </MenuItem>
  );
}
