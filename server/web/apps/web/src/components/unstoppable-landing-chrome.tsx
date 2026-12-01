'use client';

import { ControlButton } from '@canopy/ui-shared/components';

import { CONNECTORS_LABEL, CONNECTORS_URL } from '@/lib/marketing-links';
import {
  useEffect,
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { X } from 'lucide-react';
import { MenuSimpleIcon } from '@canopy/ui-shared/icons/AppIcons';
import { focusMenuRow } from '@canopy/ui-shared/lib';
import type {
  BrandWebMobileApps,
  BrandWebMarketingLink,
} from '@canopy/protocol/brand';
import { UnstoppableBrandLockup } from '@/components/unstoppable-full-logo';
import { useBrandOptional } from '@/components/brand-provider';
import {
  getMarketingNav,
  type MarketingNavSection,
} from '@/content/unstoppable-marketing-nav';
import {
  hasMarketingSurface,
  SOURCE_CODE_FOOTER_LABEL,
  sourceRepositoryFor,
} from '@/lib/marketing-surface';
import { GitHubIcon } from '@/components/github-icon';
import { CHAT_PAGE, SIGN_IN_LABEL } from '@/lib/account-api-contracts';
import { HeroDownloadButton } from '@/components/hero-download-button';
import { MarketingChevron } from '@/components/marketing-chevron';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import styles from './unstoppable-code-landing.module.css';

type DesktopDropdownId = 'products' | 'use-cases';

/**
 * Public chrome (primary nav header + site footer) for the hosted marketing
 * surface.
 *
 * Split out of `unstoppable-code-landing.tsx` deliberately: every marketing
 * route outside the homepage renders only this chrome, and importing it from
 * the 2,600-line landing client module dragged the entire homepage chunk into
 * /download, /invite/[code] and the 2FA panel.
 *
 * Brand-owned destinations (corporate links, socials, the legacy site origin)
 * come from `brand.web.marketing`, never from constants baked in here.
 */

import { LOGIN_URL, DOWNLOAD_URL } from '@/lib/marketing-links';
export { LOGIN_URL, DOWNLOAD_URL } from '@/lib/marketing-links';
const SIGN_UP_LABEL = 'Sign up';

/** DOM id the hamburger points at with `aria-controls`. */
const MOBILE_MENU_ID = 'mobile-navigation-menu';

/**
 * Focusable controls inside the phone menu. `summary` is included because the
 * Products / Use Cases disclosures are `<details>` elements, and their summary
 * is a real tab stop.
 */
const MOBILE_MENU_FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), summary';

/**
 * Mirror of the stylesheet breakpoint where `.menuButton` stops being rendered
 * and the desktop nav takes over.
 */
const DESKTOP_MEDIA_QUERY = '(min-width: 1025px)';

/**
 * Visible name of the hosting product, read from the injected brand runtime.
 *
 * The hosted web app serves multiple branded hostnames, so no user-visible
 * product name may be a literal in shared chrome (CLAUDE.md, "Branding /
 * Whitelabeling"). With no brand context (a stray render outside
 * `<BrandProvider>`) this degrades to a brand-neutral noun rather than falling
 * back to one brand's name.
 */
export function useHostProductName(): string {
  return useBrandOptional()?.web.title ?? 'this workspace';
}

/**
 * Login path used by the header's account action.
 *
 * `LOGIN_URL` sends a marketing visitor to the app after authentication, which
 * is right on a marketing route and WRONG inside the `(auth)` group: the
 * desktop app opens `/login?callbackURL=%2Fdesktop-auth%3F...`, and since the
 * auth layout renders this chrome, one click on the header account action used
 * to overwrite that query and drop the user on the default web route with
 * desktop pairing abandoned. Same for `/two-factor` and invite-accept callbacks.
 *
 * So on an auth route an existing `callbackURL` is carried through unchanged.
 * It is re-encoded, not concatenated, and is not sanitized here on purpose --
 * `/login` still runs it through `sanitizeCallbackURL`, which stays the single
 * validation point.
 *
 * Outside the auth group the current query is left alone: a marketing page's
 * own `?callbackURL=` is not a login intent and must not be promoted into one.
 */
export function resolveLoginHref(
  pathname: string | null,
  search: string,
): string {
  if (pathname === null || !isAuthRoute(pathname)) return LOGIN_URL;
  const callbackURL = new URLSearchParams(search).get('callbackURL');
  if (callbackURL === null || callbackURL === '') return LOGIN_URL;
  return `/login?callbackURL=${encodeURIComponent(callbackURL)}`;
}

