import type { JSX, ReactNode } from 'react';
import { Bot, Chrome, Workflow, Check } from 'lucide-react';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import type { ProductGraphicKind } from '@/content/unstoppable-product-graphics';
import type { MarketingComposerPrompt } from './marketing-composer-prompts';
import { HomeFeatureRow } from './unstoppable-home-sections';
import { MarketingFeatureGraphic } from './marketing-feature-graphic';
import homeStyles from './unstoppable-home-sections.module.css';
import { ForwardIcon } from '@canopy/ui-shared/icons/AppIcons';

type HeroDownloadConfig = MarketingDownloadConfig;
type FeatureId = ProductGraphicKind;

export type LandingFeature = {
  id: string;
  visual: FeatureId;
  label: string;
  headline: string;
  points: readonly string[];
  Icon: NonNullable<MarketingComposerPrompt['Icon']>;
  cta?: { label: string; href: string; newTab?: boolean };
};

const FEATURES: readonly LandingFeature[] = [
  {
    id: 'parallel',
    visual: 'parallel',
    label: 'Parallelize',
    headline: 'Run parallel agents with ease',
    points: [
      'Coordinate work across multiple repositories and worktrees',
      'Start from a Linear ticket in one click, then track each agent’s GitHub PR through review and merge',
      'Keep every agent’s terminal, browser, and editor alongside its worktree',
    ],
    Icon: Bot,
  },
  {
    id: 'browser',
    visual: 'browser',
    label: 'Terminal, browser, & editor',
    headline: 'All your tools in one place',
    points: [
      'Run any CLI agent in the embedded terminal, even without first-class support',
      'Use the browser to test flows, then review and edit changes in the built-in editor',
      'Take a Linear ticket to merged GitHub code in one workspace, with one-click handoffs between steps',
    ],
    Icon: Chrome,
  },
  {
    id: 'automations',
    visual: 'automations',
    label: 'Automate',
    headline: 'Automate full workflows with triggers',
    points: [
      'Schedule tasks or add hooks for plans, tests, or reviews',
      'Chain together prompts from Claude, Codex, or scripts',
    ],
    Icon: Workflow,
  },
  {
    id: 'multi-agent-review',
    visual: 'review',
    label: 'Code review',
    headline: 'Review code with both Claude and Codex',
    points: [
      'Improve code quality by having Claude and Codex review every change',
      'Iteratively review and fix until the change earns a passing score—with little or no human review',
    ],
    Icon: Check,
  },
] as const;

export function FeatureShowcase({
  productName = 'this workspace',
  features = FEATURES,
  heroDownload,
  instanceId,
  mobileApps,
  sectionHeading,
  tone = 'code',
  showCtas = true,
  leadingFeature,
}: {
  productName?: string;
  features?: readonly LandingFeature[];
  heroDownload?: HeroDownloadConfig;
  instanceId?: string;
  mobileApps?: BrandWebMobileApps | null;
  sectionHeading?: string;
  tone?: 'code' | 'work';
  showCtas?: boolean;
  /** A shared feature placed before the product-specific rows. */
  leadingFeature?: ReactNode;
}): JSX.Element {
  const label =
    sectionHeading ??
    `${productName} ${tone === 'work' ? 'knowledge-work' : 'product'} features`;
  const headingId = `${instanceId ?? tone}-features-heading`;
  const structuredFeatureData = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: label,
    numberOfItems: features.length,
    itemListElement: features.map((feature, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: feature.headline,
      description: feature.points.join(' '),
    })),
  }).replaceAll('<', '\\u003c');

  return (
    <section
      aria-label={label}
      aria-labelledby={sectionHeading ? headingId : undefined}
      className={homeStyles.section}
      data-testid="marketing-feature-panels"
      id={instanceId ? `${instanceId}-features` : `${tone}-features`}
    >
      <script
        data-testid="feature-showcase-structured-data"
        dangerouslySetInnerHTML={{ __html: structuredFeatureData }}
        type="application/ld+json"
      />
      {sectionHeading && (
        <h2 className={homeStyles.sectionHeading} id={headingId}>
          {sectionHeading}
        </h2>
      )}
      <div className={homeStyles.scaleRows}>
        {leadingFeature}
        {features.map((feature, index) => (
          <HomeFeatureRow
            key={feature.id}
            id={feature.id}
            headline={[feature.headline]}
            body={feature.points}
            visualSide={
              (index + (leadingFeature ? 1 : 0)) % 2 === 0 ? 'start' : 'end'
            }
            visual={<MarketingFeatureGraphic kind={feature.visual} />}
            actions={
              showCtas ? (
                feature.cta ? (
                  <div className={homeStyles.featureDownloadActions}>
                    <a
                      className={`${homeStyles.downloadButton} focus-ring`}
                      href={feature.cta.href}
                      rel={
                        feature.cta.newTab ? 'noopener noreferrer' : undefined
                      }
                      target={feature.cta.newTab ? '_blank' : undefined}
                    >
                      {feature.cta.label}
                      <ForwardIcon aria-hidden="true" />
                    </a>
                  </div>
                ) : undefined
              ) : (
                <></>
              )
            }
            heroDownload={heroDownload}
            mobileApps={mobileApps}
          />
        ))}
      </div>
    </section>
  );
}
