'use client';

import { reportWebAppError } from '@/lib/web-app-error';
import { useId, useState, type JSX } from 'react';
import {
  Button,
  FormField,
  DialogModal,
  TextInput,
} from '@canopy/ui-shared/components';
import { formatUsd } from '@canopy/ui-shared/lib';
import {
  AutoTopUpSummary,
  autoTopUpEffectiveTuning,
} from '@canopy/ui-app/settings/billing/auto-top-up-summary';
import { useTopUpFeePercent } from '@/components/top-up-fee-provider';
import {
  AI_CREDIT_AUTO_TOP_UP_DEFAULT_MONTHLY_CAP_USD,
  AI_CREDIT_AUTO_TOP_UP_DEFAULT_ORG_MONTHLY_CAP_USD,
} from '@canopy/protocol/settings/auto-top-up-defaults';
import {
  AI_CREDIT_TOP_UP_MAX_USD,
  AI_CREDIT_TOP_UP_MIN_USD,
} from '@/lib/billing/catalog';
import type {
  AutoTopUpSettingsInput,
  CreditsAutoTopUpSettings,
} from '@/lib/billing-api-contracts';

/**
 * The web editor for the shared automatic top-up panel (`AutoTopUpSummary`),
 * modeled on the "Usage credits" surface (CAN-1040 / T17). Rendered by both
 * the account wallet card and the org credit-pool card so the interaction is
 * identical:
 *
 * - a master on/off toggle,
 * - a month-to-date auto-spend meter (spent / reset date / % of cap used), and
 * - an "Adjust" modal that edits all three tuning fields together:
 *   - amount per top-up (`amountUsd`, in dollars),
 *   - low-balance trigger (`thresholdCredits`, in credits), and
 *   - monthly spend limit (`maxMonthlyUsd`, in dollars, with "Set to unlimited").
 *
 * The current values are also surfaced as read-only summary lines on the card
 * so they are visible without opening the modal. They default from catalog
 * constants on first enable; `preservedTuning()` only carries the stored amount
 * and threshold across the master-toggle path (which never opens the modal).
 */
export interface AutoTopUpControlsProps {
  settings: CreditsAutoTopUpSettings;
  /** Month-to-date auto-top-up spend, for the meter. */
  monthlySpentUsd: number;
  /** Human-readable reset label (start of next month, e.g. "Aug 1"). */
  monthlyResetAt: string;
  /** Whether the viewer may change settings (personal: always; org: OWNER). */
  canManage: boolean;
  /** Persist the settings and refresh; rejects on failure. */
  save: (input: AutoTopUpSettingsInput) => Promise<void>;
  /** Brand display name woven into the master-toggle copy. */
  brandName: string;
  /** When true, use team-oriented copy ("keep your team using {brand}"). */
  orgVariant?: boolean;
  /** Optional "Learn more" destination. */
  learnMoreHref?: string;
  /** Prefix for test ids — `''` (account) or `'team-'` (org). */
  testIdPrefix?: string;
  /**
   * Opens the "Adjust" modal on arrival (a desktop "Manage automatic top-up"
   * handoff), once per request id, for a viewer who may manage the settings.
   * Opening saves nothing: the modal keeps its explicit save buttons.
   */
  openAdjustRequestId?: string | null;
}

const SAVE_ERROR = 'Unable to update auto top-up.';

/** Count the decimal places of a finite number, mirroring the server's
 * 2-decimal (`Prisma.Decimal.decimalPlaces()`) guard on the client. Handles
 * scientific-notation stringification (e.g. `String(1e-7) === '1e-7'`), which a
 * naive `indexOf('.')` would miss and undercount to 0 — letting a value the
 * server would 400 slip past client validation. */
function decimalPlaces(value: number): number {
  if (Number.isInteger(value)) return 0;
  const str = String(value);
  const eIndex = str.search(/e/i);
  if (eIndex === -1) {
    const dot = str.indexOf('.');
    return dot === -1 ? 0 : str.length - dot - 1;
  }
  // Exponential form, e.g. "1.23e-7": places = mantissa decimals minus the
  // (signed) exponent, floored at 0. A negative exponent adds decimal places.
  const mantissa = str.slice(0, eIndex);
  const exponent = Number(str.slice(eIndex + 1));
  const dot = mantissa.indexOf('.');
  const mantissaDecimals = dot === -1 ? 0 : mantissa.length - dot - 1;
  return Math.max(0, mantissaDecimals - exponent);
}

/**
 * Build the tuning fields preserved when the master toggle flips (which never
 * opens the modal): keep the current per-refill amount / threshold, defaulting
 * them from catalog constants on first enable so the engine has what it needs.
 */
function preservedTuning(settings: CreditsAutoTopUpSettings): {
  amountUsd: number;
  thresholdCredits: number;
} {
  return autoTopUpEffectiveTuning(settings);
}

