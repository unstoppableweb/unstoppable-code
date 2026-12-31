import type { JSX } from 'react';
import type {
  BrandSourceRepository,
  BrandWebMobileApps,
} from '@canopy/protocol/brand';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import { LandingHeader, LandingFooter } from './unstoppable-landing-chrome';
import {
  HomeHero,
  HomeFrontierSection,
  HomeFeatureSections,
  HomeCompareSection,
  HomeFaqSection,
  HomeDevelopersSection,
} from './unstoppable-home-sections';
import { HomeOpenSourceSection } from './unstoppable-home-open-source-section';
import { WorkHero } from './marketing-work-hero';
import styles from './unstoppable-code-landing.module.css';
import {
  HOMEPAGE_HERO_HEADLINE_LINES,
  HOME_HERO_SUBTITLE,
} from '@/lib/landing-copy';

type HeroDownloadConfig = MarketingDownloadConfig;
export type UnstoppableLandingVariant = 'home' | 'code' | 'work';

const HERO_COPY: Record<
  Exclude<UnstoppableLandingVariant, 'work'>,
  { lines: readonly [string, string]; subtitle: string }
> = {
  home: {
    lines: HOMEPAGE_HERO_HEADLINE_LINES,
    subtitle: HOME_HERO_SUBTITLE,
  },
  code: {
    lines: HOMEPAGE_HERO_HEADLINE_LINES,
    subtitle: HOME_HERO_SUBTITLE,
  },
};

export function UnstoppableCodeLanding({
  defaultColorMode,
  nonce,
  productName = 'this workspace',
  heroDownload,
  mobileApps,
  pendingSession = false,
  signedIn = false,
  autoActivateSignups,
  workComposer,
  sourceRepository = null,
  variant = 'home',
}: {
  nonce?: string;
  defaultColorMode?: 'light' | 'dark' | 'system';
  productName?: string;
  heroDownload?: HeroDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  pendingSession?: boolean;
  signedIn?: boolean;
  autoActivateSignups: boolean;
  workComposer?: {
    readonly availableModels: CloudModelCatalogResponse;
    readonly signedIn: boolean;
    readonly isGuest: boolean;
  };
  sourceRepository?: BrandSourceRepository | null;
  variant?: UnstoppableLandingVariant;
}): JSX.Element {
  const landingRepo = variant === 'work' ? null : sourceRepository;
  return (
    <div className={styles.root} data-testid="unstoppable-code-landing">
      <LandingHeader
        autoActivateSignups={autoActivateSignups}
        pendingSession={pendingSession}
        signedIn={signedIn}
      />
      <main>
        {variant !== 'work' ? (
          <>
            <HomeHero
              nonce={nonce}
              defaultColorMode={defaultColorMode}
              headline={HERO_COPY[variant].lines}
              subtitle={HERO_COPY[variant].subtitle}
              heroDownload={heroDownload}
              mobileApps={mobileApps}
              sourceRepository={landingRepo}
            />
            <HomeFrontierSection />
            <HomeFeatureSections
              heroDownload={heroDownload}
              mobileApps={mobileApps}
              sourceRepository={landingRepo}
            />
            <HomeOpenSourceSection sourceRepository={landingRepo} />
            <HomeCompareSection
              productName={productName}
              heading={`Compare ${productName} to other leading AI coding orchestrators`}
            />
            <HomeFaqSection productName={productName} />
            <HomeDevelopersSection
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
          </>
        ) : (
          <>
            <WorkHero
              workComposer={workComposer}
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
            <HomeFrontierSection audience="work" />
            <HomeFeatureSections
              audience="work"
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
            <HomeCompareSection
              mode="work"
              productName={productName}
              heading={`Compare ${productName} to other AI productivity tools`}
            />
            <HomeFaqSection productName={productName} />
            <HomeDevelopersSection
              heroDownload={heroDownload}
              mobileApps={mobileApps}
            />
          </>
        )}
      </main>
      <LandingFooter />
    </div>
  );
}
