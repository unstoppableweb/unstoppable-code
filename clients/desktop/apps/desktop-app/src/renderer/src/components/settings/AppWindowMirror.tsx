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
import {
  AppWindowSampleSidebar,
  SAMPLE_BASE_BRANCH,
  SAMPLE_BRANCH,
  SAMPLE_PROJECT_COLOR,
  SAMPLE_PROJECT_NAME,
} from './AppWindowSampleSidebar';

/**
 * The app's sidebar, as `App` lays it out. Settings covers it; it stays
 * mounted underneath.
 */
const SIDEBAR_SELECTOR = '.app-sidebar-page';

/** The sidebar's main menu, under New task (`sidebar-main-nav`). */
const MAIN_NAV_SELECTOR = '[data-testid="sidebar-main-nav"]';

/** The main menu row the preview keeps, beside New task and More. */
const KEPT_NAV_ROW_SELECTOR = '[data-testid="sidebar-nav-app-advisor"]';

/**
 * The sidebar's list of chats and projects (`SidebarSurface`'s root in
 * `DesktopSharedSidebarHost`). The preview draws its own in its place.
 */
const LIST_SELECTOR = '[data-testid="sidebar-shared-rail"]';

/**
 * What stands in the list's place while the app has no chats and projects to
 * show: the loading rows, or the notice for a list that could not load
 * (`DesktopSharedSidebarHost` before its first snapshot). The preview's list
 * is made up, so it never waits for the real one (Daniil, 2026-11-27).
 */
const LIST_PLACEHOLDER_SELECTOR = '[data-testid="sidebar-section-code"]';

/**
 * What the real sidebar pins to its bottom edge for rows scrolled out of
 * view: the selected row and the Projects header. They belong to the real
 * list, which the preview does not show.
 */
const PINNED_ROW_SELECTOR =
  '[data-testid="sidebar-selected-pin-bottom"], [data-testid="sidebar-projects-pin-bottom"]';

/**
 * A development build's branch banner in the sidebar's footer. It says which
 * checkout is running, which is not part of how the app looks, so the
 * preview leaves it out.
 */
const DEV_BANNER_SELECTOR = '[data-testid="sidebar-dev-item"]';

/**
 * The banners stacked over the sidebar's footer (`SidebarAccountFooter`): an
 * update that failed or is ready, a clone in progress, a sign-in to repair.
 * Each reports what this copy of the app is doing now, which is not part of
 * how the app looks, so the preview shows none (Daniil, 2026-11-26).
 */
const FOOTER_BANNERS_SELECTOR = '[data-sidebar-footer-banners]';

/** The Personal/organization switcher at the head of the real sidebar. */
const CONTEXT_HEADER_SELECTOR = '[data-testid="sidebar-top-context-row"]';

/** New task, and Search while the switcher does not show. */
const FIXED_NAV_SELECTOR = '[data-testid="sidebar-fixed-navigation"]';

const SEARCH_SELECTOR = '[data-testid="sidebar-search"]';

/** The Activity bell, beside the switcher or beside Search. */
const ACTIVITY_BELL_SELECTOR = '[data-testid="sidebar-activity-toggle"]';

/** The classes `ListRow` and `SidebarNavRow` give the selected row. */
const SELECTED_CLASSES = ['bg-muted', 'fg-primary'] as const;

/**
 * Elements a copy must not carry: each would load or run again (a browser
 * tab, an embedded page, media), or draws from memory the copy does not
 * have (a terminal's canvas).
 */
const LIVE_CONTENT_SELECTOR =
  'webview, iframe, video, audio, canvas, object, embed, script';

/**
 * Attributes that must stay unique in the page, or that would make the copy
 * findable as if it were the app: ids and what points at them, form names,
 * and test ids.
 */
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

/** How long the app under Settings gets to re-render before it is copied. */
const COPY_DELAY_MS = 150;

/** Whether this window has the sidebar a mirror copies. */
export function appWindowMirrorAvailable(): boolean {
  return document.querySelector(SIDEBAR_SELECTOR) !== null;
}

/**
 * The preview's open chat is a worktree of its sample list, so no row or
 * button of the copy is selected, whatever page the app is on under
 * Settings: the menu row that was the current page, a pressed button (the
 * footer's Settings button, a pressed menu row) each give the selected look
 * up. The preview then draws the same way every time it opens.
 */
function clearSelectedRow(sidebar: HTMLElement): void {
  for (const selected of sidebar.querySelectorAll(
    '[aria-current="page"], [aria-pressed="true"]',
  )) {
    selected.removeAttribute('aria-current');
    if (selected.hasAttribute('aria-pressed')) {
      selected.setAttribute('aria-pressed', 'false');
    }
    // A menu row carries the selected look as classes.
    if (!selected.hasAttribute('data-sidebar-nav-row')) continue;
    selected.classList.remove(...SELECTED_CLASSES);
    selected.classList.add('fg-secondary');
    for (const glyph of selected.querySelectorAll('.fg-primary')) {
      glyph.classList.replace('fg-primary', 'fg-secondary');
    }
  }
}

