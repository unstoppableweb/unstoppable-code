'use client';

import { useEffect, useRef, type JSX } from 'react';
import { AccountProfileSection } from './AccountPanel';
import { ActiveSessionsSection } from './active-sessions-section';
import { AccountSignInSection } from './SecurityPanel';
import { ApiKeysPanel } from './api-keys-panel';
import type {
  AccountIdentityData,
  AccountPageDataLoad,
  AccountSignInData,
} from './account-page-data';

export interface AccountSettingsSectionsProps {
  readonly identity: AccountPageDataLoad<AccountIdentityData>;
  readonly signIn: AccountPageDataLoad<AccountSignInData>;
  /** Bring this section into view once it shows. */
  readonly focus?: 'sign-in';
}

/**
 * The longest a page mounted out of sight is waited for before its scroll is
 * dropped. A host that mounts a page hidden shows it well within this.
 */
const SHOW_WAIT_MS = 3000;

/**
 * How long the section is kept at the top after the scroll. The sections
 * under it (API keys, Active sessions) load after it and add the height the
 * page needs before it can scroll that far.
 */
const SETTLE_MS = 1500;

/** What a person does to scroll a page themselves. */
const OWN_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

/**
 * Scrolls `section` to the top of its page and keeps it there while the page
 * around it takes its height, until the person scrolls themselves or
 * `SETTLE_MS` passes. Returns what stops it early.
 */
function scrollToAndHold(section: HTMLElement): () => void {
  // jsdom does not implement scrollIntoView.
  section.scrollIntoView?.({ block: 'start' });
  const page = section.parentElement;
  if (page === null || typeof ResizeObserver !== 'function') {
    return (): void => undefined;
  }
  const observer = new ResizeObserver(() => {
    section.scrollIntoView({ block: 'start' });
  });
  observer.observe(page);
  for (const part of page.children) observer.observe(part);
  // Aborting ends the hold: the listeners below leave with the signal.
  const held = new AbortController();
  const stop = (): void => {
    held.abort();
  };
  const timer = window.setTimeout(stop, SETTLE_MS);
  held.signal.addEventListener(
    'abort',
    () => {
      observer.disconnect();
      window.clearTimeout(timer);
    },
    { once: true },
  );
  for (const type of OWN_SCROLL_EVENTS) {
    window.addEventListener(type, stop, {
      capture: true,
      passive: true,
      signal: held.signal,
    });
  }
  return stop;
}

/**
 * Whether an element is rendered on screen: not inside a `display: none` or
 * `visibility: hidden` ancestor. Hosts without layout (a test DOM) count as
 * shown.
 */
function renderedOnScreen(element: HTMLElement): boolean {
  if (typeof element.checkVisibility !== 'function') return true;
  return element.checkVisibility({ visibilityProperty: true });
}

/**
 * The Account page's sections, Profile, Sign-in, API keys, then Active sessions, whichever of its
 * routes opened it. A route opened for sign-in scrolls to that section once
 * each time the page shows.
 */
export function AccountSettingsSections({
  identity,
  signIn,
  focus,
}: AccountSettingsSectionsProps): JSX.Element {
  const signInRef = useRef<HTMLDivElement>(null);
  const scrolledRef = useRef(false);
  const signInReady = signIn.status === 'ready';
  const profileSettled = identity.status !== 'loading';
  useEffect(() => {
    if (focus !== 'sign-in' || scrolledRef.current) return undefined;
    // Wait for the Profile section above to take its height, so the scroll
    // lands where the section stays.
    if (!signInReady || !profileSettled) return undefined;
    const giveUpAt = performance.now() + SHOW_WAIT_MS;
    let frame: number | undefined;
    let stopHolding: (() => void) | undefined;
    // A host may mount the page hidden and show it once it has settled,
    // resetting its scroller as it does. A scroll made before then is lost,
    // so it waits, frame by frame, for the page to show.
    const scrollOnceShown = (): void => {
      frame = undefined;
      const section = signInRef.current;
      if (section === null) return;
      if (renderedOnScreen(section)) {
        scrolledRef.current = true;
        stopHolding = scrollToAndHold(section);
        return;
      }
      if (performance.now() < giveUpAt) {
        frame = window.requestAnimationFrame(scrollOnceShown);
        return;
      }
      // Still hidden: dropped, so the page's data loading again later does
      // not move a page the person is reading.
      scrolledRef.current = true;
    };
    scrollOnceShown();
    return (): void => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      stopHolding?.();
    };
  }, [focus, signInReady, profileSettled]);
  // A host that keeps the page alive while another one shows stops its
  // effects, and runs them again when it shows again: that is the route
  // opened again, so it scrolls again.
  useEffect(
    () => (): void => {
      scrolledRef.current = false;
    },
    [],
  );
  return (
    <>
      <AccountProfileSection identity={identity} />
      <div ref={signInRef} className="scroll-mt-6">
        <AccountSignInSection signIn={signIn} />
      </div>
      {/* API keys reads its list on its own, so it mounts while Sign-in
          loads and stays once it is ready; a Sign-in read that fails leaves
          the page at that section and its error. Ready sign-in data stays
          ready (`useAccountPageData`), so a later read of it that fails
          never takes these down with a key being created or shown once. */}
      {signIn.status === 'error' ? null : <ApiKeysPanel />}
      {/* Under API keys once Sign-in has loaded, and only when there is a
          session to list, so it adds at the page's bottom. Ready sign-in data
          stays ready (`useAccountPageData`). */}
      {signInReady ? <ActiveSessionsSection /> : null}
    </>
  );
}
