import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { AppWindowChatPane } from '@canopy/ui-shared/components';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import {
  AppWindowSampleChat,
  AppWindowSampleComposer,
  SAMPLE_CHAT_TITLE,
} from './AppWindowSampleChat';
import { AppWindowSampleContextHeader } from './AppWindowSampleContext';
import { AppWindowSampleSidebar } from './AppWindowSampleSidebar';

const SIDEBAR_SELECTOR = '.app-sidebar-page';

const MAIN_NAV_SELECTOR = '[data-testid="sidebar-main-nav"]';

const KEPT_NAV_ROW_SELECTOR = '[data-testid="sidebar-nav-app-advisor"]';

const LIST_SELECTOR = '[data-testid="sidebar-shared-rail"]';

const LIST_PLACEHOLDER_SELECTOR = '[data-testid="sidebar-section-code"]';

const PINNED_ROW_SELECTOR =
  '[data-testid="sidebar-selected-pin-bottom"], [data-testid="sidebar-projects-pin-bottom"]';

const DEV_BANNER_SELECTOR = '[data-testid="sidebar-dev-item"]';

const FOOTER_BANNERS_SELECTOR = '[data-sidebar-footer-banners]';

const CONTEXT_HEADER_SELECTOR = '[data-testid="sidebar-top-context-row"]';

const FIXED_NAV_SELECTOR = '[data-testid="sidebar-fixed-navigation"]';

const SEARCH_SELECTOR = '[data-testid="sidebar-search"]';

const ACTIVITY_BELL_SELECTOR = '[data-testid="sidebar-activity-toggle"]';

const SELECTED_CLASSES = ['bg-muted', 'fg-primary'] as const;

const LIVE_CONTENT_SELECTOR =
  'webview, iframe, video, audio, canvas, object, embed, script';

const IDENTITY_ATTRIBUTES = [
  'id',
  'name',
  'for',
  'data-testid',
  'aria-labelledby',
  'aria-describedby',
  'aria-controls',
  'aria-owns',
] as const;

const COPY_DELAY_MS = 150;

export function appWindowMirrorAvailable(): boolean {
  return document.querySelector(SIDEBAR_SELECTOR) !== null;
}

function clearSelectedRow(sidebar: HTMLElement): void {
  for (const selected of sidebar.querySelectorAll(
    '[aria-current="page"], [aria-pressed="true"]',
  )) {
    selected.removeAttribute('aria-current');
    if (selected.hasAttribute('aria-pressed')) {
      selected.setAttribute('aria-pressed', 'false');
    }
    if (!selected.hasAttribute('data-sidebar-nav-row')) continue;
    selected.classList.remove(...SELECTED_CLASSES);
    selected.classList.add('fg-secondary');
    for (const glyph of selected.querySelectorAll('.fg-primary')) {
      glyph.classList.replace('fg-primary', 'fg-secondary');
    }
  }
}

const SAMPLE_ACCOUNT_NAME = 'Matthew';

const ACCOUNT_NAME_SELECTOR = '[data-testid="sidebar-account-identity"]';
const ACCOUNT_AVATAR_SELECTOR = '[data-testid="sidebar-account-avatar"]';
const ACCOUNT_ATTENTION_SELECTOR =
  '[data-testid="sidebar-account-attention-dot"]';

function showSampleAccount(sidebar: HTMLElement): void {
  const name = sidebar.querySelector(ACCOUNT_NAME_SELECTOR);
  if (name !== null) {
    name.textContent = SAMPLE_ACCOUNT_NAME;
    name.removeAttribute('title');
  }
  const avatar = sidebar.querySelector(ACCOUNT_AVATAR_SELECTOR);
  if (avatar !== null) {
    const initial = document.createElement('span');
    initial.className =
      'flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-muted text-3xs font-medium fg-secondary';
    initial.textContent = SAMPLE_ACCOUNT_NAME.slice(0, 1);
    const mask = avatar.closest('.sidebar-account-avatar-attention-mask');
    mask?.classList.remove('sidebar-account-avatar-attention-mask');
    avatar.replaceWith(initial);
  }
  sidebar.querySelector(ACCOUNT_ATTENTION_SELECTOR)?.remove();
}

function stripIdentity(element: Element): void {
  for (const attribute of IDENTITY_ATTRIBUTES) {
    element.removeAttribute(attribute);
  }
}

function trimForPreview(sidebar: HTMLElement): void {
  sidebar.querySelector(DEV_BANNER_SELECTOR)?.remove();
  sidebar.querySelector(FOOTER_BANNERS_SELECTOR)?.replaceChildren();
  for (const pinned of sidebar.querySelectorAll(PINNED_ROW_SELECTOR)) {
    pinned.remove();
  }
  const mainNav = sidebar.querySelector(MAIN_NAV_SELECTOR);
  if (mainNav !== null) {
    const rows = Array.from(mainNav.querySelectorAll('[data-sidebar-nav-row]'));
    const kept = mainNav.querySelector(KEPT_NAV_ROW_SELECTOR) ?? rows[0];
    for (const row of rows) {
      if (row !== kept) row.remove();
    }
  }
}

