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
/** Under the dialog's title, above its divider (Daniil, 2026-12-04). */
const DIALOG_INTRO = 'Choose what to allow. Change it anytime.';
// One sentence with no full stop, so the banner stays a single line; what each optional
// cookie does is one click away, under Manage (Daniil, 2026-12-04).
const BANNER_BODY = 'We use optional cookies to improve the site';
const SHUTDOWN_NOTICE =
  'Your saved choices have expired. Reload this page to stop marketing tracking.';
/**
 * The same flag, reached the other way: a decision that is present and valid
 * but now refuses marketing, while this document still has a resident
 * container. That happens when another tab withdraws consent — this one is
 * refreshed by the `focus`/`visibilitychange` listener rather than reloaded.
 */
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
  /** A decision exists, so the cause is a withdrawal, not an expiry. */
  readonly decided: boolean;
  readonly onReload: () => void;
  readonly onDismiss?: () => void;
  /** Spacing differs: stacked under banner copy vs. alone in its own bar. */
}

/**
 * The only affordance that stops an already-resident marketing container.
 *
 * Rendered from BOTH places the store can raise `marketingShutdownRequired`:
 * the undecided banner (the cookie expired or was cleared out from under a
 * resident container) and its own bar (another tab withdrew consent, leaving
 * this document with a valid decision it is not yet honoring). Keeping it in
 * only the first would make the flag unreachable in exactly the case that is
 * most likely to set it.
 */
// Tailwind's `sm` floor: under it the banner is the phone card.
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

/**
 * The visitor-facing half of the consent system: a nonmodal bottom banner
 * until a choice exists, a focus-trapping dialog for the per-category edit,
 * while the visitor has not made a choice. Later changes come from the Privacy
 * page or, for signed-in users, the account menu.
 *
 * Mounted once from the root layout. Every action here goes through the store,
 * which persists and verifies before anything is reported as saved.
 */
export function CookieConsentBanner(): JSX.Element | null {
  // The phone card's buttons are the 36px size, the pill's the 28px one.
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
  // The provider tracks the currently rendered preferences button as the
  // named fallback for `DialogModal`'s focus restoration.
  //
  // The dialog normally returns focus to whatever opened it, which is the right
  // answer for Cancel and for a reopen from a preferences control. The case it
  // cannot cover is an undecided visitor's FIRST save: the banner that held the
  // Manage button unmounts, and focusing a detached node is a silent no-op
  // that strands focus on `<body>` behind the page.
  //
  // The inline control on `/privacy` provides the fallback on that page. On
  // other pages the dialog falls back to `<body>` after the first save because
  // the initiating banner is intentionally removed without a floating
  // replacement.
  // `/privacy#cookie-preferences` is the documented way back in from any
  // surface that cannot render the banner (the standalone unsubscribe page,
  // an email footer), so the fragment has to work on first load too.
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
    // `pathname` is a dependency because the App Router fires NO `hashchange`
    // when the path changes too, so a client-side navigation to
    // `/privacy#cookie-preferences` would otherwise scroll to the section and
    // leave the dialog closed.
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

  // Ask only where there is something to ask about. `hasGatedIntegrations` is
  // false when neither marketing tags nor Datadog RUM is configured for this
  // environment and brand, and prompting then would be a consent request for
  // tracking that cannot happen. The dialog below stays mounted regardless, so
  // `/privacy#cookie-preferences` can still read and edit a stored decision.
  // The signed-in "What you share" sheet asks the same question, so the banner
  // waits while it is up.
  const promptForDecision =
    !decided && hasGatedIntegrations && !dataChoicesPending;
  // A resident container only exists when an integration was configured, so
  // this needs no separate gate.
  //
  return (
    <>
      {promptForDecision ? (
        <section
          aria-labelledby={headingId}
          data-testid="cookie-consent-banner"
          className="fixed inset-x-0 bottom-0 z-40 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] sm:pb-[max(1rem,env(safe-area-inset-bottom))]"
        >
          {/* One line in a capsule (Daniil, 2026-12-04: "one-line pill"):
              the sentence, then every choice. A phone stacks the two. */}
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
              {/*
              All choices stay in the first layer. Shared controls retain
              their 44px coarse-pointer targets inside this compact row.
              Below `sm` the card fills the width and the three share one
              row at the 36px size, each as wide as its label (Daniil,
              2026-12-04: "bigger buttons, hug width"): Manage at the
              start as its icon ("on mobile, show manage button as the
              icon"), a 36px round outline button beside Reject's capsule
              ("should be 1:1 button"), Reject and Accept all together at the end.
            */}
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
          // Consent is a choice, so the dialog has to be fully operable by
          // keyboard: contain Tab inside it while it is open, and put focus
          // back where it came from on close rather than stranding it on
          // `<body>` behind the page the visitor was reading.
          trapFocus
          restoreFocusRef={preferencesButtonRef}
        >
          {/*
            `DialogModal` pads its header but NOT its body — every caller owns
            its own body padding. Same values as `confirm-dialog.tsx`, so this
            dialog sits at the same rhythm as the app's other confirmations.
          */}
          <CookiePreferencesLoader />
        </DialogModal>
      ) : null}
    </>
  );
}