export function AutoTopUpControls({
  settings,
  monthlySpentUsd,
  monthlyResetAt,
  canManage,
  save,
  brandName,
  orgVariant = false,
  learnMoreHref,
  testIdPrefix = '',
  openAdjustRequestId = null,
}: AutoTopUpControlsProps): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [limitModalOpen, setLimitModalOpen] = useState(false);
  const [handledAdjustRequestId, setHandledAdjustRequestId] = useState<
    string | null
  >(null);
  const feePercent = useTopUpFeePercent();

  // A new adjust request opens the modal once ("adjusting state on prop
  // change", no effect). A viewer who cannot manage the settings never gets
  // the editor, exactly as they never get the "Adjust" button.
  if (
    canManage &&
    openAdjustRequestId !== null &&
    openAdjustRequestId !== handledAdjustRequestId
  ) {
    setHandledAdjustRequestId(openAdjustRequestId);
    setLimitModalOpen(true);
  }

  const tid = (suffix: string): string => `${testIdPrefix}${suffix}`;

  const runSave = async (input: AutoTopUpSettingsInput): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await save(input);
    } catch (error) {
      setError(SAVE_ERROR);
      reportWebAppError(error, { surface: 'window' });
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = (): void => {
    const enabling = !settings.enabled;
    // Arm a sane monthly cap the first time auto-top-up is enabled (org pools get
    // a higher default) rather than defaulting to unlimited; preserve whatever is
    // already stored otherwise. The user can raise or clear it via "Adjust limit".
    const defaultCap = orgVariant
      ? AI_CREDIT_AUTO_TOP_UP_DEFAULT_ORG_MONTHLY_CAP_USD
      : AI_CREDIT_AUTO_TOP_UP_DEFAULT_MONTHLY_CAP_USD;
    const tuning = preservedTuning(settings);
    // A non-null monthly cap must be >= the per-refill amount or the server
    // rejects the PUT. When arming the default cap on (re-)enable, never let it
    // fall below a preserved amount that the user raised above the default —
    // otherwise re-enabling would send `maxMonthlyUsd < amountUsd` and 400.
    const armedCap = Math.max(defaultCap, tuning.amountUsd);
    void runSave({
      enabled: enabling,
      ...tuning,
      maxMonthlyUsd:
        enabling && settings.maxMonthlyUsd == null
          ? armedCap
          : settings.maxMonthlyUsd,
    });
  };

  const handleSaveSettings = (input: {
    amountUsd: number;
    thresholdCredits: number;
    maxMonthlyUsd: number | null;
  }): void => {
    setLimitModalOpen(false);
    void runSave({ enabled: true, ...input });
  };

  const cap = settings.maxMonthlyUsd;
  const { amountUsd, thresholdCredits } = autoTopUpEffectiveTuning(settings);

  return (
    <AutoTopUpSummary
      settings={settings}
      monthlySpentUsd={monthlySpentUsd}
      monthlyResetAt={monthlyResetAt}
      brandName={brandName}
      orgVariant={orgVariant}
      testIdPrefix={testIdPrefix}
      learnMoreHref={learnMoreHref}
      toggle={{
        disabled: !canManage || busy,
        onToggle: handleToggle,
        error,
      }}
      // Adjust edits a running top-up; the switch turns it on.
      action={
        settings.enabled && canManage ? (
          <Button
            size="compact"
            variant="secondary"
            disabled={busy}
            onClick={() => setLimitModalOpen(true)}
            data-testid={tid('credits-adjust-limit')}
          >
            Adjust
          </Button>
        ) : null
      }
    >
      {limitModalOpen ? (
        <AdjustLimitDialog
          currentCap={cap}
          feePercent={feePercent}
          currentAmountUsd={amountUsd}
          currentThresholdCredits={thresholdCredits}
          busy={busy}
          testId={tid('credits-set-limit-modal')}
          amountTestId={tid('credits-set-limit-amount')}
          thresholdTestId={tid('credits-set-limit-threshold')}
          maxTestId={tid('credits-set-limit-max')}
          setUnlimitedTestId={tid('credits-set-unlimited')}
          saveTestId={tid('credits-set-limit-save')}
          onClose={() => setLimitModalOpen(false)}
          onSave={handleSaveSettings}
        />
      ) : null}
    </AutoTopUpSummary>
  );
}

interface AdjustLimitDialogProps {
  currentCap: number | null;
  /** Effective service fee percent, from `useTopUpFeePercent()`. */
  feePercent: number;
  currentAmountUsd: number;
  currentThresholdCredits: number;
  busy: boolean;
  testId: string;
  amountTestId: string;
  thresholdTestId: string;
  maxTestId: string;
  setUnlimitedTestId: string;
  saveTestId: string;
  onClose: () => void;
  onSave: (input: {
    amountUsd: number;
    thresholdCredits: number;
    maxMonthlyUsd: number | null;
  }) => void;
}

