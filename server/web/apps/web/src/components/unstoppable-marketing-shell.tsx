'use client';

import type { JSX, ReactNode } from 'react';
import { CODE_FACTORY_STEP_TITLES } from '@/content/unstoppable-code-factory-steps';
import {
  AutomationsIcon,
  GraphIcon,
  PluginsIcon,
  SettingsSliderHorIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { useBrandOptional } from '@/components/brand-provider';
import {
  LandingFooter,
  LandingHeader,
} from '@/components/unstoppable-landing-chrome';
import landingStyles from './unstoppable-code-landing.module.css';
import styles from './unstoppable-marketing-pages.module.css';

const AUTH_STEPS = [
  { title: CODE_FACTORY_STEP_TITLES[0], Icon: PluginsIcon },
  { title: CODE_FACTORY_STEP_TITLES[1], Icon: GraphIcon },
  { title: CODE_FACTORY_STEP_TITLES[2], Icon: AutomationsIcon },
  { title: CODE_FACTORY_STEP_TITLES[3], Icon: SettingsSliderHorIcon },
];

/**
 * Visible name of the hosting product, read from the injected brand runtime.
 *
 * The hosted web app serves multiple branded hostnames, so the product name may
 * never be hard-coded in shared chrome. Third-party names rendered below (Claude
 * Code, Codex, OpenCode, Cursor) are literals on purpose — those are other
 * vendors' products, not this one.
 *
 * With no brand context (a stray render outside `<BrandProvider>`) this degrades
 * to a brand-neutral noun rather than falling back to one brand's literal name.
 */
function useHostProductName(): string {
  return useBrandOptional()?.web.title ?? 'this workspace';
}

/**
 * Public chrome for marketing and hosted-app routes outside the homepage.
 * Keeping the exact homepage header and footer here prevents download,
 * authentication, and public share and profile surfaces from becoming a second
 * marketing site.
 */
export function UnstoppableMarketingShell({
  children,
  pendingSession = false,
  /**
   * Viewer already has a non-guest ACTIVE account session. Every surface this
   * shell wraps is public to signed-in members too, so without it the header
   * offers them a sign-in link instead of a way back into the app.
   */
  signedIn = false,
  /**
   * Request-resolved feature flag, forwarded to the chrome.
   *
   * `autoActivateSignups` decides whether the header's primary CTA is a
   * self-serve "Try it free" or the invite-only "Request access" -- the shell
   * had no such prop at all, so every surface it wraps advertised a trial that
   * invite-only deployments do not offer.
   *
   * REQUIRED. See the matching note on `UnstoppableCodeLanding`: an optional
   * `= true` on a request-facing wrapper is indistinguishable from a resolved
   * `true`, which is exactly how the omission survived review.
   */
  autoActivateSignups,
  /** Marks the header nav link for the public section being rendered. */
  currentPage,
  /**
   * The redesigned pages' surface (Daniil, 2026-12-02): the page, header and
   * footer on bg-depth (changelog, download, login) or bg-base (home,
   * connectors), with the webpage behind them on the darkest role. Omitted,
   * the shell keeps its earlier bg-secondary page.
   */
  surface,
  /**
   * `auth` is the login screen's chrome (Daniil, 2026-12-02): a header with
   * the logo alone and no footer, so nothing competes with the form.
   */
  chrome = 'site',
}: {
  children: ReactNode;
  pendingSession?: boolean;
  signedIn?: boolean;
  autoActivateSignups: boolean;
  currentPage?: 'marketplace';
  surface?: 'depth' | 'base';
  chrome?: 'site' | 'auth';
}): JSX.Element {
  return (
    <div
      className={landingStyles.root}
      data-page-surface={surface}
      data-testid="unstoppable-marketing-shell"
    >
      <LandingHeader
        autoActivateSignups={autoActivateSignups}
        currentPage={currentPage}
        logoOnly={chrome === 'auth'}
        pendingSession={pendingSession}
        signedIn={signedIn}
      />
      <main className={styles.marketingMain}>{children}</main>
      {chrome === 'site' && <LandingFooter />}
    </div>
  );
}

/**
 * Shared product context beside sign-in and verification forms.
 *
 * The slogan is deliberately a paragraph rather than a heading. This aside is
 * rendered next to four different pages (sign-in, two-factor, invite, pending),
 * so a heading here would give all four the same page-agnostic top-level
 * heading — and the pending page, which already owns an `<h1>`, would render
 * two. The region is already announced through its `aria-label`, and each page
 * keeps its own `<h1>`.
 */
export function UnstoppableAuthAside(): JSX.Element {
  const productName = useHostProductName();
  return (
    <aside
      className={styles.authAside}
      aria-label={`Why teams use ${productName}`}
      data-testid="unstoppable-auth-aside"
    >
      <p className={styles.authAsideSlogan}>
        Your team will wonder how you do it all
      </p>
      <ol aria-label="Build your code factory in four steps">
        {AUTH_STEPS.map(({ title, Icon }) => (
          <li key={title}>
            <span aria-hidden="true" className={styles.authStepIcon}>
              <Icon size={20} />
            </span>
            <span>{title}</span>
          </li>
        ))}
      </ol>
    </aside>
  );
}
