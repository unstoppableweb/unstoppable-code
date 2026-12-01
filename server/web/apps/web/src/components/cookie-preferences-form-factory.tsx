/** @jsxRuntime classic */
/** @jsx React.createElement */
import type { ComponentType, JSX } from 'react';
import {
  CONSENT_ALWAYS_ACTIVE_COPY,
  CONSENT_CATEGORIES,
  CONSENT_CATEGORY_COPY,
  CONSENT_CATEGORY_DEFAULTS,
  type ConsentCategory,
} from '@/lib/cookie-consent/config';
import type {
  ConsentChoices,
  StoredConsentChoices,
} from '@/lib/cookie-consent/preferences';

export interface CookiePreferencesFormHost {
  readonly React: typeof import('react');
  readonly Button: typeof import('@canopy/ui-shared/primitives/Button').Button;
  readonly ErrorBanner: typeof import('@canopy/ui-shared/primitives/StatusBlocks').ErrorBanner;
  readonly ToggleSwitch: typeof import('@canopy/ui-shared/primitives/ToggleSwitch').ToggleSwitch;
  readonly SettingsRowsRow: typeof import('@canopy/ui-shared/components/settings/SettingsRows').SettingsRowsRow;
  readonly useCookieConsent: typeof import('./cookie-consent-provider').useCookieConsent;
}
const DIALOG_INTRO =
  'Choose which optional tracking to allow. You can change your choices at any time.';
const RELOAD_NOTICE =
  'Saving will reload this page to stop marketing tracking.';
const SAVE_ERROR = 'We couldn’t save your preferences. Please try again.';
// An absent `usageAnalytics` (a legacy cookie) reads as the category default.
function draftFrom(choices: StoredConsentChoices | null): ConsentChoices {
  return {
    marketing: choices?.marketing ?? CONSENT_CATEGORY_DEFAULTS.marketing,
    usageAnalytics:
      choices?.usageAnalytics ?? CONSENT_CATEGORY_DEFAULTS.usageAnalytics,
    sessionRecordings:
      choices?.sessionRecordings ?? CONSENT_CATEGORY_DEFAULTS.sessionRecordings,
  };
}

/** One view implementation, with the existing page's React/store/control owners. */
export function createCookiePreferencesForm({
  React,
  Button,
  ErrorBanner,
  ToggleSwitch,
  SettingsRowsRow,
  useCookieConsent,
}: CookiePreferencesFormHost): ComponentType {
  const { useEffect, useId, useRef, useState } = React;
  return function CookiePreferencesForm(): JSX.Element {
    const {
      preferences,
      status,
      marketingBootstrapStarted,
      closePreferences,
      savePreferences,
    } = useCookieConsent();
    const headingId = useId();
    const [draft, setDraft] = useState<ConsentChoices>(() =>
      draftFrom(preferences),
    );
    const formRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      formRef.current?.querySelector<HTMLElement>('button, input')?.focus();
    }, []);
    const busy = status === 'saving' || status === 'reloading';
    const dialogReloadWarning =
      marketingBootstrapStarted && draft.marketing !== true;
    const actionLabel =
      status === 'reloading'
        ? 'Reloading…'
        : status === 'saving'
          ? 'Saving…'
          : null;
    const save = (choices: ConsentChoices): void => {
      savePreferences(choices);
    };
    return (
      <div ref={formRef} className="flex flex-col gap-4 px-6 pb-6 pt-4">
        <p className="text-xs fg-secondary">{DIALOG_INTRO}</p>

        {CONSENT_CATEGORIES.map((category: ConsentCategory) => (
          // The shared row's label names the switch, so its text is a real
          // activation target.
          <SettingsRowsRow
            key={category}
            label={CONSENT_CATEGORY_COPY[category].label}
            description={CONSENT_CATEGORY_COPY[category].description}
            htmlFor={`${headingId}-${category}`}
            control={
              <ToggleSwitch
                id={`${headingId}-${category}`}
                checked={draft[category]}
                disabled={busy}
                label={CONSENT_CATEGORY_COPY[category].label}
                dataTestId={`cookie-consent-switch-${category}`}
                onChange={(next: boolean): void => {
                  setDraft((current) => ({ ...current, [category]: next }));
                }}
              />
            }
          />
        ))}

        {/*
              Named and described rather than shown as a locked switch: a
              disabled control invites the visitor to try to turn it off.
            */}
        <div className="flex items-start justify-between gap-4 border-t-0 pt-1">
          <div className="min-w-0">
            <p className="text-s font-medium fg-primary">
              {CONSENT_ALWAYS_ACTIVE_COPY.label}
            </p>
            <p className="mt-0.5 text-xs fg-secondary">
              {CONSENT_ALWAYS_ACTIVE_COPY.description}
            </p>
          </div>
        </div>

        {dialogReloadWarning ? (
          <p
            className="text-xs fg-secondary"
            data-testid="cookie-consent-reload-notice"
          >
            {RELOAD_NOTICE}
          </p>
        ) : null}

        {status === 'save-error' ? (
          <ErrorBanner
            errorSource="cookie-preferences-save"
            className=""
            error={SAVE_ERROR}
            testId="cookie-consent-error"
          />
        ) : null}

        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={busy}
            data-testid="cookie-consent-cancel"
            onClick={closePreferences}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="md"
            disabled={busy}
            data-testid="cookie-consent-save"
            onClick={(): void => save(draft)}
          >
            {actionLabel ?? 'Save preferences'}
          </Button>
        </div>
      </div>
    );
  };
}