function AdjustLimitDialog({
  currentCap,
  feePercent,
  currentAmountUsd,
  currentThresholdCredits,
  busy,
  testId,
  amountTestId,
  thresholdTestId,
  maxTestId,
  setUnlimitedTestId,
  saveTestId,
  onClose,
  onSave,
}: AdjustLimitDialogProps): JSX.Element {
  const [amount, setAmount] = useState(String(currentAmountUsd));
  const [threshold, setThreshold] = useState(String(currentThresholdCredits));
  const [cap, setCap] = useState(currentCap !== null ? String(currentCap) : '');
  const amountId = useId();
  const thresholdId = useId();
  const capId = useId();

  // Client-side mirror of the server validation so we never submit a request
  // that would 400 (see top-up-service.ts / auto-top-up-service.ts).
  const amountParsed = Number.parseFloat(amount);
  const amountValid =
    Number.isFinite(amountParsed) &&
    amountParsed > 0 &&
    decimalPlaces(amountParsed) <= 2 &&
    amountParsed >= AI_CREDIT_TOP_UP_MIN_USD &&
    amountParsed <= AI_CREDIT_TOP_UP_MAX_USD;

  const thresholdParsed = Number.parseFloat(threshold);
  const thresholdValid =
    Number.isFinite(thresholdParsed) &&
    thresholdParsed >= 0 &&
    decimalPlaces(thresholdParsed) <= 2;

  const capParsed = Number.parseFloat(cap);
  const capValid =
    Number.isFinite(capParsed) &&
    capParsed > 0 &&
    decimalPlaces(capParsed) <= 2;
  const capBelowAmount = capValid && amountValid && capParsed < amountParsed;

  const tuningValid = amountValid && thresholdValid;

  return (
    <DialogModal
      title="Automatic top-up settings"
      subtitle="Choose how much to buy, when to buy it, and the monthly spend cap."
      maxWidth="sm"
      dataTestId={testId}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <FormField
          label="Amount per top-up"
          id={amountId}
          error={
            amountValid ? null : (
              <>
                Enter an amount between {formatUsd(AI_CREDIT_TOP_UP_MIN_USD)}{' '}
                and {formatUsd(AI_CREDIT_TOP_UP_MAX_USD)}.
              </>
            )
          }
        >
          <TextInput
            id={amountId}
            density="settings"
            leading="$"
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-invalid={amountValid ? undefined : true}
            aria-describedby={amountValid ? undefined : `${amountId}-error`}
            data-testid={amountTestId}
          />
        </FormField>

        <FormField
          label="Low-balance trigger (credits)"
          id={thresholdId}
          error={thresholdValid ? null : 'Enter a credit balance of 0 or more.'}
        >
          <TextInput
            id={thresholdId}
            density="settings"
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={threshold}
            onChange={(e) => setThreshold(e.target.value)}
            aria-invalid={thresholdValid ? undefined : true}
            aria-describedby={
              thresholdValid ? undefined : `${thresholdId}-error`
            }
            data-testid={thresholdTestId}
          />
        </FormField>

        <FormField
          label="Monthly spend limit"
          id={capId}
          error={
            capBelowAmount
              ? 'The monthly limit must be at least the top-up amount.'
              : null
          }
        >
          <TextInput
            id={capId}
            density="settings"
            leading="$"
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={cap}
            onChange={(e) => setCap(e.target.value)}
            aria-invalid={capBelowAmount ? true : undefined}
            aria-describedby={capBelowAmount ? `${capId}-error` : undefined}
            data-testid={maxTestId}
          />
        </FormField>

        <p className="text-xs fg-secondary">
          A {feePercent}% service fee applies to each top-up. These settings go
          into effect immediately.
        </p>
        <div className="flex items-center justify-between gap-2">
          <Button
            size="compact"
            variant="secondary"
            disabled={busy || !tuningValid}
            onClick={() =>
              onSave({
                amountUsd: amountParsed,
                thresholdCredits: thresholdParsed,
                maxMonthlyUsd: null,
              })
            }
            data-testid={setUnlimitedTestId}
          >
            Set to unlimited
          </Button>
          <Button
            size="compact"
            variant="primary"
            disabled={busy || !tuningValid || !capValid || capBelowAmount}
            onClick={() =>
              onSave({
                amountUsd: amountParsed,
                thresholdCredits: thresholdParsed,
                maxMonthlyUsd: capParsed,
              })
            }
            data-testid={saveTestId}
          >
            Set spend limit
          </Button>
        </div>
      </div>
    </DialogModal>
  );
}