/** The made-up person the preview's footer names. */
const SAMPLE_ACCOUNT_NAME = 'Matthew';

const ACCOUNT_NAME_SELECTOR = '[data-testid="sidebar-account-identity"]';
const ACCOUNT_AVATAR_SELECTOR = '[data-testid="sidebar-account-avatar"]';
const ACCOUNT_ATTENTION_SELECTOR =
  '[data-testid="sidebar-account-attention-dot"]';

/**
 * The footer names the account, so the copy would show the person's own
 * name and picture. The preview shows a made-up person in their place, as
 * its chats and projects are made up: the name, an initial for the picture,
 * and no attention dot, which reports the real account's state.
 */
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
    // The mask around the picture cuts a notch for the attention dot.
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

/**
 * The preview has room for the top of a sidebar only, and the sidebar style
 * setting shows in the chat and project rows. So the copied menus are cut
 * short above them: New task, one destination and More.
 */
function trimForPreview(sidebar: HTMLElement): void {
  sidebar.querySelector(DEV_BANNER_SELECTOR)?.remove();
  // Emptied, not removed: the stack hides itself while it holds nothing, and
  // the footer keeps its place.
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

/**
 * Empties the copied sidebar's list of chats and projects and returns the
 * element the preview's sample list is drawn into, in the same place.
 */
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

/** Where the preview's sample switcher goes, and the bell beside it. */
interface ContextHeaderPlace {
  readonly slot: HTMLElement;
  /** The copied Activity bell; `null` when the sidebar shows none. */
  readonly bell: Element | null;
}

/**
 * Makes room for the preview's sample switcher at the head of the copy: in
 * place of the real one when the sidebar shows it, otherwise above New task,
 * where the app puts it. Search is then the icon beside the switcher, so its
 * row goes, and the Activity bell that sat beside it moves up with it.
 * `null` when the copy has neither place.
 */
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
  /** Where the sample list goes; `null` when the sidebar has no place for one. */
  readonly listSlot: HTMLElement | null;
  readonly contextHeader: ContextHeaderPlace | null;
}

/**
 * A copy of the app's sidebar as it stands now, without its chats and
 * projects, safe to show beside the real one. The app hides its sidebar under Settings through two attributes
 * (`aria-hidden` on the page, `data-page-active` on its content; see
 * "Main/settings navigation handoff" in globals.css), so the copy drops them
 * and draws as the uncovered sidebar does.
 */
function copySidebar(): SidebarCopy | null {
  const copy = document.querySelector(SIDEBAR_SELECTOR)?.cloneNode(true);
  if (!(copy instanceof HTMLElement)) return null;
  for (const live of copy.querySelectorAll(LIVE_CONTENT_SELECTOR)) {
    live.remove();
  }
  // These read test ids, so they run before the copy loses them.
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

/**
 * The app's own window in Settings → Appearance's preview
 * (`AppWindowPreview`'s `mirror`): a copy of the real sidebar's frame and
 * menus around the app's own list of chats and projects over sample data,
 * with a worktree open, beside that worktree's sample chat drawn by the
 * app's own transcript. So the picture is the app itself, and each
 * Appearance setting changes it: color mode and theme restyle it live (both
 * are styles on the document), chat detail re-renders the sample chat,
 * sidebar style re-renders the sample list, and interface scale changes the
 * real sidebar, which is copied again when `refreshKey` changes and after
 * each saved preference, once the app under Settings has re-rendered.
 *
 * Inert and hidden from assistive technology and session replay: the sidebar
 * copy repeats what is on screen under Settings.
 */
export function AppWindowMirror({
  refreshKey,
}: {
  /** Changes when a setting the sidebar copy must follow changes. */
  readonly refreshKey: string;
}): JSX.Element {
  const sidebarRef = useRef<HTMLSpanElement | null>(null);
  const [listSlot, setListSlot] = useState<HTMLElement | null>(null);
  const [contextHeader, setContextHeader] = useState<ContextHeaderPlace | null>(
    null,
  );
  // The Sidebar style setting: Default is this experiment on.
  const compactSidebar = useLabsExperimentEnabled('sidebar');
  // The first copy is taken as the preview mounts, so the window is whole
  // from its first frame. Later copies follow a setting the real sidebar
  // has to re-render for, so they wait for it.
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
  // The sample list and chat are the app's own components, so they carry the
  // test ids the real sidebar and chat do. They come off as their rows
  // mount, as they do from the copy, so nothing finds the preview as if it
  // were the app.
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
      // `data-app-window-mirror` also takes the copy's scrollbars away
      // (globals.css).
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
        projectName={SAMPLE_PROJECT_NAME}
        projectColor={SAMPLE_PROJECT_COLOR}
        branch={SAMPLE_BRANCH}
        baseBranch={SAMPLE_BASE_BRANCH}
        composer={<AppWindowSampleComposer />}
      >
        <AppWindowSampleChat />
      </AppWindowChatPane>
    </span>
  );
}
