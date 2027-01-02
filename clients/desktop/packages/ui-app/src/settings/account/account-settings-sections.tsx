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
  readonly focus?: 'sign-in';
}

const SHOW_WAIT_MS = 3000;

const SETTLE_MS = 1500;

const OWN_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

function scrollToAndHold(section: HTMLElement): () => void {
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

function renderedOnScreen(element: HTMLElement): boolean {
  if (typeof element.checkVisibility !== 'function') return true;
  return element.checkVisibility({ visibilityProperty: true });
}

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
    if (!signInReady || !profileSettled) return undefined;
    const giveUpAt = performance.now() + SHOW_WAIT_MS;
    let frame: number | undefined;
    let stopHolding: (() => void) | undefined;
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
      scrolledRef.current = true;
    };
    scrollOnceShown();
    return (): void => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      stopHolding?.();
    };
  }, [focus, signInReady, profileSettled]);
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
      {signIn.status === 'error' ? null : <ApiKeysPanel />}
      {signInReady ? <ActiveSessionsSection /> : null}
    </>
  );
}
