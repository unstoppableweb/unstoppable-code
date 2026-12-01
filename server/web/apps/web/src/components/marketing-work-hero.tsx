'use client';

import type { JSX } from 'react';
import dynamic from 'next/dynamic';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import { WorkStyleComposer } from './marketing-work-composer';
import { MarketingComposerDownload } from './marketing-hero-actions';
import styles from './unstoppable-code-landing.module.css';
import homeStyles from './unstoppable-home-sections.module.css';
type HeroDownloadConfig = MarketingDownloadConfig;
const WorkGuestComposer = dynamic(
  () =>
    import('@/components/chat/home-guest-composer').then(
      (mod) => mod.HomeGuestComposer,
    ),
  {
    ssr: false,
    loading: () => (
      <div aria-hidden="true" className={styles.workComposerFallback} />
    ),
  },
);

export function WorkHero({
  workComposer,
  heroDownload,
  mobileApps,
}: {
  heroDownload?: HeroDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  workComposer?: {
    readonly availableModels: CloudModelCatalogResponse;
    readonly signedIn: boolean;
    readonly isGuest: boolean;
  };
}): JSX.Element {
  return (
    <section className={`${styles.hero} ${styles.workHero}`}>
      <div className={styles.heroIntro}>
        <h1>
          <span>The AI workspace</span>
          <span>for your whole team</span>
        </h1>
      </div>
      <div className={styles.workHeroActions}>
        <p>
          {
            'Put AI agents for business to work across research, planning, writing, and follow-ups. Connect Gmail, Google Drive, Slack, and the tools you already use in one AI agent platform, then keep work moving from your desktop or mobile app.'
          }
        </p>
      </div>
      <div
        className={`${styles.workHeroComposer} ${homeStyles.annotatedComposer}`}
        data-testid="work-hero-composer"
      >
        {workComposer ? (
          <WorkGuestComposer
            availableModels={workComposer.availableModels}
            signedIn={workComposer.signedIn}
            isGuest={workComposer.isGuest}
          />
        ) : (
          <WorkStyleComposer showProviderStrip={false} />
        )}
        <MarketingComposerDownload
          heroDownload={heroDownload}
          mobileApps={mobileApps}
        />
      </div>
    </section>
  );
}
