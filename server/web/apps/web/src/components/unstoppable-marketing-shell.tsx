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

function useHostProductName(): string {
  return useBrandOptional()?.web.title ?? 'this workspace';
}

export function UnstoppableMarketingShell({
  children,
  pendingSession = false,
  signedIn = false,
  autoActivateSignups,
  currentPage,
  surface,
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