/** Route group whose pages carry a sign-in intent worth preserving. */
const AUTH_ROUTES: readonly string[] = [
  '/login',
  '/two-factor',
  '/auth-complete',
];

function isAuthRoute(pathname: string): boolean {
  return AUTH_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`),
  );
}

/**
 * `/blog` is gated on the same corpus check as the nav dropdowns rather than
 * rendered unconditionally: the blog routes call
 * `requireMarketingBrandForCurrentRequest()`, which 404s a brand that declares
 * the marketing chrome but owns no copy corpus. Linking it from chrome those
 * brands also render would hand them a dead nav entry.
 */
const BLOG_PATH = '/blog';

/** A footer link, optionally named for Datadog RUM click attribution. */
type FooterLink = BrandWebMarketingLink & { ddActionName?: string };

interface FooterLinkGroup {
  heading: string;
  links: readonly FooterLink[];
}

/**
 * Footer nav groups and legal line for the active brand.
 *
 * `socialLinks` is stored separately in the brand pack (it is the one group the
 * rest of the app also wants on its own) and is appended here as the trailing
 * "Connect" column so the rendered footer keeps its shipped shape.
 *
 * `copyrightHolder` is brand-owned too: no company name is hard-coded in this
 * file. Brands without a marketing surface fall back to their display name, and
 * a missing brand context renders no copyright line at all rather than a
 * literal.
 */
function useFooterContent(): {
  groups: readonly FooterLinkGroup[];
  utilityLinks: readonly BrandWebMarketingLink[];
  copyrightHolder: string | null;
} {
  const brand = useBrandOptional();
  if (brand === null) {
    return { groups: [], utilityLinks: [], copyrightHolder: null };
  }
  if (!hasMarketingSurface(brand)) {
    return {
      groups: [],
      utilityLinks: [],
      copyrightHolder: brand.displayName,
    };
  }
  const { copyrightHolder, footerLinkGroups, footerUtilityLinks, socialLinks } =
    brand.web.marketing;
  const features = getMarketingNav(brand.id)?.products.find(
    ({ heading }) => heading === 'Features',
  );
  // An empty Features group opts into the corpus-owned navbar destinations.
  // Explicit brand links stay authoritative; chrome-only brands get no dead
  // feature links or empty column when they own no product corpus.
  const resolvedGroups = footerLinkGroups.flatMap((group) => {
    if (group.heading !== 'Features' || group.links.length > 0) return [group];
    return features
      ? [
          {
            ...group,
            links: features.items.map(({ label, href }) => ({ label, href })),
          },
        ]
      : [];
  });
  // A declared source repository closes the Connect column, which is created
  // for it when the brand has no social links.
  const sourceRepository = sourceRepositoryFor(brand);
  const connectLinks: FooterLink[] =
    sourceRepository === null
      ? socialLinks
      : [
          ...socialLinks,
          {
            label: SOURCE_CODE_FOOTER_LABEL,
            href: sourceRepository.url,
            ddActionName: 'Open source repository (footer)',
          },
        ];
  const groups: readonly FooterLinkGroup[] =
    connectLinks.length > 0
      ? [...resolvedGroups, { heading: 'Connect', links: connectLinks }]
      : resolvedGroups;
  return {
    groups,
    utilityLinks: footerUtilityLinks,
    copyrightHolder,
  };
}

/**
 * "Are we past hydration?" as an external store with exactly one transition.
 *
 * The copyright year is the one value in this chrome that the server cannot
 * compute correctly: the rendered HTML carries the *server's* year (and, for a
 * statically prerendered marketing route, the *build's* year), while the only
 * year a reader cares about is the one in their own timezone right now. Those
 * disagree across the New Year boundary, which is a real hydration mismatch --
 * `suppressHydrationWarning` only hides the warning and freezes the stale
 * server value in the DOM.
 *
 * Rendering it through this store resolves it instead: server render and the
 * hydration pass both take `getServerSnapshot` (no year), so the two trees
 * match exactly, and React re-renders with the client year immediately after
 * hydration. `useSyncExternalStore` rather than an effect because
 * `react-hooks/set-state-in-effect` forbids the effect form.
 */
function subscribeToHydration(): () => void {
  return (): void => {};
}

function getHydratedSnapshot(): boolean {
  return true;
}

function getHydratedServerSnapshot(): boolean {
  return false;
}

function FooterAnchor({ link }: { link: FooterLink }): JSX.Element {
  const isExternal = /^(?:https?:|mailto:)/.test(link.href);
  if (!isExternal)
    return (
      <Link
        prefetch={false}
        href={link.href}
        data-dd-action-name={link.ddActionName}
      >
        {link.label}
      </Link>
    );
  const opensNewTab = link.href.startsWith('http');
  return (
    <a
      data-dd-action-name={link.ddActionName}
      href={link.href}
      rel={opensNewTab ? 'noopener noreferrer' : undefined}
      target={opensNewTab ? '_blank' : undefined}
    >
      {link.label}
    </a>
  );
}

function FooterLogoMark(): JSX.Element {
  return (
    <svg aria-hidden fill="none" viewBox="0 0 24 24">
      <path
        d="M23 2.34473V9.93093L1 18.8965L23 2.34473Z"
        fill="currentColor"
        fillOpacity="0.32"
      />
      <path
        d="M18.875 2V15.1034C18.875 18.9122 15.7968 22 12 22C8.20315 22 5.125 18.9122 5.125 15.1034V9.58621L9.25 7.31035V15.1034C9.25 15.7436 9.50351 16.3576 9.95477 16.8103C10.406 17.2629 11.0181 17.5172 11.6562 17.5172C12.2944 17.5172 12.9065 17.2629 13.3577 16.8103C13.809 16.3576 14.0625 15.7436 14.0625 15.1034V4.65517L18.875 2Z"
        fill="currentColor"
      />
    </svg>
  );
}

export function LandingFooter({
  tone = 'light',
}: {
  /**
   * Matches the section the footer follows: `light` (white) after a light
   * section, `dark` (inverse) after a dark band such as the homepage's
   * "Built from the ground up for agentic coding".
   */
  tone?: 'light' | 'dark';
}): JSX.Element {
  const { groups, utilityLinks, copyrightHolder } = useFooterContent();
  const productName = useHostProductName();
  return (
    <footer
      className={`${styles.landingFooter} ${
        tone === 'dark' ? styles.landingFooterDark : ''
      }`}
      data-tone={tone}
    >
      <div className={styles.footerTop}>
        <div className={styles.footerBrandColumn}>
          <Link
            prefetch={false}
            aria-label={`${productName} home page`}
            href="/"
          >
            <FooterLogoMark />
          </Link>
        </div>
        <nav aria-label="Footer navigation" className={styles.footerNav}>
          {groups.map((group) => (
            <section key={group.heading}>
              <h2>{group.heading}</h2>
              {group.links.map((link) => (
                <FooterAnchor
                  key={`${group.heading}-${link.label}`}
                  link={link}
                />
              ))}
            </section>
          ))}
        </nav>
      </div>
      <div className={styles.footerDivider} />
      <div className={styles.footerBottom}>
        <nav aria-label="Footer policies" className={styles.footerUtilityLinks}>
          {utilityLinks.map((link) => (
            <FooterAnchor key={link.label} link={link} />
          ))}
        </nav>
        {copyrightHolder !== null && (
          // A holder that already ends in a period ("… Inc.") must not get a
          // second one.
          <p>{`Copyright © ${copyrightHolder.replace(/\.$/, '')}. All rights reserved.`}</p>
        )}
      </div>
    </footer>
  );
}

/**
 * Hides everything outside the open phone menu from assistive technology and
 * pointer input by marking `inert`.
 *
 * The live set is the dialog *and* the hamburger, because the hamburger doubles
 * as the menu's close control and sits in the header bar above the dialog
 * rather than inside it. That placement is the shipped visual design (a 65px
 * sticky bar with the panel dropped beneath it), so the boundary is drawn
 * around both nodes instead of relocating the button into the dialog.
 *
 * Walking up from each live node and inerting the siblings it does not contain
 * covers the branches *inside* the header too -- the logo, the desktop nav, and
 * the "Try it free" CTA -- which a header-level walk left pointer-interactive
 * behind the overlay.
 *
 * Returns the undo function; only elements this call marked are cleared, so a
 * pre-existing `inert` elsewhere on the page survives.
 */
function markBackgroundInert(
  liveNodes: readonly (HTMLElement | null)[],
): () => void {
  const live: HTMLElement[] = [];
  for (const node of liveNodes) if (node !== null) live.push(node);
  const marked: HTMLElement[] = [];
  const staysLive = (candidate: HTMLElement): boolean =>
    live.some((node) => candidate === node || candidate.contains(node));
  for (const start of live) {
    let node: HTMLElement = start;
    while (node !== document.body) {
      const parent = node.parentElement;
      if (parent === null) break;
      for (const sibling of Array.from(parent.children)) {
        if (!(sibling instanceof HTMLElement)) continue;
        if (staysLive(sibling)) continue;
        if (sibling.hasAttribute('inert')) continue;
        sibling.setAttribute('inert', '');
        marked.push(sibling);
      }
      node = parent;
    }
  }
  return (): void => {
    for (const element of marked) element.removeAttribute('inert');
  };
}

/**
 * True when `element` sits in the hidden part of a collapsed `<details>`.
 *
 * The Products / Use Cases disclosures keep their links in the DOM while shut,
 * so `MOBILE_MENU_FOCUSABLE_SELECTOR` matches nodes that are not tab stops. A
 * summary is exempt: it is the visible part of its own `<details>`, though it
 * still loses if an outer disclosure is shut.
 */
function isInCollapsedDetails(element: HTMLElement): boolean {
  let node: HTMLElement | null = element;
  while (node !== null) {
    const parent: HTMLElement | null = node.parentElement;
    if (
      parent !== null &&
      parent.tagName === 'DETAILS' &&
      !parent.hasAttribute('open') &&
      node.tagName !== 'SUMMARY'
    ) {
      return true;
    }
    node = parent;
  }
  return false;
}

/**
 * Whether a selector match is actually reachable by Tab right now.
 *
 * The focus cycle's wrap boundary is "first" and "last", so a matched-but-
 * unfocusable node at either end silently breaks the trap and lets focus escape
 * the dialog. `checkVisibility` covers whatever the stylesheet hides at this
 * breakpoint; jsdom implements neither it nor layout (`offsetParent` is
 * hard-coded to `null` there), so its absence means "assume visible" and the
 * disclosure rule above carries the case that matters.
 */
function isTabbable(element: HTMLElement): boolean {
  if (isInCollapsedDetails(element)) return false;
  if (typeof element.checkVisibility !== 'function') return true;
  return element.checkVisibility();
}

/**
 * `autoActivateSignups` is REQUIRED and has no default.
 *
 * It used to default to `true` "for test ergonomics" while the component
 * stayed exported. The three request-facing wrappers
 * (`UnstoppableMarketingShell`, `UnstoppableCodeLanding`,
 * `UnstoppableProductPage`) make it required, so the compile-time guarantee
 * held only because those three happened to be the sole consumers — the next
 * direct import would silently reopen the phantom-trial hole they were
 * introduced to close. Tests pass the value explicitly instead.
 *
 * `pendingSession` keeps its default: it is a viewer-state refinement, not a
 * capability gate, and getting it wrong labels a CTA rather than pointing it at
 * a route that 404s.
 *
 * The brand lockup (`UnstoppableBrandLockup`) renders BOTH theme variants and
 * the stylesheet picks one. Reading the `dark` class off `<html>` on the
 * client cannot avoid a visible swap: the server has no class to read, so a
 * dark-mode visitor would get the light lockup until hydration, and returning
 * the real value from the server snapshot would be a hydration mismatch.
 * `dark:` is class-driven (see `@custom-variant dark` in `app/globals.css`), so
 * the correct variant paints before any JavaScript runs. The utilities sit on
 * the inner SVGs rather than alongside `styles.brandLogo` so a CSS-module
 * `display: block` and a Tailwind `display: none` never compete at equal
 * specificity. Both SVGs are `aria-hidden` and the link carries its own
 * `aria-label`, so the duplicate is silent to assistive technology.
 */
export function LandingHeader({
  heroDownload,
  mobileApps,
  pendingSession = false,
  signedIn = false,
  autoActivateSignups,
  currentPage,
}: {
  heroDownload?: MarketingDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  pendingSession?: boolean;
  /**
   * Viewer already has a non-guest account session. `/` is now the public
   * homepage for EVERYONE, signed in or not, so without this the header tells
   * a signed-in member to create another account on the one page they can
   * still reach while authenticated. Flips the secondary action to a link
   * into the app instead.
   * Resolved server-side (`MarketingChromeFlags.signedIn`); defaults to false
   * so a caller that never resolves a session renders the anonymous chrome.
   */
  signedIn?: boolean;
  autoActivateSignups: boolean;
  /** Marks the primary-nav link for the public section being rendered. */
  currentPage?: 'marketplace';
}): JSX.Element {
  const brand = useBrandOptional();
  const productName = useHostProductName();
  const legacySiteOrigin =
    brand !== null && hasMarketingSurface(brand)
      ? brand.web.marketing.legacySiteOrigin
      : null;
  const sourceRepository = sourceRepositoryFor(brand);
  // Corpus-backed, so it is gated on corpus ownership rather than on the chrome
  // capability -- see `@/content/unstoppable-marketing-nav`.
  const nav = getMarketingNav(brand?.id);
  const pathname = usePathname();
  const hydrated = useSyncExternalStore(
    subscribeToHydration,
    getHydratedSnapshot,
    getHydratedServerSnapshot,
  );
  // Read from `window.location` rather than `useSearchParams()`: that hook
  // forces a Suspense boundary (or a client-render bail-out) onto every
  // statically prerendered marketing route that renders this header. The read
  // is gated on hydration so the server tree and the hydration pass match, and
  // `pathname` re-renders the header on client navigation.
  const search =
    hydrated && typeof window !== 'undefined' ? window.location.search : '';
  const loginHref = pendingSession
    ? '/pending'
    : resolveLoginHref(pathname, search);
  const showDownloadCta = (autoActivateSignups || signedIn) && !pendingSession;
  // A signed-in member needs a way INTO the app, not a second sign-in. Pending
  // still wins: that viewer has a session but no app to open yet.
  const showOpenApp = signedIn && !pendingSession;
  const secondaryHref = showOpenApp
    ? CHAT_PAGE
    : pendingSession
      ? '/pending'
      : autoActivateSignups
        ? `${loginHref}&mode=signup`
        : loginHref;
  const secondaryLabel = showOpenApp
    ? 'Open app'
    : pendingSession
      ? 'Request status'
      : autoActivateSignups
        ? SIGN_UP_LABEL
        : SIGN_IN_LABEL;
  const [menuOpen, setMenuOpen] = useState(false);
  // The sticky header draws its bottom divider only once content has scrolled
  // beneath it, so the hero's white top stays seamless at rest.
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = (): void => setScrolled(window.scrollY > 0);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);
  // `id` outlives `open` so the last menu keeps the frame's shape as it closes.
  const [dropdownState, setDropdownState] = useState<{
    id: DesktopDropdownId;
    open: boolean;
  }>({ id: 'products', open: false });
  const openDropdown: DesktopDropdownId | null = dropdownState.open
    ? dropdownState.id
    : null;
  const setOpenDropdown = useCallback(
    (
      next:
        | DesktopDropdownId
        | null
        | ((current: DesktopDropdownId | null) => DesktopDropdownId | null),
    ): void => {
      setDropdownState((previous) => {
        const current = previous.open ? previous.id : null;
        const value = typeof next === 'function' ? next(current) : next;
        return { id: value ?? previous.id, open: value !== null };
      });
    },
    [],
  );
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  /**
   * Modal-dialog behavior for the phone menu: focus moves into the menu on
   * open, Tab/Shift+Tab cycle through the menu's reachable controls plus the
   * hamburger (which is the close control), Escape closes, everything outside
   * those two nodes -- including the rest of the header -- is inert, body
   * scroll is locked, and focus returns to the hamburger on close.
   */
  useEffect(() => {
    if (!menuOpen) return undefined;
    const trigger = menuTriggerRef.current;

    function menuTabbables(): HTMLElement[] {
      const menu = menuRef.current;
      if (menu === null) return [];
      return Array.from(
        menu.querySelectorAll<HTMLElement>(MOBILE_MENU_FOCUSABLE_SELECTOR),
      ).filter(isTabbable);
    }

    function focusCycle(): HTMLElement[] {
      const inMenu = menuTabbables();
      return trigger === null ? inMenu : [trigger, ...inMenu];
    }

    // A tap or click open leaves the first link unpainted; see `focusMenuRow`.
    const firstTabbable = menuTabbables()[0];
    if (firstTabbable) focusMenuRow(firstTabbable);

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        setMenuOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const cycle = focusCycle();
      const first = cycle[0];
      const last = cycle[cycle.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      const index = active instanceof HTMLElement ? cycle.indexOf(active) : -1;
      if (index === -1) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey) {
        if (index === 0) {
          event.preventDefault();
          last.focus();
        }
        return;
      }
      if (index === cycle.length - 1) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    // Hiding the root's overflow removes a classic scrollbar, and Chrome does
    // not honour `scrollbar-gutter` on the viewport in that state, so the
    // page would widen and shift. Measure the scrollbar first and pad the
    // body by exactly that much while the menu is open.
    const scrollbarWidth =
      window.innerWidth - document.documentElement.clientWidth;
    const previousOverflow = document.documentElement.style.overflow;
    const previousPaddingRight = document.body.style.paddingRight;
    document.documentElement.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }
    const releaseInert = markBackgroundInert([menuRef.current, trigger]);

    // The hamburger is `display: none` above the breakpoint, so an open menu
    // that survives a resize would strand the scroll lock and the inert page
    // with no visible close control.
    const desktopQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia(DESKTOP_MEDIA_QUERY)
        : null;
    function handleBreakpointChange(event: MediaQueryListEvent): void {
      if (event.matches) setMenuOpen(false);
    }
    desktopQuery?.addEventListener('change', handleBreakpointChange);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      desktopQuery?.removeEventListener('change', handleBreakpointChange);
      document.documentElement.style.overflow = previousOverflow;
      document.body.style.paddingRight = previousPaddingRight;
      releaseInert();
      trigger?.focus();
    };
  }, [menuOpen]);

  /**
   * The panel is plain navigation markup, deliberately NOT `role="menu"` /
   * `role="menuitem"`. An ARIA menu commits to an Arrow/Home/End keyboard
   * contract; these are Tab-navigated links, so the roles announced a widget
   * whose keyboard behavior does not exist.
   */
  /*
   * The shared panel sits after both triggers in DOM order, so plain Tab from
   * the open trigger would land on the next trigger (whose focus handler swaps
   * the menu) before the open panel's links were ever reachable. Tab from the
   * open trigger therefore dives into its panel, Shift+Tab from the first
   * link climbs back to the trigger, and Tab from the last link continues at
   * whatever follows the trigger, as if the panel were nested under it.
   */
  const routeTabThroughDropdown = (
    event: React.KeyboardEvent<HTMLElement>,
    id: 'products' | 'use-cases',
  ): void => {
    const navElement = event.currentTarget;
    const { target } = event;
    if (!(target instanceof HTMLElement)) return;
    const menu = navElement.querySelector<HTMLElement>(
      `#${id}-navigation-menu`,
    );
    const menuTrigger = navElement.querySelector<HTMLElement>(
      `[aria-controls="${id}-navigation-menu"]`,
    );
    if (menu === null || menuTrigger === null) return;
    const links = Array.from(menu.querySelectorAll<HTMLElement>('a[href]'));
    const first = links[0];
    const last = links[links.length - 1];
    if (first === undefined || last === undefined) return;
    if (target === menuTrigger && !event.shiftKey) {
      event.preventDefault();
      first.focus();
      return;
    }
    if (target === first && event.shiftKey) {
      event.preventDefault();
      menuTrigger.focus();
      return;
    }
    if (target === last && !event.shiftKey) {
      const panel = menu.parentElement;
      const stops = Array.from(
        navElement.querySelectorAll<HTMLElement>('a[href], button'),
      ).filter((element) => panel === null || !panel.contains(element));
      const next = stops[stops.indexOf(menuTrigger) + 1];
      if (next !== undefined) {
        event.preventDefault();
        next.focus();
      }
    }
  };

  // Both menus stay in the DOM so crawlers can read their links. The closed
  // frame is `visibility: hidden` and the inactive menu is `hidden`, which
  // keeps both out of the tab order and the accessibility tree.
  const renderMenu = (
    id: 'products' | 'use-cases',
    sections: readonly MarketingNavSection[],
  ) => (
    <div
      className={`${styles.navDropdownMenu} ${
        id === 'use-cases' ? styles.navDropdownUseCaseColumns : ''
      }`}
      hidden={dropdownState.id !== id}
      id={`${id}-navigation-menu`}
    >
      {sections.map((section) => (
        <section
          className={`${styles.navDropdownColumn} ${
            section.spanTwo ? styles.navDropdownColumnSpanTwo : ''
          }`}
          key={section.heading}
        >
          <p>{section.heading}</p>
          <div
            className={
              section.twoColumns ? styles.navDropdownLinksTwoColumns : ''
            }
          >
            {section.items.map((item) => (
              <Link
                prefetch={false}
                href={item.href}
                key={`${section.heading}-${item.label}`}
              >
                <strong>{item.label}</strong>
                <span>{item.subtitle}</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  );

  const renderMobileSections = (sections: readonly MarketingNavSection[]) => (
    <div className={styles.mobileSubmenu}>
      {sections.map((section) => (
        <section key={section.heading}>
          <p>{section.heading}</p>
          {section.items.map((item) => (
            <Link
              prefetch={false}
              href={item.href}
              key={`${section.heading}-${item.label}`}
              onClick={() => setMenuOpen(false)}
            >
              {item.label}
            </Link>
          ))}
        </section>
      ))}
    </div>
  );

  return (
    <header
      className={styles.header}
      data-menu-open={menuOpen ? 'true' : undefined}
      data-scrolled={scrolled ? 'true' : 'false'}
    >
      <div className={styles.headerInner}>
        <Link prefetch={false} href="/" aria-label={`${productName} home page`}>
          <UnstoppableBrandLockup className={styles.brandLogo} />
        </Link>
        {/* Hover, focus, and Escape are handled at the nav level because the
            shared panel is a sibling of the triggers, not a child of either. */}
        <nav
          className={styles.desktopNav}
          aria-label="Primary navigation"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              setOpenDropdown(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              if (openDropdown !== null) {
                event.currentTarget
                  .querySelector<HTMLElement>(
                    `[aria-controls="${openDropdown}-navigation-menu"]`,
                  )
                  ?.focus();
              }
              // Focus can open a panel; close after the focus handoff.
              setOpenDropdown(null);
              event.preventDefault();
              return;
            }
            if (event.key === 'Tab' && openDropdown !== null) {
              routeTabThroughDropdown(event, openDropdown);
            }
          }}
          onPointerLeave={(event) => {
            // Chromium 156 follows a touch tap with compatibility mouseleave
            // events, which would close the panel the tap just opened.
            if (event.pointerType === 'mouse') setOpenDropdown(null);
          }}
          onPointerOver={(event) => {
            // Flex gaps belong to the nav itself, not a trigger or the panel.
            if (
              event.pointerType === 'mouse' &&
              event.target === event.currentTarget
            )
              setOpenDropdown(null);
          }}
        >
          {nav !== undefined && (
            <>
              <div
                className={styles.navDropdownItem}
                onFocus={(event) => {
                  if (
                    event.target instanceof HTMLElement &&
                    event.target.matches(':focus-visible')
                  )
                    setOpenDropdown('products');
                }}
                onPointerEnter={(event) => {
                  if (event.pointerType === 'mouse')
                    setOpenDropdown('products');
                }}
              >
                {/* A `<button>`, matching its "Use Cases" sibling. This was
                    a `<Link href="/code">` that still carried
                    `aria-expanded`/`aria-controls`, so it announced a
                    disclosure it could not operate: Enter navigated away
                    instead of opening the panel it claims to own. Both product
                    landings stay reachable from inside the panel. */}
                <ControlButton
                  presentation="marketing-nav-disclosure"
                  aria-controls="products-navigation-menu"
                  aria-expanded={openDropdown === 'products'}
                  onClick={() =>
                    setOpenDropdown((value) =>
                      value === 'products' ? null : 'products',
                    )
                  }
                  type="button"
                >
                  Products{' '}
                  <MarketingChevron
                    size={16}
                    expanded={openDropdown === 'products'}
                  />
                </ControlButton>
              </div>
              <div
                className={styles.navDropdownItem}
                onFocus={(event) => {
                  if (
                    event.target instanceof HTMLElement &&
                    event.target.matches(':focus-visible')
                  )
                    setOpenDropdown('use-cases');
                }}
                onPointerEnter={(event) => {
                  if (event.pointerType === 'mouse')
                    setOpenDropdown('use-cases');
                }}
              >
                <ControlButton
                  presentation="marketing-nav-disclosure"
                  aria-controls="use-cases-navigation-menu"
                  aria-expanded={openDropdown === 'use-cases'}
                  onClick={() =>
                    setOpenDropdown((value) =>
                      value === 'use-cases' ? null : 'use-cases',
                    )
                  }
                  type="button"
                >
                  Use cases{' '}
                  <MarketingChevron
                    size={16}
                    expanded={openDropdown === 'use-cases'}
                  />
                </ControlButton>
              </div>
            </>
          )}
          {/* Unconditional: `/share` is public for every brand, so the link
              depends on neither billing nor the copy corpus. */}
          <Link
            prefetch={false}
            aria-current={currentPage === 'marketplace' ? 'page' : undefined}
            data-testid="landing-marketplace-link"
            href={CONNECTORS_URL}
            onMouseEnter={() => setOpenDropdown(null)}
          >
            {CONNECTORS_LABEL}
          </Link>
          {legacySiteOrigin !== null && (
            <a
              href={`${legacySiteOrigin}/search`}
              onMouseEnter={() => setOpenDropdown(null)}
            >
              Domains
            </a>
          )}
          {nav !== undefined && (
            <div
              className={`${styles.navDropdown} ${
                openDropdown !== null ? styles.navDropdownOpen : ''
              }`}
            >
              {renderMenu('products', nav.products)}
              {renderMenu('use-cases', nav.useCases)}
            </div>
          )}
        </nav>
        <div className={styles.headerActions}>
          {sourceRepository !== null && (
            <a
              aria-label="View source on GitHub"
              className={styles.headerSourceLink}
              data-dd-action-name="Open source repository (header)"
              data-testid="landing-source-link"
              href={sourceRepository.url}
              rel="noopener noreferrer"
              target="_blank"
            >
              <GitHubIcon aria-hidden="true" size={20} />
            </a>
          )}
          <Link
            prefetch={false}
            className={styles.loginButton}
            href={secondaryHref}
          >
            {secondaryLabel}
          </Link>
          {/* The primary header action is the download itself (homepage
              design, Figma 48:16909). Blog and the /download nav link left the
              primary nav with it; both stay reachable from the phone menu. */}
          {showDownloadCta && heroDownload ? (
            <HeroDownloadButton
              initialHeroDestination={heroDownload.initialHeroDestination}
              {...heroDownload}
              className={styles.headerSmartDownload}
              labelStyle="plain"
              mobileApps={mobileApps}
              showDownloadIcon={false}
              showOtherVersionsLink={false}
            />
          ) : (
            <Link
              prefetch={false}
              className={styles.tryButton}
              href={showDownloadCta ? DOWNLOAD_URL : loginHref}
              data-dd-action-name={
                showDownloadCta ? 'Open download page' : undefined
              }
            >
              {showDownloadCta ? 'Download' : 'Request access'}
            </Link>
          )}
          <ControlButton
            presentation="marketing-nav-menu"
            aria-controls={MOBILE_MENU_ID}
            aria-expanded={menuOpen}
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            data-testid="landing-menu-button"
            onClick={() => setMenuOpen((value) => !value)}
            ref={menuTriggerRef}
            type="button"
          >
            {menuOpen ? <X aria-hidden /> : <MenuSimpleIcon size={20} />}
          </ControlButton>
        </div>
      </div>
      {menuOpen && (
        <div
          aria-label="Menu"
          aria-modal="true"
          className={styles.mobileMenu}
          data-testid="landing-mobile-menu"
          id={MOBILE_MENU_ID}
          ref={menuRef}
          role="dialog"
        >
          <nav aria-label="Mobile navigation">
            {nav !== undefined && (
              <>
                <details>
                  <summary>
                    Products <MarketingChevron size={20} />
                  </summary>
                  {renderMobileSections(nav.products)}
                </details>
                <details>
                  <summary>
                    Use cases <MarketingChevron size={20} />
                  </summary>
                  {renderMobileSections(nav.useCases)}
                </details>
                <Link
                  prefetch={false}
                  href={BLOG_PATH}
                  onClick={() => setMenuOpen(false)}
                >
                  Blog
                </Link>
              </>
            )}
            <Link
              prefetch={false}
              aria-current={currentPage === 'marketplace' ? 'page' : undefined}
              data-testid="landing-menu-marketplace-link"
              href={CONNECTORS_URL}
              onClick={() => setMenuOpen(false)}
            >
              {CONNECTORS_LABEL}
            </Link>
            {legacySiteOrigin !== null && (
              <a
                href={`${legacySiteOrigin}/search`}
                onClick={() => setMenuOpen(false)}
              >
                Domains
              </a>
            )}
            {sourceRepository !== null && (
              <a
                data-dd-action-name="Open source repository (mobile menu)"
                href={sourceRepository.url}
                onClick={() => setMenuOpen(false)}
                rel="noopener noreferrer"
                target="_blank"
              >
                GitHub
              </a>
            )}
          </nav>
          <div className={styles.mobileMenuActions}>
            <Link
              prefetch={false}
              href={secondaryHref}
              onClick={() => setMenuOpen(false)}
            >
              {secondaryLabel}
            </Link>
          </div>
        </div>
      )}
    </header>
  );
}
