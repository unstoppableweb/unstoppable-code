'use client';

import {
  useCallback,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { usePathname } from 'next/navigation';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { DialogModal } from '@canopy/ui-shared/primitives/DialogModal';
import { CookiePreferencesLoader } from './cookie-preferences-loader';
import { COOKIE_PREFERENCES_FRAGMENT } from '@/lib/cookie-consent/config';
import type { ConsentChoices } from '@/lib/cookie-consent/preferences';
import { useCookieConsent } from '@/components/cookie-consent-provider';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { MoreHorizontal } from '@canopy/ui-shared/icons/AppIcons';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';

const BANNER_HEADING = 'Cookie preferences';
const DIALOG_INTRO = 'Choose what to allow. Change it anytime.';
const BANNER_BODY = 'We use optional cookies to improve the site';
const SHUTDOWN_NOTICE =
  'Your saved choices have expired. Reload this page to stop marketing tracking.';
const WITHDRAWN_NOTICE =
  'Marketing tracking keeps running on this page until you reload.';
const SAVE_ERROR = 'We couldn’t save your preferences. Please try again.';

const ACCEPT_ALL: ConsentChoices = {
  marketing: true,
  usageAnalytics: true,
  sessionRecordings: true,
};
const REJECT_OPTIONAL: ConsentChoices = {
  marketing: false,
  usageAnalytics: false,
  sessionRecordings: false,
};

interface ShutdownNoticeProps {
  readonly decided: boolean;
  readonly onReload: () => void;
  readonly onDismiss?: () => void;
}

const PHONE_QUERY = '(max-width: 639px)';

function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return (): void => list.removeEventListener('change', onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    (): boolean => window.matchMedia(query).matches,
    (): boolean => false,
  );
}

function ShutdownNotice({
  decided,
  onReload,
  onDismiss,
}: ShutdownNoticeProps): JSX.Element {
  return (
    <p
      className="text-xs fg-secondary"
      data-testid="cookie-consent-shutdown-notice"
    >
      {decided ? WITHDRAWN_NOTICE : SHUTDOWN_NOTICE}{' '}
      <Button
        type="button"
        variant="link"
        onClick={onReload}
        data-testid="cookie-consent-reload"
      >
        Reload page
      </Button>
      {onDismiss ? (
        <>
          {' '}
          <Button
            type="button"
            variant="link"
            onClick={onDismiss}
            data-testid="cookie-consent-shutdown-dismiss"
          >
            Dismiss
          </Button>
        </>
      ) : null}
    </p>
  );
}

interface DismissibleShutdownBarProps {
  readonly onReload: () => void;
}

function DismissibleShutdownBar({
  onReload,
}: DismissibleShutdownBarProps): JSX.Element | null {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;

  return (
    <section
      aria-label={BANNER_HEADING}
      data-testid="cookie-consent-shutdown-bar"
      className="fixed inset-x-0 bottom-0 z-40 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]"
    >
      <Surface
        variant="elevated"
        corner="16"
        padding="default"
        className="mx-auto w-full max-w-3xl"
      >
        <div className="min-w-0 flex-1">
          <ShutdownNotice
            decided
            onReload={onReload}
            onDismiss={(): void => setDismissed(true)}
          />
        </div>
      </Surface>
    </section>
  );
}

export function CookieConsentBanner(): JSX.Element | null {
  const phone = useMediaQuery(PHONE_QUERY);
  const buttonSize = phone ? 'lg' : 'compact';
  const pathname = usePathname();
  const {
    decided,
    dialogOpen,
    status,
    marketingShutdownRequired,
    hasGatedIntegrations,
    dataChoicesPending,
    preferencesButtonRef,
    openPreferences,
    closePreferences,
    savePreferences,
  } = useCookieConsent();
  const headingId = useId();
  useEffect((): (() => void) => {
    const openFromHash = (): void => {
      if (window.location.hash === `#${COOKIE_PREFERENCES_FRAGMENT}`) {
        openPreferences();
      }
    };
    openFromHash();
    window.addEventListener('hashchange', openFromHash);
    return (): void => {
      window.removeEventListener('hashchange', openFromHash);
    };
  }, [openPreferences, pathname]);

  const busy = status === 'saving' || status === 'reloading';

  const save = useCallback(
    (choices: ConsentChoices): void => {
      savePreferences(choices);
    },
    [savePreferences],
  );

  const reloadNow = useCallback((): void => {
    window.location.reload();
  }, []);

  const actionLabel =
    status === 'reloading'
      ? 'Reloading…'
      : status === 'saving'
        ? 'Saving…'
        : null;

  const promptForDecision =
    !decided && hasGatedIntegrations && !dataChoicesPending;
  return (
    <>
      {promptForDecision ? (
        <section
          aria-labelledby={headingId}
          data-testid="cookie-consent-banner"
          className="fixed inset-x-0 bottom-0 z-40 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:pb-[max(1rem,env(safe-area-inset-bottom))]"
        >
          <Surface
            variant="floating"
            corner="24"
            className="mx-auto w-full sm:w-fit sm:max-w-full"
          >
            <div className="flex flex-col gap-5 p-3 pt-4 sm:flex-row sm:items-center sm:gap-6 sm:py-2 sm:pl-5 sm:pr-2">
              <div className="min-w-0 px-2 text-s text-pretty fg-primary sm:px-0 sm:text-xs">
                <Heading
                  level={2}
                  variant="label"
                  id={headingId}
                  className="sr-only"
                >
                  {BANNER_HEADING}
                </Heading>
                <p>{BANNER_BODY}</p>
                {marketingShutdownRequired ? (
                  <div className="pt-2">
                    <ShutdownNotice decided={false} onReload={reloadNow} />
                  </div>
                ) : null}
                {status === 'save-error' ? (
                  <div className="pt-2">
                    <ErrorBanner
                      errorSource="cookie-consent-banner-save"
                      className=""
                      error={SAVE_ERROR}
                      testId="cookie-consent-error"
                    />
                  </div>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                {phone ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    iconOnly
                    aria-label="Manage"
                    disabled={busy}
                    data-testid="cookie-consent-customize"
                    onClick={openPreferences}
                  >
                    <MoreHorizontal size="md" aria-hidden />
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    disabled={busy}
                    data-testid="cookie-consent-customize"
                    onClick={openPreferences}
                  >
                    Manage
                  </Button>
                )}
                <div className="flex-1 sm:hidden" />
                <Button
                  type="button"
                  variant="outline"
                  size={buttonSize}
                  disabled={busy}
                  data-testid="cookie-consent-reject-optional"
                  onClick={
                    marketingShutdownRequired
                      ? openPreferences
                      : (): void => save(REJECT_OPTIONAL)
                  }
                >
                  {actionLabel ?? 'Reject'}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size={buttonSize}
                  disabled={busy}
                  data-testid="cookie-consent-accept-all"
                  onClick={(): void => save(ACCEPT_ALL)}
                >
                  {actionLabel ?? 'Accept all'}
                </Button>
              </div>
            </div>
          </Surface>
        </section>
      ) : null}

      {decided && marketingShutdownRequired ? (
        <DismissibleShutdownBar onReload={reloadNow} />
      ) : null}

      {dialogOpen ? (
        <DialogModal
          inset="flush"
          title={BANNER_HEADING}
          subtitle={DIALOG_INTRO}
          maxWidth="sm"
          dataTestId="cookie-consent-dialog"
          onClose={closePreferences}
          trapFocus
          restoreFocusRef={preferencesButtonRef}
        >
          <CookiePreferencesLoader />
        </DialogModal>
      ) : null}
    </>
  );
}