function replaceList(sidebar: HTMLElement): HTMLElement | null {
  const list =
    sidebar.querySelector(LIST_SELECTOR) ??
    sidebar.querySelector(LIST_PLACEHOLDER_SELECTOR);
  if (list === null) return null;
  const slot = document.createElement('div');
  slot.className = 'contents';
  list.replaceWith(slot);
  return slot;
}

interface ContextHeaderPlace {
  readonly slot: HTMLElement;
  readonly bell: Element | null;
}

function placeContextHeader(sidebar: HTMLElement): ContextHeaderPlace | null {
  const bell = sidebar.querySelector(ACTIVITY_BELL_SELECTOR);
  bell?.remove();
  if (bell !== null) {
    stripIdentity(bell);
    for (const element of bell.querySelectorAll('*')) stripIdentity(element);
  }
  const slot = document.createElement('div');
  slot.className = 'contents';
  const real = sidebar.querySelector(CONTEXT_HEADER_SELECTOR);
  if (real !== null) {
    real.replaceWith(slot);
    return { slot, bell };
  }
  const nav = sidebar.querySelector(FIXED_NAV_SELECTOR);
  if (nav === null) return null;
  const search = nav.querySelector(SEARCH_SELECTOR);
  const searchLine = search?.parentElement;
  if (searchLine && searchLine !== nav) searchLine.remove();
  else search?.remove();
  nav.before(slot);
  return { slot, bell };
}

interface SidebarCopy {
  readonly sidebar: HTMLElement;
  readonly listSlot: HTMLElement | null;
  readonly contextHeader: ContextHeaderPlace | null;
}

function copySidebar(): SidebarCopy | null {
  const copy = document.querySelector(SIDEBAR_SELECTOR)?.cloneNode(true);
  if (!(copy instanceof HTMLElement)) return null;
  for (const live of copy.querySelectorAll(LIVE_CONTENT_SELECTOR)) {
    live.remove();
  }
  trimForPreview(copy);
  clearSelectedRow(copy);
  showSampleAccount(copy);
  const listSlot = replaceList(copy);
  const contextHeader = placeContextHeader(copy);
  stripIdentity(copy);
  for (const element of copy.querySelectorAll('*')) stripIdentity(element);
  copy.removeAttribute('aria-hidden');
  for (const page of copy.querySelectorAll('[data-page-active]')) {
    page.setAttribute('data-page-active', 'true');
  }
  return { sidebar: copy, listSlot, contextHeader };
}

export function AppWindowMirror({
  refreshKey,
}: {
  readonly refreshKey: string;
}): JSX.Element {
  const sidebarRef = useRef<HTMLSpanElement | null>(null);
  const [listSlot, setListSlot] = useState<HTMLElement | null>(null);
  const [contextHeader, setContextHeader] = useState<ContextHeaderPlace | null>(
    null,
  );
  const compactSidebar = useLabsExperimentEnabled('sidebar');
  const copiedRef = useRef(false);
  useLayoutEffect(() => {
    const host = sidebarRef.current;
    if (!host) return undefined;
    let timer: number | undefined;
    const copyNow = (): void => {
      const copy = copySidebar();
      if (copy === null) host.replaceChildren();
      else host.replaceChildren(copy.sidebar);
      setListSlot(copy?.listSlot ?? null);
      setContextHeader(copy?.contextHeader ?? null);
    };
    const copyLater = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(copyNow, COPY_DELAY_MS);
    };
    if (copiedRef.current) copyLater();
    else copyNow();
    copiedRef.current = true;
    const unsubscribe = subscribePreferencesUpdated(copyLater);
    return (): void => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [refreshKey]);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    const strip = (): void => {
      for (const element of root.querySelectorAll('[data-testid]')) {
        element.removeAttribute('data-testid');
      }
    };
    strip();
    const observer = new MutationObserver(strip);
    observer.observe(root, { childList: true, subtree: true });
    return (): void => {
      observer.disconnect();
    };
  }, []);
  return (
    <span
      ref={rootRef}
      inert
      className={`flex size-full ${POSTHOG_REPLAY_BLOCK_CLASS}`}
      data-app-window-mirror=""
    >
      <span ref={sidebarRef} className="contents" />
      {contextHeader === null
        ? null
        : createPortal(
            <AppWindowSampleContextHeader bell={contextHeader.bell} />,
            contextHeader.slot,
          )}
      {listSlot === null
        ? null
        : createPortal(
            <AppWindowSampleSidebar compact={compactSidebar} />,
            listSlot,
          )}
      <AppWindowChatPane
        title={SAMPLE_CHAT_TITLE}
        composer={<AppWindowSampleComposer />}
      >
        <AppWindowSampleChat />
      </AppWindowChatPane>
    </span>
  );
}
